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
import { feishuChannel } from './inbox-source.ts'
import type { ChannelTarget } from './delivery.ts'
import { resolveChannelPlan } from './delivery.ts'
import type { ProactiveUnit, UnitServiceSnapshot } from './units.ts'
import type { UnitStore } from './units.ts'
import { guardDelivery } from './safety.ts'
import { resolveTime, timeInput } from './time.ts'
import type { ResolvedTime, TimeContext, TimeIntent } from './time.ts'

export const MAX_UNIT_SERVICES = 20

export interface UnitServiceInput {
  serviceKey: string
  kind?: FactKind
  subject: string
  text: string
  speech?: string
  speechMode?: Fact['speechMode']
  timing?: Fact['timing']
  delivery?: FactDelivery
  dueAt?: string
  dueIntent?: TimeIntent
  dueDetails?: ResolvedTime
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
  retainFactIds?: ReadonlySet<string>
  fallbackChannel?: FactChannel
  importance?: FactImportance
  now?: Date
  timeContext?: TimeContext
  withdrawReminder?: (fact: Fact) => void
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
  dueDetails?: ResolvedTime
  generation: number
  importance: FactImportance
  interruptionPolicy: FactInterruptionPolicy
  audience?: DeliveryAudience
  channelPlan: ReturnType<typeof resolveChannelPlan>
  observationIds?: string[]
}

export function resolveServiceTime(service: UnitServiceInput, context: TimeContext, eventAt?: string): UnitServiceInput {
  const requested = timeInput(service.dueAt, service.dueIntent)
  if (requested === undefined || service.dueDetails !== undefined) return service
  const dueDetails = resolveTime(requested, context, eventAt)
  return { ...service, dueAt: dueDetails.at, dueIntent: undefined, dueDetails }
}

function cleanKey(value: string): string {
  return value.trim()
}

