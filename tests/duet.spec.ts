import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDuetVoice, DUET_KIND, DUET_THREAD, registerDuetTools } from '../src/duet.ts'
import { ObservationStore } from '../src/observations.ts'
import type { NativeObservationEvidence, NativeObservationObserver } from '../src/sense-service.ts'
import type { OutboundMessage, RuntimeLike } from '../src/contracts.ts'
import { DuetCaptureTime, capturedDuetRequestId } from '../scripts/duet-capture-time.mjs'
import { findSourceTime } from '../src/source-time.ts'
import { resolveTime } from '../src/time.ts'

class MemoryState {
  private readonly values = new Map<string, unknown>()

  get<V>(key: string): V | undefined { return this.values.get(key) as V | undefined }

  set<V>(key: string, value: V | undefined): void {
    if (value === undefined) this.values.delete(key)
    else this.values.set(key, value)
  }

  keys(prefix: string): string[] {
    return [...this.values.keys()].filter(key => key.startsWith(prefix))
  }
}

interface Harness {
  voice: ReturnType<typeof createDuetVoice>
  state: MemoryState
  observations: ObservationStore
  prompts: { requestId: string; text: string }[]
  notified: OutboundMessage[]
  dataDir: string
}

function harness(options: { promptsFail?: boolean; onObservation?: NativeObservationObserver } = {}): Harness {
  const state = new MemoryState()
  const observations = new ObservationStore(state)
  const prompts: { requestId: string; text: string }[] = []
  const notified: OutboundMessage[] = []
  const host = {
    masterId: 'orchestrator-test',
    sessions: {
      async prompt(_sessionId: string, requestId: string, text: string) {
        if (options.promptsFail === true) throw new Error('router_not_ready')
        prompts.push({ requestId, text })
      },
    },
  } as unknown as RuntimeLike
  const dataDir = mkdtempSync(join(tmpdir(), 'kairos-duet-'))
  const voice = createDuetVoice({
    host,
    observations,
    dataDir,
    state,
    timeZone: 'America/Los_Angeles',
    notify: message => notified.push(message),
    onObservation: options.onObservation,
    now: () => new Date('2026-11-30T10:00:00.000Z'),
  })
  return { voice, state, observations, prompts, notified, dataDir }
}

