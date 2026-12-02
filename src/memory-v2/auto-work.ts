import type { SourceContextLike } from '../contracts.ts'
import type { ReportDeliveryChannel, ScopedReportDelivery } from './report-delivery.ts'
import type { MemoryRuntime, NoticeIntent } from './runtime.ts'
import type { ScopedWorkRecord, ScopedWorkTracker } from './work.ts'

export interface AutoWorkSubscriptionInput {
  scopeId: string
  workId: string
  grantId: string
  channel?: ReportDeliveryChannel
}

export interface AutoWorkSubscription extends Required<AutoWorkSubscriptionInput> {
  active: boolean
  updatedAt: number
  lastIntentId?: string
  lastReportVersion?: number
}

interface SubscriptionRow {
  scope_id: string
  work_id: string
  grant_id: string
  channel: ReportDeliveryChannel
  active: number
  updated_at: number
  last_intent_id: string | null
  last_report_version: number | null
}

const schema = `
  CREATE TABLE IF NOT EXISTS v2_auto_work_subscription (
    scope_id TEXT NOT NULL,
    work_id TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    channel TEXT NOT NULL CHECK(channel IN ('local-file','feishu-private')),
    active INTEGER NOT NULL CHECK(active IN (0,1)),
    updated_at INTEGER NOT NULL,
    last_intent_id TEXT,
    last_report_version INTEGER,
    PRIMARY KEY(scope_id, work_id),
    FOREIGN KEY (scope_id, work_id) REFERENCES v2_scoped_work(scope_id,id),
    FOREIGN KEY (scope_id, grant_id) REFERENCES memory_grant(scope_id,id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_auto_work_poll (
    scope_id TEXT NOT NULL,
    work_id TEXT NOT NULL,
    next_at INTEGER NOT NULL,
    failures INTEGER NOT NULL,
    PRIMARY KEY (scope_id, work_id),
    FOREIGN KEY (scope_id, work_id) REFERENCES v2_scoped_work(scope_id,id)
  ) STRICT;
`

/** The installed DSH Runtime keeps accepted decisions on the isolated origin thread after Ticket completion. */
export function findAcceptedWorkTicket(host: unknown, work: Pick<ScopedWorkRecord, 'thread' | 'triggerId'>,
  expectedTicketId?: string): string | undefined {
  const decisions = (host as { store?: { decisions?: { byThread?: (thread: string) => unknown[] } } } | null)?.store?.decisions
  if (typeof decisions?.byThread !== 'function') return
  for (const entry of decisions.byThread(work.thread)) {
    if (!entry || typeof entry !== 'object') continue
    const { kind, ticketId, triggerIds } = entry as { kind?: unknown; ticketId?: unknown; triggerIds?: unknown }
    if (kind === 'accept' && typeof ticketId === 'string' && Array.isArray(triggerIds)
      && (expectedTicketId === undefined || expectedTicketId === ticketId)
      && triggerIds.length === 1 && triggerIds[0] === work.triggerId) return ticketId
  }
}

/** Advances durable work and publishes report versions for individually approved subscriptions. */
export class AutomaticWorkReports {
  private polling?: Promise<void>

  constructor(
    private readonly runtime: MemoryRuntime,
    private readonly tracker: ScopedWorkTracker,
    private readonly delivery: ScopedReportDelivery,
    private readonly source: SourceContextLike,
    private readonly resolveTicket?: (work: ScopedWorkRecord) => string | undefined,
  ) { runtime.store.db.exec(schema) }

  subscribe(input: AutoWorkSubscriptionInput, now = Date.now()): AutoWorkSubscription {
    if (this.runtime.mode !== 'active') throw new Error('Automatic report delivery requires active Memory V2')
    const { scopeId, workId, grantId, channel = 'local-file' } = input
    if (!Number.isSafeInteger(now) || (channel !== 'local-file' && channel !== 'feishu-private')) throw new Error('Invalid report subscription')
    return this.runtime.store.transaction(() => {
      const work = this.tracker.get(scopeId, workId)
      const route = work && this.runtime.terminalFor(scopeId, work.request.requesterId, channel)
      if (!work || !this.tracker.canReadResult(work, now)
        || !this.delivery.grantAllows(this.runtime.store, work, grantId, channel, route?.id, now)) {
        throw new Error('A scoped report delivery grant is required')
      }
      const existing = this.get(scopeId, workId)
      if (existing?.active && existing.grantId === grantId && existing.channel === channel) return existing
      this.runtime.store.db.prepare(`INSERT INTO v2_auto_work_subscription VALUES (?,?,?,?,1,?,NULL,NULL)
        ON CONFLICT(scope_id,work_id) DO UPDATE SET grant_id=excluded.grant_id,channel=excluded.channel,
          active=1,updated_at=excluded.updated_at,last_intent_id=NULL,last_report_version=NULL`)
        .run(scopeId, workId, grantId, channel, now)
      this.schedule(scopeId, workId, now, 0)
      return this.get(scopeId, workId)!
    })
  }

