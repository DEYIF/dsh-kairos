import { describe, expect, it } from 'vitest'
import type { Esp32Sense } from '../src/esp32-kind.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { ObservationStore } from '../src/observations.ts'
import { PerceptionSessionStore } from '../src/perception-sessions.ts'
import { runSense } from '../src/sense-service.ts'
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

function rawSense(overrides: Partial<Esp32Sense> = {}): Esp32Sense {
  return {
    sessionId: 'sense-test-1',
    dir: 'C:/kairos-test/data/perceptions/sense-test-1',
    startedAt: '2026-11-28T01:00:00.000Z',
    endedAt: '2026-11-28T01:00:05.000Z',
    status: 'ok',
    frames: [
      { path: 'frame-1.jpg', bytes: 6000, contentType: 'image/jpeg', capturedAt: '2026-11-28T01:00:00.000Z', likelyBlank: false },
      { path: 'frame-2.jpg', bytes: 6100, contentType: 'image/jpeg', capturedAt: '2026-11-28T01:00:01.000Z', likelyBlank: false },
    ],
    audio: {
      path: 'audio.wav',
      bytes: 160044,
      audioBytes: 160000,
      durationMs: 5000,
      sampleRate: 16000,
    },
    ...overrides,
  }
}

describe('Sense windows', () => {
  it('turns five frames and audio into two observations with a session', async () => {
    const store = state()
    const observations = new ObservationStore(store)
    const sessions = new PerceptionSessionStore(store)
    const outcome = await runSense('user', rawSense(), {
      observations,
      sessions,
      perception: {
        describeImages: async () => ({
          summary: '桌面上有一杯水，随后有人把杯子拿起来',
          changes: ['杯子被拿起'],
          entities: ['杯子', '人'],
          confidence: 0.8,
          model: 'fake-vlm',
        }),
        transcribeAudio: async () => ({ transcript: '下午三点开会', language: 'zh', model: 'fake-asr' }),
      },
    })

    expect(outcome.status).toBe('ok')
    expect(outcome.observations).toHaveLength(2)
    expect(outcome.session.frames).toHaveLength(2)
    expect(outcome.session.observationIds).toEqual(outcome.observations.map(observation => observation.id))
    expect(observations.bySession('sense-test-1')).toHaveLength(2)
    expect(observations.list()[0]?.sessionId).toBe('sense-test-1')
    expect(observations.list().find(observation => observation.modality === 'audio')?.transcript).toBe('下午三点开会')
  })

  it('records no_content without inventing observations for blank frames and empty audio', async () => {
    const store = state()
    const observations = new ObservationStore(store)
    const sessions = new PerceptionSessionStore(store)
    const outcome = await runSense('user', rawSense({
      status: 'no_content',
      frames: [{ path: 'black.jpg', bytes: 1828, contentType: 'image/jpeg', capturedAt: '2026-11-28T01:00:00.000Z', likelyBlank: true }],
      audio: null,
    }), {
      observations,
      sessions,
      perception: {
        describeImages: async () => { throw new Error('must not be called for a blank frame') },
      },
    })

    expect(outcome.status).toBe('no_content')
    expect(outcome.observations).toEqual([])
    expect(outcome.session.observationIds).toEqual([])
    expect(outcome.message).toContain('没有编造')
  })

  it('keeps partial content and records a provider error instead of inventing facts', async () => {
    const store = state()
    const observations = new ObservationStore(store)
    const sessions = new PerceptionSessionStore(store)
    const outcome = await runSense('router', rawSense({
      audio: null,
      frames: [{ path: 'frame-1.jpg', bytes: 6000, contentType: 'image/jpeg', capturedAt: '2026-11-28T01:00:00.000Z', likelyBlank: false }],
    }), {
      observations,
      sessions,
      perception: {
        describeImages: async () => { throw new Error('VLM unavailable') },
      },
    })

    expect(outcome.status).toBe('partial')
    expect(outcome.observations).toHaveLength(0)
    expect(outcome.session.error).toContain('VLM unavailable')
  })

  it('keeps usable audio when the camera failed and preserves the device diagnostic', async () => {
    const store = state()
    const outcome = await runSense('router', rawSense({
      device: 'board-1',
      frames: [],
      status: 'partial',
      error: 'camera capture failed',
    }), {
      observations: new ObservationStore(store),
      sessions: new PerceptionSessionStore(store),
      perception: { transcribeAudio: async () => ({ transcript: '下午三点开会' }) },
    })
    expect(outcome.session).toMatchObject({ device: 'board-1', status: 'partial', error: 'camera capture failed' })
    expect(outcome.observations).toMatchObject([{ device: 'board-1', modality: 'audio', transcript: '下午三点开会' }])
  })

  it('exposes a Router-callable sense tool that returns the session and observations', async () => {
    const store = state()
    const facts = new FactStore(store)
    const events = new EventStore(store)
    const observations = new ObservationStore(store)
    const outcome = await runSense('router', rawSense(), {
      observations,
      sessions: new PerceptionSessionStore(store),
      perception: {
        describeImages: async () => ({ summary: '桌面上有一杯水', confidence: 0.9 }),
        transcribeAudio: async () => ({ transcript: '下午三点开会' }),
      },
    })
    const list = tools(facts, events, undefined, observations, undefined, async () => outcome)
    const sense = list.find(tool => tool.name === 'kairos_device_sense')
    expect(sense).toBeDefined()
    const result = await sense!.execute({ reason: '用户要求感知' }) as Record<string, unknown>
    expect(result.ok).toBe(true)
    expect(result.status).toBe('ok')
    expect((result.session as { id: string }).id).toBe('sense-test-1')
    expect((result.observations as unknown[]).length).toBe(2)
  })
})
