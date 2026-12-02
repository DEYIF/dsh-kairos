import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { SourceContextLike, SourceKindLike, TriggerLike } from '../contracts.ts'
import { MEMORY_KIND } from '../kind.ts'
import { guardDelivery } from '../safety.ts'
import type { MemoryStore } from './store.ts'

export const WORK_REPLY_KIND = 'kairos-work'
export const WORK_GRANT_ACTION = 'dsh_work'

const reference = z.string().trim().min(1).max(400)
export const structuredWork = z.strictObject({
  scopeId: reference,
  requestKey: reference,
  requesterId: reference,
  purpose: reference,
  basisEvidenceId: reference,
  approvalGrantId: reference,
  title: z.string().trim().min(1).max(200),
  task: z.string().trim().min(1).max(4_000),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).min(1).max(12).readonly(),
})

export type StructuredWork = z.output<typeof structuredWork>
export type ScopedWorkState = 'requested' | 'submitted' | 'filtered' | 'accepted' | 'awaiting_report' | 'reported' | 'closed'
export type WorkReportPointer = { id: string; version: number; thread: string }
type IntakeReceipt = 'stored' | 'duplicate' | 'filtered'
type WorkContext = Pick<SourceContextLike, 'threads' | 'tickets'>
type IntakeContext = Pick<SourceContextLike, 'receive' | 'threads' | 'triggers'>

export interface ScopedWorkRecord {
  id: string
  triggerId: string
  thread: string
  request: StructuredWork
  requestedAt: number
  state: ScopedWorkState
  intake?: IntakeReceipt
  ticketId?: string
  report?: WorkReportPointer
}

type WorkRow = {
  request_json: string; requested_at: number; state: ScopedWorkState;
  intake: IntakeReceipt | null; ticket_id: string | null; report_json: string | null;
}

type NativeTicket = {
  id: string
  origin?: { triggerId?: string; triggerIds?: string[] }
  assignments?: Array<{ report?: { state?: string } }>
  ended?: { outcome?: string }
}

const schema = `
  CREATE TABLE IF NOT EXISTS v2_scoped_work (
    scope_id TEXT NOT NULL REFERENCES memory_scope(id),
    id TEXT NOT NULL,
    basis_evidence_id TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    request_json TEXT NOT NULL CHECK(json_valid(request_json)),
    requested_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('requested','submitted','filtered','accepted','awaiting_report','reported','closed')),
    intake TEXT CHECK(intake IN ('stored','duplicate','filtered')),
    ticket_id TEXT UNIQUE,
    report_json TEXT CHECK(json_valid(report_json)),
    PRIMARY KEY (scope_id,id),
    FOREIGN KEY (scope_id,basis_evidence_id) REFERENCES memory_evidence(scope_id,id),
    FOREIGN KEY (scope_id,grant_id) REFERENCES memory_grant(scope_id,id)
  ) STRICT;
`

/** A native DSH result may reach this isolated origin. User delivery needs a separate approved action. */
export function createWorkReplyKind(): SourceKindLike {
  const title = { zh: 'Kairos 工单内部回执', en: 'Kairos internal work replies' }
  return {
    kind: WORK_REPLY_KIND, title, description: title, schema: z.object({}), fields: [], health: [],
    scope: () => ({ listened: false, reason: 'outbound_only' }),
    channel: {
      async send() { return 'gone' },
      link() { return { url: '', label: title } },
    },
  }
}

export class ScopedWorkTracker {
  constructor(private readonly store: MemoryStore) { store.db.exec(schema) }

  request(input: z.input<typeof structuredWork> | StructuredWork, now = Date.now()): ScopedWorkRecord {
    const request = structuredWork.parse(input)
    const id = 'work:' + createHash('sha256').update(JSON.stringify([request.scopeId, request.requesterId, request.requestKey])).digest('hex')
    return this.store.transaction(() => {
      const existing = this.get(request.scopeId, id)
      if (existing) {
        if (!isDeepStrictEqual(existing.request, request)) throw new Error('Work request identity is already bound')
        return existing
      }
      const evidence = this.store.getEvidence(request.scopeId, request.basisEvidenceId)
      const authored = evidence?.participants?.some(person => person.personId === request.requesterId && person.relation === 'speaker')
      if (!authored || !this.authorized(request, now)) throw new Error('Work request lacks scoped authorization')
      const safety = guardDelivery('ticket', [request.title, request.task, ...request.acceptanceCriteria].join('\n'))
      if (safety.blocked) throw new Error('Work request is outside the DSH delivery policy')
      this.store.db.prepare(`INSERT INTO v2_scoped_work
        (scope_id,id,basis_evidence_id,grant_id,request_json,requested_at,state) VALUES (?,?,?,?,?,?,'requested')`)
        .run(request.scopeId, id, request.basisEvidenceId, request.approvalGrantId, JSON.stringify(request), now)
      return this.get(request.scopeId, id)!
    })
  }

  get(scopeId: string, id: string): ScopedWorkRecord | undefined {
    const row = this.store.db.prepare('SELECT * FROM v2_scoped_work WHERE scope_id=? AND id=?').get(scopeId, id) as WorkRow | undefined
    return row && {
      id, triggerId: `${MEMORY_KIND}:${id}`, thread: `${MEMORY_KIND}:${id}`,
      request: JSON.parse(row.request_json) as StructuredWork, requestedAt: row.requested_at, state: row.state,
      ...(row.intake ? { intake: row.intake } : {}),
      ...(row.ticket_id ? { ticketId: row.ticket_id } : {}),
      ...(row.report_json ? { report: JSON.parse(row.report_json) as WorkReportPointer } : {}),
    }
  }

