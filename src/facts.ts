import { randomUUID } from 'node:crypto'
import type { DeliveryAudience } from './audience.ts'

export type FactKind = 'need' | 'schedule' | 'preference' | 'note'
/** `stored` is long-lived knowledge with no due time; the other states are reminders and their lifecycle. */
export type FactStatus = 'stored' | 'waiting' | 'due' | 'done' | 'cancelled'
/** `ticket` goes through Policy and may become work; `notify` is a reminder sent straight to the fact Channel. */
export type FactDelivery = 'ticket' | 'notify'
/** Router judgment used by the delivery policy; it is intentionally not tied to any one Channel. */
export type FactImportance = 'low' | 'normal' | 'high' | 'critical'
/** `sense` chooses a reminder channel; `plan` decides whether to remind, create work, or skip. */
export type FactInterruptionPolicy = 'direct' | 'sense' | 'plan'

/** The conversation a fact came from, so a reminder or result can go back where it was spoken. */
export interface FactChannel {
  source: string
  thread: string
  address: Record<string, string>
}

export interface Fact {
  id: string
  kind: FactKind
  subject: string
  text: string
  /** One short sentence for a voice channel; the full text stays available to text channels. */
  speech?: string
  status: FactStatus
  /** Missing on facts recorded before v8; treat those as `ticket`. */
  delivery?: FactDelivery
  /** Primary destination, kept for the Ticket-result path and older data. */
  channel?: FactChannel
  /** All destinations for a pure reminder/notice. `channel` is the primary entry when both exist. */
  channels?: FactChannel[]
  /** Router-selected delivery boundary. Missing means legacy origin-thread behavior. */
  audience?: DeliveryAudience
  /** Structured observations that support this fact; they remain evidence, not facts themselves. */
  observationIds?: string[]
  /** Local files that should be delivered with a notify reminder. */
  attachments?: string[]
  /** Stable report identity when this fact refers to a report version. */
  reportId?: string
  /** The event this action fact belongs to; lets an event update/resolution reach its reminders and tasks. */
  eventId?: string
  /** The proactive unit this action belongs to. Facts without a unit keep the pre-unit behavior. */
  unitId?: string
  /** Stable key inside one unit, e.g. reminder/outline. */
  serviceKey?: string
  /** Unit generation that produced this action. */
  generation?: number
  importance?: FactImportance
  channelSource?: 'explicit' | 'policy'
  channelReason?: string
  /** `sense` asks the Router for a delivery decision before the reminder is sent. */
  interruptionPolicy?: FactInterruptionPolicy
  dueAt?: string
  createdAt: string
  updatedAt: string
  lastEmittedAt?: string
  lastAttemptAt?: string
  attempts: number
  emissions: number
  evidence?: string
}

export interface FactInput {
  kind?: FactKind
  subject: string
  text: string
  speech?: string
  delivery?: FactDelivery
  channel?: FactChannel
  channels?: FactChannel[]
  audience?: DeliveryAudience
  observationIds?: string[]
  attachments?: string[]
  reportId?: string
  eventId?: string
  unitId?: string
  serviceKey?: string
  generation?: number
  importance?: FactImportance
  channelSource?: 'explicit' | 'policy'
  channelReason?: string
  interruptionPolicy?: FactInterruptionPolicy
  dueAt?: string
  evidence?: string
}

function channelKey(channel: FactChannel): string {
  return `${channel.source}\u0000${channel.thread}\u0000${JSON.stringify(channel.address)}`
}

