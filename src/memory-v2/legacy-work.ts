import type { SourceContextLike, TriggerLike } from '../contracts.ts'
import { factDelivery, type Fact } from '../facts.ts'
import { MEMORY_KIND } from '../kind.ts'
import type { ReportStore } from '../reports.ts'
import { factThreadKey, legacyTicketResultId } from '../source.ts'
import type { LegacyOutboxStatus } from './legacy-notices.ts'
import type { MemoryStore } from './store.ts'
import { WORK_GRANT_ACTION } from './work.ts'

export interface LegacyWorkApproval {
  scopeId: string
  requesterId: string
  purpose: string
  grantId: string
  ticketId: string
}

type Ticket = {
  id: string
  origin?: { triggerId?: string; triggerIds?: string[] }
  ended?: { outcome?: string }
  assignments?: { report?: { state?: string } }[]
}

type Row = {
  scope_id: string
  requester_id: string
  grant_id: string
  purpose: string
  fact_id: string
  trigger_id: string
  thread: string
  ticket_id: string
  report_id: string | null
}

const schema = `
  CREATE TABLE IF NOT EXISTS v2_legacy_work (
    ticket_id TEXT PRIMARY KEY NOT NULL,
    scope_id TEXT NOT NULL REFERENCES memory_scope(id),
    requester_id TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    fact_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL UNIQUE,
    thread TEXT NOT NULL,
    report_id TEXT,
    FOREIGN KEY (scope_id,grant_id) REFERENCES memory_grant(scope_id,id),
    FOREIGN KEY (scope_id,requester_id) REFERENCES memory_person(scope_id,id)
  ) STRICT;
`

/** Holds audit references for work that still executes and delivers through its original DSH routes. */
export class LegacyWorkIndex {
  constructor(
    private readonly store: MemoryStore,
    private readonly source: Pick<SourceContextLike, 'threads' | 'tickets' | 'triggers'>,
    private readonly outboxStatus: (id: string) => LegacyOutboxStatus | undefined,
    private readonly reports?: Pick<ReportStore, 'get'>,
    private readonly hasAcceptDecision?: (thread: string, triggerId: string, ticketId: string) => boolean,
  ) { store.db.exec(schema) }

