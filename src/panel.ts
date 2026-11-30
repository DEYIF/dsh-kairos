import { AGENDA_KIND, type AgendaConfig } from './agenda-kind.ts'
import { reviewedKey } from './agenda.ts'
import type { Availability, AvailabilityStore } from './availability.ts'
import type { SourceContextLike } from './contracts.ts'
import { factDelivery, type Fact, type FactDelivery } from './facts.ts'
import { factThreadKey } from './source.ts'

/** One Ticket attached to a fact thread, reduced to the fields the read-only panel needs. */
export interface PanelTicket {
  id: string
  title?: string
  state?: string
  stage?: string
}

export interface PanelFact extends Fact {
  delivery: FactDelivery
  reviewed: boolean
  tickets: PanelTicket[]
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
  return {
    id,
    ...(text(ticket?.['title']) === undefined ? {} : { title: text(ticket?.['title']) }),
    ...(text(ticket?.['state']) === undefined ? {} : { state: text(ticket?.['state']) }),
    ...(text(ticket?.['stage']) === undefined ? {} : { stage: text(ticket?.['stage']) }),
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
 * Build the panel's read-only projection. It deliberately reads only Source-scoped state and upstream Thread/Ticket
 * facts; it never writes a fact or changes agenda review state.
 */
export function buildOverview(
  source: SourceContextLike,
  facts: readonly Fact[],
  now = new Date(),
  availability?: AvailabilityStore,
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
  }
}

export interface PanelApiHost {
  register(route: {
    kind: 'exact'
    path: string
    resource: (request: Request) => Response | Promise<Response>
  }): () => void
}

/** Register the one same-origin read-only JSON endpoint the Client half fetches. */
export function registerPanelApi(
  webServer: PanelApiHost,
  source: SourceContextLike,
  facts: { list(): Fact[] },
  availability?: AvailabilityStore,
): () => void {
  return webServer.register({
    kind: 'exact',
    path: '/kairos/api/overview',
    resource: () => {
      try {
        return new Response(JSON.stringify(buildOverview(source, facts.list(), new Date(), availability)), {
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
