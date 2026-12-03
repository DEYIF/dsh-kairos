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
import type { NativeObservationObserver } from '../src/sense-service.ts'

async function harness(onObservation?: NativeObservationObserver) {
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
  const createVoice = () => createEsp32Voice({
    observations, state, dataDir, notify, timeZone: 'Asia/Hong_Kong',
    host: { masterId: 'master', sessions: { prompt } } as unknown as RuntimeLike,
    perception: { transcribeAudio },
    onObservation,
  })
  return { voice: createVoice(), createVoice, observations, prompt, notify, dataDir, transcribeAudio, state }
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

  it('keeps ESP32 VAD audio ambient and does not substitute recording time for unknown capture time', async () => {
    const onObservation = vi.fn<NativeObservationObserver>().mockImplementation(() => { throw new Error('observer unavailable') })
    const { voice, prompt, observations } = await harness(onObservation)
    const input = { deviceId: 'board-2', requestId: 'observation-test', turnId: 'turn-2', text: '  看到有人   在说话  ' }
    const [result, duplicate] = await Promise.all([voice.utterance(input), voice.utterance(input)])
    expect(result.status).toBe('accepted')
    expect(duplicate.status).toBe('duplicate')
    expect(prompt).toHaveBeenCalledOnce()
    expect(onObservation).toHaveBeenCalledExactlyOnceWith({
      observationId: result.observationId,
      source: 'esp32-voice',
      deviceId: 'board-2',
      externalId: 'observation-test',
      sessionId: 'turn-2',
      kind: 'asr',
      mode: 'ambient',
      text: '看到有人 在说话',
      recordedAt: observations.get(result.observationId!)?.createdAt,
    })
  })

  it('resumes a persisted ESP32 turn using the same Router request and observation without a gateway retry', async () => {
    const onObservation = vi.fn<NativeObservationObserver>()
    const { voice, createVoice, observations, prompt, state } = await harness(onObservation)
    const input = { deviceId: 'board-1', requestId: 'capture-1', turnId: 'turn-1', text: '记住我的交接清单',
      at: '2026-12-01T17:04:20+08:00' }
    prompt.mockRejectedValueOnce(new Error('Router unavailable'))
    await expect(voice.utterance(input)).rejects.toThrow('Router unavailable')
    const [observation] = observations.list()
    const [key] = state.keys('kairos-esp32-voice:seen:')
    expect(state.get(key!)).toMatchObject({ observationId: observation!.id, queued: false })

    const rebooted = createVoice()
    const { signal } = new AbortController()
    await rebooted.recoverPending(signal)
    await rebooted.recoverPending(signal)
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(prompt.mock.calls[1]).toEqual(prompt.mock.calls[0])
    expect(prompt.mock.calls[1]?.[2]).toContain('"capturedAt":"2026-12-01T09:04:20.000Z"')
    expect(state.get(key!)).toMatchObject({ observationId: observation!.id, queued: true })
    expect(observations.list()).toEqual([observation])
    expect(onObservation.mock.calls[1]?.[0]).toMatchObject({ externalId: 'capture-1', sessionId: 'turn-1' })
    await expect(rebooted.utterance(input)).resolves.toEqual({ status: 'duplicate', observationId: observation!.id })
    expect(prompt).toHaveBeenCalledTimes(2)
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
})