function prepare(
  input: RebuildUnitInput,
  fallbackChannel: FactChannel | undefined,
  generation: number,
): PreparedService[] {
  if (input.services.length > MAX_UNIT_SERVICES) throw new Error(`a proactive unit has at most ${MAX_UNIT_SERVICES} services`)
  const seen = new Set<string>()
  const origin = input.event.source === undefined ? undefined : feishuChannel(input.event.source.chatId)
  return input.services.map((raw, index) => {
    const context = { ...input.timeContext, timeZone: input.event.timeDetails?.timeZone ?? input.timeContext?.timeZone }
    const service = resolveServiceTime(raw, context, input.event.time)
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
    const channels = origin === undefined ? service.channels : service.channels?.map(channel =>
      channel.source === origin.source ? origin : channel)
    const channelPlan = resolveChannelPlan({
      fallback: origin ?? fallbackChannel,
      importance,
      ...(channels === undefined ? {} : { explicitChannels: channels }),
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
      ...(service.speech === undefined || service.speech.trim() === '' ? {} : {
        speech: service.speechMode === 'verbatim' ? service.speech : service.speech.trim(),
      }),
      delivery: guard.delivery,
      ...(dueTime === undefined ? {} : { dueAt: new Date(dueTime).toISOString(), dueTime }),
      dueDetails: service.dueDetails,
      generation,
      importance,
      interruptionPolicy: service.interruptionPolicy ?? 'direct',
      ...(service.audience === undefined ? {} : { audience: service.audience }),
      channelPlan,
      ...(service.observationIds === undefined ? {} : { observationIds: [...new Set(service.observationIds)] }),
    }
  })
}

function sameDelivery(prepared: PreparedService, existing: Fact, eventTime: string | undefined): boolean {
  const channels = existing.channels ?? (existing.channel === undefined ? [] : [existing.channel])
  return existing.dueAt === prepared.dueAt
    && existing.subject === prepared.subject
    && existing.text === prepared.text
    && existing.speech === prepared.speech
    && existing.delivery === prepared.delivery
    && existing.interruptionPolicy === prepared.interruptionPolicy
    && existing.audience === prepared.audience
    && (existing.timing ?? 'flexible') === (prepared.input.timing ?? 'flexible')
    && (existing.speechMode ?? 'auto') === (prepared.input.speechMode ?? 'auto')
    && (prepared.delivery !== 'notify' || existing.eventTime === eventTime || (
      existing.eventTime === undefined && existing.dueDetails === undefined && existing.dueAt === prepared.dueAt))
    && JSON.stringify(channels) === JSON.stringify(prepared.channelPlan.channels)
}

function statusFor(prepared: PreparedService, now: Date): FactStatus {
  if (prepared.dueTime === undefined) return 'stored'
  return prepared.dueTime <= now.getTime() ? 'due' : 'waiting'
}

function deliveryDefinition(service: PreparedService, eventTime?: string): string {
  return JSON.stringify([
    service.delivery, service.subject, service.text, service.speech, service.audience, service.dueAt,
    service.interruptionPolicy, service.input.timing ?? 'flexible', service.input.speechMode ?? 'auto',
    service.delivery === 'notify' ? eventTime : undefined, service.channelPlan.channels,
  ])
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
  const written: Fact[] = existingFacts.filter(fact => input.retainFactIds?.has(fact.id))
  const cancelled: Fact[] = []
  try {
    for (const service of prepared) {
      const existing = byKey.get(service.serviceKey)
      const generation = existing?.generation ?? service.generation
      const channels = service.channelPlan.channels
      const channel = channels[0]
      const eventTime = service.dueAt === undefined ? undefined : input.event.time
      const timing = service.input.timing ?? 'flexible'
      const speechMode = service.input.speechMode ?? 'auto'
      const definition = deliveryDefinition(service, eventTime)
      const factsPatch = {
        subject: service.subject,
        text: service.text,
        speech: service.speech ?? null,
        delivery: service.delivery,
        dueAt: service.dueAt ?? null,
        dueDetails: service.dueDetails ?? null,
        eventTime: eventTime ?? null,
        timing,
        speechMode,
        deliveryDefinition: definition,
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
          ...(input.event.source === undefined ? {} : { source: input.event.source }),
          kind: service.kind,
          subject: service.subject,
          text: service.text,
          ...(service.speech === undefined ? {} : { speech: service.speech }),
          delivery: service.delivery,
          ...(service.dueAt === undefined ? {} : { dueAt: service.dueAt }),
          dueDetails: service.dueDetails,
          eventTime,
          timing,
          speechMode,
          deliveryDefinition: definition,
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
        const previous = existingUnit?.services.find(snapshot => snapshot.factId === existing.id)
        const priorDefinition = previous === undefined ? existing : {
          ...existing,
          interruptionPolicy: previous.interruptionPolicy,
          channels: previous.channels ?? [],
          audience: previous.audience,
        }
        const changed = existing.status === 'cancelled' || (existing.deliveryDefinition === undefined
          ? !sameDelivery(service, priorDefinition, eventTime)
          : existing.deliveryDefinition !== definition)
        if (changed) input.withdrawReminder?.(existing)
        const status = !changed && existing.status === 'done' ? 'done' : statusFor(service, now)
        const version = changed ? {
          deliveryVersion: (existing.deliveryVersion ?? 0) + 1,
          availableAt: null,
          deferredFrom: null,
          // Keep the previously selected audience unless the new service explicitly supplies one.
          audience: service.audience ?? existing.audience,
          observationIds: service.observationIds ?? null,
          ...(existing.delivery === 'notify' ? { attachments: null, reportId: null } : {}),
        } : {}
        const decision = changed ? {} : {
          interruptionPolicy: existing.interruptionPolicy,
          channel: existing.channel,
          channels: existing.channels ?? [],
          audience: existing.audience,
        }
        written.push(store.update(existing.id, { ...factsPatch, ...decision, ...version, status }, now) ?? existing)
      }
    }

    const submitted = new Set(prepared.map(service => service.serviceKey))
    for (const fact of existingFacts) {
      if (input.retainFactIds?.has(fact.id)) continue
      if (fact.serviceKey === undefined || submitted.has(fact.serviceKey)) continue
      if (fact.status === 'cancelled') continue
      input.withdrawReminder?.(fact)
      if (fact.status === 'done') continue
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
  withdrawReminder?: (fact: Fact) => void,
): { unit: ProactiveUnit; cancelled: Fact[] } | undefined {
  const unit = units.get(unitId)
  if (unit === undefined) return undefined
  const cancelled: Fact[] = []
  for (const fact of store.list()) {
    if (fact.unitId !== unitId) continue
    if (fact.status === 'cancelled') continue
    withdrawReminder?.(fact)
    if (fact.status === 'done') continue
    const next = store.cancel(fact.id)
    if (next !== undefined) cancelled.push(next)
  }
  const nextUnit = units.cancel(unitId, now)
  return nextUnit === undefined ? undefined : { unit: nextUnit, cancelled }
}
