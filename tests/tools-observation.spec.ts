import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { ObservationStore } from '../src/observations.ts'
import { tools } from '../src/tools.ts'

function state() {
  const values = new Map<string, unknown>()
  return {
    get<T>(key: string): T | undefined { return values.get(key) as T | undefined },
    set<T>(key: string, value: T | undefined): void {
      if (value === undefined) values.delete(key)
      else values.set(key, value)
    },
    keys(prefix: string): string[] { return [...values.keys()].filter(key => key.startsWith(prefix)) },
  }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('device observation tools', () => {
  it('turns a snapshot into an Observation that a fact can cite', async () => {
    const stateStore = state()
    const facts = new FactStore(stateStore)
    const events = new EventStore(stateStore)
    const observations = new ObservationStore(stateStore)
    const snapshot = {
      ok: true,
      path: 'E:/Kairos/data/observations/frame.jpg',
      bytes: 3210,
      contentType: 'image/jpeg',
    }
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(snapshot), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const list = tools(facts, events, undefined, observations, {
      describeImage: async () => ({ summary: '桌面上有一杯水', tags: ['水杯'], confidence: 0.9, model: 'fake-vlm' }),
    })
    const observe = list.find(tool => tool.name === 'kairos_device_observe')
    expect(observe).toBeDefined()
    const result = await observe?.execute({ reason: '用户让看看桌面' }) as Record<string, unknown>

    expect(result.perception).toBe('ok')
    expect(result.observationId).toEqual(expect.any(String))
    const observation = observations.get(String(result.observationId))
    expect(observation?.summary).toBe('桌面上有一杯水')
    expect(observation?.model).toBe('fake-vlm')

    const fact = facts.record({
      subject: '桌上有水',
      text: '观察显示桌面上有一杯水',
      observationIds: [String(result.observationId)],
    })
    expect(fact.observationIds).toEqual([result.observationId])
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8790/camera/snapshot',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('does not create a semantic Observation when no provider is configured', async () => {
    const stateStore = state()
    const facts = new FactStore(stateStore)
    const events = new EventStore(stateStore)
    const observations = new ObservationStore(stateStore)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      path: 'E:/Kairos/data/observations/frame.jpg',
      bytes: 3210,
      contentType: 'image/jpeg',
    }), { status: 200 })))

    const list = tools(facts, events, undefined, observations)
    const observe = list.find(tool => tool.name === 'kairos_device_observe')
    const result = await observe?.execute({}) as Record<string, unknown>

    expect(result.perception).toBe('unconfigured')
    expect(result.observationId).toBeUndefined()
    expect(observations.list()).toHaveLength(0)
  })
})
