import type { RuntimeLike, SourceContextLike } from './contracts.ts'

/** Minimal structural view of an upstream Assignment; only fields used by the watchdog. */
export interface WorkerAssignment {
  id: string
  state?: string
  startedAt?: string
}

/** Minimal structural view of an upstream Ticket; only fields used by the watchdog. */
export interface WorkerTicket {
  id: string
  origin?: { triggerId?: string, triggerIds?: string[] }
  ended?: unknown
  mandate?: { basis?: { source?: string } }
  assignments?: WorkerAssignment[]
}

/** A subscription also covers unrelated context. Only originating work may
 * satisfy an emergent report. Do not start a second Worker on timeout. */
export function reportWorker(tickets: WorkerTicket[], triggerId: string, now: number, requestedAt: string) {
  const matches = tickets.filter(t => t.origin?.triggerId === triggerId &&
    (!t.origin.triggerIds || t.origin.triggerIds.every(id => id === triggerId)))
  if (matches.length !== 1) {
    const overdue = now - Date.parse(requestedAt) >= DEFAULT_NUDGE_AFTER_MS
    return { status: matches.length ? 'ticket_ambiguous' : overdue ? 'ticket_unlinked' : 'ticket_pending' }
  }
  const ticket = matches[0]!
  const running = runningAssignment(ticket)
  const overdue = !ticket.ended && now - Date.parse(running?.startedAt ?? requestedAt) >= DEFAULT_NUDGE_AFTER_MS
  return { ticketId: ticket.id, status: overdue ? 'worker_timeout' : 'ticket_linked' }
}

export interface WorkerCandidates {
  ticket: WorkerTicket
  assignment: WorkerAssignment
}

export interface WatchWorkersOptions {
  ctx: Pick<SourceContextLike, 'ready' | 'state' | 'tickets'>
  host: Pick<RuntimeLike, 'sessions'>
  signal: AbortSignal
  /** How often to inspect open tickets. */
  intervalMs?: number
  /** How long a running Assignment may stay silent before the watchdog steers it. */
  nudgeAfterMs?: number
  now?: () => number
}

/** State key recording that a timebox nudge was already sent for one Assignment. */
export const NUDGED_PREFIX = 'kairos-worker:nudged:'
export const DEFAULT_INTERVAL_MS = 30_000
export const DEFAULT_NUDGE_AFTER_MS = 5 * 60_000

export const TIMEBOX_TEXT = [
  'Kairos timebox: this Ticket has been running for more than five minutes.',
  'Stop optional polishing now. Make sure the primary deliverable exists in the Ticket work directory, then call orchestrator_report with state ready and a concise summary immediately.',
  'Do not create extra formats (PDF, DOCX, slides) unless the Ticket explicitly asks for them.',
  'If the deliverable cannot be finished now, report ready with the partial deliverable and say exactly what remains.',
].join(' ')

/** Returns the latest Assignment on a Ticket when it is still running. */
export function runningAssignment(ticket: WorkerTicket): WorkerAssignment | undefined {
  const assignment = ticket.assignments?.at(-1)
  return assignment?.state === 'running' ? assignment : undefined
}

/** Returns running Assignments that have run longer than the timebox and were not nudged yet. */
export function workerCandidates(
  tickets: readonly WorkerTicket[],
  now: number,
  nudgeAfterMs: number,
  nudged: (ticketId: string, assignmentId: string) => boolean,
): WorkerCandidates[] {
  const found: WorkerCandidates[] = []
  for (const ticket of tickets) {
    if (ticket.ended !== undefined) continue
    const assignment = runningAssignment(ticket)
    if (!assignment?.startedAt) continue
    const started = Date.parse(assignment.startedAt)
    if (!Number.isFinite(started) || now - started < nudgeAfterMs) continue
    if (nudged(ticket.id, assignment.id)) continue
    found.push({ ticket, assignment })
  }
  return found
}

/**
 * Sends one timebox steer per long-running Worker Assignment.
 *
 * The nudge is not a cancellation: it asks the existing Worker to stop optional work, report the deliverable it already
 * has, and leave the ordinary completion path (`orchestrator_report` -> Ticket ended -> deliverCompleted) in charge.
 */
export async function nudgeWorkers(
  ctx: Pick<SourceContextLike, 'state' | 'tickets'>,
  host: Pick<RuntimeLike, 'sessions'>,
  now = Date.now(),
  nudgeAfterMs = DEFAULT_NUDGE_AFTER_MS,
): Promise<number> {
  const tickets = ctx.tickets.open() as WorkerTicket[]
  const candidates = workerCandidates(
    tickets,
    now,
    nudgeAfterMs,
    (ticketId, assignmentId) => ctx.state.get<boolean>(`${NUDGED_PREFIX}${ticketId}:${assignmentId}`) === true,
  )
  let sent = 0
  for (const { ticket, assignment } of candidates) {
    try {
      await host.sessions.prompt(
        `worker-${ticket.id}`,
        `kairos-timebox:${ticket.id}:${assignment.id}`,
        TIMEBOX_TEXT,
        'steer',
      )
      ctx.state.set(`${NUDGED_PREFIX}${ticket.id}:${assignment.id}`, true)
      sent += 1
    } catch {
      // A missing or disposed Worker session is retried on the next pass; the state marker is only written after success.
    }
  }
  return sent
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

/** Periodically nudges Workers that exceed the timebox without ending their Ticket. */
export async function watchWorkers({
  ctx,
  host,
  signal,
  intervalMs = DEFAULT_INTERVAL_MS,
  nudgeAfterMs = DEFAULT_NUDGE_AFTER_MS,
  now = Date.now,
}: WatchWorkersOptions): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    try {
      await nudgeWorkers(ctx, host, now(), nudgeAfterMs)
    } catch {
      // A transient read error must not stop the watchdog; the next pass retries.
    }
    await delay(intervalMs, signal)
  }
}
