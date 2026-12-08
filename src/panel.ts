import { AGENDA_KIND, type AgendaConfig } from './agenda-kind.ts'
import { reviewedKey } from './agenda.ts'
import type { Availability, AvailabilityStore } from './availability.ts'
import type { SourceContextLike } from './contracts.ts'
import type { EventMemory, EventStore } from './events.ts'
import { factDelivery, type Fact, type FactDelivery } from './facts.ts'
import { factThreadKey } from './source.ts'
import { unitAllowsDelivery, type ProactiveUnit, type UnitStore } from './units.ts'

/** One Ticket attached to a fact thread, reduced to the fields the read-only panel needs. */
export interface PanelTicket {
  id: string
  title?: string
  state?: string
  stage?: string
  outcome?: string
  assignmentState?: string
  reportState?: string
  needsAttention?: true
  executionStatus?: 'running' | 'pending'
}

export interface PanelFact extends Fact {
  delivery: FactDelivery
  reviewed: boolean
  tickets: PanelTicket[]
}

export type PanelEventStatus = 'remembered' | 'upcoming' | 'scheduled' | 'pending_review'
  | 'pending' | 'in_progress' | 'ended' | 'resolved' | 'expired'

export interface PanelEvent extends EventMemory {
  displayStatus: PanelEventStatus
  unit: ProactiveUnit | null
  services: PanelFact[]
}

export interface PanelCounts {
  total: number
  stored: number
  waiting: number
  due: number
  done: number
  cancelled: number
  reviewed: number
  pendingReview: number
}

export interface PanelAvailability {
  busy: boolean
  nextAvailableAt: string
  items: Availability[]
}

export interface PanelOverview {
  generatedAt: string
  stateDir: string
  counts: PanelCounts
  agenda: {
    intervalSeconds: number
    maxFacts: number
    reviewed: number
    pendingReview: number
  }
  availability: PanelAvailability
  facts: PanelFact[]
  events: PanelEvent[]
  unlinkedFacts: PanelFact[]
}

