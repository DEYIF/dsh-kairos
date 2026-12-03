import { createHash } from 'node:crypto'
import {
  compareActor, DEFAULT_MAX_EVIDENCE_AGE_MS, episodePredatesIntent, evaluateOpportunity, matchesObservationBinding,
  type SemanticDecision, type SemanticEpisode, type SemanticEvidence, type SemanticIntent, type SemanticObservationBinding, type SemanticValue,
  type SemanticPredicate,
} from './semantics.ts'
import { MemoryStore } from './store.ts'
import type { Evidence, Grant } from './types.ts'
import type { TerminalRef, TerminalRoutes } from './terminal-routes.ts'

export interface NoticeIntent {
  rule: SemanticIntent
  basisEvidenceId: string
  basisAccess?: EvidenceAccess
  episodeId?: string
  recipientId: string
  purpose: string
  text: string
  channel: string
  revision: number
  state: 'active' | 'paused' | 'canceled'
  prerequisiteReview?: 'repaired' | 'required'
  report?: ReportActionRef
  terminal?: TerminalRef
  handoverRoute?: HandoverRoute
  inboxReminderRoute?: string
  inboxCorrection?: { evidenceId: string; occurredAt: number }
}

export interface HandoverRoute {
  scopeId: string
  purpose: string
  sourceKey: string
  endpointId: string
  sourceRevision: number
  speakerId: string
  addresseeId: string
  recipientId: string
}

export class IntentStateConflictError extends Error {}

export interface ReportActionRef {
  workId: string
  id: string
  version: number
  digest: string
  grantId: string
  automatic?: true
}

export interface EvidenceAccess {
  kind: string
  subjectIds: string[]
}

export interface StructuredSourceIdentity {
  scopeId: string
  sourceKey: string
  endpointId: string
  bindingRevision: number
}

export type ObservationBinding = Omit<SemanticObservationBinding, 'sourceKey'>

type ObservationBindingIdentity = StructuredSourceIdentity & { source: ObservationBinding['source']; purpose: string }

type StructuredState = { validUntil?: number; activityContext?: { key: string; value: SemanticValue } } & (
  | NonNullable<SemanticEvidence['connector']>
    & { unknownKeys?: readonly string[]; credentialId?: string }
  | { endpointId?: never; bindingRevision?: never; unknownKeys?: never; credentialId?: never }
)

type StoredSemanticEvidence = SemanticEvidence & {
  access?: EvidenceAccess
  purpose?: string
  credentialId?: string
  withdrawnState?: true
}

export interface NoticeAction {
  id: string
  scopeId: string
  intentId: string
  revision: number
  recipientId: string
  channel: string
  text: string
  expiresAt?: number
  report?: ReportActionRef
  terminal?: TerminalRef
  basisEvidenceId?: string
  decisionSequence?: number
}

