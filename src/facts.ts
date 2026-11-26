import { randomUUID } from 'node:crypto'

export type FactKind = 'need' | 'schedule' | 'preference' | 'note'
/** `stored` is long-lived knowledge with no due time; the other states are reminders and their lifecycle. */
export type FactStatus = 'stored' | 'waiting' | 'due' | 'done' | 'cancelled'
/** `ticket` goes through Policy and may become work; `notify` is a reminder sent straight to the fact Channel. */
export type FactDelivery = 'ticket' | 'notify'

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
  status: FactStatus
  /** Missing on facts recorded before v8; treat those as `ticket`. */
  delivery?: FactDelivery
  /** Missing on facts without a chat origin; those use the local file Outbox. */
  channel?: FactChannel
  /** The event this action fact belongs to; lets an event update/resolution reach its reminders and tasks. */
  eventId?: string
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
  delivery?: FactDelivery
  channel?: FactChannel
  eventId?: string
  dueAt?: string
  evidence?: string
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
    const at = now.toISOString()
    const fact: Fact = {
      id: randomUUID(),
      kind: input.kind ?? 'note',
      subject: input.subject,
      text: input.text,
      delivery: input.delivery ?? 'ticket',
      ...(input.channel === undefined ? {} : { channel: input.channel }),
      ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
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
    subject?: string
    text?: string
    dueAt?: string
    status?: FactStatus
    delivery?: FactDelivery
    eventId?: string
    evidence?: string
  }): Fact | undefined {
    const fact = this.get(id)
    if (!fact) return undefined
    const due = patch.dueAt === undefined ? undefined : Date.parse(patch.dueAt)
    if (due !== undefined && Number.isNaN(due)) throw new Error('dueAt must be an ISO-8601 time')
    const next: Fact = {
      ...fact,
      ...(patch.subject === undefined ? {} : { subject: patch.subject }),
      ...(patch.text === undefined ? {} : { text: patch.text }),
      ...(due === undefined ? {} : { dueAt: new Date(due).toISOString() }),
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(due !== undefined && patch.status === undefined
        ? { status: due <= Date.now() ? 'due' : 'waiting' }
        : {}),
      ...(patch.delivery === undefined ? {} : { delivery: patch.delivery }),
      ...(patch.eventId === undefined ? {} : { eventId: patch.eventId }),
      ...(patch.evidence === undefined ? {} : { evidence: patch.evidence }),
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
