import { z } from 'zod'
import type { KeyValueState } from './data.ts'
import type { ObserveInput } from './memo-rsi-client.ts'

const key = 'kairos-service:timeline'
export function redact(value: string) {
  return value.replace(/(bearer\s+|(?:access[_-]?token|token|api[_-]?key|authorization|password)["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s,;"'&]+/gi, '$1[redacted]')
    .replace(/\b(?:sk-|ou_|oc_)[\w-]{8,}/gi, '[redacted]')
}
export const memoryExcerpt = z.object({
  sourceId: z.string(), occurredAt: z.string().nullish(), modality: z.string().nullish(),
  text: z.string(), kind: z.string().nullish(),
})

interface Source {
  observationId: string
  at: string
  modality: string
  text: string
  kind?: string
}

export interface TimelineEntry extends Source {
  recordedAt: string
  traceId: string
  kind: string
  decision: 'ignore' | 'wait' | 'schedule' | 'control'
  harness: string
  serviceId?: string
  revision?: number
  run?: number
  actionId?: string
  goal?: string
  condition?: string
  visualWatch?: string
  modelValue?: string
  modelReason?: string
  frameTimes?: string[]
  evidence: Source[]
}

export function timeline(state: KeyValueState) {
  return state.get<TimelineEntry[]>(key) ?? []
}

// A bounded projection of actual decisions. A retrieved item counts only if cited
// in the service definition. Never copy images, actor identifiers or raw prompts.
export function appendDecision(state: KeyValueState, obs: ObserveInput, traceId: string,
  entry: Omit<TimelineEntry, keyof Source | 'recordedAt' | 'traceId' | 'evidence'> & { kind: string },
  evidenceIds: string[], history: ObserveInput[], memories: z.infer<typeof memoryExcerpt>[]) {
  const rows = timeline(state)
  const sources = new Map<string, Source>()
  if (entry.serviceId) {
    for (const row of rows) {
      if (row.serviceId !== entry.serviceId) continue
      for (const source of row.evidence) sources.set(source.observationId, source)
    }
  }
  for (const m of memories) sources.set(m.sourceId, {
    observationId: m.sourceId, at: m.occurredAt ?? '', modality: m.modality ?? 'memory',
    text: redact(m.text).slice(0, 240), kind: m.kind ?? 'memory',
  })
  for (const h of history) sources.set(h.observationId, {
    observationId: h.observationId, at: h.occurredAt, modality: h.modality,
    text: redact(h.text).slice(0, 240), kind: 'history',
  })
  const evidence = [...new Set(evidenceIds)].flatMap(id => {
    const s = sources.get(id)
    return s && id !== obs.observationId && !state.get('kairos-service:revoked:' + id) ? [s] : []
  }).slice(-8)
  const row: TimelineEntry = {
    ...entry, traceId, recordedAt: new Date().toISOString(), at: obs.occurredAt,
    observationId: obs.observationId, modality: obs.modality,
    text: !entry.serviceId && (obs.modality === 'voice' || obs.modality === 'feishu') ? '' : redact(obs.text).slice(0, 400),
    goal: entry.goal && redact(entry.goal), condition: entry.condition && redact(entry.condition),
    visualWatch: entry.visualWatch && redact(entry.visualWatch),
    harness: redact(entry.harness), modelReason: entry.modelReason && redact(entry.modelReason),
    frameTimes: obs.frameTimes?.slice(-6), evidence,
  }
  state.set(key, [...rows.slice(-99), row])
}

export function forgetSource(state: KeyValueState, id: string) {
  const rows = timeline(state)
  const related = new Set(rows.filter(row => row.observationId === id ||
    row.evidence.some(e => e.observationId === id)).map(row => row.serviceId).filter(Boolean))
  state.set(key, rows.filter(row => row.observationId !== id && !related.has(row.serviceId)))
}