  adopt(fact: Fact, approval: LegacyWorkApproval, now = Date.now()): LegacyWorkRecord {
    const { scopeId, requesterId, grantId, purpose, ticketId } = approval
    const thread = factThreadKey(fact)
    return this.store.transaction(() => {
      if (!this.allowed(approval, now)) throw new Error('Legacy work read is not authorized')
      const existing = this.row(ticketId)
      if (existing) {
        if (existing.scope_id !== scopeId || existing.requester_id !== requesterId || existing.fact_id !== fact.id
          || existing.purpose !== purpose) throw new Error('Legacy work identity is already bound')
        if (existing.grant_id !== grantId) {
          this.store.db.prepare('UPDATE v2_legacy_work SET grant_id=? WHERE ticket_id=?').run(grantId, ticketId)
        }
        const record = this.get(scopeId, ticketId, now)
        if (!record) throw new Error('DSH work trace is unavailable')
        return record
      }
      const ticket = this.source.tickets.get(ticketId) as Ticket | undefined
      const triggerId = ticket?.origin?.triggerId
      const trigger = triggerId ? this.source.triggers.get(triggerId) as TriggerLike | undefined : undefined
      const nativeThread = this.source.threads.get(thread) as { subscriptions?: string[] } | undefined
      if (factDelivery(fact) !== 'ticket' || fact.status !== 'done' || !triggerId || ticket?.id !== ticketId
        || !sameOrigin(ticket, triggerId) || trigger?.id !== triggerId || !isLegacyTrigger(trigger, fact.id)
        || (!nativeThread?.subscriptions?.includes(ticketId) && !this.hasAcceptDecision?.(thread, triggerId, ticketId))) {
        throw new Error('Legacy work requires a matching accepted DSH ticket')
      }
      this.store.db.prepare(`INSERT INTO v2_legacy_work
        (ticket_id,scope_id,requester_id,grant_id,purpose,fact_id,trigger_id,thread,report_id)
        VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(ticketId, scopeId, requesterId, grantId, purpose, fact.id, triggerId, thread, fact.reportId ?? null)
      return this.get(scopeId, ticketId, now)!
    })
  }

  get(scopeId: string, ticketId: string, now = Date.now()): LegacyWorkRecord | undefined {
    const row = this.row(ticketId)
    if (!row || row.scope_id !== scopeId
      || !this.allowed({ scopeId, ticketId, requesterId: row.requester_id, grantId: row.grant_id, purpose: row.purpose }, now)) return
    const ticket = this.source.tickets.get(ticketId) as Ticket | undefined
    if (ticket?.id !== ticketId || !sameOrigin(ticket, row.trigger_id)) return
    const resultId = legacyTicketResultId(ticketId)
    const resultStatus = this.outboxStatus(resultId) ?? 'unknown'
    const saved = row.report_id ? this.reports?.get(row.report_id) : undefined
    const version = saved?.versions.findLast(item => item.workerId === ticketId)?.version
    const report = saved && version !== undefined ? { id: saved.id, version } : undefined
    const outcome = ticket.ended?.outcome
    let state: LegacyWorkRecord['state'] = 'accepted'
    if (report || resultStatus === 'sent') state = 'reported'
    else if (outcome === 'completed' || outcome === 'merged' || ticket.assignments?.at(-1)?.report?.state === 'ready') state = 'awaiting_report'
    else if (outcome) state = 'closed'
    return { scopeId, requesterId: row.requester_id, factId: row.fact_id, triggerId: row.trigger_id,
      thread: row.thread, ticketId, resultId, state, resultStatus, ...(report && { report }) }
  }

  private row(ticketId: string): Row | undefined {
    return this.store.db.prepare('SELECT * FROM v2_legacy_work WHERE ticket_id=?').get(ticketId) as Row | undefined
  }

  private allowed(approval: LegacyWorkApproval, now: number): boolean {
    if (!Number.isSafeInteger(now)
      || !this.store.db.prepare("SELECT 1 FROM memory_scope WHERE id=? AND kind='personal'").get(approval.scopeId)) return false
    const { scopeId, requesterId, purpose, grantId, ticketId } = approval
    const grant = this.store.getGrant(scopeId, grantId)
    if (!grant || grant.operation !== 'read' || grant.granteeRef !== 'kairos' || grant.purpose !== purpose
      || grant.subjectPersonId !== requesterId || grant.grantedByPersonId !== requesterId
      || grant.validFrom > now || (grant.validTo !== undefined && grant.validTo <= now)
      || (grant.revokedAt !== undefined && grant.revokedAt <= now)
      || this.store.isEvidenceWithdrawn(scopeId, grant.confirmationEvidenceId)) return false
    const limits = grant.restrictions
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)
      || !Array.isArray(limits.actions) || !limits.actions.includes(WORK_GRANT_ACTION)
      || !Array.isArray(limits.ticketIds) || limits.ticketIds.length !== 1 || limits.ticketIds[0] !== ticketId) return false
    const confirmation = this.store.getEvidence(scopeId, grant.confirmationEvidenceId)
    return confirmation?.participants?.some(item => item.relation === 'speaker' && item.personId === requesterId) === true
  }
}

export interface LegacyWorkRecord {
  scopeId: string
  requesterId: string
  factId: string
  triggerId: string
  thread: string
  ticketId: string
  resultId: string
  state: 'accepted' | 'awaiting_report' | 'reported' | 'closed'
  resultStatus: LegacyOutboxStatus | 'unknown'
  report?: { id: string; version: number }
}

function sameOrigin(ticket: Ticket, triggerId: string): boolean {
  return ticket.origin?.triggerId === triggerId
    && ticket.origin.triggerIds?.length === 1 && ticket.origin.triggerIds[0] === triggerId
}

function isLegacyTrigger(trigger: TriggerLike, factId: string): boolean {
  return trigger.source === MEMORY_KIND && trigger.human === false && trigger.id.startsWith(`${MEMORY_KIND}:${factId}:`)
    && trigger.meta?.factId === factId && trigger.meta.deliverable === true && trigger.threads?.length === 1
    && trigger.threads[0]?.source === MEMORY_KIND && trigger.threads[0].id === `fact:${factId}`
}
