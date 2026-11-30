import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDuetVoice, DUET_KIND, DUET_THREAD, registerDuetTools } from '../src/duet.ts'
import { ObservationStore } from '../src/observations.ts'
import type { OutboundMessage, RuntimeLike } from '../src/contracts.ts'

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

function harness(options: { promptsFail?: boolean } = {}): Harness {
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
    notify: message => notified.push(message),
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

  it('ignores an empty transcript and keeps no evidence', () => {
    const h = harness()
    expect(h.voice.accept({ text: '   ', requestId: 'req-3' }).status).toBe('ignored')
    expect(h.observations.list(5)).toHaveLength(0)
    expect(h.prompts).toHaveLength(0)
  })

  it('keeps the observation but frees the request id when the Router wake-up fails', async () => {
    const h = harness({ promptsFail: true })
    const result = h.voice.accept({ text: '明天上午十点给我打电话', requestId: 'req-4' })

    expect(result.status).toBe('accepted')
    expect(h.observations.list(5)).toHaveLength(1)
    await Promise.resolve()
    await Promise.resolve()
    expect(h.state.get('kairos-voice:seen:req-4')).toBeUndefined()
    // A retry after the failure must be able to record again.
    expect(h.voice.accept({ text: '明天上午十点给我打电话', requestId: 'req-4' }).status).toBe('accepted')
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
