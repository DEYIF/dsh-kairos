import { randomUUID } from 'node:crypto'
import { absoluteTime, DEFAULT_TIME_ZONE, localDate } from './time.ts'
import type { ResolvedTime } from './time.ts'
import type { FeishuMessageSource } from './inbox-source.ts'

export type EventStatus = 'active' | 'resolved' | 'expired'
export type EventFactKind = 'schedule' | 'topic' | 'need' | 'preference' | 'note'
export type EventFactStatus = 'active' | 'resolved'
export type EventLinkRelation = 'updates' | 'resolves' | 'followup' | 'mentions'

export interface EventFact {
  id: string
  text: string
  kind: EventFactKind
  status: EventFactStatus
  /** Structured observations that support this event fact. */
  observationIds?: string[]
}

/** A prospective cue answers "when should this event be recalled again?" */
export interface EventCue {
  type: 'time' | 'event'
  /** ISO time for a time cue. */
  at?: string
  /** Natural-language situation for an event cue. */
  when?: string
  reason?: string
}

/** Directed, forward-in-time link. Only create one when the newer event has explicit evidence. */
export interface EventLink {
  toEventId: string
  relation: EventLinkRelation
  evidence?: string
  at: string
}

export interface EventMemory {
  id: string
  eventKey: string
  source?: FeishuMessageSource
  legacyOwnership?: LegacyEventOwnership
  title: string
  time?: string
  timeDetails?: ResolvedTime
  participants: string[]
  context: string
  facts: EventFact[]
  cues: EventCue[]
  links: EventLink[]
  status: EventStatus
  /** Monotonic version of the event memory; every semantic update increments it and reopens its proactive unit. */
  revision: number
  createdAt: string
  updatedAt: string
}

export interface LegacyEventOwnership {
  status: 'confirmed' | 'missing' | 'conflicting'
  references: { messageId: string; chatId?: string; factId?: string }[]
  conflictingEventId?: string
}

export interface EventInput {
  eventKey: string
  source?: FeishuMessageSource
  title: string
  time?: string
  timeDetails?: ResolvedTime
  participants?: string[]
  context?: string
  facts?: { text: string; kind?: EventFactKind; status?: EventFactStatus; observationIds?: string[] }[]
  cues?: EventCue[]
  links?: { toEventId: string; relation: EventLinkRelation; evidence?: string }[]
  status?: EventStatus
}

interface StateLike {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V | undefined): void
  keys(prefix: string): string[]
}

const PREFIX = 'kairos-memory:event:'

function clean(text: string): string { return text.trim() }