export function uniqueChannels(channels: readonly FactChannel[]): FactChannel[] {
  const seen = new Set<string>()
  return channels.filter(channel => {
    const key = channelKey(channel)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** All destinations in delivery order; legacy facts only have `channel`. */
export function factChannels(fact: Pick<Fact, 'channel' | 'channels'>): FactChannel[] {
  return fact.channels !== undefined && fact.channels.length > 0
    ? uniqueChannels(fact.channels)
    : fact.channel === undefined ? [] : [fact.channel]
}

/** Compatibility helper for callers that only need one destination (Ticket results, Threads). */
export function primaryChannel(fact: Pick<Fact, 'channel' | 'channels'>): FactChannel | undefined {
  return fact.channel ?? factChannels(fact)[0]
}

export function factDelivery(fact: Fact): FactDelivery { return fact.delivery ?? 'ticket' }

interface FactState {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V | undefined): void
  keys(prefix: string): string[]
}

const PREFIX = 'kairos-memory:fact:'
const RETRY_AFTER_MS = 5 * 60_000

/** Facts are a projection of the Router's session log; deleting the state directory only loses the projection. */
export class FactStore {
  constructor(private readonly state: FactState) {}

  private key(id: string): string { return `${PREFIX}${id}` }

  get(id: string): Fact | undefined { return this.state.get<Fact>(this.key(id)) }

  list(): Fact[] {
    return this.state.keys(PREFIX)
      .map(key => this.state.get<Fact>(key))
      .filter((fact): fact is Fact => fact !== undefined)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  record(input: FactInput, now = new Date()): Fact {
    const due = input.dueAt === undefined ? undefined : Date.parse(input.dueAt)
    if (due !== undefined && Number.isNaN(due)) throw new Error('dueAt must be an ISO-8601 time')
    const channels = uniqueChannels([
      ...(input.channel === undefined ? [] : [input.channel]),
      ...(input.channels ?? []),
    ])
    const channel = input.channel ?? channels[0]
    const at = now.toISOString()
    const fact: Fact = {
      id: randomUUID(),
      kind: input.kind ?? 'note',
      subject: input.subject,
      text: input.text,
      ...(input.speech === undefined ? {} : { speech: input.speech }),
      delivery: input.delivery ?? 'ticket',
      ...(channel === undefined ? {} : { channel }),
      ...(channels.length === 0 ? {} : { channels }),
      ...(input.audience === undefined ? {} : { audience: input.audience }),
      ...(input.observationIds === undefined ? {} : { observationIds: [...new Set(input.observationIds)] }),
      ...(input.attachments === undefined ? {} : { attachments: [...new Set(input.attachments)] }),
      ...(input.reportId === undefined ? {} : { reportId: input.reportId }),
      ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
      ...(input.unitId === undefined ? {} : { unitId: input.unitId }),
      ...(input.serviceKey === undefined ? {} : { serviceKey: input.serviceKey }),
      ...(input.generation === undefined ? {} : { generation: input.generation }),
      ...(input.importance === undefined ? {} : { importance: input.importance }),
      ...(input.channelSource === undefined ? {} : { channelSource: input.channelSource }),
      ...(input.channelReason === undefined ? {} : { channelReason: input.channelReason }),
      interruptionPolicy: input.interruptionPolicy ?? 'direct',
      status: due === undefined ? 'stored' : due <= now.getTime() ? 'due' : 'waiting',
      ...(due === undefined ? {} : { dueAt: new Date(due).toISOString() }),
      createdAt: at,
      updatedAt: at,
      attempts: 0,
      emissions: 0,
      ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
    }
    this.state.set(this.key(fact.id), fact)
    return fact
  }

  update(id: string, patch: {
    kind?: FactKind
    subject?: string
    text?: string
    speech?: string
    /** `null` clears the due time (used when a unit rebuild removes a scheduled service). */
    dueAt?: string | null
    status?: FactStatus
    delivery?: FactDelivery
    eventId?: string
    evidence?: string
    observationIds?: string[]
    attachments?: string[]
    reportId?: string
    channel?: FactChannel
    channels?: FactChannel[]
    audience?: DeliveryAudience
    unitId?: string
    serviceKey?: string
    generation?: number
    importance?: FactImportance
    channelSource?: 'explicit' | 'policy'
    channelReason?: string
    interruptionPolicy?: FactInterruptionPolicy
  }): Fact | undefined {
    const fact = this.get(id)
    if (!fact) return undefined
    const clearingDue = patch.dueAt === null
    const due = patch.dueAt === undefined || patch.dueAt === null ? undefined : Date.parse(patch.dueAt)
    if (due !== undefined && Number.isNaN(due)) throw new Error('dueAt must be an ISO-8601 time')
    const replacingChannels = patch.channel !== undefined || patch.channels !== undefined
    const channels = replacingChannels
      ? uniqueChannels([
        ...(patch.channel === undefined ? [] : [patch.channel]),
        ...(patch.channels ?? []),
      ])
      : undefined
    const primary = replacingChannels ? patch.channel ?? channels?.[0] : undefined
    const next: Fact = {
      ...fact,
      ...(patch.kind === undefined ? {} : { kind: patch.kind }),
      ...(patch.subject === undefined ? {} : { subject: patch.subject }),
      ...(patch.text === undefined ? {} : { text: patch.text }),
      ...(patch.speech === undefined ? {} : { speech: patch.speech }),
      ...(clearingDue ? { dueAt: undefined } : due === undefined ? {} : { dueAt: new Date(due).toISOString() }),
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(clearingDue && patch.status === undefined
        ? { status: 'stored' }
        : due !== undefined && patch.status === undefined
          ? { status: due <= Date.now() ? 'due' : 'waiting' }
          : {}),
      ...(patch.delivery === undefined ? {} : { delivery: patch.delivery }),
      ...(patch.eventId === undefined ? {} : { eventId: patch.eventId }),
      ...(patch.evidence === undefined ? {} : { evidence: patch.evidence }),
      ...(patch.observationIds === undefined ? {} : { observationIds: [...new Set(patch.observationIds)] }),
      ...(patch.attachments === undefined ? {} : { attachments: [...new Set(patch.attachments)] }),
      ...(patch.reportId === undefined ? {} : { reportId: patch.reportId }),
      ...(replacingChannels
        ? {
          ...(primary === undefined ? { channel: undefined } : { channel: primary }),
          ...(channels === undefined || channels.length === 0 ? { channels: undefined } : { channels }),
        }
        : {}),
      ...(patch.audience === undefined ? {} : { audience: patch.audience }),
      ...(patch.unitId === undefined ? {} : { unitId: patch.unitId }),
      ...(patch.serviceKey === undefined ? {} : { serviceKey: patch.serviceKey }),
      ...(patch.generation === undefined ? {} : { generation: patch.generation }),
      ...(patch.importance === undefined ? {} : { importance: patch.importance }),
      ...(patch.channelSource === undefined ? {} : { channelSource: patch.channelSource }),
      ...(patch.channelReason === undefined ? {} : { channelReason: patch.channelReason }),
      ...(patch.interruptionPolicy === undefined ? {} : { interruptionPolicy: patch.interruptionPolicy }),
      updatedAt: new Date().toISOString(),
    }
    this.state.set(this.key(id), next)
    return next
  }

  cancel(id: string): Fact | undefined {
    const fact = this.get(id)
    if (!fact) return undefined
    const next: Fact = { ...fact, status: 'cancelled', updatedAt: new Date().toISOString() }
    this.state.set(this.key(id), next)
    return next
  }

  /** Facts that should become candidates now, skipping a recent filtered attempt so a blocked admission does not retry every poll. */
  due(now = Date.now()): Fact[] {
    return this.list().filter(fact => {
      if (fact.dueAt === undefined) return false
      if (fact.status !== 'due' && !(fact.status === 'waiting' && Date.parse(fact.dueAt) <= now)) return false
      return fact.lastAttemptAt === undefined || now - Date.parse(fact.lastAttemptAt) >= RETRY_AFTER_MS
    })
  }

  markEmitted(id: string, now = new Date()): Fact | undefined {
    const fact = this.get(id)
    if (!fact) return undefined
    const next: Fact = {
      ...fact,
      status: 'done',
      lastEmittedAt: now.toISOString(),
      updatedAt: now.toISOString(),
      emissions: fact.emissions + 1,
    }
    this.state.set(this.key(id), next)
    return next
  }

  attempt(id: string, now = new Date()): Fact | undefined {
    const fact = this.get(id)
    if (!fact) return undefined
    const next: Fact = {
      ...fact,
      lastAttemptAt: now.toISOString(),
      updatedAt: now.toISOString(),
      attempts: fact.attempts + 1,
    }
    this.state.set(this.key(id), next)
    return next
  }
}
