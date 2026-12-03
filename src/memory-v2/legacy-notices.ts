import { createHash } from 'node:crypto'
import type { OutboundMessage } from '../contracts.ts'
import type { Fact, FactChannel } from '../facts.ts'
import { factChannels, factDelivery } from '../facts.ts'
import { INBOX_KIND } from '../inbox-kind.ts'
import { reminderOutboundId, reminderText, type LegacyReminderAttempt } from '../source.ts'
import { sourceTimestamp } from '../source-time.ts'
import { isLegacyDeleted } from './legacy.ts'
import { evaluateOpportunity, type SemanticDecision } from './semantics.ts'
import type { MemoryStore } from './store.ts'

export type LegacyOutboxStatus = 'pending' | 'sent' | 'dropped'

export interface LegacyNoticeApproval {
  scopeId: string
  recipientId: string
  grantId: string
  purpose: string
  channel: FactChannel
}

type State = 'enrolled' | 'owned' | 'attempting' | 'submitted' | 'sent' | 'dropped' | 'unknown'
type Row = {
  outbound_id: string
  fact_id: string
  approval_json: string
  content_key: string
  outbound_digest?: string | null
  state: State
  decision_json: string | null
  evaluated_at: number | null
  owner: 'legacy' | 'v2' | null
}

const schema = `
  CREATE TABLE IF NOT EXISTS v2_legacy_notice (
    outbound_id TEXT PRIMARY KEY NOT NULL,
    scope_id TEXT NOT NULL REFERENCES memory_scope(id),
    grant_id TEXT NOT NULL,
    fact_id TEXT NOT NULL,
    approval_json TEXT NOT NULL CHECK(json_valid(approval_json)),
    content_key TEXT NOT NULL,
    outbound_digest TEXT,
    state TEXT NOT NULL CHECK(state IN ('enrolled','owned','attempting','submitted','sent','dropped','unknown')),
    owner TEXT CHECK(owner IN ('legacy','v2')),
    decision_json TEXT CHECK(json_valid(decision_json)),
    evaluated_at INTEGER,
    FOREIGN KEY (scope_id,grant_id) REFERENCES memory_grant(scope_id,id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS v2_legacy_notice_fact_owner ON v2_legacy_notice(fact_id) WHERE owner='v2';
`

export class LegacyNoticeHandoff {
  constructor(
    private readonly store: MemoryStore,
    private readonly status: (id: string) => LegacyOutboxStatus | undefined,
    private readonly withdraw?: (id: string) => void,
    private readonly getFact?: (id: string) => Fact | undefined,
    options: { initialize?: boolean } = {},
  ) {
    if (options.initialize === false) return
    store.transaction(() => {
      store.db.exec(schema)
      const columns = store.db.prepare('PRAGMA table_info(v2_legacy_notice)').all()
      if (!columns.some(column => column.name === 'outbound_digest')) {
        store.db.exec('ALTER TABLE v2_legacy_notice ADD COLUMN outbound_digest TEXT')
      }
    })
  }

  /** Enrollment binds one approved legacy delivery version to one private route. */
  enroll(fact: Fact, approval: LegacyNoticeApproval, now = Date.now()): string {
    if (!eligible(fact) || !this.authorized(approval, now)) throw new Error('Legacy reminder handoff is not authorized')
    const outboundId = reminderOutboundId(fact)
    return this.store.transaction(() => {
      if (isLegacyDeleted(this.store, 'fact', fact.id)
        || (fact.eventId && isLegacyDeleted(this.store, 'event', fact.eventId))) throw new Error('Legacy reminder was deleted')
      const previous = this.row(outboundId)
      const contentKey = fingerprint(fact)
      const { scopeId, recipientId, grantId, purpose, channel } = approval
      const approvalJson = JSON.stringify({ scopeId, recipientId, grantId, purpose,
        channel: { source: channel.source, thread: channel.thread, address: { userId: channel.address.userId } } })
      if (previous) {
        if (previous.approval_json !== approvalJson || previous.content_key !== contentKey) {
          throw new Error('Legacy reminder version is already bound')
        }
        return outboundId
      }
      this.store.db.prepare(`INSERT INTO v2_legacy_notice(outbound_id,scope_id,grant_id,fact_id,approval_json,content_key,state)
        VALUES (?,?,?,?,?,?,'enrolled')`).run(outboundId, approval.scopeId, approval.grantId, fact.id, approvalJson, contentKey)
      return outboundId
    })
  }

