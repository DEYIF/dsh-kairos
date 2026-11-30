import type { EventInput, EventMemory, EventStore } from './events.ts'
import type { FactStore } from './facts.ts'
import type { UnitServiceInput, RebuildUnitInput } from './unit-service.ts'
import { rebuildUnit } from './unit-service.ts'
import type { ProactiveUnit, UnitServiceSnapshot, UnitStore } from './units.ts'

/**
 * The only Router-facing write path for new memory.
 *
 * An Event is the aggregate root. Every Event owns exactly one ProactiveUnit; the Unit may have zero services.
 * Every scheduled/actionable Fact is created by rebuilding that Unit, never by a standalone fact tool.
 */
export interface MemoryApplyInput {
  event: EventInput
  services?: readonly UnitServiceInput[]
  fallbackChannel?: RebuildUnitInput['fallbackChannel']
  importance?: RebuildUnitInput['importance']
  now?: Date
}

export interface MemoryApplyResult {
  event: EventMemory
  unit: ProactiveUnit
  facts: ReturnType<typeof rebuildUnit>['facts']
  cancelled: ReturnType<typeof rebuildUnit>['cancelled']
}

function snapshotFor(fact: {
  id: string
  kind: string
  serviceKey?: string
  status: string
  generation?: number
  interruptionPolicy?: string
  speech?: string
  channels?: unknown
  observationIds?: string[]
}): UnitServiceSnapshot {
  return {
    serviceKey: fact.serviceKey ?? '',
    kind: fact.kind,
    factId: fact.id,
    status: fact.status as UnitServiceSnapshot['status'],
    generation: fact.generation ?? 0,
    interruptionPolicy: fact.interruptionPolicy as UnitServiceSnapshot['interruptionPolicy'],
    ...(fact.speech === undefined ? {} : { speech: fact.speech }),
    ...(fact.channels === undefined ? {} : { channels: fact.channels as UnitServiceSnapshot['channels'] }),
    ...(fact.observationIds === undefined ? {} : { observationIds: fact.observationIds }),
  }
}

export class MemoryGateway {
  constructor(
    private readonly events: EventStore,
    private readonly units: UnitStore,
    private readonly facts: FactStore,
  ) {}

  /**
   * Upsert only the Event envelope. Existing services are left untouched and marked stale for review; a new Event gets
   * an empty active Unit, which is the "nothing to do yet" representation.
   */
  upsertEvent(input: EventInput, now = new Date()): { event: EventMemory; unit: ProactiveUnit; createdUnit: boolean } {
    const event = this.events.upsert(input, now)
    const existing = this.units.byEvent(event.id)
    if (existing !== undefined) {
      this.units.markStale(existing.id, { title: event.title, revision: event.revision }, now)
      return { event, unit: existing, createdUnit: false }
    }
    const unit = this.units.ensure(event, input.facts?.some(fact => fact.kind === 'need') ? 'high' : 'normal', now)
    const active = this.units.activate(unit.id, {
      eventRevision: event.revision,
      title: event.title,
      importance: unit.importance,
      services: [],
    }, now) ?? unit
    return { event, unit: active, createdUnit: true }
  }

  /** Upsert Event + atomically-shaped complete Unit service set. Empty services are allowed and leave an empty Unit. */
  apply(input: MemoryApplyInput): MemoryApplyResult {
    const now = input.now ?? new Date()
    const { event } = this.upsertEvent(input.event, now)
    const unit = this.units.byEvent(event.id)
    if (unit === undefined) throw new Error('event unit was not created')
    if (input.services === undefined || input.services.length === 0) {
      const active = this.units.activate(unit.id, {
        eventRevision: event.revision,
        title: event.title,
        importance: input.importance ?? unit.importance,
        services: [],
      }, now)
      return { event, unit: active ?? unit, facts: [], cancelled: [] }
    }
    const rebuilt = rebuildUnit(this.facts, this.units, {
      event,
      services: input.services,
      ...(input.fallbackChannel === undefined ? {} : { fallbackChannel: input.fallbackChannel }),
      ...(input.importance === undefined ? {} : { importance: input.importance }),
      now,
    })
    return { event, unit: rebuilt.unit, facts: rebuilt.facts, cancelled: rebuilt.cancelled }
  }