interface PanelMemory {
  events: Pick<EventStore, 'list'>
  units: Pick<UnitStore, 'list'>
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Read the Ticket ids the upstream Thread carries; the Source does not own Ticket state. */
function ticketIds(thread: unknown): string[] {
  const subscriptions = record(thread)?.['subscriptions']
  if (!Array.isArray(subscriptions)) return []
  return subscriptions.filter((id): id is string => typeof id === 'string' && id.length > 0)
}

function ticketView(source: SourceContextLike, id: string): PanelTicket {
  const ticket = record(source.tickets.get(id))
  if (ticket === undefined) return { id }
  const assignments = ticket['assignments']
  const assignment = Array.isArray(assignments) ? record(assignments.at(-1)) : undefined
  const title = text(ticket['title'])
  const state = text(ticket['state'])
  const stage = text(ticket['stage'])
  const ended = record(ticket['ended'])
  const outcome = text(ended?.['outcome'])
  const assignmentState = text(assignment?.['state'])
  const reportState = text(record(assignment?.['report'])?.['state'])
  const needsAttention = record(ticket['attention']) !== undefined
  const isEnded = ended !== undefined || stage === 'ended' || state === 'ended' || state === 'closed'
  const isWaiting = needsAttention || record(ticket['delivery']) !== undefined || stage === 'person' || stage === 'idle'
    || assignmentState === 'pending' || assignmentState === 'ended' || reportState === 'waiting'
    || reportState === 'blocked' || reportState === 'failed' || reportState === 'ready' || reportState === 'dropped'
  const isRunning = !isWaiting && (assignmentState === 'running' || stage === 'working' || state === 'running')
  return {
    id,
    ...(title === undefined ? {} : { title }),
    ...(state === undefined ? {} : { state }),
    ...(stage === undefined ? {} : { stage }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(assignmentState === undefined ? {} : { assignmentState }),
    ...(reportState === undefined ? {} : { reportState }),
    ...(needsAttention ? { needsAttention: true } : {}),
    ...(isEnded ? {} : { executionStatus: isRunning ? 'running' : 'pending' }),
  }
}

type PanelEventData = Omit<PanelEvent, 'displayStatus'>

function displayStatus(event: PanelEventData, unitsById: ReadonlyMap<string, ProactiveUnit>, now: number): PanelEventStatus {
  if (event.status === 'resolved' || event.status === 'expired') return event.status
  if (event.unit?.status === 'stale') return 'pending_review'

  let pending = false
  let scheduled = false
  for (const fact of event.services) {
    if (fact.tickets.some(ticket => ticket.executionStatus === 'running')) return 'in_progress'
    if (fact.tickets.some(ticket => ticket.executionStatus === 'pending')) pending = true

    const unit = fact.unitId === undefined ? undefined : unitsById.get(fact.unitId)
    if (!unitAllowsDelivery(unit) || (fact.status !== 'waiting' && fact.status !== 'due') || fact.dueAt === undefined) continue
    const due = Date.parse(fact.dueAt)
    if (!Number.isFinite(due)) continue
    if (fact.status === 'due' || due <= now) pending = true
    else scheduled = true
  }
  if (pending) return 'pending'
  if (scheduled) return 'scheduled'

  const eventTime = event.time === undefined ? Number.NaN : Date.parse(event.time)
  if (Number.isFinite(eventTime)) return eventTime > now ? 'upcoming' : 'ended'
  return 'remembered'
}

function projectEvents(rows: PanelFact[], now: number, memory?: PanelMemory): Pick<PanelOverview, 'events' | 'unlinkedFacts'> {
  const units = memory?.units.list() ?? []
  const unitsByEvent = new Map<string, ProactiveUnit>()
  const unitsById = new Map<string, ProactiveUnit>()
  for (const unit of units) {
    if (!unitsByEvent.has(unit.eventId)) unitsByEvent.set(unit.eventId, unit)
    unitsById.set(unit.id, unit)
  }

  const events = (memory?.events.list() ?? []).map((event): PanelEventData => ({
    ...event,
    unit: unitsByEvent.get(event.id) ?? null,
    services: [],
  }))
  const eventsById = new Map(events.map(event => [event.id, event]))
  const unlinkedFacts: PanelFact[] = []
  for (const fact of rows) {
    const directEvent = fact.eventId === undefined ? undefined : eventsById.get(fact.eventId)
    const unitEventId = fact.unitId === undefined ? undefined : unitsById.get(fact.unitId)?.eventId
    const event = directEvent ?? (unitEventId === undefined ? undefined : eventsById.get(unitEventId))
    if (event === undefined) unlinkedFacts.push(fact)
    else event.services.push(fact)
  }
  return {
    events: events.map(event => ({ ...event, displayStatus: displayStatus(event, unitsById, now) })),
    unlinkedFacts,
  }
}

function count(facts: readonly PanelFact[]): PanelCounts {
  const counts: PanelCounts = {
    total: facts.length,
    stored: 0,
    waiting: 0,
    due: 0,
    done: 0,
    cancelled: 0,
    reviewed: 0,
    pendingReview: 0,
  }
  for (const fact of facts) {
    counts[fact.status] += 1
    if (fact.reviewed) counts.reviewed += 1
    if (fact.status === 'stored' && fact.delivery !== 'notify' && !fact.reviewed) counts.pendingReview += 1
  }
  return counts
}

/**
 * Build the read-only projection from live Facts. Unit service snapshots describe the last review and can lag delivery.
 */
export function buildOverview(
  source: SourceContextLike,
  facts: readonly Fact[],
  now = new Date(),
  availability?: AvailabilityStore,
  memory?: PanelMemory,
): PanelOverview {
  const rows: PanelFact[] = facts.map(fact => {
    const reviewed = Boolean(source.state.get<boolean>(reviewedKey(fact)))
    const tickets = ticketIds(source.threads.get(factThreadKey(fact))).map(id => ticketView(source, id))
    return {
      ...fact,
      delivery: factDelivery(fact),
      reviewed,
      tickets,
    }
  }).sort((a, b) => a.createdAt.localeCompare(b.createdAt))

  const counts = count(rows)
  const agenda = source.config<AgendaConfig>(AGENDA_KIND)
  const availabilityItems = (availability?.list() ?? [])
    .filter(item => Date.parse(item.endAt) > now.getTime())
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
  return {
    generatedAt: now.toISOString(),
    stateDir: source.deployment.stateDir,
    counts,
    agenda: {
      intervalSeconds: agenda?.intervalSeconds ?? 900,
      maxFacts: agenda?.maxFacts ?? 8,
      reviewed: counts.reviewed,
      pendingReview: counts.pendingReview,
    },
    availability: {
      busy: (availability?.busy(now).length ?? 0) > 0,
      nextAvailableAt: availability?.nextAvailableAt(now) ?? now.toISOString(),
      items: availabilityItems,
    },
    facts: rows,
    ...projectEvents(rows, now.getTime(), memory),
  }
}

export interface PanelApiHost {
  register(route: {
    kind: 'exact'
    path: string
    resource: (request: Request) => Response | Promise<Response>
  }): () => void
}

interface PanelCapabilities {
  canDeleteEvents: boolean
  canViewObservationTask?: boolean
  canViewPeople?: boolean
  statusUrl?: string
}

/** Register the one same-origin read-only JSON endpoint the Client half fetches. */
export function registerPanelApi(
  webServer: PanelApiHost,
  source: SourceContextLike,
  facts: { list(): Fact[] },
  availability?: AvailabilityStore,
  memory?: PanelMemory,
  capabilities?: PanelCapabilities,
): () => void {
  return webServer.register({
    kind: 'exact',
    path: '/kairos/api/overview',
    resource: () => {
      try {
        const overview = buildOverview(source, facts.list(), new Date(), availability, memory)
        return new Response(JSON.stringify({ ...overview, ...capabilities }), {
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        })
      } catch (error) {
        const message = error instanceof Error ? error.stack ?? error.message : String(error)
        return new Response(JSON.stringify({ error: message }), {
          status: 500,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        })
      }
    },
  })
}