  get(scopeId: string, outboundId: string) {
    const row = this.store.db.prepare('SELECT * FROM v2_legacy_notice WHERE scope_id=? AND outbound_id=?').get(scopeId, outboundId) as Row | undefined
    return row && { state: row.state, owner: row.owner, evaluatedAt: row.evaluated_at,
      decision: row.decision_json === null ? undefined : JSON.parse(row.decision_json) as SemanticDecision }
  }

  /** Taking ownership of any version fences subsequent versions of the same Fact. */
  hasFactOwnership(factId: string): boolean {
    return this.store.db.prepare("SELECT 1 FROM v2_legacy_notice WHERE fact_id=? AND owner='v2' LIMIT 1")
      .get(factId) !== undefined
  }

  /** A managed reminder keeps its legacy receipt and channel, with current approval checked by the channel. */
  allowsDelivery(message: OutboundMessage, now = Date.now(), previouslyClaimed = false): boolean {
    if (!message.id.startsWith(reminderPrefix)) return true
    return this.store.transaction(() => {
      const row = this.row(message.id)
      if (!row) {
        const factId = legacyReminderFactId(message.id)
        return !previouslyClaimed && !(factId && this.hasFactOwnership(factId))
      }
      if (row.owner === 'legacy' || (row.owner === null && !previouslyClaimed && !this.hasFactOwnership(row.fact_id))) return true
      if (!['attempting', 'submitted', 'unknown'].includes(row.state) || isLegacyDeleted(this.store, 'fact', row.fact_id)
        || message.kind !== 'notice' || message.ticketId !== undefined || message.attachments?.length) return false
      const approval = JSON.parse(row.approval_json) as LegacyNoticeApproval
      if (!sameChannel(message.channel, approval.channel) || !this.authorized(approval, now)) return false
      const current = this.getFact?.(row.fact_id)
      if (this.getFact && (!current || !matchesReceiptVersion(current, row))) return false
      const expected = row.outbound_digest ?? (current && outboundDigest(row.outbound_id, approval.channel, reminderText(current)))
      if (!expected || outboundDigest(message.id, message.channel, message.text) !== expected) return false
      return true
    })
  }

  /** Reads outstanding DSH receipts even after legacy marks its Fact done at submission. */
  reconcile(now = Date.now()): void {
    const outstanding = this.store.db.prepare(`SELECT notice.*, deletion.original_id IS NOT NULL AS deleted
      FROM v2_legacy_notice AS notice LEFT JOIN v2_legacy_deletion AS deletion
      ON deletion.kind='fact' AND deletion.original_id=notice.fact_id
      WHERE notice.state IN ('attempting', 'submitted', 'unknown')
        OR (deletion.original_id IS NOT NULL AND notice.state IN ('enrolled', 'owned'))`)
      .all() as unknown as (Row & { deleted: number })[]
    for (const row of outstanding) {
      let status = this.status(row.outbound_id)
      const hadPendingReceipt = status === 'pending'
      if (hadPendingReceipt && this.withdraw && (row.deleted || (row.owner === 'v2'
        && (!this.authorized(JSON.parse(row.approval_json) as LegacyNoticeApproval, now) || !this.currentReceiptVersion(row))))) {
        this.withdraw(row.outbound_id)
        status = this.status(row.outbound_id)
      }
      // DSH removes a pending receipt on withdrawal. An already running send can still recreate it.
      const unsubmittedDeletion = row.deleted && !hadPendingReceipt && ['enrolled', 'owned'].includes(row.state)
      const state = status ? receiptState(status) : unsubmittedDeletion ? 'dropped' : 'unknown'
      if (state !== row.state) this.setState(row.outbound_id, state, row.owner ?? 'legacy')
    }
  }

