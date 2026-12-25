import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { JsonState } from './data.ts'
import type { ObserveInput, PendingNeed, TargetRef } from './memo-rsi-client.ts'

const coverageKey = 'kairos-service:coverage'
const attemptsKey = 'kairos-service:attempts'
const pendingKey = 'kairos-service:pending'
const cycleMs = 15_000
const maxTargets = 8
const iso = (at: number) => new Date(at).toISOString()
const key = (s: TargetRef) => [s.serviceId, s.revision, s.run].join('-')
const ref = ({ serviceId, revision, run }: TargetRef) => ({ serviceId, revision, run })
export const pendingSchema = z.object({
  sourceId: z.string().min(1).max(300), sourceAt: z.string(), sourceRevision: z.string().optional(),
  visualWatch: z.string().trim().min(1).max(240), missing: z.string().max(500), expiresAt: z.string(),
})

interface Target extends TargetRef {
  lastAt: string
  spec: { mode: string; maxGapSeconds: number }
  sampling?: { intervalSeconds?: number; priority?: number; onChange?: boolean; until?: string }
  visualWatch?: string | null
  condition: string
}
interface Attempt extends TargetRef {
  dueAt: number
  interval: number
  priority: number
}
export interface VisualBatch {
  id: string
  at: number
  targets: Attempt[]
  changed: boolean
}
interface Slot { next: number; at: number; deferred?: number }
export interface Outcome {
  value: 'yes' | 'no' | 'unknown' | 'missing'
  reason?: string
}
interface Coverage extends TargetRef, Outcome {
  observationId: string
  at: string
  dueAt: string
  nextAt: string
  finishedAt: string
}
interface Need extends PendingNeed { next: number }
const interval = (s: Target) => {
  const gap = s.spec.maxGapSeconds > 0 ? s.spec.maxGapSeconds * 500 : Infinity
  const requested = s.sampling?.intervalSeconds
  if (requested) return Math.max(500, Math.min(requested * 1000, gap))
  if (s.spec.mode === 'continuous' || s.spec.mode === 'cumulative') return gap
  return s.visualWatch ? Math.min(gap, cycleMs) : Infinity
}

// One clock per definition and run. A reservation throttles capture only. It
// never establishes evidence, moves a workflow or counts as a successful check.
export class ObservationSchedule {
  constructor(private readonly state: JsonState, private readonly targets: () => Target[], private readonly enabled = true) {
    const unfinished = state.get<VisualBatch[]>(attemptsKey) ?? []
    for (const batch of unfinished) this.finish(batch, 'restart')
  }

  coverage() { return this.state.get<Coverage[]>(coverageKey) ?? [] }
  private needs() { return this.state.get<Need[]>(pendingKey) ?? [] }
  private slots() { return this.state.get<Record<string, Slot>>(coverageKey + ':next') ?? {} }
  private attempts() { return this.state.get<VisualBatch[]>(attemptsKey) ?? [] }
  private live(now: number) {
    return this.targets().filter(s => !s.sampling?.until || now < Date.parse(s.sampling.until))
  }
  pending(now = Date.now()) {
    if (!this.enabled) return []
    return this.needs().filter(n => Date.parse(n.expiresAt) > now &&
      !this.state.get('kairos-service:revoked:' + n.sourceId))
  }
  expired(ids: string[], now: number) {
    return this.needs().some(n => ids.includes(n.sourceId) && Date.parse(n.expiresAt) <= now)
  }
  forget(sourceId: string) {
    this.state.set(pendingKey, this.needs().filter(p => p.sourceId !== sourceId))
  }

  updatePending(input: PendingNeed[], history: ObserveInput[], now: number) {
    const prior = this.needs()
    const entries = input.flatMap(n => {
      const source = history.find(o => o.observationId === n.sourceId && !o.directed &&
        (o.modality === 'voice' || o.modality === 'feishu'))
      if (!source || this.state.get('kairos-service:revoked:' + n.sourceId) ||
        Date.parse(source.occurredAt) !== Date.parse(n.sourceAt) ||
        (n.sourceRevision && source.sourceRevision && n.sourceRevision !== source.sourceRevision)) return []
      const old = prior.find(p => p.sourceId === n.sourceId && p.sourceAt === n.sourceAt)
      const expiry = Math.min(Date.parse(n.expiresAt), Date.parse(n.sourceAt) + 900_000,
        old ? Date.parse(old.expiresAt) : Infinity)
      if (!Number.isFinite(expiry)) return []
      return [{ ...n, sourceRevision: source.sourceRevision ?? n.sourceRevision ?? n.sourceAt,
        expiresAt: iso(expiry), next: old?.next ?? now }]
    })
    // Retain a short tombstone without the observation text so that a later
    // scene cannot extend the lifetime of a request which has timed out.
    const ended = prior.filter(p => now >= Date.parse(p.expiresAt) && !entries.some(n => n.sourceId === p.sourceId))
      .map(n => ({ ...n, visualWatch: '', missing: '' })).slice(-24)
    this.state.set(pendingKey, [...ended, ...entries])
  }

