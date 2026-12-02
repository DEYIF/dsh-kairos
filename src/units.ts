import { randomUUID } from 'node:crypto'
import type { DeliveryAudience } from './audience.ts'
import type { FactChannel, FactImportance, FactInterruptionPolicy, FactStatus } from './facts.ts'

export type UnitStatus = 'draft' | 'active' | 'stale' | 'cancelled'

/** A projection of one child action, kept so a unit review can talk about the whole service set without scanning facts. */
export interface UnitServiceSnapshot {
  serviceKey: string
  kind: string
  factId: string
  status: FactStatus
  generation: number
  interruptionPolicy?: FactInterruptionPolicy
  audience?: DeliveryAudience
  speech?: string
  channels?: FactChannel[]
  observationIds?: string[]
}

/**
 * A ProactiveUnit is the review/cancel boundary for all actions derived from one event. It is not a scheduler: its
 * children are still ordinary Facts, and `watchMemory` remains the only component that fires them.
 */
export interface ProactiveUnit {
  id: string
  eventId: string
  eventRevision: number
  title: string
  importance: FactImportance
  status: UnitStatus
  /** Increments only when the Router submits a new complete service set. */
  revision: number
  serviceKeys: string[]
  services: UnitServiceSnapshot[]
  createdAt: string
  updatedAt: string
  lastReviewedAt?: string
}

export interface UnitLookup {
  get(id: string): ProactiveUnit | undefined
}

interface StateLike {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V | undefined): void
  keys(prefix: string): string[]
}

const PREFIX = 'kairos-memory:unit:'

/** Facts belonging to a stale or cancelled unit must not fire until the Router has rebuilt the unit. */
export function unitAllowsDelivery(unit: Pick<ProactiveUnit, 'status'> | undefined): boolean {
  return unit === undefined || unit.status === 'active'
}

export class UnitStore implements UnitLookup {
  constructor(private readonly state: StateLike) {}

  private key(id: string): string { return `${PREFIX}${id}` }

  get(id: string): ProactiveUnit | undefined { return this.state.get<ProactiveUnit>(this.key(id)) }

  remove(id: string): void {
    for (const marker of this.state.keys(`${PREFIX}prompted:${id}:`)) this.state.set(marker, undefined)
    this.state.set(this.key(id), undefined)
  }

  list(): ProactiveUnit[] {
    return this.state.keys(PREFIX)
      // `watchUnits` stores its prompt marker under the same prefix. It is not a unit and has no updatedAt.
      .filter(key => !key.startsWith(`${PREFIX}prompted:`))
      .map(key => this.state.get<ProactiveUnit>(key))
      .filter((unit): unit is ProactiveUnit =>
        unit !== undefined && typeof unit === 'object' && typeof unit.updatedAt === 'string')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  byEvent(eventId: string): ProactiveUnit | undefined {
    return this.list().find(unit => unit.eventId === eventId)
  }

  stale(): ProactiveUnit[] {
    return this.list().filter(unit => unit.status === 'stale')
  }

  /** Reuses the single unit for an event; creating a second one would make the serviceKey reconciliation ambiguous. */
  ensure(event: { id: string; title: string; revision: number }, importance: FactImportance = 'normal', now = new Date()): ProactiveUnit {
    const existing = this.byEvent(event.id)
    if (existing) return existing
    const at = now.toISOString()
    const unit: ProactiveUnit = {
      id: randomUUID(),
      eventId: event.id,
      eventRevision: event.revision,
      title: event.title,
      importance,
      status: 'draft',
      revision: 0,
      serviceKeys: [],
      services: [],
      createdAt: at,
      updatedAt: at,
    }
    this.state.set(this.key(unit.id), unit)
    return unit
  }

  /** Called after the Router has submitted and validated the complete child service set. */
  activate(id: string, input: {
    eventRevision: number
    title: string
    importance: FactImportance
    services: UnitServiceSnapshot[]
  }, now = new Date()): ProactiveUnit | undefined {
    const unit = this.get(id)
    if (!unit) return undefined
    const at = now.toISOString()
    const next: ProactiveUnit = {
      ...unit,
      eventRevision: input.eventRevision,
      title: input.title,
      importance: input.importance,
      status: 'active',
      revision: unit.revision + 1,
      serviceKeys: input.services.map(service => service.serviceKey),
      services: input.services,
      updatedAt: at,
      lastReviewedAt: at,
    }
    this.state.set(this.key(id), next)
    return next
  }

  /** Pause the whole unit after an event change; the next watchUnits turn asks the Router to rebuild it. */
  markStale(id: string, event?: { title?: string; revision?: number }, now = new Date()): ProactiveUnit | undefined {
    const unit = this.get(id)
    if (!unit) return undefined
    const next: ProactiveUnit = {
      ...unit,
      status: 'stale',
      ...(event?.title === undefined ? {} : { title: event.title }),
      ...(event?.revision === undefined ? {} : { eventRevision: event.revision }),
      updatedAt: now.toISOString(),
    }
    this.state.set(this.key(id), next)
    return next
  }

  markStaleByEvent(eventId: string, eventRevision: number, title?: string, now = new Date()): ProactiveUnit[] {
    return this.list()
      .filter(unit => unit.eventId === eventId && unit.status !== 'cancelled')
      .map(unit => this.markStale(unit.id, { revision: eventRevision, ...(title === undefined ? {} : { title }) }, now))
      .filter((unit): unit is ProactiveUnit => unit !== undefined)
  }

  cancel(id: string, now = new Date()): ProactiveUnit | undefined {
    const unit = this.get(id)
    if (!unit) return undefined
    const next: ProactiveUnit = { ...unit, status: 'cancelled', updatedAt: now.toISOString() }
    this.state.set(this.key(id), next)
    return next
  }
}