export type ActionStatus = 'queued' | 'dispatching' | 'submitted' | 'sending' | 'sent' | 'unknown' | 'canceled'
export type DispatchNotice = (action: NoticeAction) => 'submitted' | 'sent' | Promise<'submitted' | 'sent'>

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS v2_notice_intent (
    scope_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
    due_at INTEGER, state TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (scope_id, id)
  );
  CREATE INDEX IF NOT EXISTS v2_notice_due ON v2_notice_intent(state, due_at);
  CREATE TABLE IF NOT EXISTS v2_notice_recipient_mute (
    scope_id TEXT NOT NULL, purpose TEXT NOT NULL, recipient_id TEXT NOT NULL,
    intent_id TEXT NOT NULL, muted_at INTEGER NOT NULL,
    muted INTEGER NOT NULL DEFAULT 1 CHECK(muted IN (0,1)),
    PRIMARY KEY (scope_id, purpose, recipient_id, intent_id),
    FOREIGN KEY (scope_id,intent_id) REFERENCES v2_notice_intent(scope_id,id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_notice_recipient_purpose_mute (
    scope_id TEXT NOT NULL, purpose TEXT NOT NULL, recipient_id TEXT NOT NULL, muted_at INTEGER NOT NULL,
    muted INTEGER NOT NULL CHECK(muted IN (0,1)), PRIMARY KEY(scope_id,purpose,recipient_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_temporary_standing_permission (
    scope_id TEXT NOT NULL, intent_id TEXT NOT NULL, evidence_id TEXT NOT NULL,
    valid_from INTEGER NOT NULL, valid_until INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (scope_id, intent_id, evidence_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_semantic_observation (
    scope_id TEXT NOT NULL, episode_id TEXT NOT NULL, evidence_id TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (scope_id, episode_id, evidence_id)
  );
  CREATE TABLE IF NOT EXISTS v2_episode_context (
    scope_id TEXT NOT NULL, episode_id TEXT NOT NULL, last_event_at INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (scope_id, episode_id)
  );
  CREATE TABLE IF NOT EXISTS v2_episode_closure (
    scope_id TEXT NOT NULL REFERENCES memory_scope(id), episode_id TEXT NOT NULL,
    ended_at INTEGER NOT NULL, recorded_at INTEGER NOT NULL,
    PRIMARY KEY (scope_id, episode_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_notice_decision (
    scope_id TEXT NOT NULL, intent_id TEXT NOT NULL, occurrence_id TEXT NOT NULL,
    sequence INTEGER NOT NULL, evaluated_at INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (scope_id, intent_id, occurrence_id, sequence)
  );
  CREATE TABLE IF NOT EXISTS v2_notice_action (
    id TEXT PRIMARY KEY NOT NULL, scope_id TEXT NOT NULL, intent_id TEXT NOT NULL,
    occurrence_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL,
    attempted INTEGER NOT NULL DEFAULT 0, terminal_uncertain INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS v2_notice_queue ON v2_notice_action(status, scope_id);
`

type PayloadRow = { payload: string }
function payload<T>(row: PayloadRow): T { return JSON.parse(row.payload) as T }

export class MemoryRuntime {
  private structuredSourceCurrent?: (source: StructuredSourceIdentity) => boolean
  private observationBindingCurrent?: (binding: ObservationBindingIdentity) => boolean
  private handoverRouteCurrent?: (route: HandoverRoute) => boolean

  constructor(
    readonly store: MemoryStore,
    readonly mode: 'shadow' | 'active',
    private readonly reportAllowed?: (intent: NoticeIntent, now: number) => boolean,
    private readonly routes?: TerminalRoutes,
  ) {
    store.db.exec(SCHEMA)
    const columns = store.db.prepare('PRAGMA table_info(v2_notice_action)').all()
    if (!columns.some(column => column.name === 'attempted')) {
      store.db.exec("ALTER TABLE v2_notice_action ADD COLUMN attempted INTEGER NOT NULL DEFAULT 1")
    }
    if (!columns.some(column => column.name === 'terminal_uncertain')) {
      store.db.exec('ALTER TABLE v2_notice_action ADD COLUMN terminal_uncertain INTEGER NOT NULL DEFAULT 0')
    }
    const muteColumns = store.db.prepare('PRAGMA table_info(v2_notice_recipient_mute)').all()
    if (!muteColumns.some(column => column.name === 'muted')) {
      store.db.exec('ALTER TABLE v2_notice_recipient_mute ADD COLUMN muted INTEGER NOT NULL DEFAULT 1 CHECK(muted IN (0,1))')
    }
  }

  setStructuredSourceCurrent(check: (source: StructuredSourceIdentity) => boolean): void {
    this.structuredSourceCurrent = check
  }

  private structuredCredentialCurrent?: (source: StructuredSourceIdentity, credentialId?: string) => boolean

  setStructuredCredentialCurrent(check: (source: StructuredSourceIdentity, credentialId?: string) => boolean): void {
    this.structuredCredentialCurrent = check
  }

  setObservationBindingCurrent(check: (binding: ObservationBindingIdentity) => boolean): void {
    this.observationBindingCurrent = check
  }

  setHandoverRouteCurrent(check: (route: HandoverRoute) => boolean): void {
    this.handoverRouteCurrent = check
  }

  terminalFor(scopeId: string, recipientId: string, channel: string, destination?: string): TerminalRef | undefined {
    const route = this.routes?.find(scopeId, recipientId, channel)
    if (route && (destination === undefined || route.destination === destination)) return { id: route.id, revision: route.revision }
  }

  putIntent(input: NoticeIntent): void {
    const { scope_id: scopeId } = input.rule
    const terminal = input.terminal ?? this.terminalFor(scopeId, input.recipientId, input.channel)
    if (input.channel !== 'local-file' && !terminal) throw new Error('No approved terminal binding for notice')
    const intent = terminal ? { ...input, terminal } : input
    const { id, due_at: dueAt } = intent.rule
    this.store.transaction(() => {
      if (!this.store.getEvidence(scopeId, intent.basisEvidenceId)) throw new Error('Unknown intent basis evidence')
      if (!this.store.getPerson(scopeId, intent.recipientId)) throw new Error('Unknown intent recipient')
      const current = this.getIntent(scopeId, id)
      if ((intent.state === 'active' && intent.prerequisiteReview === 'required')
        || (current?.prerequisiteReview === 'required' && intent.prerequisiteReview !== 'required')) {
        throw new IntentStateConflictError('The reminder prerequisites require review')
      }
      if (current && intent.revision <= current.revision) {
        if (JSON.stringify(current) === JSON.stringify(intent)) return
        throw new Error('Stale intent revision')
      }
      this.store.db.prepare(`
        INSERT INTO v2_notice_intent VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope_id, id) DO UPDATE SET revision=excluded.revision, due_at=excluded.due_at,
          state=excluded.state, payload=excluded.payload
      `).run(scopeId, id, intent.revision, dueAt ?? null, intent.state, JSON.stringify(intent))
      this.store.db.prepare(`UPDATE v2_notice_action SET status='canceled'
        WHERE scope_id=? AND intent_id=? AND status='queued'`).run(scopeId, id)
    })
  }

  getIntent(scopeId: string, id: string): NoticeIntent | undefined {
    const row = this.store.db.prepare('SELECT payload FROM v2_notice_intent WHERE scope_id=? AND id=?')
      .get(scopeId, id) as PayloadRow | undefined
    return row && payload<NoticeIntent>(row)
  }

  listRecipientNotices(scopeId: string, recipientId: string, purpose: string): Array<{ intent: NoticeIntent; muted: boolean }> {
    const rows = this.store.db.prepare(`
      SELECT notice.payload, EXISTS (
        SELECT 1 FROM v2_notice_recipient_mute AS mute
        WHERE mute.scope_id=notice.scope_id AND mute.intent_id=notice.id AND mute.recipient_id=? AND mute.purpose=?
          AND mute.muted=1
      ) AS muted
      FROM v2_notice_intent AS notice WHERE notice.scope_id=? AND notice.state IN ('active','paused')
        AND json_extract(notice.payload,'$.recipientId')=? AND json_extract(notice.payload,'$.purpose')=?
        AND json_type(notice.payload,'$.report') IS NULL
      ORDER BY notice.rowid DESC
    `).all(recipientId, purpose, scopeId, recipientId, purpose) as Array<PayloadRow & { muted: number }>
    return rows.map(row => ({ intent: payload<NoticeIntent>(row), muted: row.muted === 1 }))
  }

  setRecipientNoticeMuted(scopeId: string, id: string, recipientId: string, purpose: string, muted: boolean, now: number,
    requestedAt = now): { muted: boolean; stale: boolean; withdrawnActionIds: string[] } | undefined {
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(requestedAt) || requestedAt < 0 || requestedAt > now + 5_000) return
    return this.store.transaction(() => {
      const current = this.getIntent(scopeId, id)
      if (!current || current.recipientId !== recipientId || current.purpose !== purpose || current.report
        || current.state === 'canceled' || (current.rule.valid_until !== undefined && current.rule.valid_until <= now)) return
      const db = this.store.db
      const prior = db.prepare(`SELECT muted, muted_at FROM v2_notice_recipient_mute
        WHERE scope_id=? AND purpose=? AND recipient_id=? AND intent_id=?`)
        .get(scopeId, purpose, recipientId, id) as { muted: number; muted_at: number } | undefined
      // A pause wins if the source cannot order two opposite requests at the same millisecond.
      if (prior && (requestedAt < prior.muted_at || (requestedAt === prior.muted_at && prior.muted === 1 && !muted))) {
        return { muted: prior.muted === 1, stale: true, withdrawnActionIds: [] }
      }
      if (prior?.muted_at === requestedAt && prior.muted === Number(muted)) return { muted, stale: false, withdrawnActionIds: [] }
      db.prepare(`INSERT INTO v2_notice_recipient_mute (scope_id,purpose,recipient_id,intent_id,muted_at,muted)
        VALUES (?,?,?,?,?,?) ON CONFLICT(scope_id,purpose,recipient_id,intent_id)
        DO UPDATE SET muted_at=excluded.muted_at,muted=excluded.muted`)
        .run(scopeId, purpose, recipientId, id, requestedAt, Number(muted))
      const withdrawnActionIds = muted && prior?.muted !== 1 ? db.prepare(`UPDATE v2_notice_action SET status='canceled'
        WHERE scope_id=? AND intent_id=? AND terminal_uncertain=0
        AND status IN ('queued','dispatching','submitted','unknown') AND json_extract(payload,'$.recipientId')=?
        AND json_extract(payload,'$.revision')=? RETURNING id`)
        .all(scopeId, id, recipientId, current.revision).map(row => String(row.id)) : []
      return { muted, stale: false, withdrawnActionIds }
    })
  }

  setRecipientPurposeMuted(scopeId: string, recipientId: string, purpose: string, muted: boolean, requestedAt: number): string[] {
    return this.store.transaction(() => {
      const db = this.store.db
      const update = db.prepare(`INSERT INTO v2_notice_recipient_purpose_mute VALUES (?,?,?,?,?)
        ON CONFLICT(scope_id,purpose,recipient_id) DO UPDATE SET muted_at=excluded.muted_at,muted=excluded.muted
        WHERE excluded.muted_at>muted_at OR (excluded.muted_at=muted_at AND excluded.muted>muted)`)
        .run(scopeId, purpose, recipientId, requestedAt, Number(muted))
      if (!muted || !update.changes) return []
      return db.prepare(`UPDATE v2_notice_action AS action SET status='canceled'
        WHERE action.scope_id=? AND action.terminal_uncertain=0
          AND action.status IN ('queued','dispatching','submitted','unknown')
          AND json_extract(action.payload,'$.recipientId')=? AND EXISTS (
            SELECT 1 FROM v2_notice_intent AS intent WHERE intent.scope_id=action.scope_id AND intent.id=action.intent_id
            AND intent.revision=json_extract(action.payload,'$.revision') AND json_extract(intent.payload,'$.purpose')=?
            AND json_type(intent.payload,'$.report') IS NULL
          ) RETURNING id`).all(scopeId, recipientId, purpose).map(row => String(row.id))
    })
  }

  recipientPurposeMuted(scopeId: string, recipientId: string, purpose: string): boolean {
    return Boolean(this.store.db.prepare(`SELECT 1 FROM v2_notice_recipient_purpose_mute
      WHERE scope_id=? AND purpose=? AND recipient_id=? AND muted=1`).get(scopeId, purpose, recipientId))
  }

  setIntentState(scopeId: string, id: string, expectedRevision: number, state: NoticeIntent['state']) {
    return this.store.transaction(() => {
      const current = this.getIntent(scopeId, id)
      if (!current) throw new Error('Unknown notice intent')
      if (current.revision !== expectedRevision || (current.state === 'canceled' && current.state !== state)) {
        throw new IntentStateConflictError('The reminder state has changed')
      }
      if (current.prerequisiteReview === 'required' && state === 'active') {
        throw new IntentStateConflictError('The reminder prerequisites require review')
      }
      if (current.state === state) return { id, revision: current.revision, state, withdrawnActionIds: [] }
      const withdrawnActionIds = this.store.db.prepare(`UPDATE v2_notice_action SET status='canceled'
        WHERE scope_id=? AND intent_id=? AND terminal_uncertain=0
          AND status IN ('queued','dispatching','submitted','unknown')
        RETURNING id`).all(scopeId, id).map(row => String(row.id))
      const revision = current.revision + 1
      this.putIntent({ ...current, state, revision })
      return { id, revision, state, withdrawnActionIds }
    })
  }

  reviseInboxClock(current: NoticeIntent, correction: Evidence & { occurredFrom: number }, route: string,
    dueAt: number | undefined, now: number,
    receiptStatus?: (id: string) => 'pending' | 'sent' | 'dropped' | undefined): string[] | undefined {
    const { scope_id: scopeId, id } = current.rule
    return this.store.transaction(() => {
      const original = this.store.getEvidence(scopeId, current.basisEvidenceId)
      const sourceTime = current.inboxCorrection?.occurredAt ?? original?.occurredFrom
      if (this.getIntent(scopeId, id)?.revision !== current.revision || current.state === 'canceled'
        || current.rule.due_at === undefined || usesEpisode(current) || sourceTime === undefined
        || this.store.isEvidenceWithdrawn(scopeId, current.basisEvidenceId)
        || correction.occurredFrom <= sourceTime || correction.occurredFrom > now
        || (dueAt !== undefined && (!Number.isSafeInteger(dueAt) || dueAt <= now || !this.allowed(current, now, true)))) return
      const actions = this.store.db.prepare(`SELECT id, status, terminal_uncertain FROM v2_notice_action
        WHERE scope_id=? AND intent_id=? AND (status<>'canceled' OR terminal_uncertain=1)`)
        .all(scopeId, id) as { id: string; status: ActionStatus; terminal_uncertain: number }[]
      if (actions.some(action => action.terminal_uncertain || ['sent', 'sending', 'unknown'].includes(action.status)
        || ((action.status === 'submitted' || action.status === 'dispatching')
          && !['pending', 'dropped'].includes(receiptStatus?.(action.id) ?? '')))) return
      if (dueAt !== undefined && dueAt !== current.rule.due_at && this.store.db.prepare(`SELECT 1 FROM v2_notice_action
        WHERE scope_id=? AND intent_id=? AND occurrence_id=? AND attempted=1`).get(scopeId, id, `clock:${dueAt}`)) return
      this.store.appendEvidence({ ...correction, parentIds: [current.basisEvidenceId] })
      const inboxCorrection = { evidenceId: correction.id, occurredAt: correction.occurredFrom }
      if (dueAt === current.rule.due_at) {
        this.store.db.prepare('UPDATE v2_notice_intent SET payload=? WHERE scope_id=? AND id=?')
          .run(JSON.stringify({ ...current, inboxReminderRoute: route, inboxCorrection }), scopeId, id)
        return []
      }
      const withdrawn = this.withdrawPendingRevisionActions(scopeId, id, current.revision)
      this.putIntent({ ...current, revision: current.revision + 1,
        state: dueAt === undefined ? 'canceled' : current.state,
        rule: { ...current.rule, due_at: dueAt ?? current.rule.due_at }, inboxReminderRoute: route, inboxCorrection })
      return withdrawn
    })
  }

  /** Applies a source-reconciled condition set, or pauses an unrepairable standing personal rule. */
  reconcilePersonalPrerequisites(scopeId: string, id: string, expectedRevision: number,
    when?: readonly SemanticPredicate[], prospectiveFrom?: number): string[] {
    return this.store.transaction(() => {
      const current = this.getIntent(scopeId, id)
      if (!current || current.revision !== expectedRevision || current.prerequisiteReview
        || current.state === 'canceled' || current.report || current.rule.source !== 'explicit_request'
        || current.rule.actor?.person_id !== current.recipientId || current.episodeId !== undefined
        || current.rule.due_at !== undefined || !current.rule.when?.length || when?.length === 0) return []

      const intent: NoticeIntent = {
        ...current,
        rule: {
          ...current.rule, ...(when && { when }),
          ...(prospectiveFrom !== undefined && current.rule.valid_from === undefined
            && { valid_from: prospectiveFrom, future_episodes_only: true }),
        },
        ...(when ? { prerequisiteReview: 'repaired' as const }
          : { state: 'paused' as const, prerequisiteReview: 'required' as const }),
      }
      return this.saveReconciledPersonalIntent(intent)
    })
  }

  /** The original native projection establishes the request's effective time. */
  reconcilePersonalProspectiveStart(scopeId: string, id: string, expectedRevision: number, prospectiveFrom: number): string[] {
    return this.store.transaction(() => {
      const current = this.getIntent(scopeId, id)
      if (!current || current.revision !== expectedRevision || current.state === 'canceled'
        || current.rule.source !== 'explicit_request' || current.rule.valid_from !== undefined
        || !Number.isSafeInteger(prospectiveFrom) || prospectiveFrom < 0) return []
      return this.saveReconciledPersonalIntent({
        ...current, rule: { ...current.rule, valid_from: prospectiveFrom, future_episodes_only: true },
      })
    })
  }

  private saveReconciledPersonalIntent(intent: NoticeIntent): string[] {
    const { scope_id: scopeId, id } = intent.rule
    const revision = intent.revision + 1
    this.store.db.prepare('UPDATE v2_notice_intent SET revision=?, state=?, payload=? WHERE scope_id=? AND id=?')
      .run(revision, intent.state, JSON.stringify({ ...intent, revision }), scopeId, id)
    return this.withdrawPendingRevisionActions(scopeId, id, intent.revision)
  }

  /** The projection has verified the linked dialogue and resolved the new exception predicates. */
  reviseStandingExceptions(scopeId: string, id: string, expectedRevision: number, basisEvidenceId: string,
    exceptions: readonly (readonly SemanticPredicate[])[]): { intent: NoticeIntent; withdrawnActionIds: string[] } | undefined {
    return this.store.transaction(() => {
      const current = this.getIntent(scopeId, id)
      if (!current || current.revision !== expectedRevision || current.state === 'canceled'
        || current.rule.source !== 'ambient_claim' || current.episodeId !== undefined || current.report
        || !current.rule.when?.length || basisEvidenceId === current.basisEvidenceId
        || !this.store.getEvidence(scopeId, basisEvidenceId, false)
        || this.store.isEvidenceWithdrawn(scopeId, current.basisEvidenceId)
        || this.store.isEvidenceWithdrawn(scopeId, basisEvidenceId)) return

      const intent: NoticeIntent = {
        ...current, basisEvidenceId, revision: current.revision + 1,
        rule: { ...current.rule, exceptions },
      }
      this.store.db.prepare('UPDATE v2_notice_intent SET revision=?, payload=? WHERE scope_id=? AND id=?')
        .run(intent.revision, JSON.stringify(intent), scopeId, id)
      return { intent, withdrawnActionIds: this.withdrawPendingRevisionActions(scopeId, id, current.revision) }
    })
  }

  private withdrawPendingRevisionActions(scopeId: string, id: string, revision: number): string[] {
    return this.store.db.prepare(`UPDATE v2_notice_action SET status='canceled'
      WHERE scope_id=? AND intent_id=? AND terminal_uncertain=0
        AND status IN ('queued','dispatching','submitted','unknown') AND json_extract(payload,'$.revision')<=?
      RETURNING id`).all(scopeId, id, revision).map(row => String(row.id))
  }

  /** The linked dialogue has established or reversed a permission for this exact standing rule. */
  addTemporaryStandingPermission(scopeId: string, id: string, expectedRevision: number,
    evidenceId: string, access: EvidenceAccess, from: number, until: number, now: number,
    effect: 'allow' | 'revoke' = 'allow'): string[] {
    return this.store.transaction(() => {
      const intent = this.getIntent(scopeId, id)
      if (!intent || intent.revision !== expectedRevision || intent.state === 'canceled'
        || intent.rule.source !== 'ambient_claim' || intent.episodeId !== undefined || !intent.rule.when?.length
        || !Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from > now || until <= now
        || evidenceId === intent.basisEvidenceId || !this.store.getEvidence(scopeId, evidenceId, false)
        || !this.canRemember(intent, evidenceId, access, now) || !this.allowed(intent, now, true)) return []
      const permission = { recipientId: intent.recipientId, purpose: intent.purpose,
        textDigest: createHash('sha256').update(intent.text).digest('hex'), effect, access }
      const previousPermission = effect === 'revoke' ? this.currentTemporaryStandingPermission(intent, now) : undefined
      const inserted = this.store.db.prepare(
        'INSERT INTO v2_temporary_standing_permission VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING',
      ).run(scopeId, id, evidenceId, from, until, JSON.stringify(permission))
      if (!inserted.changes) return []
      const currentPermission = this.currentTemporaryStandingPermission(intent, now)
      if (effect === 'revoke') {
        if (previousPermission && !currentPermission && intent.state === 'active') {
          for (const episode of this.recentEpisodes(intent.rule, now)) {
            if (compareActor(intent.rule.actor, episode.actor) !== 'match') continue
            this.evaluate(intent, episode.id, now, this.episodeEvidence(scopeId, episode.id), episode)
          }
        }
        return []
      }
      if (this.mode !== 'active' || currentPermission?.evidenceId !== evidenceId) return []
      const rows = this.store.db.prepare(`
        UPDATE v2_notice_action SET status='canceled'
        WHERE scope_id=? AND intent_id=? AND terminal_uncertain=0 AND json_extract(payload,'$.revision')=?
          AND status IN ('queued','dispatching','submitted','unknown')
        RETURNING id, occurrence_id
      `).all(scopeId, id, intent.revision)
      for (const row of rows) this.recordDecision(intent, String(row.occurrence_id), now, temporaryPermissionDecision(evidenceId))
      return rows.map(row => String(row.id))
    })
  }

  currentTemporaryStandingPermission(intent: NoticeIntent, now: number): { evidenceId: string; validUntil: number } | undefined {
    if (intent.handoverRoute || intent.rule.source !== 'ambient_claim' || intent.episodeId !== undefined) return
    const rows = this.store.db.prepare(`
      SELECT evidence_id AS evidenceId,valid_until AS validUntil,payload FROM v2_temporary_standing_permission
      WHERE scope_id=? AND intent_id=? AND valid_from<=? AND valid_until>?
      ORDER BY valid_from DESC,CASE WHEN json_extract(payload,'$.effect')='revoke' THEN 0 ELSE 1 END,evidence_id
    `).all(intent.rule.scope_id, intent.rule.id, now, now) as (PayloadRow & { evidenceId: string; validUntil: number })[]
    if (!rows.length) return
    const currentDigest = createHash('sha256').update(intent.text).digest('hex')
    for (const row of rows) {
      const { recipientId, purpose, textDigest, effect, access } = payload<{
        recipientId: string; purpose: string; textDigest: string; effect?: 'allow' | 'revoke'; access: EvidenceAccess
      }>(row)
      if (recipientId !== intent.recipientId || purpose !== intent.purpose || textDigest !== currentDigest
        || !this.canRemember(intent, row.evidenceId, access, now)) continue
      return effect === 'revoke' ? undefined : { evidenceId: row.evidenceId, validUntil: row.validUntil }
    }
  }

  /** A trusted end event is final for this occurrence. Duplicate and later end events are idempotent. */
  closeEpisode(scopeId: string, episodeId: string, endedAt: number, now = Date.now()): SemanticDecision[] {
    if (!episodeId.trim() || !Number.isSafeInteger(endedAt) || !Number.isSafeInteger(now) || endedAt > now) {
      throw new RangeError('Invalid episode end')
    }
    return this.store.transaction(() => {
      const result = this.store.db.prepare(`INSERT INTO v2_episode_closure VALUES(?, ?, ?, ?)
        ON CONFLICT(scope_id,episode_id) DO UPDATE SET ended_at=excluded.ended_at,recorded_at=excluded.recorded_at
        WHERE excluded.ended_at<v2_episode_closure.ended_at`).run(scopeId, episodeId, endedAt, now)
      if (!result.changes) return []

      const impacted = this.store.db.prepare(`SELECT intent.payload FROM v2_notice_intent AS intent
        WHERE intent.scope_id=? AND intent.state='active' AND (
          json_extract(intent.payload,'$.episodeId')=? OR EXISTS (
            SELECT 1 FROM v2_notice_decision AS decision WHERE decision.scope_id=intent.scope_id
              AND decision.intent_id=intent.id AND decision.occurrence_id=?
              AND json_extract(decision.payload,'$.revision')=intent.revision
          )
        )`).all(scopeId, episodeId, episodeId) as PayloadRow[]
      const closed: SemanticDecision = { kind: 'silent', reason: 'episode_outside_validity', evidence_ids: [] }
      const decisions = impacted.map(row => payload<NoticeIntent>(row)).filter(intent =>
        usesEpisode(intent) && (intent.episodeId === undefined || intent.episodeId === episodeId),
      ).map(intent => {
        this.recordDecision(intent, episodeId, now, closed)
        return closed
      })

      if (this.mode === 'active') {
        // Conditioned receipts and clock-only receipts share the occurrence column in older profiles.
        this.store.db.prepare(`UPDATE v2_notice_action AS action SET status='canceled'
          WHERE action.scope_id=? AND action.occurrence_id=? AND action.terminal_uncertain=0
            AND action.status IN ('queued','dispatching','submitted','unknown') AND EXISTS (
              SELECT 1 FROM v2_notice_decision AS decision WHERE decision.scope_id=action.scope_id
                AND decision.intent_id=action.intent_id AND decision.occurrence_id=action.occurrence_id
                AND json_extract(decision.payload,'$.revision')=json_extract(action.payload,'$.revision')
                AND json_extract(decision.payload,'$.result.reason')='conditions_supported'
            )`).run(scopeId, episodeId)
      }
      return decisions
    })
  }

  private episodeClosed(scopeId: string, episodeId: string): boolean {
    return this.store.db.prepare('SELECT 1 FROM v2_episode_closure WHERE scope_id=? AND episode_id=?')
      .get(scopeId, episodeId) !== undefined
  }

  /** The observation already belongs to a checked connector scope. Derive provenance from the evidence graph. */
  recordObservation(
    input: Evidence, episode: SemanticEpisode, facts: SemanticEvidence['facts'], now: number,
    authorization?: { access: EvidenceAccess; purpose: string; structuredState?: StructuredState; observationBinding?: ObservationBinding },
    canceledActions?: string[],
  ): SemanticDecision[] {
    if (input.scopeId !== episode.scope_id) throw new Error('Evidence and episode scopes differ')
    if (episode.actor?.person_id && !this.store.getPerson(input.scopeId, episode.actor.person_id)) {
      throw new Error('Unknown episode participant')
    }
    return this.store.transaction(() => {
      if (this.episodeClosed(episode.scope_id, episode.id)) return []
      const { evidence } = this.store.appendEvidence(input)
      if (evidence.id !== input.id || this.store.isEvidenceWithdrawn(input.scopeId, evidence.id)) return []
      const { structuredState: structured, observationBinding } = authorization ?? {}
      const activityContext = structured?.activityContext
      const observation: StoredSemanticEvidence = {
        id: evidence.id,
        scope_id: evidence.scopeId,
        episode_id: episode.id,
        person_id: episode.actor?.person_id,
        event_at: evidence.occurredFrom ?? episode.event_at,
        roots: this.roots(evidence),
        facts: facts.filter(fact => fact.refutationOnly !== true
          || (authorization?.access.kind === 'connector' && fact.truth === false)).map(({ scheduledContext: _internal, ...fact }) =>
          activityContext && fact.truth === true && fact.key === activityContext.key && fact.value === activityContext.value
            ? { ...fact, scheduledContext: true as const } : fact),
        ...(authorization && { access: authorization.access, purpose: authorization.purpose }),
        ...(observationBinding && { observationBinding: { ...observationBinding, sourceKey: evidence.sourceKey } }),
        ...(structured && { state_source: evidence.sourceKey, valid_until: structured.validUntil }),
        ...(structured?.endpointId !== undefined && {
          connector: { endpointId: structured.endpointId, bindingRevision: structured.bindingRevision },
          ...(structured.credentialId && { credentialId: structured.credentialId }),
          ...(structured.unknownKeys?.length && { unknown_keys: structured.unknownKeys }),
        }),
      }
      const stored = this.store.db.prepare(`
        INSERT INTO v2_semantic_observation VALUES(?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(evidence.scopeId, episode.id, evidence.id, JSON.stringify(observation))
      if (!stored.changes) return []
      this.store.db.prepare(`
        INSERT INTO v2_episode_context VALUES(?, ?, ?, ?)
        ON CONFLICT(scope_id, episode_id) DO UPDATE SET last_event_at=excluded.last_event_at, payload=excluded.payload
        WHERE excluded.last_event_at>=v2_episode_context.last_event_at
      `).run(episode.scope_id, episode.id, episode.event_at, JSON.stringify(episode))
      const current = this.store.db.prepare('SELECT payload FROM v2_episode_context WHERE scope_id=? AND episode_id=?')
        .get(episode.scope_id, episode.id) as PayloadRow
      return this.evaluateEpisode(payload<SemanticEpisode>(current), now, canceledActions)
    })
  }

  evaluateEpisode(episode: SemanticEpisode, now: number, canceledActions?: string[]): SemanticDecision[] {
    if (this.episodeClosed(episode.scope_id, episode.id)) return []
    const evidence = this.episodeEvidence(episode.scope_id, episode.id)
    return this.episodeIntents(episode).map(intent => this.evaluate(intent, episode.id, now, evidence, episode, canceledActions))
  }

  observationPredicateHints(
    episode: SemanticEpisode, purpose: string, now: number, accept?: (predicate: SemanticPredicate) => boolean,
    binding?: SemanticObservationBinding,
  ): SemanticPredicate[] {
    if (this.episodeClosed(episode.scope_id, episode.id) || episode.event_at > now
      || (episode.ends_at !== undefined && now >= episode.ends_at)) return []
    const currentBinding = binding && this.observationBindingCurrent?.({
      ...binding, scopeId: episode.scope_id, purpose,
    }) === true ? binding : undefined
    const hints = new Map<string, SemanticPredicate>()
    for (const intent of this.episodeIntents(episode)) {
      const { rule } = intent
      if (intent.purpose !== purpose || compareActor(rule.actor, episode.actor) !== 'match'
        || ((!rule.actor?.person_id && !rule.actor?.role) && intent.recipientId !== episode.actor?.person_id)
        || episodePredatesIntent(episode, rule)
        || (rule.valid_until !== undefined && now >= rule.valid_until) || !this.allowed(intent, now)
        || this.currentTemporaryStandingPermission(intent, now)) continue
      for (const predicate of [...(rule.when ?? []), ...(rule.exceptions ?? []).flat()]) {
        if (predicate.connector || (accept && !accept(predicate))) continue
        if (predicate.observation && !matchesObservationBinding(predicate.observation, currentBinding)) continue
        const key = JSON.stringify([predicate.key, predicate.value])
        const previous = hints.get(key)
        if (!previous || predicate.exclusive) hints.set(key, predicate)
        if (hints.size >= 24) return [...hints.values()]
      }
    }
    return [...hints.values()]
  }

  private episodeIntents(episode: SemanticEpisode): NoticeIntent[] {
    const rows = this.store.db.prepare(`SELECT payload FROM v2_notice_intent WHERE scope_id=? AND state='active'`)
      .all(episode.scope_id) as PayloadRow[]
    return rows.map(row => payload<NoticeIntent>(row))
      .filter(usesEpisode)
      .filter(intent => intent.episodeId === undefined || intent.episodeId === episode.id)
      .filter(intent => !intent.handoverRoute || intent.recipientId === episode.actor?.person_id)
  }

  evaluateDue(now: number): SemanticDecision[] {
    const rows = this.store.db.prepare(`SELECT payload FROM v2_notice_intent WHERE state='active' AND due_at<=?`)
      .all(now) as PayloadRow[]
    return rows.map(row => payload<NoticeIntent>(row))
      .filter(intent => intent.rule.valid_until === undefined || intent.rule.valid_until > now)
      .flatMap(intent => {
        if (!usesEpisode(intent)) {
          return [this.evaluate(intent, 'clock:' + intent.rule.due_at, now, [])]
        }
        return this.recentEpisodes(intent.rule, now)
          .filter(episode => intent.episodeId === undefined || intent.episodeId === episode.id)
          .map(episode => this.evaluate(intent, episode.id, now, this.episodeEvidence(intent.rule.scope_id, episode.id), episode))
      })
  }

  private recentEpisodes(rule: SemanticIntent, now: number): SemanticEpisode[] {
    const age = rule.max_evidence_age_ms ?? DEFAULT_MAX_EVIDENCE_AGE_MS
    const rows = this.store.db.prepare(`SELECT context.payload FROM v2_episode_context AS context
      WHERE context.scope_id=? AND context.last_event_at>=? AND NOT EXISTS (
        SELECT 1 FROM v2_episode_closure AS closure WHERE closure.scope_id=context.scope_id AND closure.episode_id=context.episode_id
      ) ORDER BY context.last_event_at DESC`).all(rule.scope_id, now - age) as PayloadRow[]
    return rows.map(row => payload<SemanticEpisode>(row))
  }

  private episodeEvidence(scopeId: string, episodeId: string): StoredSemanticEvidence[] {
    const rows = this.store.db.prepare(`SELECT payload FROM v2_semantic_observation WHERE scope_id=? AND episode_id=?`)
      .all(scopeId, episodeId) as PayloadRow[]
    return rows.map(row => payload<StoredSemanticEvidence>(row))
  }

  /** Redact observations while retaining the ordering of confirmed structured fields. */
  withdrawObservations(scopeId: string, evidenceIds: readonly string[]): void {
    const { db } = this.store
    const rows = db.prepare(`SELECT episode_id,payload FROM v2_semantic_observation
      WHERE scope_id=? AND evidence_id IN (SELECT value FROM json_each(?))`)
      .all(scopeId, JSON.stringify(evidenceIds)) as (PayloadRow & { episode_id: string })[]
    const remove = db.prepare('DELETE FROM v2_semantic_observation WHERE scope_id=? AND episode_id=? AND evidence_id=?')
    const redact = db.prepare('UPDATE v2_semantic_observation SET payload=? WHERE scope_id=? AND episode_id=? AND evidence_id=?')
    for (const row of rows) {
      const item = payload<StoredSemanticEvidence>(row)
      const { id, scope_id, episode_id, person_id, event_at, state_source, connector, purpose } = item
      if (!state_source || !connector || !purpose || !person_id || episode_id !== row.episode_id || scope_id !== scopeId) {
        remove.run(scopeId, row.episode_id, id)
        continue
      }
      const marker: StoredSemanticEvidence = { id, scope_id, episode_id, person_id, event_at, state_source, connector, purpose,
        facts: [], roots: [], unknown_keys: observationFields(item), withdrawnState: true }
      redact.run(JSON.stringify(marker), scopeId, row.episode_id, id)
    }
  }

  private usableObservations(intent: NoticeIntent, observed: StoredSemanticEvidence[], now: number): StoredSemanticEvidence[] {
    return observed.filter(item => this.canUseObservation(intent, item, now)
      && (!intent.handoverRoute || item.event_at >= (intent.rule.valid_from ?? Infinity))).map(item => {
      if (item.withdrawnState || !item.connector || !item.state_source || (this.structuredCredentialCurrent === undefined && !item.credentialId)
        || (!item.credentialId && item.facts.length > 0 && item.facts.every(fact => fact.scheduledContext === true))
        || this.structuredCredentialCurrent?.({ scopeId: item.scope_id, sourceKey: item.state_source, ...item.connector }, item.credentialId)) return item
      // An inaccessible update loses its facts but still supersedes older readings of these fields on the same binding.
      return { ...item, facts: [], unknown_keys: observationFields(item) }
    })
  }

  private assessOpportunity(intent: NoticeIntent, now: number, authorization: 'allowed' | 'denied',
    evidence: StoredSemanticEvidence[], episode?: SemanticEpisode): SemanticDecision {
    return evaluateOpportunity({
      intent: intent.rule, episode, evidence, now, authorization,
      ...(intent.handoverRoute && { min_independent_sources: 1 }),
    })
  }

  private evaluate(intent: NoticeIntent, occurrence: string, now: number, observed: StoredSemanticEvidence[],
    episode?: SemanticEpisode, canceledActions?: string[]): SemanticDecision {
    const { scope_id: scopeId, id } = intent.rule
    return this.store.transaction(() => {
      if (episode && this.episodeClosed(scopeId, occurrence)) {
        const closed: SemanticDecision = { kind: 'silent', reason: 'episode_outside_validity', evidence_ids: [] }
        this.recordDecision(intent, occurrence, now, closed)
        return closed
      }
      const evidence = this.usableObservations(intent, observed, now)
      const authorized = this.allowed(intent, now)
      const permissionId = authorized && episode?.scope_id === scopeId && compareActor(intent.rule.actor, episode.actor) === 'match'
        ? this.currentTemporaryStandingPermission(intent, now)?.evidenceId : undefined
      let result = permissionId ? temporaryPermissionDecision(permissionId)
        : this.assessOpportunity(intent, now, authorized ? 'allowed' : 'denied', evidence, episode)
      if (result.kind === 'deliver' && intent.handoverRoute && this.hasHandoverAction(scopeId, id, occurrence)) {
        result = { kind: 'silent', reason: 'handover_already_scheduled', evidence_ids: [] }
      }
      const sequence = this.recordDecision(intent, occurrence, now, result)
      if (result.kind === 'deliver' && this.mode === 'active') {
        const matches = new Set(result.evidence_ids)
        const agesOutAt = evidence.filter(item => matches.has(item.id))
          .map(item => Math.min(item.valid_until ?? Infinity,
            item.event_at + (intent.rule.max_evidence_age_ms ?? DEFAULT_MAX_EVIDENCE_AGE_MS)))
        const proofExpiresAt = result.proof_expires_at ?? Math.min(...agesOutAt)
        this.enqueue(intent, occurrence, Math.min(intent.rule.valid_until ?? Infinity, episode?.ends_at ?? Infinity, proofExpiresAt), sequence)
      } else if (this.mode === 'active') {
        if (canceledActions) {
          const canceled = this.store.db.prepare(`UPDATE v2_notice_action SET status='canceled'
            WHERE scope_id=? AND intent_id=? AND occurrence_id=? AND terminal_uncertain=0
            AND status IN ('queued', 'dispatching', 'submitted', 'unknown') RETURNING id`).all(scopeId, id, occurrence)
          canceledActions.push(...canceled.map(row => String(row.id)))
        } else {
          this.store.db.prepare(`UPDATE v2_notice_action SET status='canceled'
            WHERE scope_id=? AND intent_id=? AND occurrence_id=? AND status IN ('queued', 'submitted')`).run(scopeId, id, occurrence)
        }
      }
      return result
    })
  }

  private hasHandoverAction(scopeId: string, intentId: string, occurrence: string): boolean {
    return this.store.db.prepare(`SELECT 1 FROM v2_notice_action WHERE scope_id=? AND intent_id=?
      AND (status='sent' OR terminal_uncertain=1 OR (occurrence_id<>? AND status<>'canceled')) LIMIT 1`)
      .get(scopeId, intentId, occurrence) !== undefined
  }

  private recordDecision(intent: NoticeIntent, occurrence: string, now: number, result: SemanticDecision): number {
    const { scope_id: scopeId, id } = intent.rule
    const decision = JSON.stringify({ revision: intent.revision, result })
    const last = this.store.db.prepare(`SELECT sequence, payload FROM v2_notice_decision
      WHERE scope_id=? AND intent_id=? AND occurrence_id=? ORDER BY sequence DESC LIMIT 1`)
      .get(scopeId, id, occurrence) as (PayloadRow & { sequence: number }) | undefined
    if (last?.payload === decision) return last.sequence
    const sequence = (last?.sequence ?? 0) + 1
    this.store.db.prepare('INSERT INTO v2_notice_decision VALUES(?, ?, ?, ?, ?, ?)')
      .run(scopeId, id, occurrence, sequence, now, decision)
    return sequence
  }

  private enqueue(intent: NoticeIntent, occurrence: string, expiry: number, decisionSequence: number) {
    const { scope_id: scopeId, id: intentId } = intent.rule
    const { channel, recipientId, revision, text } = intent
    const key = [scopeId, intentId, occurrence, recipientId, channel]
    const id = `kairos-v2:` + createHash('sha256').update(JSON.stringify(key)).digest('hex')
    const action: NoticeAction = { id, scopeId, intentId, revision, recipientId, channel, text,
      basisEvidenceId: intent.basisEvidenceId, decisionSequence,
      ...(intent.report ? { report: intent.report } : {}),
      ...(intent.terminal ? { terminal: intent.terminal } : {}),
      ...(Number.isFinite(expiry) ? { expiresAt: expiry } : {}) }
    this.store.db.prepare(`
      INSERT INTO v2_notice_action (id, scope_id, intent_id, occurrence_id, status, payload) VALUES (?, ?, ?, ?, 'queued', ?)
      ON CONFLICT(id) DO UPDATE SET status='queued', payload=excluded.payload
      WHERE v2_notice_action.status IN ('queued', 'canceled') AND v2_notice_action.attempted=0
    `).run(id, scopeId, intentId, occurrence, JSON.stringify(action))
  }

  private allowed(intent: NoticeIntent, now: number, ignoreMute = false): boolean {
    if (intent.prerequisiteReview === 'required'
      || this.store.isEvidenceWithdrawn(intent.rule.scope_id, intent.basisEvidenceId)) return false
    if (intent.handoverRoute && this.handoverRouteCurrent?.(intent.handoverRoute) !== true) return false
    if (!ignoreMute && this.store.db.prepare('SELECT 1 FROM v2_notice_recipient_mute WHERE scope_id=? AND purpose=? AND recipient_id=? AND intent_id=? AND muted=1')
      .get(intent.rule.scope_id, intent.purpose, intent.recipientId, intent.rule.id)) return false
    if (!ignoreMute && !intent.report && this.recipientPurposeMuted(intent.rule.scope_id, intent.recipientId, intent.purpose)) return false
    if (intent.channel !== 'local-file'
      && !this.routes?.resolve(intent.rule.scope_id, intent.recipientId, intent.channel, intent.terminal)) return false
    if (intent.report) return this.reportAllowed?.(intent, now) === true
    const grants = this.store.listGrants(intent.rule.scope_id, now)
    return this.canRemember(intent, intent.basisEvidenceId, intent.basisAccess, now)
      && (!intent.inboxCorrection || this.canRemember(intent, intent.inboxCorrection.evidenceId,
        { kind: 'message', subjectIds: [intent.recipientId] }, now))
      && grants.some(grant => this.matchesGrant(grant, intent, now))
  }

  private canUseObservation(intent: NoticeIntent, item: StoredSemanticEvidence, now: number): boolean {
    if (item.connector && (!item.state_source || this.structuredSourceCurrent?.({
      scopeId: item.scope_id, sourceKey: item.state_source, ...item.connector,
    }) !== true)) return false
    if (item.withdrawnState) return item.connector !== undefined && item.purpose === intent.purpose
    if (item.observationBinding) {
      const sourceKey = this.store.getEvidence(item.scope_id, item.id)?.sourceKey
      if (!item.purpose || !sourceKey
        || (item.observationBinding.sourceKey !== undefined && item.observationBinding.sourceKey !== sourceKey)
        || this.observationBindingCurrent?.({
          ...item.observationBinding, scopeId: item.scope_id, sourceKey, purpose: item.purpose,
        }) !== true) return false
    }
    return (!item.purpose || item.purpose === intent.purpose)
      && this.canRemember(intent, item.id, item.access, now)
  }

  private canRemember(intent: NoticeIntent, evidenceId: string, access: EvidenceAccess | undefined, now: number): boolean {
    if (this.store.isEvidenceWithdrawn(intent.rule.scope_id, evidenceId)) return false
    if (!access) return true
    const scopeId = intent.rule.scope_id
    const source = this.store.getEvidence(scopeId, evidenceId)?.sourceKey
    if (!source || !access.subjectIds.length) return false
    const grants = this.store.listGrants(scopeId, now)
    return access.subjectIds.every(subject => grants.some(grant => canRememberEvidence(
      grant, subject, intent.purpose, source, access.kind,
    )))
  }

  private matchesGrant(grant: Grant, intent: NoticeIntent, now: number): boolean {
    if (grant.granteeRef !== 'kairos' || grant.subjectPersonId !== intent.recipientId
      || grant.purpose !== intent.purpose || grant.operation !== 'deliver' || grant.revokedAt !== undefined
      || grant.validFrom > now || (grant.validTo !== undefined && grant.validTo <= now)) return false
    const raw = grant.restrictions
    const restrictions = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : undefined
    const channels = restrictions?.channels
    if (!Array.isArray(channels) || !channels.includes(intent.channel)) return false
    if (restrictions && Object.keys(restrictions).some(key => !['channels', 'sourceKeys', 'routeIds'].includes(key))) return false
    if (intent.channel !== 'local-file' && (!Array.isArray(restrictions?.routeIds)
      || !intent.terminal || !restrictions.routeIds.includes(intent.terminal.id))) return false
    if (!restrictions || !('sourceKeys' in restrictions)) return true
    const source = this.store.getEvidence(intent.rule.scope_id, intent.basisEvidenceId)?.sourceKey
    return Array.isArray(restrictions.sourceKeys) && source !== undefined && restrictions.sourceKeys.includes(source)
  }

  private roots(source: Evidence): string[] {
    const visited = new Set<string>()
    const roots = new Set<string>()
    const walk = (current: Evidence): void => {
      if (visited.has(current.id)) return
      visited.add(current.id)
      if (!current.parentIds?.length) roots.add(current.sourceKey)
      for (const id of current.parentIds ?? []) {
        const parent = this.store.getEvidence(current.scopeId, id)
        if (parent) walk(parent)
      }
    }
    walk(source)
    return [...roots].sort()
  }

  /** Start-up reconciliation leaves interrupted external dispatch unresolved. */
  recover(): void {
    this.store.db.prepare(`UPDATE v2_notice_action SET status='unknown' WHERE status='dispatching'`).run()
    this.store.db.prepare(`UPDATE v2_notice_action SET status='unknown',terminal_uncertain=1 WHERE status='sending'`).run()
  }

  listActions(scopeId: string): Array<{ action: NoticeAction; status: ActionStatus }> {
    const rows = this.store.db.prepare('SELECT status,payload FROM v2_notice_action WHERE scope_id=? ORDER BY rowid')
      .all(scopeId) as (PayloadRow & { status: ActionStatus })[]
    return rows.map(row => ({ action: payload<NoticeAction>(row), status: row.status }))
  }

  validateDelivery(id: string, routeId: string, text: string, now: number): NoticeAction | undefined {
    if (this.mode !== 'active' || id !== routeId) return
    return this.store.transaction(() => {
      const row = this.store.db.prepare(`SELECT payload, status, occurrence_id, terminal_uncertain FROM v2_notice_action
        WHERE id=? AND status IN ('dispatching', 'submitted', 'unknown', 'sent')`)
        .get(id) as (PayloadRow & { status: ActionStatus; occurrence_id: string; terminal_uncertain: number }) | undefined
      if (!row || row.terminal_uncertain) return
      const action = payload<NoticeAction>(row)
      if (action.text !== text) return
      if (row.status === 'sent') return action // Channel transport must use the same idempotency key.
      if (this.isEligible(action, row.occurrence_id, now) && this.decisionStillAllows(action, row.occurrence_id, now)) return action
      this.store.db.prepare("UPDATE v2_notice_action SET status='canceled' WHERE id=?").run(id)
    })
  }

  allowsSendingPlayback(action: NoticeAction, now: number): boolean {
    if (this.mode !== 'active') return false
    return this.store.transaction(() => {
      const row = this.store.db.prepare(`SELECT occurrence_id, payload FROM v2_notice_action
        WHERE id=? AND status='sending' AND terminal_uncertain=0`).get(action.id) as (PayloadRow & { occurrence_id: string }) | undefined
      if (!row) return false
      const current = payload<NoticeAction>(row)
      return current.scopeId === action.scopeId && current.revision === action.revision && current.text === action.text
        && this.isEligible(current, row.occurrence_id, now) && this.decisionStillAllows(current, row.occurrence_id, now)
    })
  }

  markDelivered(id: string): void {
    this.store.db.prepare(`UPDATE v2_notice_action SET status='sent'
      WHERE id=? AND status IN ('dispatching', 'submitted', 'sending', 'unknown')`).run(id)
  }

  markUnavailable(id: string): void {
    this.store.db.prepare(`UPDATE v2_notice_action SET status='canceled'
      WHERE id=? AND status IN ('dispatching', 'submitted', 'sending', 'unknown')`).run(id)
  }

  markUnknown(id: string): void {
    this.store.db.prepare(`UPDATE v2_notice_action SET status='unknown', terminal_uncertain=1
      WHERE id=? AND status IN ('dispatching', 'submitted', 'sending', 'unknown')`).run(id)
  }

  beginDelivery(id: string): boolean {
    const result = this.store.db.prepare(`UPDATE v2_notice_action AS action SET status='sending',
      payload=json_set(payload,'$.decisionSequence',(
        SELECT sequence FROM v2_notice_decision AS decision
        WHERE decision.scope_id=action.scope_id AND decision.intent_id=action.intent_id
          AND decision.occurrence_id=action.occurrence_id
          AND json_extract(decision.payload,'$.revision')=json_extract(action.payload,'$.revision')
        ORDER BY sequence DESC LIMIT 1
      ))
      WHERE id=? AND status IN ('dispatching', 'submitted', 'unknown') AND terminal_uncertain=0`).run(id)
    return result.changes === 1 || this.store.db.prepare("SELECT 1 FROM v2_notice_action WHERE id=? AND status='sent'").get(id) !== undefined
  }

  private isEligible(action: NoticeAction, occurrence: string, now: number): boolean {
    const intent = this.getIntent(action.scopeId, action.intentId)
    return intent?.state === 'active' && intent.revision === action.revision
      && (action.expiresAt === undefined || action.expiresAt > now)
      && (!usesEpisode(intent) || !this.episodeClosed(action.scopeId, occurrence))
      && this.allowed(intent, now) && !this.currentTemporaryStandingPermission(intent, now)
  }

  private decisionStillAllows(action: NoticeAction, occurrenceId: string, now: number): boolean {
    const row = this.store.db.prepare(`SELECT payload FROM v2_notice_decision
      WHERE scope_id=? AND intent_id=? AND occurrence_id=? ORDER BY sequence DESC LIMIT 1`)
      .get(action.scopeId, action.intentId, occurrenceId) as PayloadRow | undefined
    if (!row) return false
    const decision = payload<{ revision: number; result: SemanticDecision }>(row)
    if (decision.revision !== action.revision || decision.result.kind !== 'deliver') return false
    const intent = this.getIntent(action.scopeId, action.intentId)
    if (!intent) return false
    if (!usesEpisode(intent)) return true
    const episode = this.store.db.prepare('SELECT payload FROM v2_episode_context WHERE scope_id=? AND episode_id=?')
      .get(action.scopeId, occurrenceId) as PayloadRow | undefined
    if (!episode) return false
    const evidence = this.usableObservations(intent, this.episodeEvidence(action.scopeId, occurrenceId), now)
    const available = new Set(evidence.filter(item => item.facts.length > 0).map(item => item.id))
    // A later source report can supersede the proof that first set the action's expiry.
    return decision.result.evidence_ids.every(id => available.has(id))
      && this.assessOpportunity(intent, now, 'allowed', evidence, payload<SemanticEpisode>(episode)).kind === 'deliver'
  }

  async dispatchNext(send: DispatchNotice, now: number): Promise<boolean> {
    if (this.mode !== 'active') return false
    const next = this.store.transaction(() => {
      const row = this.store.db.prepare(`SELECT payload, occurrence_id FROM v2_notice_action WHERE status='queued' ORDER BY rowid LIMIT 1`)
        .get() as (PayloadRow & { occurrence_id: string }) | undefined
      if (!row) return
      const action = payload<NoticeAction>(row)
      const eligible = this.isEligible(action, row.occurrence_id, now) && this.decisionStillAllows(action, row.occurrence_id, now)
      this.store.db.prepare(`UPDATE v2_notice_action SET status=?, attempted=? WHERE id=? AND status='queued'`)
        .run(eligible ? 'dispatching' : 'canceled', eligible ? 1 : 0, action.id)
      return { action, eligible }
    })
    if (!next) return false
    if (next.eligible) {
      let status: ActionStatus = 'unknown'
      try { status = await send(next.action) } finally {
        this.store.db.prepare(`UPDATE v2_notice_action SET status=? WHERE id=? AND status='dispatching'`)
          .run(status, next.action.id)
      }
    }
    return true
  }
}

function usesEpisode(intent: NoticeIntent): boolean {
  return Boolean(intent.rule.when?.length || intent.rule.exceptions?.length)
}

function observationFields(item: SemanticEvidence): string[] {
  return [...new Set([...(item.unknown_keys ?? []), ...item.facts.map(fact => fact.key)])]
}

function temporaryPermissionDecision(evidenceId: string): SemanticDecision {
  return { kind: 'silent', reason: 'temporary_exception_applies', evidence_ids: [evidenceId] }
}

export function canRememberEvidence(grant: Grant, subject: string, purpose: string, sourceKey: string, kind: string): boolean {
  if (grant.subjectPersonId !== subject || grant.granteeRef !== 'kairos' || grant.purpose !== purpose
    || grant.operation !== 'remember' || grant.revokedAt !== undefined) return false
  const raw = grant.restrictions
  if (raw === undefined) return true
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  return Object.entries(raw).every(([key, value]) => {
    if (!Array.isArray(value)) return false
    if (key === 'sourceKeys') return value.includes(sourceKey)
    if (key === 'kinds') return value.includes(kind)
    return false
  })
}