  /**
   * Attach a legacy Fact to an Event/Unit. This exists for migration and explicit "this old task belongs to that event"
   * repair; new facts should be created through `apply`.
   */
  linkFact(factId: string, eventId: string, serviceKey?: string, now = new Date()): { event: EventMemory; unit: ProactiveUnit } {
    const fact = this.facts.get(factId)
    if (fact === undefined) throw new Error(`没有找到事实 ${factId}`)
    const event = this.events.get(eventId)
    if (event === undefined) throw new Error(`没有找到事件 ${eventId}`)
    const unit = this.units.byEvent(event.id) ?? this.units.ensure(event, fact.importance ?? 'normal', now)
    const key = serviceKey ?? fact.serviceKey ?? `legacy-${fact.id.slice(0, 8)}`
    if (unit.services.some(service => service.serviceKey === key && service.factId !== fact.id)) {
      throw new Error(`serviceKey ${key} 已被其他事实占用`)
    }
    const generation = unit.revision + 1
    const updated = this.facts.update(fact.id, {
      eventId: event.id,
      unitId: unit.id,
      serviceKey: key,
      generation,
    })
    if (updated === undefined) throw new Error(`事实 ${factId} 更新失败`)
    const services = unit.services.filter(service => service.factId !== fact.id)
    services.push(snapshotFor(updated))
    const active = this.units.activate(unit.id, {
      eventRevision: event.revision,
      title: event.title,
      importance: unit.importance,
      services,
    }, now)
    if (active === undefined) throw new Error(`单元 ${unit.id} 激活失败`)
    return { event, unit: active }
  }
}

/**
 * Repair the pre-v24 shape in place: every Event gets a Unit, and every bare Fact gets a synthetic task Event + Unit.
 * This is deliberately idempotent and runs at startup after the legacy state has been copied. It does not delete user
 * history; it only fills the missing aggregate links.
 */
export function migrateMemoryInvariants(
  events: EventStore,
  units: UnitStore,
  facts: FactStore,
  now = new Date(),
): { unitsCreated: number; factsLinked: number } {
  let unitsCreated = 0
  let factsLinked = 0
  for (const event of events.list()) {
    if (units.byEvent(event.id) !== undefined) continue
    const unit = units.ensure(event, 'normal', now)
    units.activate(unit.id, {
      eventRevision: event.revision,
      title: event.title,
      importance: unit.importance,
      services: [],
    }, now)
    unitsCreated += 1
  }

  for (const fact of facts.list()) {
    const unitById = fact.unitId === undefined ? undefined : units.get(fact.unitId)
    const eventById = fact.eventId === undefined ? undefined : events.get(fact.eventId)
    if (unitById !== undefined && eventById !== undefined) continue

    let event = eventById
    if (event === undefined) {
      event = events.upsert({
        eventKey: `task:${fact.id}`,
        title: fact.subject,
        context: fact.text,
        ...(fact.dueAt === undefined ? {} : { time: fact.dueAt }),
        facts: [{ text: fact.text, kind: 'note', ...(fact.observationIds === undefined ? {} : { observationIds: fact.observationIds }) }],
      }, now)
    }
    let unit = units.byEvent(event.id)
    if (unit === undefined) {
      unit = units.ensure(event, fact.importance ?? 'normal', now)
      unitsCreated += 1
    }
    const serviceKey = fact.serviceKey ?? `legacy-${fact.id.slice(0, 8)}`
    const generation = unit.revision + 1
    const updated = facts.update(fact.id, {
      eventId: event.id,
      unitId: unit.id,
      serviceKey,
      generation,
    })
    if (updated === undefined) continue
    const services = unit.services.filter(service => service.factId !== fact.id)
    services.push(snapshotFor(updated))
    units.activate(unit.id, {
      eventRevision: event.revision,
      title: event.title,
      importance: unit.importance,
      services,
    }, now)
    factsLinked += 1
  }
  return { unitsCreated, factsLinked }
}