describe('duet voice front end', () => {
  it('records the transcript as evidence before waking the Router', () => {
    const h = harness()
    const result = h.voice.accept({ text: '帮我把上周的会议纪要整理成三条要点', requestId: 'req-1' })

    expect(result.status).toBe('accepted')
    expect(h.observations.list(5)).toHaveLength(1)
    const observation = h.observations.list(5)[0]!
    expect(observation.modality).toBe('audio')
    expect(observation.device).toBe('duet')
    expect(observation.transcript).toContain('会议纪要')
    expect(observation.artifactPath).toContain('voice')
    expect(readFileSync(observation.artifactPath, 'utf8')).toContain('三条要点')
    expect(readdirSync(join(h.dataDir, 'voice'))).toHaveLength(1)

    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]!.requestId).toBe('req-1')
    expect(h.prompts[0]!.text).toContain('语音前台转述')
    expect(h.prompts[0]!.text).toContain(`id=${observation.id}`)
    expect(h.prompts[0]!.text).toContain('kairos_duet_say')
    expect(observation.capturedAt).toBeUndefined()
    expect(h.prompts[0]!.text).toContain('"capturedAt":null')
  })

  it('answers a replayed request id without recording twice', () => {
    const h = harness()
    const first = h.voice.accept({ text: '提醒我下午三点开会', requestId: 'req-2' })
    const second = h.voice.accept({ text: '提醒我下午三点开会', requestId: 'req-2' })

    expect(second.status).toBe('duplicate')
    expect(second.observationId).toBe(first.observationId)
    expect(h.observations.list(5)).toHaveLength(1)
    expect(h.prompts).toHaveLength(1)
  })

  it('emits one bounded transcript event after persistence when the observer rejects', async () => {
    const observed: NativeObservationEvidence[] = []
    const h = harness({
      onObservation: async event => {
        observed.push(event)
        throw new Error('observer unavailable')
      },
    })
    const input = { text: ' 提醒我   带会议材料 ', requestId: 'observation-test', at: '2026-11-30T15:55:00+08:00' }
    const result = h.voice.accept(input)
    expect(h.voice.accept(input).status).toBe('duplicate')
    expect(h.observations.get(result.observationId!)?.transcript).toBe('提醒我 带会议材料')
    expect(h.prompts).toHaveLength(1)
    await Promise.resolve()
    expect(observed).toEqual([{
      observationId: result.observationId,
      source: 'duet',
      deviceId: 'duet',
      externalId: 'observation-test',
      sessionId: 'duet-2026-11-30',
      kind: 'asr',
      mode: 'addressed_to_agent',
      text: '提醒我 带会议材料',
      capturedFrom: '2026-11-30T07:55:00.000Z',
      recordedAt: '2026-11-30T10:00:00.000Z',
    }])
  })

  it('ignores an empty transcript and keeps no evidence', () => {
    const h = harness()
    expect(h.voice.accept({ text: '   ', requestId: 'req-3' }).status).toBe('ignored')
    expect(h.observations.list(5)).toHaveLength(0)
    expect(h.prompts).toHaveLength(0)
  })

  it('requeues the same evidence and capture time when the Router wake-up fails', async () => {
    const h = harness({ promptsFail: true })
    const result = h.voice.accept({ text: '明天上午十点给我打电话', requestId: 'req-4', at: '2026-11-30T15:55:00+08:00' })

    expect(result.status).toBe('accepted')
    expect(h.observations.list(5)).toHaveLength(1)
    await Promise.resolve()
    await Promise.resolve()
    expect(h.state.get('kairos-voice:seen:req-4')).toMatchObject({ queued: false, observationId: result.observationId })
    const retry = h.voice.accept({ text: '明天上午十点给我打电话', requestId: 'req-4' })
    expect(retry).toEqual(result)
    expect(h.observations.list(5)).toHaveLength(1)
    expect(findSourceTime(h.state, h.observations, { kind: 'observation', id: result.observationId! })).toBe('2026-11-30T07:55:00.000Z')
  })

  it('recovers acknowledged requests by their original capture time and leaves removed evidence closed', async () => {
    const h = harness({ promptsFail: true })
    try {
      const input = { text: '明天九点提醒我查看交接清单', requestId: 'across-midnight', at: '2026-11-30T23:55:00-08:00' }
      const first = h.voice.accept(input)
      const removed = h.voice.accept({ ...input, requestId: 'removed' })
      h.observations.remove(removed.observationId!)
      const reopened = createDuetVoice({
        state: h.state, observations: h.observations, dataDir: h.dataDir, timeZone: 'America/Los_Angeles',
        now: () => new Date('2026-12-01T10:00:00.000Z'),
        host: { masterId: 'orchestrator-test',
          sessions: { async prompt(_id: string, requestId: string, text: string) { h.prompts.push({ requestId, text }) } },
        } as unknown as RuntimeLike,
      })
      const signal = new AbortController().signal
      await reopened.recoverPending(signal)
      await reopened.recoverPending(signal)
      expect(reopened.accept({ ...input, requestId: 'removed' })).toMatchObject({ status: 'duplicate' })
      expect(h.observations.list()).toHaveLength(1)
      expect(h.prompts).toHaveLength(1)
      expect(h.prompts[0]).toMatchObject({ requestId: input.requestId })
      expect(h.prompts[0]!.text).toContain('"capturedAt":"2026-12-01T07:55:00.000Z"')
      const origin = { kind: 'observation', id: first.observationId! } as const
      expect(resolveTime({ kind: 'source_calendar', days: 1, localTime: '09:00', origin }, {
        timeZone: 'America/Los_Angeles', findOrigin: ref => findSourceTime(h.state, h.observations, ref),
      }).at).toBe('2026-12-01T17:00:00.000Z')
    } finally {
      rmSync(h.dataDir, { recursive: true, force: true })
    }
  })

  it('correlates each delayed transcription to its own capture even when results arrive out of order', () => {
    const h = harness()
    const clock = new DuetCaptureTime()
    const first = Date.parse('2026-11-30T09:05:20.000Z')
    clock.commit(first)
    clock.event({ type: 'input_audio_buffer.committed', item_id: 'first' }, true)
    clock.commit(first + 5_000)
    clock.event({ type: 'input_audio_buffer.committed', item_id: 'second' }, true)

    const finish = (id: string, text: string) => {
      const at = clock.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: id }, true)
      const requestId = capturedDuetRequestId(at)
      return h.voice.accept({ text, requestId })
    }
    const second = finish('second', '十分钟后发消息')
    const original = finish('first', '五分钟后开会')
    expect(h.observations.get(second.observationId!)?.capturedAt).toBe('2026-11-30T09:05:25.000Z')
    expect(h.observations.get(original.observationId!)?.capturedAt).toBe('2026-11-30T09:05:20.000Z')
    expect(h.prompts[1]!.text).toContain('userTimeZone="America/Los_Angeles"')
    expect(h.prompts[1]!.text).toContain('"capturedAt":"2026-11-30T09:05:20.000Z"')
  })

  it('keeps capture time unknown when manual audio acknowledgements cannot be matched', () => {
    const clock = new DuetCaptureTime()
    clock.commit(1_800_000_000_000)
    clock.commit(1_800_000_005_000)
    clock.event({ type: 'input_audio_buffer.committed', item_id: 'unknown' }, true)
    const time = clock.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'unknown' }, true)
    expect(time).toBeUndefined()
    expect(capturedDuetRequestId(time)).toBeUndefined()
  })

  it('loads capture support for the matching gateway and starts unmatched layouts without capture support', () => {
    const root = mkdtempSync(join(tmpdir(), 'kairos-duet-loader-'))
    const bridge = join(root, 'src', 'bridge.mjs')
    const loader = new URL('../scripts/duet-capture-loader.mjs', import.meta.url).href
    // Minimal source shape for the deployment gateway. An unrecognized layout must still be loadable.
    const matchingSource = [
      "import { LocalVad } from './vad.mjs'",
      'class Bridge {',
      '  constructor() {',
      '    this.vad = new LocalVad()',
      '    this.utterance = null',
      '    this.startupTimer = null',
      '    this.callSeq = 1',
      '    this.qwen = { commitAudio() {} }',
      '  }',
      '  onQwenEvent(event) {',
      '    switch (event.type) {',
      "      case 'input_audio_buffer.speech_started': return",
      "      case 'conversation.item.input_audio_transcription.completed': return this.forwardUtterance(text)",
      '    }',
      '  }',
      '  onVadEvent(event) {',
      "    if (event.type === 'speech-end') {",
      '      this.utterance = null',
      '      this.qwen.commitAudio()',
      '    }',
      '  }',
      '  forwardUtterance(text) {',
      '    const requestId = `utt-${Date.now().toString(36)}-${this.callSeq}`',
      '    console.log(requestId)',
      '  }',
      '}',
      "const text = '五分钟后开会'",
      'const bridge = new Bridge()',
      'bridge.utterance = { at: 1796115860000 }',
      "bridge.onVadEvent({ type: 'speech-end' })",
      "bridge.onQwenEvent({ type: 'input_audio_buffer.committed', item_id: 'turn' })",
      "bridge.onQwenEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'turn' })",
    ].join('\n')
    try {
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src', 'vad.mjs'), 'export class LocalVad {}')
      writeFileSync(bridge, matchingSource)
      const run = () => spawnSync(process.execPath, ['--import', loader, bridge], { cwd: root, encoding: 'utf8' })
      const matched = run()
      expect(matched.status).toBe(0)
      expect(matched.stdout).toMatch(/utt-cap-1796115860000-/)
      expect(readFileSync(bridge, 'utf8')).toBe(matchingSource)

      writeFileSync(bridge, 'console.log("gateway running")')
      const unmatched = run()
      expect(unmatched.status).toBe(0)
      expect(unmatched.stdout).toContain('gateway running')
      expect(unmatched.stderr).toContain('does not match capture-time compatibility')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('queues spoken replies on the duet Channel', () => {
    const h = harness()
    expect(h.voice.say('好的，我记下了')).toEqual({ ok: true })
    expect(h.notified).toHaveLength(1)
    const message = h.notified[0]!
    expect(message.channel.source).toBe(DUET_KIND)
    expect(message.channel.thread).toBe(DUET_THREAD)
    expect(message.kind).toBe('reply')
    expect(message.text).toBe('好的，我记下了')
    expect(h.voice.say('   ').ok).toBe(false)
  })
})

describe('kairos_duet_say tool', () => {
  function register(host: RuntimeLike, voice: ReturnType<typeof createDuetVoice>) {
    const registered: Record<string, unknown>[] = []
    const master = {
      id: host.masterId,
      ctx: { tools: { register: (definition: Record<string, unknown>) => { registered.push(definition); return () => {} } } },
    }
    const ctx = {
      on: () => () => {},
      agents: { get: (id: string) => (id === host.masterId ? master : undefined) },
    }
    const dispose = registerDuetTools(ctx, host, voice)
    return { registered, dispose }
  }

  it('registers once on the master agent and speaks through the voice front end', async () => {
    const h = harness()
    const host = {
      masterId: 'orchestrator-test',
      sessions: { prompt: async () => {} },
    } as unknown as RuntimeLike
    const { registered } = register(host, h.voice)

    expect(registered).toHaveLength(1)
    const tool = registered[0] as {
      name: string
      parameters: { properties?: Record<string, unknown> }
      execute: (args: unknown) => unknown
    }
    expect(tool.name).toBe('kairos_duet_say')
    expect(Object.keys(tool.parameters.properties ?? {})).toEqual(['text'])
    expect(tool.execute({ text: '已经整理好了，三条要点都在文档里' })).toEqual({ ok: true, message: '已经交给语音前台朗读' })
    expect(h.notified.at(-1)?.text).toContain('三条要点')
  })
})