  handle(attempt: LegacyReminderAttempt): boolean {
    const { outboundId } = attempt
    let ownership: NonNullable<Row['owner']> | undefined
    const reserved = this.store.transaction(() => {
      const { id, eventId } = attempt.fact
      if (isLegacyDeleted(this.store, 'fact', id) || (eventId && isLegacyDeleted(this.store, 'event', eventId))) return 'hold'
      const row = this.row(outboundId)
      const previouslyOwned = attempt.previouslyOwnedFact || this.hasFactOwnership(id)
      if (!row) {
        if (!previouslyOwned) return 'legacy'
        ownership = 'v2'
        return 'hold'
      }
      const approval = JSON.parse(row.approval_json) as LegacyNoticeApproval
      const matchingVersion = eligible(attempt.fact) && fingerprint(attempt.fact) === row.content_key
        && sameChannel(attempt.channel, approval.channel)
      const current = this.status(outboundId)
      const priorOwner = row.owner ?? (previouslyOwned ? 'v2' : 'legacy')
      ownership = priorOwner
      if (current) {
        this.setState(outboundId, receiptState(current), priorOwner)
        return current !== 'dropped' && matchingVersion
          && (current === 'sent' || priorOwner === 'legacy'
            || (row.outbound_digest != null && this.authorized(approval, attempt.now))) ? 'confirm' : 'hold'
      }
      if (attempt.alreadyNotified || hasAmbiguousHistory(attempt.fact) || !['enrolled', 'owned'].includes(row.state)) {
        if (row.state !== 'sent' && row.state !== 'dropped') this.setState(outboundId, 'unknown', priorOwner)
        return 'hold'
      }

      const allowed = matchingVersion && this.authorized(approval, attempt.now)
      const dueAt = sourceTimestamp(attempt.fact.dueAt)
      const decision = evaluateOpportunity({
        intent: { id: outboundId, scope_id: approval.scopeId, source: 'explicit_request', due_at: dueAt ? Date.parse(dueAt) : undefined },
        evidence: [], now: attempt.now, authorization: allowed ? 'allowed' : 'denied',
      })
      const digest = decision.kind === 'deliver' ? outboundDigest(outboundId, approval.channel, reminderText(attempt.fact)) : null
      this.store.db.prepare(`UPDATE v2_legacy_notice SET state=?,owner=?,decision_json=?,evaluated_at=?,outbound_digest=?
        WHERE outbound_id=?`)
        .run(decision.kind === 'deliver' ? 'attempting' : 'owned', 'v2', JSON.stringify(decision), attempt.now, digest, outboundId)
      ownership = 'v2'
      return decision.kind === 'deliver' ? 'send' : 'hold'
    })
    if (reserved === 'legacy') return false
    if (ownership) attempt.claimV2(ownership === 'v2')
    if (reserved === 'confirm') attempt.confirm()
    if (reserved === 'send') {
      try { attempt.notify() } finally {
        const current = this.status(outboundId)
        this.setState(outboundId, current ? receiptState(current) : 'unknown', 'v2')
      }
    }
    return true
  }

  private row(outboundId: string): Row | undefined {
    return this.store.db.prepare('SELECT * FROM v2_legacy_notice WHERE outbound_id=?').get(outboundId) as Row | undefined
  }

  private setState(outboundId: string, state: State, owner: NonNullable<Row['owner']>): void {
    this.store.db.prepare('UPDATE v2_legacy_notice SET state=?,owner=? WHERE outbound_id=?').run(state, owner, outboundId)
  }

  private currentReceiptVersion(row: Row): boolean {
    if (!this.getFact) return true
    const fact = this.getFact(row.fact_id)
    return fact !== undefined && matchesReceiptVersion(fact, row)
  }