  canReadResult(work: ScopedWorkRecord, now: number): boolean {
    return this.authorized(work.request, now)
  }

  /** DSH intake has a stable Trigger ID across attempts and across restart. */
  async submit(scopeId: string, id: string, ctx: IntakeContext, now = Date.now()): Promise<ScopedWorkRecord | undefined> {
    const work = this.get(scopeId, id)
    if (!work || work.state !== 'requested') return work
    const trigger = this.trigger(work)
    const existing = ctx.triggers.get(trigger.id)
    let intake: IntakeReceipt = 'duplicate'
    if (existing === undefined) {
      if (!this.authorized(work.request, now)) throw new Error('Work approval is no longer active')
      intake = await ctx.receive(trigger)
    }
    if (intake === 'duplicate' && !matchesTrigger(ctx.triggers.get(trigger.id), trigger)) {
      throw new Error('DSH Trigger identity did not match the work request')
    }
    // DSH records filtered Triggers before making a Thread. A crash before recording the receipt replays as duplicate.
    const state = intake === 'filtered' || (intake === 'duplicate' && !ctx.threads.get(work.thread)) ? 'filtered' : 'submitted'
    this.store.db.prepare(`UPDATE v2_scoped_work SET state=?,intake=? WHERE scope_id=? AND id=? AND state='requested'`)
      .run(state, intake, scopeId, id)
    return this.get(scopeId, id)
  }

  /** The caller may supply an ID from a trusted DSH event after a finished Ticket leaves thread subscriptions. */
  refresh(scopeId: string, id: string, ctx: WorkContext, ticketId?: string): ScopedWorkRecord | undefined {
    return this.store.transaction(() => {
      const work = this.get(scopeId, id)
      if (!work || work.state === 'requested' || work.state === 'filtered' || work.state === 'reported' || work.state === 'closed') return work
      const thread = ctx.threads.get(work.thread) as { subscriptions?: string[] } | undefined
      const ids = work.ticketId ? [work.ticketId] : ticketId ? [ticketId] : thread?.subscriptions ?? []
      const ticket = ids.map(id => ctx.tickets.get(id) as NativeTicket | undefined)
        .find(ticket => ticket?.origin?.triggerId === work.triggerId &&
          ticket.origin.triggerIds?.length === 1 && ticket.origin.triggerIds[0] === work.triggerId)
      if (!ticket) return work
      const outcome = ticket.ended?.outcome
      const report = ticket.assignments?.at(-1)?.report?.state
      let state: ScopedWorkState = 'accepted'
      if (outcome === 'completed' || outcome === 'merged' || (!outcome && report === 'ready')) state = 'awaiting_report'
      else if (outcome) state = 'closed'
      else if (work.state === 'awaiting_report') state = work.state
      this.store.db.prepare('UPDATE v2_scoped_work SET state=?,ticket_id=? WHERE scope_id=? AND id=?')
        .run(state, ticket.id, scopeId, id)
      return this.get(scopeId, id)
    })
  }

  /** Accepts only a matching report pointer from the trusted host's report store. */
  recordReport(scopeId: string, id: string, ctx: WorkContext, pointer: WorkReportPointer): ScopedWorkRecord | undefined {
    return this.store.transaction(() => {
      const work = this.refresh(scopeId, id, ctx)
      if (!work || (work.state !== 'awaiting_report' && work.state !== 'reported') || pointer.thread !== work.thread
        || !pointer.id.trim() || !Number.isSafeInteger(pointer.version) || pointer.version < 1) return work
      if (work.report && (work.report.id !== pointer.id || work.report.version >= pointer.version)) return work
      const { id: reportId, version, thread } = pointer
      this.store.db.prepare("UPDATE v2_scoped_work SET state='reported',report_json=? WHERE scope_id=? AND id=?")
        .run(JSON.stringify({ id: reportId, version, thread }), scopeId, id)
      return this.get(scopeId, id)
    })
  }

  private authorized(request: StructuredWork, now: number): boolean {
    if (!Number.isSafeInteger(now) || Math.abs(now) > 8_640_000_000_000_000) return false
    const grant = this.store.getGrant(request.scopeId, request.approvalGrantId)
    if (!grant || grant.operation !== 'read' || grant.purpose !== request.purpose || grant.granteeRef !== 'kairos'
      || grant.subjectPersonId !== request.requesterId || grant.validFrom > now
      || (grant.validTo !== undefined && grant.validTo <= now) || (grant.revokedAt !== undefined && grant.revokedAt <= now)) return false
    const rules = grant.restrictions
    return Boolean(rules && typeof rules === 'object' && !Array.isArray(rules)
      && Array.isArray(rules.actions) && rules.actions.includes(WORK_GRANT_ACTION))
  }

  private trigger(work: ScopedWorkRecord): TriggerLike {
    const { title, task, acceptanceCriteria } = work.request
    return {
      id: work.triggerId, source: MEMORY_KIND, threads: [{ source: MEMORY_KIND, id: work.id }],
      actor: { source: MEMORY_KIND, id: '' }, human: false, at: new Date(work.requestedAt).toISOString(),
      text: [title, task, 'Acceptance criteria:', ...acceptanceCriteria.map(item => `- ${item}`)].join('\n'),
      channel: { source: WORK_REPLY_KIND, thread: work.thread, address: { workId: work.id } },
      meta: { workId: work.id, deliverable: true },
    }
  }
}

function matchesTrigger(value: unknown, expected: TriggerLike): boolean {
  if (!value || typeof value !== 'object') return false
  const { id, source, text, human, channel, threads, actor, meta, at } = value as Partial<TriggerLike>
  return isDeepStrictEqual({ id, source, text, human, channel, threads, actor, meta, at }, expected)
}