function dedupeFacts(facts: EventFact[]): EventFact[] {
  const seen = new Set<string>()
  return facts.filter(fact => {
    const key = `${fact.kind}\u0000${clean(fact.text)}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function dedupeCues(cues: EventCue[]): EventCue[] {
  const seen = new Set<string>()
  return cues.filter(cue => {
    const key = `${cue.type}\u0000${cue.at ?? ''}\u0000${cue.when ?? ''}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function dedupeLinks(links: EventLink[]): EventLink[] {
  const seen = new Set<string>()
  return links.filter(link => {
    const key = `${link.toEventId}\u0000${link.relation}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Event-centric memory. The event is the node; facts and prospective cues live on it. Links are directed forward in
 * time and are created only from evidence, so updating an event can update the action facts that point at it.
 */
export class EventStore {
  constructor(private readonly state: StateLike) {}

  private key(id: string): string { return `${PREFIX}${id}` }

  /** Events written before v19 have no revision; normalize them on read without rewriting the store. */
  private normalize(event: EventMemory): EventMemory {
    return typeof event.revision === 'number' && Number.isFinite(event.revision)
      ? event
      : { ...event, revision: 1 }
  }

  get(id: string): EventMemory | undefined {
    const event = this.state.get<EventMemory>(this.key(id))
    return event === undefined ? undefined : this.normalize(event)
  }

  list(): EventMemory[] {
    const keys = typeof this.state.keys === 'function' ? this.state.keys(PREFIX) : []
    return keys
      .map(key => this.state.get<EventMemory>(key))
      .filter((event): event is EventMemory => event !== undefined)
      .map(event => this.normalize(event))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  findByKey(eventKey: string, chatId?: string): EventMemory | undefined {
    return this.list().find(event => event.eventKey === eventKey && event.source?.chatId === chatId)
  }

  recordLegacyOwnership(id: string, ownership: LegacyEventOwnership, source?: FeishuMessageSource): void {
    const event = this.state.get<EventMemory>(this.key(id))
    if (event === undefined || event.source !== undefined) return
    if (source === undefined && JSON.stringify(event.legacyOwnership) === JSON.stringify(ownership)) return
    this.state.set(this.key(id), { ...event, legacyOwnership: ownership, ...(source === undefined ? {} : { source }) })
  }

  remove(id: string): void {
    for (const event of this.list()) {
      if (event.id === id) continue
      const links = event.links.filter(link => link.toEventId !== id)
      // Removing a link leaves the other event's content and service revision intact.
      if (links.length !== event.links.length) this.state.set(this.key(event.id), { ...event, links })
    }
    this.state.set(this.key(id), undefined)
  }

  upsert(input: EventInput, now = new Date()): EventMemory {
    const existing = this.findByKey(input.eventKey, input.source?.chatId)
    const at = now.toISOString()
    let time = existing?.time
    if (input.time !== undefined) {
      time = absoluteTime(input.time)
    }

    const nextFacts = (input.facts ?? []).map(fact => ({
      id: randomUUID(),
      text: clean(fact.text),
      kind: fact.kind ?? 'note',
      status: fact.status ?? 'active',
      ...(fact.observationIds === undefined ? {} : { observationIds: [...new Set(fact.observationIds)] }),
    }))
    const facts = dedupeFacts([...(existing?.facts ?? []), ...nextFacts])
    const cues = dedupeCues([...(existing?.cues ?? []), ...(input.cues ?? [])])
    const links = dedupeLinks([
      ...(existing?.links ?? []),
      ...(input.links ?? []).map(link => ({ ...link, at })),
    ])

    const event: EventMemory = {
      id: existing?.id ?? randomUUID(),
      eventKey: input.eventKey,
      ...(input.source === undefined ? {} : { source: input.source }),
      ...(existing?.legacyOwnership === undefined ? {} : { legacyOwnership: existing.legacyOwnership }),
      title: input.title,
      ...(time === undefined ? {} : { time }),
      timeDetails: input.time === undefined ? existing?.timeDetails : input.timeDetails,
      participants: input.participants ?? existing?.participants ?? [],
      context: input.context ?? existing?.context ?? '',
      facts,
      cues,
      links,
      status: input.status ?? existing?.status ?? 'active',
      revision: (existing?.revision ?? 0) + 1,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    }
    this.state.set(this.key(event.id), event)
    return event
  }

  update(id: string, patch: Partial<Omit<EventMemory, 'id' | 'createdAt'>>, now = new Date()): EventMemory | undefined {
    const event = this.get(id)
    if (!event) return undefined
    const next: EventMemory = {
      ...event,
      ...patch,
      facts: dedupeFacts(patch.facts ?? event.facts),
      cues: dedupeCues(patch.cues ?? event.cues),
      links: dedupeLinks(patch.links ?? event.links),
      revision: (event.revision ?? 1) + 1,
      updatedAt: now.toISOString(),
    }
    this.state.set(this.key(id), next)
    return next
  }
}

export interface EventQuery {
  text: string
  at?: string
  sender?: string
  timeZone?: string
}

function grams(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ')
  const result = new Set<string>()
  for (const word of normalized.match(/[a-z0-9_]{2,}/g) ?? []) result.add(word)
  for (const run of normalized.match(/[\u3400-\u9fff]+/g) ?? []) {
    for (let index = 0; index < run.length - 1; index += 1) result.add(run.slice(index, index + 2))
  }
  return result
}

function overlap(query: Set<string>, text: string): number {
  let score = 0
  for (const gram of grams(text)) if (query.has(gram)) score += 1
  return score
}

function sameDay(a: string | undefined, b: string | undefined, timeZone: string): boolean {
  if (a === undefined || b === undefined) return false
  const date = localDate(a, timeZone)
  return date !== undefined && date === localDate(b, timeZone)
}

/**
 * Cheap, local retrieval: lexical overlap plus time/participant signals. The one-hop expansion mirrors the paper's
 * "retrieve an event, then its latest linked event" without requiring embeddings.
 */
export function relatedEvents(
  store: EventStore,
  queries: readonly EventQuery[],
  limit = 8,
  candidates = store.list(),
): EventMemory[] {
  const queryText = queries.map(query => query.text).join('\n')
  const query = grams(queryText)
  const senders = new Set(queries.map(item => item.sender).filter((value): value is string => Boolean(value)))

  const scored = candidates.map(event => {
    const zone = event.timeDetails?.timeZone ?? DEFAULT_TIME_ZONE
    let score = 0
    score += overlap(query, event.title) * 3
    score += overlap(query, event.context) * 2
    for (const fact of event.facts) score += overlap(query, fact.text) * 2
    for (const cue of event.cues) {
      score += overlap(query, cue.when ?? '') * 2
      if (sameDay(cue.at, event.time, zone)) score += 1
    }
    if (event.participants.some(person => senders.has(person))) score += 4
    if (queries.some(query => sameDay(query.at, event.time, query.timeZone ?? zone))) score += 3
    if (event.status === 'active') score += 1
    if (event.status === 'resolved') score -= 1
    return { event, score }
  }).filter(item => item.score > 0)

  scored.sort((a, b) => b.score - a.score || b.event.updatedAt.localeCompare(a.event.updatedAt))
  const selected = scored.slice(0, Math.max(1, limit)).map(item => item.event)

  // Follow one forward link of each selected event. Missing targets are ignored.
  const byId = new Map(selected.map(event => [event.id, event]))
  const candidateIds = new Set(candidates.map(event => event.id))
  for (const event of selected) {
    for (const link of event.links) {
      const target = store.get(link.toEventId)
      if (target && candidateIds.has(target.id) && !byId.has(target.id) && selected.length < limit) {
        byId.set(target.id, target)
        selected.push(target)
      }
    }
  }
  return selected
}