  private authorized(approval: LegacyNoticeApproval, now: number): boolean {
    if (!Number.isSafeInteger(now) || !privateRoute(approval.channel)) return false
    const grant = this.store.getGrant(approval.scopeId, approval.grantId)
    if (!grant || grant.operation !== 'deliver' || grant.granteeRef !== 'kairos' || grant.subjectPersonId !== approval.recipientId
      || grant.purpose !== approval.purpose || grant.validFrom > now || (grant.validTo !== undefined && grant.validTo <= now)
      || (grant.revokedAt !== undefined && grant.revokedAt <= now)
      || this.store.isEvidenceWithdrawn(approval.scopeId, grant.confirmationEvidenceId)) return false
    const restrictions = grant.restrictions
    return Boolean(restrictions && typeof restrictions === 'object' && !Array.isArray(restrictions)
      && Array.isArray(restrictions.channels) && restrictions.channels.includes(INBOX_KIND)
      && restrictions.feishuUserId === approval.channel.address.userId)
  }
}

const reminderPrefix = 'kairos-reminder:'

export function legacyReminderFactId(outboundId: string): string | undefined {
  if (!outboundId.startsWith(reminderPrefix)) return
  return /^([^:]+)(?::v\d+)?(?::[1-9]\d*)?$/u.exec(outboundId.slice(reminderPrefix.length))?.[1]
}

/** An already queued reminder can outlive the edit or cancellation of its source Fact. */
export function allowsCurrentLegacyReminder(outboundId: string, getFact: (id: string) => Fact | undefined): boolean {
  if (!outboundId.startsWith(reminderPrefix)) return true
  const factId = legacyReminderFactId(outboundId)
  const fact = factId && getFact(factId)
  if (!fact || fact.status === 'cancelled' || factDelivery(fact) !== 'notify') return false
  const currentId = reminderOutboundId(fact)
  return outboundId === currentId || (outboundId.startsWith(`${currentId}:`)
    && /^[1-9]\d*$/u.test(outboundId.slice(currentId.length + 1)))
}

function receiptState(status: LegacyOutboxStatus): State {
  return status === 'pending' ? 'submitted' : status
}

function eligible(fact: Fact): boolean {
  return directPrivateReminder(fact) && (fact.status === 'waiting' || fact.status === 'due')
}

function directPrivateReminder(fact: Fact): boolean {
  const origins = factChannels(fact)
  return factDelivery(fact) === 'notify' && (fact.interruptionPolicy ?? 'direct') === 'direct'
    && fact.audience === 'owner_private' && fact.reportId === undefined && !fact.attachments?.length
    && origins.length > 0 && origins.every(channel => channel.source === INBOX_KIND)
    && sourceTimestamp(fact.dueAt) !== undefined
}

function matchesReceiptVersion(fact: Fact, row: Row): boolean {
  return fact.id === row.fact_id && fact.status !== 'cancelled' && directPrivateReminder(fact)
    && reminderOutboundId(fact) === row.outbound_id && fingerprint(fact) === row.content_key
}

function hasAmbiguousHistory(fact: Fact): boolean {
  if (!(fact.emissions > 0)) return false
  const last = sourceTimestamp(fact.lastEmittedAt)
  const update = sourceTimestamp(fact.updatedAt)
  return fact.deliveryVersion === undefined || last === undefined || update === undefined || last >= update
}

function privateRoute(channel: FactChannel): boolean {
  const { userId } = channel.address
  return channel.source === INBOX_KIND && typeof userId === 'string' && /^ou_[A-Za-z0-9_-]+$/u.test(userId)
    && channel.thread === `feishu:user:${userId}` && Object.keys(channel.address).length === 1
}

function sameChannel(current: FactChannel | undefined, approved: FactChannel): boolean {
  return current !== undefined && privateRoute(current) && current.address.userId === approved.address.userId
}

function fingerprint(fact: Fact): string {
  return createHash('sha256').update(JSON.stringify([fact.dueAt, fact.eventId, reminderText(fact)])).digest('hex')
}

function outboundDigest(id: string, channel: FactChannel, text: string): string {
  return createHash('sha256').update(JSON.stringify([id, channel.source, channel.thread, channel.address.userId, text])).digest('hex')
}
