import type { DeliveryAudience } from './audience.ts'
import type {
  Fact,
  FactChannel,
  FactDelivery,
  FactImportance,
  FactInterruptionPolicy,
  FactKind,
  FactStatus,
} from './facts.ts'
import type { FactStore } from './facts.ts'
import type { EventMemory } from './events.ts'
import type { ChannelTarget } from './delivery.ts'
import { resolveChannelPlan } from './delivery.ts'
import type { ProactiveUnit, UnitServiceSnapshot } from './units.ts'
import type { UnitStore } from './units.ts'
import { guardDelivery } from './safety.ts'

export const MAX_UNIT_SERVICES = 20

export interface UnitServiceInput {
  serviceKey: string
  kind?: FactKind
  subject: string
  text: string
  speech?: string
  delivery?: FactDelivery
  dueAt?: string
  /** Direct advanced channel selection; takes precedence over targets. */
  channels?: FactChannel[]
  /** Router-facing channel intent. */
  targets?: ChannelTarget[]
  importance?: FactImportance
  /** direct sends at dueAt; sense lets the Router inspect the environment before choosing a channel. */
  interruptionPolicy?: FactInterruptionPolicy
  audience?: DeliveryAudience
  observationIds?: string[]
}

export interface RebuildUnitInput {
  event: EventMemory
  services: readonly UnitServiceInput[]
  fallbackChannel?: FactChannel
  importance?: FactImportance
  now?: Date
}

export interface RebuildUnitResult {
  unit: ProactiveUnit
  facts: Fact[]
  cancelled: Fact[]
}

interface PreparedService {
  input: UnitServiceInput
  serviceKey: string
  kind: FactKind
  subject: string
  text: string
  speech?: string
  delivery: FactDelivery
  dueAt?: string
  dueTime?: number
  generation: number
  importance: FactImportance
  interruptionPolicy: FactInterruptionPolicy
  audience?: DeliveryAudience
  channelPlan: ReturnType<typeof resolveChannelPlan>
  observationIds?: string[]
}

function cleanKey(value: string): string {
  return value.trim()
}

function prepare(
  input: RebuildUnitInput,
  fallbackChannel: FactChannel | undefined,
  generation: number,
): PreparedService[] {
  if (input.services.length === 0) throw new Error('a proactive unit needs at least one service')
  if (input.services.length > MAX_UNIT_SERVICES) throw new Error(`a proactive unit has at most ${MAX_UNIT_SERVICES} services`)
  const seen = new Set<string>()
  return input.services.map((service, index) => {
    const serviceKey = cleanKey(service.serviceKey)
    if (serviceKey === '') throw new Error(`service ${index + 1} has an empty serviceKey`)
    if (seen.has(serviceKey)) throw new Error(`duplicate serviceKey: ${serviceKey}`)
    seen.add(serviceKey)
    if (service.subject.trim() === '') throw new Error(`service ${serviceKey} has an empty subject`)
    if (service.text.trim() === '') throw new Error(`service ${serviceKey} has empty text`)
    const dueTime = service.dueAt === undefined ? undefined : Date.parse(service.dueAt)
    if (dueTime !== undefined && Number.isNaN(dueTime)) throw new Error(`service ${serviceKey} has an invalid dueAt`)
    const guard = guardDelivery(service.delivery ?? 'ticket', `${service.subject}\n${service.text}`)
    const text = guard.blocked
      ? `${service.text}\n\n[安全策略] “${guard.reason}”操作不会自动执行，仅作为提醒。`
      : service.text
    const importance = service.importance ?? input.importance ?? 'normal'
    const channelPlan = resolveChannelPlan({
      fallback: fallbackChannel,
      importance,
      ...(service.channels === undefined ? {} : { explicitChannels: service.channels }),
      ...(service.targets === undefined ? {} : { targets: service.targets }),
      // A deliverable may be voiced only when the Router explicitly asks for ESP32; a pure reminder follows importance.
      allowVoice: guard.delivery === 'notify',
    })
    return {
      input: service,
      serviceKey,
      kind: service.kind ?? 'note',
      subject: service.subject.trim(),
      text,
      ...(service.speech === undefined || service.speech.trim() === '' ? {} : { speech: service.speech.trim() }),
      delivery: guard.delivery,
      ...(dueTime === undefined ? {} : { dueAt: new Date(dueTime).toISOString(), dueTime }),
      generation,
      importance,
      interruptionPolicy: service.interruptionPolicy ?? 'direct',
      ...(service.audience === undefined ? {} : { audience: service.audience }),
      channelPlan,
      ...(service.observationIds === undefined ? {} : { observationIds: [...new Set(service.observationIds)] }),
    }
  })
}

function statusFor(prepared: PreparedService, existing: Fact | undefined, now: Date): FactStatus {
  const sameDue = (existing?.dueAt ?? undefined) === prepared.dueAt
  const sameContent = existing !== undefined
    && existing.subject === prepared.subject
    && existing.text === prepared.text
    && existing.speech === prepared.speech
    && existing.delivery === prepared.delivery
    && existing.interruptionPolicy === prepared.interruptionPolicy
    && existing.audience === prepared.audience
    && JSON.stringify(existing.observationIds ?? []) === JSON.stringify(prepared.observationIds ?? [])
  // A completed service is historical only while its definition is unchanged. A real content/time change means the
  // event was revised, so the unit must form that action again instead of silently keeping the old deliverable.
  if (existing?.status === 'done' && sameDue && sameContent) return 'done'
  if (prepared.dueTime === undefined) return 'stored'
  return prepared.dueTime <= now.getTime() ? 'due' : 'waiting'
}

