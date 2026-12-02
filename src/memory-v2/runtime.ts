import { createHash } from 'node:crypto'
import { DEFAULT_MAX_EVIDENCE_AGE_MS, evaluateOpportunity, type SemanticDecision, type SemanticEpisode, type SemanticEvidence, type SemanticIntent } from './semantics.ts'
import { MemoryStore } from './store.ts'
import type { Evidence, Grant } from './types.ts'

export interface NoticeIntent {
  rule: SemanticIntent
  basisEvidenceId: string
  episodeId?: string
  recipientId: string
  purpose: string
  text: string
  channel: string
  revision: number
  state: 'active' | 'paused' | 'canceled'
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
}

export type ActionStatus = 'queued' | 'dispatching' | 'submitted' | 'sent' | 'unknown' | 'canceled'
export type DispatchNotice = (action: NoticeAction) => 'submitted' | 'sent' | Promise<'submitted' | 'sent'>

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS v2_notice_intent (
    scope_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
    due_at INTEGER, state TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (scope_id, id)
  );
  CREATE INDEX IF NOT EXISTS v2_notice_due ON v2_notice_intent(state, due_at);
  CREATE TABLE IF NOT EXISTS v2_semantic_observation (
    scope_id TEXT NOT NULL, episode_id TEXT NOT NULL, evidence_id TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (scope_id, episode_id, evidence_id)
  );
  CREATE TABLE IF NOT EXISTS v2_episode_context (
    scope_id TEXT NOT NULL, episode_id TEXT NOT NULL, last_event_at INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (scope_id, episode_id)
  );
  CREATE TABLE IF NOT EXISTS v2_notice_decision (
    scope_id TEXT NOT NULL, intent_id TEXT NOT NULL, occurrence_id TEXT NOT NULL,
    sequence INTEGER NOT NULL, evaluated_at INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (scope_id, intent_id, occurrence_id, sequence)
  );
  CREATE TABLE IF NOT EXISTS v2_notice_action (
    id TEXT PRIMARY KEY NOT NULL, scope_id TEXT NOT NULL, intent_id TEXT NOT NULL,
    occurrence_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL,
    attempted INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS v2_notice_queue ON v2_notice_action(status, scope_id);
`

type PayloadRow = { payload: string }
function payload<T>(row: PayloadRow): T { return JSON.parse(row.payload) as T }

export class MemoryRuntime {
  constructor(readonly store: MemoryStore, readonly mode: 'shadow' | 'active') {
    store.db.exec(SCHEMA)
    const columns = store.db.prepare('PRAGMA table_info(v2_notice_action)').all()
    if (!columns.some(column => column.name === 'attempted')) {
      store.db.exec("ALTER TABLE v2_notice_action ADD COLUMN attempted INTEGER NOT NULL DEFAULT 1")
    }
  }

  putIntent(intent: NoticeIntent): void {
    const { scope_id: scopeId, id, due_at: dueAt } = intent.rule
    this.store.transaction(() => {
      if (!this.store.getEvidence(scopeId, intent.basisEvidenceId)) throw new Error('Unknown intent basis evidence')
      if (!this.store.getPerson(scopeId, intent.recipientId)) throw new Error('Unknown intent recipient')
      const current = this.getIntent(scopeId, id)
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

  /** The observation already belongs to a checked connector scope. Derive provenance from the evidence graph. */
  recordObservation(input: Evidence, episode: SemanticEpisode, facts: SemanticEvidence['facts'], now: number): SemanticDecision[] {
    if (input.scopeId !== episode.scope_id) throw new Error('Evidence and episode scopes differ')
    if (episode.actor?.person_id && !this.store.getPerson(input.scopeId, episode.actor.person_id)) {
      throw new Error('Unknown episode participant')
    }
    return this.store.transaction(() => {
      const { evidence } = this.store.appendEvidence(input)
      if (evidence.id !== input.id) return []
      const observation: SemanticEvidence = {
        id: evidence.id,
        scope_id: evidence.scopeId,
        episode_id: episode.id,
        person_id: episode.actor?.person_id,
        event_at: evidence.occurredFrom ?? episode.event_at,
        roots: this.roots(evidence),
        facts,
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
      return this.evaluateEpisode(payload<SemanticEpisode>(current), now)
    })
  }

  evaluateEpisode(episode: SemanticEpisode, now: number): SemanticDecision[] {
    const rows = this.store.db.prepare(`SELECT payload FROM v2_notice_intent WHERE scope_id=? AND state='active'`)
      .all(episode.scope_id) as PayloadRow[]
    const evidence = this.episodeEvidence(episode.scope_id, episode.id)
    return rows.map(row => payload<NoticeIntent>(row))
      .filter(intent => intent.rule.when?.length || intent.rule.exceptions?.length)
      .filter(intent => intent.episodeId === undefined || intent.episodeId === episode.id)
      .map(intent => this.evaluate(intent, episode.id, now, evidence, episode))
  }

  evaluateDue(now: number): SemanticDecision[] {
    const rows = this.store.db.prepare(`SELECT payload FROM v2_notice_intent WHERE state='active' AND due_at<=?`)
      .all(now) as PayloadRow[]
    return rows.map(row => payload<NoticeIntent>(row))
      .filter(intent => intent.rule.valid_until === undefined || intent.rule.valid_until > now)
      .flatMap(intent => {
        if (!intent.rule.when?.length && !intent.rule.exceptions?.length) {
          return [this.evaluate(intent, 'clock:' + intent.rule.due_at, now, [])]
        }
        const { scope_id: scopeId, max_evidence_age_ms: age = DEFAULT_MAX_EVIDENCE_AGE_MS } = intent.rule
        const episodes = this.store.db.prepare(`SELECT payload FROM v2_episode_context
          WHERE scope_id=? AND last_event_at>=? ORDER BY last_event_at DESC`).all(scopeId, now - age) as PayloadRow[]
        return episodes.map(row => payload<SemanticEpisode>(row))
          .filter(episode => intent.episodeId === undefined || intent.episodeId === episode.id)
          .map(episode => this.evaluate(intent, episode.id, now, this.episodeEvidence(scopeId, episode.id), episode))
      })
  }

  private episodeEvidence(scopeId: string, episodeId: string): SemanticEvidence[] {
    const rows = this.store.db.prepare(`SELECT payload FROM v2_semantic_observation WHERE scope_id=? AND episode_id=?`)
      .all(scopeId, episodeId) as PayloadRow[]
    return rows.map(row => payload<SemanticEvidence>(row))
  }

  private evaluate(intent: NoticeIntent, occurrence: string, now: number, evidence: SemanticEvidence[], episode?: SemanticEpisode): SemanticDecision {
    const { scope_id: scopeId, id } = intent.rule
    return this.store.transaction(() => {
      const result = evaluateOpportunity({
        intent: intent.rule,
        episode,
        evidence,
        now,
        authorization: this.allowed(intent, now) ? 'allowed' : 'denied',
      })
      const decision = JSON.stringify({ revision: intent.revision, result })
      const last = this.store.db.prepare(`SELECT sequence, payload FROM v2_notice_decision
        WHERE scope_id=? AND intent_id=? AND occurrence_id=? ORDER BY sequence DESC LIMIT 1`)
        .get(scopeId, id, occurrence) as (PayloadRow & { sequence: number }) | undefined
      if (last?.payload !== decision) {
        this.store.db.prepare('INSERT INTO v2_notice_decision VALUES(?, ?, ?, ?, ?, ?)')
          .run(scopeId, id, occurrence, (last?.sequence ?? 0) + 1, now, decision)
      }
      if (result.kind === 'deliver' && this.mode === 'active') {
        const matches = new Set(result.evidence_ids)
        const agesOutAt = evidence.filter(item => matches.has(item.id))
          .map(item => item.event_at + (intent.rule.max_evidence_age_ms ?? DEFAULT_MAX_EVIDENCE_AGE_MS))
        this.enqueue(intent, occurrence, Math.min(intent.rule.valid_until ?? Infinity, ...agesOutAt))
      } else if (this.mode === 'active') {
        this.store.db.prepare(`UPDATE v2_notice_action SET status='canceled'
          WHERE scope_id=? AND intent_id=? AND occurrence_id=? AND status IN ('queued', 'submitted')`).run(scopeId, id, occurrence)
      }
      return result
    })
  }

  private enqueue(intent: NoticeIntent, occurrence: string, expiry: number) {
    const { scope_id: scopeId, id: intentId } = intent.rule
    const { channel, recipientId, revision, text } = intent
    const key = [scopeId, intentId, occurrence, recipientId, channel]
    const id = `kairos-v2:` + createHash('sha256').update(JSON.stringify(key)).digest('hex')
    const action: NoticeAction = { id, scopeId, intentId, revision, recipientId, channel, text,
      ...(Number.isFinite(expiry) ? { expiresAt: expiry } : {}) }
    this.store.db.prepare(`
      INSERT INTO v2_notice_action (id, scope_id, intent_id, occurrence_id, status, payload) VALUES (?, ?, ?, ?, 'queued', ?)
      ON CONFLICT(id) DO UPDATE SET status='queued', payload=excluded.payload
      WHERE v2_notice_action.status IN ('queued', 'canceled') AND v2_notice_action.attempted=0
    `).run(id, scopeId, intentId, occurrence, JSON.stringify(action))
  }

  private allowed(intent: NoticeIntent, now: number): boolean {
    const grants = this.store.listGrants(intent.rule.scope_id, now)
    return grants.some(grant => this.matchesGrant(grant, intent, now))
  }

  private matchesGrant(grant: Grant, intent: NoticeIntent, now: number): boolean {
    if (grant.granteeRef !== 'kairos' || grant.subjectPersonId !== intent.recipientId
      || grant.purpose !== intent.purpose || grant.operation !== 'deliver' || grant.revokedAt !== undefined
      || grant.validFrom > now || (grant.validTo !== undefined && grant.validTo <= now)) return false
    const raw = grant.restrictions
    const restrictions = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : undefined
    const channels = restrictions?.channels
    if (!Array.isArray(channels) || !channels.includes(intent.channel)) return false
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
  }

  listActions(scopeId: string): Array<{ action: NoticeAction; status: ActionStatus }> {
    const rows = this.store.db.prepare('SELECT status,payload FROM v2_notice_action WHERE scope_id=? ORDER BY rowid')
      .all(scopeId) as (PayloadRow & { status: ActionStatus })[]
    return rows.map(row => ({ action: payload<NoticeAction>(row), status: row.status }))
  }

  validateDelivery(id: string, routeId: string, text: string, now: number): NoticeAction | undefined {
    if (this.mode !== 'active' || id !== routeId) return
    return this.store.transaction(() => {
      const row = this.store.db.prepare(`SELECT payload, status, occurrence_id FROM v2_notice_action
        WHERE id=? AND status IN ('dispatching', 'submitted', 'unknown', 'sent')`)
        .get(id) as (PayloadRow & { status: ActionStatus; occurrence_id: string }) | undefined
      if (!row) return
      const action = payload<NoticeAction>(row)
      if (action.text !== text) return
      if (row.status === 'sent') return action // Channel transport must use the same idempotency key.
      if (this.isEligible(action, now) && this.decisionStillAllows(action, row.occurrence_id)) return action
      this.store.db.prepare("UPDATE v2_notice_action SET status='canceled' WHERE id=?").run(id)
    })
  }

  markDelivered(id: string): void {
    this.store.db.prepare(`UPDATE v2_notice_action SET status='sent'
      WHERE id=? AND status IN ('dispatching', 'submitted', 'unknown')`).run(id)
  }

  private isEligible(action: NoticeAction, now: number): boolean {
    const intent = this.getIntent(action.scopeId, action.intentId)
    return intent?.state === 'active' && intent.revision === action.revision
      && (action.expiresAt === undefined || action.expiresAt > now)
      && this.allowed(intent, now)
  }

  private decisionStillAllows(action: NoticeAction, occurrenceId: string): boolean {
    const row = this.store.db.prepare(`SELECT payload FROM v2_notice_decision
      WHERE scope_id=? AND intent_id=? AND occurrence_id=? ORDER BY sequence DESC LIMIT 1`)
      .get(action.scopeId, action.intentId, occurrenceId) as PayloadRow | undefined
    if (!row) return false
    const decision = payload<{ revision: number; result: SemanticDecision }>(row)
    return decision.revision === action.revision && decision.result.kind === 'deliver'
  }

  async dispatchNext(send: DispatchNotice, now: number): Promise<boolean> {
    if (this.mode !== 'active') return false
    const next = this.store.transaction(() => {
      const row = this.store.db.prepare(`SELECT payload FROM v2_notice_action WHERE status='queued' ORDER BY rowid LIMIT 1`)
        .get() as PayloadRow | undefined
      if (!row) return
      const action = payload<NoticeAction>(row)
      const eligible = this.isEligible(action, now)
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
