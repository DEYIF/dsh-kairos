import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { OutboundMessage, RuntimeLike } from '../src/contracts.ts'
import { JsonState } from '../src/data.ts'
import { EmergentServices } from '../src/emergent-services.ts'
import { createEsp32Voice } from '../src/esp32-voice.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { ObservationStore } from '../src/observations.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'
import { findSourceTime } from '../src/source-time.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { UnitStore } from '../src/units.ts'
import { tools } from '../src/tools.ts'
import { speechText } from '../src/source.ts'

async function harness(onUtterance?: Parameters<typeof createEsp32Voice>[0]['onUtterance']) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kairos-esp32-voice-'))
  onTestFinished(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3 }))
  const state = new JsonState(join(dataDir, 'state.json'))
  const observations = new ObservationStore(state)
  const prompt = vi.fn().mockResolvedValue(undefined)
  const notify = vi.fn<(_: OutboundMessage) => void>()
  const host = { masterId: 'master', sessions: { prompt } } as unknown as RuntimeLike
  const transcribeAudio = vi.fn().mockResolvedValue({ transcript: '请提醒我下午开会' })
  const voice = createEsp32Voice({
    observations, state, dataDir, notify, timeZone: 'Asia/Hong_Kong', onUtterance,
    host,
    perception: { transcribeAudio },
  })
  return { voice, observations, prompt, notify, dataDir, transcribeAudio, state, host }
}

