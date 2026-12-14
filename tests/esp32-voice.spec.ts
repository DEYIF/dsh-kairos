import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, RuntimeLike } from '../src/contracts.ts'
import { createEsp32Voice } from '../src/esp32-voice.ts'
import { ObservationStore } from '../src/observations.ts'
import { findSourceTime } from '../src/source-time.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { UnitStore } from '../src/units.ts'
import { tools } from '../src/tools.ts'
import { speechText } from '../src/source.ts'

async function harness() {
  const values = new Map<string, unknown>()
  const state = {
    get<V>(key: string) { return values.get(key) as V | undefined },
    set<V>(key: string, value: V | undefined) { return void values.set(key, value) },
    keys(prefix: string) { return [...values.keys()].filter(key => key.startsWith(prefix)) },
  }
  const observations = new ObservationStore(state)
  const prompt = vi.fn().mockResolvedValue(undefined)
  const notify = vi.fn<(_: OutboundMessage) => void>()
  const dataDir = await mkdtemp(join(tmpdir(), 'kairos-esp32-voice-'))
  const transcribeAudio = vi.fn().mockResolvedValue({ transcript: '请提醒我下午开会' })
  const voice = createEsp32Voice({
    observations, state, dataDir, notify, timeZone: 'Asia/Hong_Kong',
    host: { masterId: 'master', sessions: { prompt } } as unknown as RuntimeLike,
    perception: { transcribeAudio },
  })
  return { voice, observations, prompt, notify, dataDir, transcribeAudio, state }
}

describe('ESP32 voice turns', () => {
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
