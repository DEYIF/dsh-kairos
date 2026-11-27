import { describe, expect, it } from 'vitest'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { ObservationStore, renderObservation } from '../src/observations.ts'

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

function store(): ObservationStore {
  return new ObservationStore(new MemoryState())
}

describe('ObservationStore', () => {
  it('records structured evidence without embedding the artifact', () => {
    const observations = store()
    const observation = observations.record({
      modality: 'image',
      summary: '桌面上有一杯水和一台打开的笔记本',
      tags: ['桌面', '水杯'],
      confidence: 0.82,
      model: 'test-vlm',
      artifactPath: 'C:/data/observations/a.jpg',
      artifactBytes: 1234,
      contentType: 'image/jpeg',
    })

    expect(observation.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(observation.summary).toContain('水')
    expect(observation.tags).toEqual(['桌面', '水杯'])
    expect(observation.artifactPath).toBe('C:/data/observations/a.jpg')
    expect(observations.get(observation.id)).toEqual(observation)
  })

  it('keeps audio transcript and renders it for prompt context', () => {
    const observations = store()
    const observation = observations.record({
      modality: 'audio',
      summary: '提醒我下午三点开会',
      transcript: '提醒我下午三点开会，别忘了带电脑',
      artifactPath: 'C:/data/voice/a.wav',
      artifactBytes: 4321,
      contentType: 'audio/wav',
    })

    const rendered = renderObservation(observation)
    expect(rendered).toContain('modality=audio')
    expect(rendered).toContain('transcript: 提醒我下午三点开会')
    expect(rendered).not.toContain('base64')
  })

  it('lists newest observations first and supports removal', () => {
    const observations = store()
    const older = observations.record({
      modality: 'image',
      summary: 'older',
      capturedAt: '2026-01-01T00:00:00.000Z',
      artifactPath: 'a.jpg',
      artifactBytes: 1,
      contentType: 'image/jpeg',
    })
    const newer = observations.record({
      modality: 'image',
      summary: 'newer',
      capturedAt: '2026-01-02T00:00:00.000Z',
      artifactPath: 'b.jpg',
      artifactBytes: 1,
      contentType: 'image/jpeg',
    })

    expect(observations.list().map(item => item.id)).toEqual([newer.id, older.id])
    expect(observations.recent(1)).toHaveLength(1)
    expect(observations.remove(older.id)).toBe(true)
    expect(observations.remove(older.id)).toBe(false)
    expect(observations.get(older.id)).toBeUndefined()
  })

  it('rejects invalid artifact metadata', () => {
    const observations = store()
    expect(() => observations.record({
      modality: 'image',
      summary: 'x',
      artifactPath: '',
      artifactBytes: 1,
      contentType: 'image/jpeg',
    })).toThrow('artifactPath')
    expect(() => observations.record({
      modality: 'image',
      summary: 'x',
      artifactPath: 'x.jpg',
      artifactBytes: -1,
      contentType: 'image/jpeg',
    })).toThrow('artifactBytes')
    expect(() => observations.record({
      modality: 'image',
      summary: 'x',
      artifactPath: 'x.jpg',
      artifactBytes: 1,
      contentType: 'image/jpeg',
      capturedAt: 'not-a-time',
    })).toThrow('capturedAt')
  })

  it('links observation evidence to facts and event facts', () => {
    const state = new MemoryState()
    const facts = new FactStore(state)
    const events = new EventStore(state)
    const observationIds = ['observation-a', 'observation-b']
    const fact = facts.record({
      subject: '桌面上的水',
      text: '观察显示桌面上有一杯水',
      observationIds,
    })
    const event = events.upsert({
      eventKey: 'scene:desk',
      title: '桌面观察',
      facts: [{ text: '桌面上有一杯水', observationIds }],
    })

    expect(fact.observationIds).toEqual(observationIds)
    expect(fact.evidence).toBeUndefined()
    expect(event.facts[0]?.observationIds).toEqual(observationIds)
    expect(facts.update(fact.id, { observationIds: ['observation-c'] })?.observationIds).toEqual(['observation-c'])
  })
})