describe('ESP32 voice turns', () => {
  it.each(['offline', 'ambient', 'direct', 'disabled'] as const)(
    'relays the transcript to the Agent exactly once with %s input', async mode => {
      const client = new MemoRsiClient('http://unused.invalid')
      const upsert = vi.spyOn(client, 'upsertSource').mockResolvedValue({ ok: true } as never)
      if (mode === 'offline') upsert.mockRejectedValueOnce(new Error('offline'))
      const { voice, state, host, observations, prompt, notify } = await harness(obs => bridge.routeUtterance(obs))
      const events = new EventStore(state)
      const facts = new FactStore(state)
      const services = mode === 'disabled' ? undefined : new EmergentServices({
        state, events, facts, client, host, units: new UnitStore(state), principal: {}, enabled: true,
      })
      const bridge = new ProactiveBridge({ state, events, facts, client, host, services })
      const input = { deviceId: 'board', requestId: mode, at: '2026-12-15T10:00:00+08:00',
        text: mode === 'ambient' ? '小明，等会儿拿起手机就要放回桌上。' : '凯洛斯，你好！' }
      const first = await voice.utterance({ ...input, frontPending: true })
      expect(first.directed).toBe(mode === 'disabled' ? true : undefined)
      expect(prompt).not.toHaveBeenCalled()
      expect((await voice.utterance(input)).observationId).toBe(first.observationId)
      expect((await voice.utterance(input)).status).toBe('duplicate')
      expect(prompt).toHaveBeenCalledTimes(1)
      expect(observations.list()).toHaveLength(1)
      expect(upsert).toHaveBeenCalledTimes(1)
      expect(notify).not.toHaveBeenCalled()
    },
  )

  it('sends ambient speech to discovery once without queueing or speaking a direct reply', async () => {
    const onUtterance = vi.fn().mockResolvedValue({ directed: false })
    const { voice, observations, prompt, notify } = await harness(onUtterance)
    const input = { deviceId: 'board', requestId: 'ambient', text: '小明，你的东西还在桌上。' }
    const accepted = await voice.utterance(input)
    expect(accepted).toMatchObject({ status: 'accepted', directed: false, releaseTurn: true })
    expect(await voice.utterance(input)).toMatchObject({ status: 'duplicate', directed: false, releaseTurn: true })
    expect(voice.reply(accepted.observationId!, '好的')).toEqual({ ok: true, suppressed: true })
    expect(onUtterance).toHaveBeenCalledTimes(1)
    expect(observations.list()).toHaveLength(1)
    expect(prompt).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('handles gateway completion during a pending direction check with one model call', async () => {
    const check = Promise.withResolvers<{ directed: boolean }>()
    const onUtterance = vi.fn().mockReturnValue(check.promise)
    const { voice, observations, prompt } = await harness(onUtterance)
    const input = { deviceId: 'board', requestId: 'direct', text: '明天早上八点提醒我。' }
    const pending = voice.utterance({ ...input, frontPending: true })
    const completion = voice.utterance(input)
    check.resolve({ directed: true })
    const result = await pending
    expect(result).toMatchObject({ directed: true })
    expect(await completion).toMatchObject({ status: 'accepted', observationId: result.observationId })
    expect(onUtterance).toHaveBeenCalledTimes(1)
    expect(observations.list()).toHaveLength(1)
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('keeps speculative audio silent if the direction check fails and can still route the transcript', async () => {
    const onUtterance = vi.fn().mockRejectedValue(new Error('sidecar unavailable'))
    const { voice, prompt } = await harness(onUtterance)
    const input = { deviceId: 'board', requestId: 'fallback', text: '谁的东西落在桌上了？' }
    expect((await voice.utterance({ ...input, frontPending: true })).directed).toBeUndefined()
    expect(prompt).not.toHaveBeenCalled()
    expect((await voice.utterance(input)).status).toBe('accepted')
    expect(onUtterance).toHaveBeenCalledTimes(1)
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('queues a response to the exact originating device and turn', async () => {
    const { voice, observations, prompt, notify } = await harness()
    const input = { deviceId: 'board-1', requestId: 'request-1', turnId: 'turn-1', text: '提醒我开会' }
    const [accepted, duplicate] = await Promise.all([voice.utterance(input), voice.utterance(input)])
    const observationId = accepted.observationId!
    expect(accepted.status).toBe('accepted')
    expect(duplicate).toEqual({ status: 'duplicate', observationId })
    expect(observations.list()).toHaveLength(1)
    expect(observations.get(observationId)?.capturedAt).toBeUndefined()
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(prompt).toHaveBeenCalledWith('master', expect.stringMatching(/^esp32-utterance-/), expect.stringContaining(`replyTo="${observationId}"`), 'queue')
    expect(prompt.mock.calls[0]?.[2]).toContain('"capturedAt":null')
    expect(voice.reply(observationId, '已经记下了')).toEqual({ ok: true })
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      id: `kairos-esp32-reply:${observationId}`,
      text: '已经记下了',
      channel: {
        source: 'kairos-esp32',
        thread: 'esp32:board-1',
        address: expect.objectContaining({ device: 'board-1', turnId: 'turn-1', expiresAt: expect.any(String) }),
      },
    }))
  })

  it('transcribes gateway WAVs and reuses evidence after a failed Router wake-up', async () => {
    const { voice, observations, prompt, dataDir, transcribeAudio, state } = await harness()
    const root = join(dataDir, 'voice', 'esp32')
    await mkdir(root, { recursive: true })
    const audioPath = join(root, 'turn.wav')
    transcribeAudio.mockResolvedValueOnce({ transcript: '五分钟后有会' })
    const wav = Buffer.alloc(64)
    wav.write('RIFF')
    wav.write('WAVE', 8)
    await writeFile(audioPath, wav)
    const input = { deviceId: 'board-1', requestId: 'request-1', at: '2026-12-01T17:04:20+08:00', audioPath }
    prompt.mockRejectedValueOnce(new Error('Router unavailable'))
    await expect(voice.utterance(input)).rejects.toThrow('Router unavailable')
    expect(observations.list()).toMatchObject([{ device: 'board-1', contentType: 'audio/wav', sessionId: 'request-1' }])
    const accepted = await voice.utterance({ ...input, at: '2026-12-01T18:00:00+08:00' })
    expect(accepted.status).toBe('accepted')
    expect(findSourceTime(state, observations, { kind: 'observation', id: accepted.observationId! })).toBe('2026-12-01T09:04:20.000Z')
    expect(prompt.mock.calls[1]?.[2]).toContain('"capturedAt":"2026-12-01T09:04:20.000Z"')
    expect(prompt.mock.calls[1]?.[2]).toContain('userTimeZone="Asia/Hong_Kong"')
    expect(observations.list()).toHaveLength(1)
    expect(transcribeAudio).toHaveBeenCalledTimes(1)
    const facts = new FactStore(state)
    const events = new EventStore(state)
    const units = new UnitStore(state)
    const memory = tools(facts, events, units, observations, undefined, undefined, {
      timeContext: { timeZone: 'Asia/Hong_Kong', findOrigin: ref => findSourceTime(state, observations, ref) },
    }).find(tool => tool.name === 'kairos_memory_apply')!
    const result = await memory.execute(memory.schema.parse({
      event: { eventKey: 'review', title: '评审会', timeIntent: { kind: 'after_source', minutes: 5,
        origin: { kind: 'observation', id: accepted.observationId } } },
      services: [{ serviceKey: 'review-reminder', subject: '评审会', text: '带上评审材料', speech: '五分钟后有会',
        delivery: 'notify', dueIntent: { kind: 'before_event', minutes: 0 }, targets: ['esp32'] }],
    }), undefined)
    expect(result).toMatchObject({ ok: true })
    const [fact] = facts.list()
    expect(fact?.dueAt).toBe('2026-12-01T09:09:20.000Z')
    expect(speechText(fact!)).toContain('17:09:20')
    expect(speechText(fact!)).not.toContain('五分钟后')
    await expect(voice.utterance({ ...input, requestId: 'request-2', audioPath: join(dataDir, 'other.wav') }))
      .rejects.toThrow('必须由网关保存在语音目录')
  })

  it('forwards frontReply anti-duplication instruction, uses steer during playback, and suppresses replyTo duplicate playback', async () => {
    const { voice, prompt, notify, observations, state } = await harness()
    const res = await voice.utterance({
      deviceId: 'board-1',
      requestId: 'omni-turn-1',
      turnId: 'omni-turn-1',
      text: '下周评审会记得提醒我带门禁卡',
      frontReply: '好，帮你记下了。',
      duringPlayback: true,
    })
    expect(res.status).toBe('accepted')
    expect(res.releaseTurn).toBe(true)
    expect(prompt).toHaveBeenCalledWith(
      'master',
      expect.stringMatching(/^esp32-utterance-/),
      expect.stringContaining('【实时语音前台已先行口头回复】：好，帮你记下了。'),
      'steer',
    )
    expect(prompt.mock.calls[0]![2]).toContain('静默后台模式')
    expect(prompt.mock.calls[0]![2]).toContain('严禁调用 kairos_device_say')
    expect(voice.reply(res.observationId!, '重复确认')).toEqual({ ok: true, suppressed: true })
    expect(notify).not.toHaveBeenCalled()

    const facts = new FactStore(state)
    const events = new EventStore(state)
    const sayTool = tools(facts, events, undefined, observations, undefined, undefined, {
      esp32Reply: (obsId, text) => voice.reply(obsId, text),
    }).find(tool => tool.name === 'kairos_device_say')!
    const toolResult = await sayTool.execute(sayTool.schema.parse({ text: '重复确认', replyTo: res.observationId }), undefined)
    expect(toolResult).toMatchObject({ ok: true, status: 'suppressed' })
    expect(notify).not.toHaveBeenCalled()
  })

  it('suppresses replyTo when frontHandled is true even if frontReply is empty (superseded half-turn)', async () => {
    const { voice, prompt, notify } = await harness()
    const res = await voice.utterance({
      deviceId: 'board-1',
      requestId: 'omni-turn-2',
      turnId: 'omni-turn-2',
      text: '那个那个',
      frontHandled: true,
    })
    expect(res.status).toBe('accepted')
    expect(res.releaseTurn).toBe(true)
    expect(prompt.mock.calls[0]![2]).toContain('【实时语音前台已接管本轮话轮')
    expect(prompt.mock.calls[0]![2]).not.toContain(`replyTo="${res.observationId}"`)
    expect(voice.reply(res.observationId!, '不该补播')).toEqual({ ok: true, suppressed: true })
    expect(notify).not.toHaveBeenCalled()
  })
})