/**
 * Rebuilds one whole unit from the Router's complete service list. The operation is intentionally all-or-nothing at the
 * validation layer: every service and channel is checked before the first Fact is written, so a malformed rebuild leaves
 * the old unit paused and retryable instead of producing a half-updated schedule.
 */
export function rebuildUnit(
  store: FactStore,
  units: UnitStore,
  input: RebuildUnitInput,
): RebuildUnitResult {
  const now = input.now ?? new Date()
  const existingUnit = units.byEvent(input.event.id)
  const existingFacts = existingUnit === undefined
    ? []
    : store.list().filter(fact => fact.unitId === existingUnit.id)
  const byKey = new Map<string, Fact>()
  for (const fact of existingFacts) {
    if (fact.serviceKey !== undefined && !byKey.has(fact.serviceKey)) byKey.set(fact.serviceKey, fact)
  }
  const fallbackChannel = input.fallbackChannel
    ?? existingFacts.find(fact => fact.channel !== undefined)?.channel
  const generation = (existingUnit?.revision ?? 0) + 1
  const prepared = prepare(input, fallbackChannel, generation)

  // Everything that can reject the request has run; only now create/update persistent state.
  const unit = units.ensure(input.event, input.importance ?? 'normal', now)
  const written: Fact[] = []
  const cancelled: Fact[] = []
  try {
    for (const service of prepared) {
      const existing = byKey.get(service.serviceKey)
      const generation = existing?.generation ?? service.generation
      const channels = service.channelPlan.channels
      const channel = channels[0]
      const factsPatch = {
        subject: service.subject,
        text: service.text,
        ...(service.speech === undefined ? {} : { speech: service.speech }),
        delivery: service.delivery,
        dueAt: service.dueAt ?? null,
        eventId: input.event.id,
        unitId: unit.id,
        serviceKey: service.serviceKey,
        generation,
        importance: service.importance,
        interruptionPolicy: service.interruptionPolicy,
        ...(service.audience === undefined ? {} : { audience: service.audience }),
        ...(service.observationIds === undefined ? {} : { observationIds: service.observationIds }),
        channels,
        ...(channel === undefined ? {} : { channel }),
        channelSource: service.channelPlan.source,
        channelReason: service.channelPlan.reason,
      }
      if (existing === undefined) {
        written.push(store.record({
          kind: service.kind,
          subject: service.subject,
          text: service.text,
          ...(service.speech === undefined ? {} : { speech: service.speech }),
          delivery: service.delivery,
          ...(service.dueAt === undefined ? {} : { dueAt: service.dueAt }),
          eventId: input.event.id,
          unitId: unit.id,
          serviceKey: service.serviceKey,
          generation,
          importance: service.importance,
          interruptionPolicy: service.interruptionPolicy,
          ...(service.audience === undefined ? {} : { audience: service.audience }),
          ...(service.observationIds === undefined ? {} : { observationIds: service.observationIds }),
          channels,
          ...(channel === undefined ? {} : { channel }),
          channelSource: service.channelPlan.source,
          channelReason: service.channelPlan.reason,
        }, now))
      } else {
        const status = statusFor(service, existing, now)
        written.push(store.update(existing.id, { ...factsPatch, status }) ?? existing)
      }
    }

    const submitted = new Set(prepared.map(service => service.serviceKey))
    for (const fact of existingFacts) {
      if (fact.serviceKey === undefined || submitted.has(fact.serviceKey)) continue
      if (fact.status === 'done' || fact.status === 'cancelled') continue
      const next = store.cancel(fact.id)
      if (next !== undefined) cancelled.push(next)
    }

    const services: UnitServiceSnapshot[] = written.map(fact => ({
      serviceKey: fact.serviceKey ?? '',
      kind: fact.kind,
      factId: fact.id,
      status: fact.status,
      generation: fact.generation ?? 0,
      interruptionPolicy: fact.interruptionPolicy ?? 'direct',
      ...(fact.audience === undefined ? {} : { audience: fact.audience }),
      ...(fact.speech === undefined ? {} : { speech: fact.speech }),
      ...(fact.channels === undefined || fact.channels.length === 0 ? {} : { channels: fact.channels }),
      ...(fact.observationIds === undefined ? {} : { observationIds: fact.observationIds }),
    }))
    const active = units.activate(unit.id, {
      eventRevision: input.event.revision,
      title: input.event.title,
      importance: input.importance ?? 'normal',
      services,
    }, now)
    return { unit: active ?? unit, facts: written, cancelled }
  } catch (error) {
    units.markStale(unit.id, { title: input.event.title, revision: input.event.revision })
    throw error
  }
}

/** Cancel every not-yet-finished child action and the unit itself; completed deliverables remain as history. */
export function cancelUnit(
  store: FactStore,
  units: UnitStore,
  unitId: string,
  now = new Date(),
): { unit: ProactiveUnit; cancelled: Fact[] } | undefined {
  const unit = units.get(unitId)
  if (unit === undefined) return undefined
  const cancelled: Fact[] = []
  for (const fact of store.list()) {
    if (fact.unitId !== unitId) continue
    if (fact.status === 'done' || fact.status === 'cancelled') continue
    const next = store.cancel(fact.id)
    if (next !== undefined) cancelled.push(next)
  }
  const nextUnit = units.cancel(unitId, now)
  return nextUnit === undefined ? undefined : { unit: nextUnit, cancelled }
}