  intervalMs(now = Date.now()) {
    const intervals = this.live(now).map(interval).filter(Number.isFinite)
    if (this.pending(now).length) intervals.push(cycleMs)
    return intervals.length ? Math.min(...intervals) : undefined
  }
  delay(now: number) {
    const slots = this.slots()
    const deadlines = this.live(now).flatMap(s => {
      const slot = slots[key(s)]
      return slot ? [slot.next] : Number.isFinite(interval(s)) ? [Date.parse(s.lastAt)] : []
    })
    for (const n of this.pending(now)) deadlines.push(n.next)
    return deadlines.length ? Math.max(0, Math.min(...deadlines) - now) : undefined
  }
  private candidates(now: number, changed: boolean) {
    const slots = this.slots()
    return this.live(now).flatMap(s => {
      const slot = slots[key(s)]
      const ms = interval(s)
      const due = slot?.next ?? (Number.isFinite(ms) ? Date.parse(s.lastAt) : Infinity)
      if (due > now && (!changed || s.sampling?.onChange === false)) return []
      return [{ ...ref(s), dueAt: slot?.deferred ?? Math.min(due, now), interval: Number.isFinite(ms) ? ms : 0,
        priority: s.sampling?.priority ?? 0 }]
    }).sort((a, b) => a.dueAt - b.dueAt || b.priority - a.priority)
  }
  focus(batch?: VisualBatch, now = Date.now()) {
    const targets = batch?.targets ?? this.candidates(now, true).slice(0, maxTargets)
    const live = this.live(now)
    return [...new Set([...targets.flatMap(t => {
      const s = live.find(v => key(v) === key(t))
      return s ? [s.visualWatch || s.condition.slice(0, 240)] : []
    }), ...this.pending(now).map(n => n.visualWatch)])]
  }

  reserve(now: number, changed: boolean, id: string = randomUUID()): VisualBatch {
    const candidates = this.candidates(now, changed)
    const batch = { id, at: now, changed, targets: candidates.slice(0, maxTargets) }
    const overflow = candidates.slice(maxTargets)
    if (!candidates.length && !this.pending(now).length) return batch
    this.state.transaction(() => {
      const slots = this.slots()
      const next: Record<string, Slot> = {}
      for (const s of this.live(now)) {
        const existing = slots[key(s)]
        if (existing) next[key(s)] = existing
      }
      for (const t of candidates) {
        if ((next[key(t)]?.at ?? -Infinity) <= now)
          next[key(t)] = { at: now, next: now + (t.interval || cycleMs) }
      }
      this.state.set(coverageKey + ':next', next)
      this.state.set(pendingKey, this.needs().map(n => n.next <= now ? { ...n, next: now + cycleMs } : n))
      if (batch.targets.length) this.state.set(attemptsKey, [...this.attempts(), batch])
      if (overflow.length) this.record({ ...batch, targets: overflow }, 'capacity', id)
    })
    return batch
  }

  finish(batch: VisualBatch | undefined, outcomes: string | Map<string, Outcome>, observationId = batch?.id) {
    if (!batch?.targets.length || !this.attempts().some(b => b.id === batch.id)) return
    this.state.transaction(() => {
      this.state.set(attemptsKey, this.attempts().filter(b => b.id !== batch.id))
      this.record(batch, outcomes, observationId!)
    })
  }
  private record(batch: VisualBatch, outcomes: string | Map<string, Outcome>, observationId: string) {
    const slots = { ...this.slots() }
    const rows = batch.targets.map(t => {
      const outcome: Outcome = typeof outcomes === 'string' ? { value: 'missing', reason: outcomes }
        : outcomes.get(t.serviceId) ?? { value: 'missing', reason: 'omitted' }
      const retry = outcome.value === 'missing' || outcome.value === 'unknown'
      const deferred = outcome.reason === 'capacity'
      const next = batch.at + (deferred ? 500 : retry ? Math.min(1000, t.interval || 1000) : t.interval || cycleMs)
      // A slower previous inference cannot reset a more recent deadline.
      if ((slots[key(t)]?.at ?? -Infinity) <= batch.at)
        slots[key(t)] = { next, at: batch.at, ...(deferred ? { deferred: t.dueAt } : {}) }
      return { ...ref(t), ...outcome, observationId, dueAt: iso(t.dueAt), at: iso(batch.at),
        nextAt: iso(slots[key(t)]?.next ?? next), finishedAt: iso(Date.now()) }
    })
    this.state.set(coverageKey + ':next', slots)
    this.state.set(coverageKey, [...this.coverage(), ...rows].slice(-Math.max(512, rows.length)))
  }
}