  unsubscribe(scopeId: string, workId: string, now = Date.now()): AutoWorkSubscription | undefined {
    this.runtime.store.db.prepare('UPDATE v2_auto_work_subscription SET active=0,updated_at=? WHERE scope_id=? AND work_id=? AND active=1')
      .run(now, scopeId, workId)
    return this.get(scopeId, workId)
  }

  get(scopeId: string, workId: string): AutoWorkSubscription | undefined {
    const row = this.runtime.store.db.prepare('SELECT * FROM v2_auto_work_subscription WHERE scope_id=? AND work_id=?')
      .get(scopeId, workId) as SubscriptionRow | undefined
    return row && { scopeId, workId, grantId: row.grant_id, channel: row.channel, active: row.active === 1,
      updatedAt: row.updated_at, lastIntentId: row.last_intent_id ?? undefined, lastReportVersion: row.last_report_version ?? undefined }
  }

  allows(intent: NoticeIntent, now: number): boolean {
    const report = intent.report
    if (!report?.automatic) return true
    if (this.runtime.mode !== 'active') return false
    const subscription = this.get(intent.rule.scope_id, report.workId)
    return subscription?.active === true && subscription.updatedAt <= now
      && subscription.grantId === report.grantId && subscription.channel === intent.channel
  }

  tick(now = Date.now()): Promise<void> {
    if (this.runtime.mode !== 'active' || !this.source.configured()) return Promise.resolve()
    return this.polling ??= this.update(now).finally(() => { this.polling = undefined })
  }

  private async update(now: number): Promise<void> {
    const rows = this.runtime.store.db.prepare(`
      SELECT work.scope_id,work.id,COALESCE(poll.failures,0) AS failures
      FROM v2_scoped_work AS work
      LEFT JOIN v2_auto_work_poll AS poll ON (poll.scope_id=work.scope_id AND poll.work_id=work.id)
      LEFT JOIN v2_auto_work_subscription AS subscription ON (subscription.scope_id=work.scope_id AND subscription.work_id=work.id)
      WHERE (poll.next_at IS NULL OR poll.next_at<=?) AND work.state NOT IN ('filtered','closed')
        AND (work.state<>'reported' OR subscription.active=1)
      ORDER BY COALESCE(poll.next_at,0),work.requested_at,work.id LIMIT 16
    `).all(now) as Array<{ scope_id: string; id: string; failures: number }>
    for (const { scope_id: scopeId, id, failures } of rows) {
      try {
        await this.advance(scopeId, id, now)
        this.schedule(scopeId, id, now + 1_000, 0)
      } catch {
        this.schedule(scopeId, id, now + Math.min(60_000, 1_000 * 2 ** Math.min(failures, 6)), failures + 1)
      }
    }
  }

  private async advance(scopeId: string, id: string, now: number): Promise<void> {
    const work = await this.tracker.submit(scopeId, id, this.source, now)
    if (!work) return
    const hint = work.ticketId ? undefined : this.resolveTicket?.(work)
    if (!this.tracker.canReadResult(work, now)) {
      this.tracker.refresh(scopeId, id, this.source, hint)
      return
    }
    const current = this.delivery.refresh(scopeId, id, hint)
    const subscription = this.get(scopeId, id)
    if (!current?.report || !subscription?.active || subscription.lastReportVersion === current.report.version) return
    const route = this.runtime.terminalFor(scopeId, work.request.requesterId, subscription.channel)
    if (!this.delivery.grantAllows(this.runtime.store, current, subscription.grantId, subscription.channel, route?.id, now)) return
    this.runtime.store.transaction(() => {
      const intent = this.delivery.queue(this.runtime, scopeId, id, subscription.grantId, now, subscription.channel, 'automatic')
      this.runtime.store.db.prepare(`UPDATE v2_auto_work_subscription SET last_intent_id=?,last_report_version=?
        WHERE scope_id=? AND work_id=? AND grant_id=? AND channel=? AND active=1`)
        .run(intent.rule.id, intent.report!.version, scopeId, id, subscription.grantId, subscription.channel)
    })
  }

  private schedule(scopeId: string, id: string, nextAt: number, failures: number): void {
    this.runtime.store.db.prepare(`INSERT INTO v2_auto_work_poll VALUES (?,?,?,?)
      ON CONFLICT(scope_id,work_id) DO UPDATE SET next_at=excluded.next_at,failures=excluded.failures`)
      .run(scopeId, id, nextAt, failures)
  }
}
