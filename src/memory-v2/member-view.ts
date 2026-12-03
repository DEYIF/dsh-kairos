import { explainAction, type ActionExplanation } from './explain.ts'
import { proposalActivationReasons, type ProjectedIntent, type ProposalActivationReason } from './projection.ts'
import type { MemoryRuntime, NoticeIntent } from './runtime.ts'
import type { SemanticPredicate, SemanticValue } from './semantics.ts'
import type { Claim, ClaimEvidence, Person, Scope } from './types.ts'
import type { ScopedWorkRecord } from './work.ts'

export interface MemberEvidenceSummary {
  id: string
  status: 'available' | 'withdrawn'
  kind?: string
  occurredFrom?: number
  occurredTo?: number
}

export interface MemberClaimEvidence extends MemberEvidenceSummary {
  stance: ClaimEvidence['stance']
}

export interface MemberClaimSummary {
  id: string
  revision: number
  subjectPersonId?: string
  perspectivePersonId?: string
  predicate?: string
  value?: string | number | boolean
  origin: Claim['origin']
  state: Claim['state']
  recordedAt: number
  validFrom?: number
  validTo?: number
  evidence: MemberClaimEvidence[]
}

export interface MemberActionSummary extends ActionExplanation {
  recipientPersonId?: string
}

export interface MemberIntentSummary {
  id: string
  revision: number
  state: NoticeIntent['state']
  prerequisiteReview?: NoticeIntent['prerequisiteReview']
  source: NoticeIntent['rule']['source']
  recipientPersonId: string
  channel: string
  title?: string
  dueAt?: number
  validFrom?: number
  validUntil?: number
  actor?: MemberIntentActor
  conditions?: MemberIntentPredicate[]
  exceptions?: MemberIntentPredicate[][]
  evidence?: MemberEvidenceSummary
  temporaryPermission?: { validUntil: number; evidence?: MemberEvidenceSummary }
}

export interface MemberIntentActor {
  personId?: string
  role?: string
}

export interface MemberIntentPredicate {
  key?: string
  value?: SemanticValue
  exclusive?: true
}

export interface MemberProposalSummary {
  id: string
  state: 'proposed'
  reason: ProposalActivationReason | 'not_activated'
  title?: string
  actor?: MemberIntentActor
  recipientPersonId?: string
  appliesTo?: 'current_episode' | 'future_episodes'
  conditions: MemberIntentPredicate[]
  exceptions: MemberIntentPredicate[][]
  evidence: MemberEvidenceSummary
}

export interface MemberWorkSummary {
  id: string
  title: string
  state: ScopedWorkRecord['state']
  requesterPersonId: string
  requestedAt: number
  ticketId?: string
  report?: { id: string; version: number }
}

export interface MemberMemoryView {
  scopes: Scope[]
  selectedScopeId: string | null
  members: Person[]
  claims: MemberClaimSummary[]
  actions: MemberActionSummary[]
  intents: MemberIntentSummary[]
  proposals: MemberProposalSummary[]
  work: MemberWorkSummary[]
  attributionCorrections?: AttributionCorrection[]
}

interface AttributionCorrection { evidenceId: string; replacementId: string; subjectPersonId: string; correctedAt: number }

interface ClaimRow {
  id: string
  revision: number
  subjectPersonId: string | null
  perspectivePersonId: string | null
  predicate: string
  valueType: string
  scalarValue: string | number | null
  origin: Claim['origin']
  state: Claim['state']
  recordedAt: number
  validFrom: number | null
  validTo: number | null
}

interface ClaimEvidenceRow {
  id: string
  stance: ClaimEvidence['stance']
  kind: string
  occurredFrom: number | null
  occurredTo: number | null
  withdrawn: number
}

const claimLimit = 40
const actionLimit = 20
const ruleLimit = 12
const proposalLimit = 20
const summaryLabel = /^\p{L}[\p{L}\p{M}\p{N}_.-]{0,47}$/u
const credentialLike = /(?:secret|password|passwd|credential|api[_.-]?key|token|bearer|cookie|authorization|signature|private[_.-]?key)/iu
const sensitivePreview = /(?:kairos-(?:read|src)-|sk-(?:proj-)?)[a-z0-9_-]{12,}|-----BEGIN\b|\b(?:https?|file):[/\\]|(?:^|\s)(?:[a-z]:[/\\]|\/)\S+|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/iu
const displayEvidenceKinds = new Set(['message', 'asr', 'vlm', 'connector', 'image', 'audio', 'confirmation',
  'legacy.image', 'legacy.audio', 'legacy.event', 'legacy.fact'])

/** Read the already-authorized panel selection from one scope. */
export function buildMemberMemoryView(runtime: MemoryRuntime, selectedScopeId?: string): MemberMemoryView {
  const { store } = runtime
  const scopes = store.db.prepare(`SELECT id, kind, time_zone AS timeZone
    FROM memory_scope ORDER BY kind, id`).all() as unknown as Scope[]
  const selected = selectedScopeId === undefined ? scopes[0] : scopes.find(scope => scope.id === selectedScopeId)
  if (!selected) return { scopes, selectedScopeId: null, members: [], claims: [], actions: [], intents: [], proposals: [], work: [] }

  const scopeId = selected.id
  const members = store.listPeople(scopeId)
  const people = new Set(members.map(person => person.id))
  const corrections = attributionCorrections(runtime, scopeId)
  return { scopes, selectedScopeId: scopeId, members, claims: claimSummaries(runtime, scopeId), actions: actionSummaries(runtime, scopeId),
    intents: intentSummaries(runtime, scopeId, people), proposals: proposalSummaries(runtime, scopeId, people),
    work: workSummaries(runtime, scopeId),
    ...(corrections.length && { attributionCorrections: corrections }),
  }
}

function attributionCorrections(runtime: MemoryRuntime, scopeId: string): AttributionCorrection[] {
  const { db } = runtime.store
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='v2_evidence_correction' AND type='table'").get()) return []
  return db.prepare(`SELECT correction.evidence_id AS evidenceId, correction.replacement_id AS replacementId,
      participant.person_id AS subjectPersonId, correction.corrected_at AS correctedAt
    FROM v2_evidence_correction AS correction
    JOIN memory_evidence AS evidence ON evidence.scope_id=correction.scope_id AND evidence.id=correction.replacement_id
    JOIN memory_evidence_participant AS participant ON participant.scope_id=evidence.scope_id AND participant.evidence_id=evidence.id
    WHERE correction.scope_id=? AND evidence.source_key='panel-correction' AND evidence.kind='confirmation'
      AND participant.relation='data_subject' AND participant.person_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM memory_evidence_withdrawal AS revoked
        WHERE revoked.scope_id=evidence.scope_id AND revoked.evidence_id=evidence.id)
    ORDER BY correction.corrected_at DESC, correction.replacement_id LIMIT 20`).all(scopeId) as unknown as AttributionCorrection[]
}

function displayTitle(value: string): string {
  return Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, 160).join('')
}

function intentSummaries(runtime: MemoryRuntime, scopeId: string, people: ReadonlySet<string>): MemberIntentSummary[] {
  const rows = runtime.store.db.prepare(`SELECT payload FROM v2_notice_intent WHERE scope_id=?
    ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, rowid DESC LIMIT ?`)
    .all(scopeId, claimLimit) as Array<{ payload: string }>
  const now = Date.now()
  return rows.map(({ payload }) => {
    const intent = JSON.parse(payload) as NoticeIntent
    const { id, source, due_at: dueAt, valid_from: validFrom, valid_until: validUntil } = intent.rule
    const evidence = intentEvidence(runtime, scopeId, intent.basisEvidenceId)
    const available = evidence?.status === 'available'
    const title = available ? safePreview(intent.text, 160) : undefined
    const showRule = available && (intent.state === 'active' || intent.state === 'paused')
    const permission = showRule && intent.state === 'active' && runtime.currentTemporaryStandingPermission(intent, now)
    return { id, source, dueAt, validFrom, validUntil, title, revision: intent.revision, state: intent.state,
      recipientPersonId: intent.recipientId, channel: intent.channel,
      ...(intent.prerequisiteReview && { prerequisiteReview: intent.prerequisiteReview }),
      ...(evidence && { evidence }),
      ...(permission && { temporaryPermission: { validUntil: permission.validUntil,
        evidence: intentEvidence(runtime, scopeId, permission.evidenceId) } }),
      ...(showRule && {
        actor: intentActor(intent.rule.actor?.person_id, intent.rule.actor?.role, people),
        conditions: intentPredicates(intent.rule.when ?? []),
        exceptions: intentExceptions(intent.rule.exceptions ?? []),
      }),
    }
  })
}

function proposalSummaries(runtime: MemoryRuntime, scopeId: string, people: ReadonlySet<string>): MemberProposalSummary[] {
  const { db } = runtime.store
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v2_evidence_projection'").get()) return []
  const rows = db.prepare(`
    SELECT projection.evidence_id AS evidenceId, item.value AS intent
    FROM v2_evidence_projection AS projection
    JOIN memory_evidence AS basis ON basis.scope_id=projection.scope_id AND basis.id=projection.evidence_id
    JOIN json_each(projection.intents_json) AS item
    WHERE projection.scope_id=? AND json_extract(item.value, '$.state')='proposed'
    AND NOT EXISTS (
      SELECT 1 FROM memory_evidence_withdrawal AS removed
      WHERE removed.scope_id=projection.scope_id AND removed.evidence_id=projection.evidence_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM v2_notice_intent AS notice
      WHERE notice.scope_id=projection.scope_id AND notice.id=json_extract(item.value, '$.id')
    )
    ORDER BY basis.received_at DESC, projection.evidence_id, projection.purpose, item.key LIMIT ?
  `).all(scopeId, proposalLimit) as unknown as Array<{ evidenceId: string; intent: string }>
  return rows.flatMap(({ evidenceId, intent }) => {
    const evidence = intentEvidence(runtime, scopeId, evidenceId)
    const { id, candidate, reason } = JSON.parse(intent) as ProjectedIntent
    if (evidence?.status !== 'available') return []
    const { appliesTo } = candidate
    const recipientPersonId = candidate.recipientPersonId && people.has(candidate.recipientPersonId)
      ? candidate.recipientPersonId : undefined
    return [{ id, state: 'proposed', reason: reason && proposalActivationReasons.includes(reason) ? reason : 'not_activated',
      title: safePreview(candidate.message, 160), actor: intentActor(candidate.actor?.personId, candidate.actor?.role, people),
      recipientPersonId, appliesTo, evidence, conditions: intentPredicates(candidate.when),
      exceptions: intentExceptions(candidate.exceptions),
    }]
  })
}

function intentEvidence(runtime: MemoryRuntime, scopeId: string, id: string): MemberEvidenceSummary | undefined {
  const { store } = runtime
  if (store.isEvidenceWithdrawn(scopeId, id)) return { id, status: 'withdrawn' }
  const metadata = store.getEvidence(scopeId, id, false)
  if (!metadata) return
  const { occurredFrom, occurredTo, kind } = metadata
  return { id, status: 'available', occurredFrom, occurredTo, ...(displayEvidenceKinds.has(kind) && { kind }) }
}

function intentActor(personId: string | undefined, role: string | undefined, people: ReadonlySet<string>): MemberIntentActor | undefined {
  const person = personId && people.has(personId) ? personId : undefined
  const label = role && safeLabel(role)
  if (person || label) return { ...(person && { personId: person }), ...(label && { role: label }) }
}

function intentPredicates(items: readonly SemanticPredicate[]): MemberIntentPredicate[] {
  return items.slice(0, ruleLimit).map(({ key, value, exclusive }) => {
    const label = safeLabel(key)
    if (!label) return {}
    const display = typeof value === 'string' ? safePreview(value, 120)
      : typeof value === 'boolean' || Number.isFinite(value) ? value : undefined
    return { key: label, ...(display !== undefined && { value: display }), ...(exclusive && { exclusive: true }) }
  })
}

function intentExceptions(groups: readonly (readonly SemanticPredicate[])[]): MemberIntentPredicate[][] {
  return groups.slice(0, ruleLimit).map(intentPredicates)
}

function safePreview(value: string, maxLength: number): string | undefined {
  if (credentialLike.test(value) || sensitivePreview.test(value)) return
  return Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, maxLength).join('') || undefined
}

function workSummaries(runtime: MemoryRuntime, scopeId: string): MemberWorkSummary[] {
  const { db } = runtime.store
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v2_scoped_work'").get()) return []
  const rows = db.prepare(`SELECT id, state, requested_at AS requestedAt, ticket_id AS ticketId,
    basis_evidence_id AS evidenceId, json_extract(request_json, '$.requesterId') AS requesterPersonId,
    json_extract(request_json, '$.title') AS title, json_extract(report_json, '$.id') AS reportId,
    json_extract(report_json, '$.version') AS reportVersion
    FROM v2_scoped_work WHERE scope_id=? ORDER BY requested_at DESC, id LIMIT ?`).all(scopeId, claimLimit) as unknown as Array<{
      id: string; state: ScopedWorkRecord['state']; requestedAt: number; ticketId: string | null;
      evidenceId: string; requesterPersonId: string; title: string; reportId: string | null; reportVersion: number | null;
    }>
  return rows.map(row => ({
    id: row.id, state: row.state, requestedAt: row.requestedAt, requesterPersonId: row.requesterPersonId,
    title: runtime.store.isEvidenceWithdrawn(scopeId, row.evidenceId) ? '' : displayTitle(row.title),
    ...(row.ticketId ? { ticketId: row.ticketId } : {}),
    ...(row.reportId && row.reportVersion !== null ? { report: { id: row.reportId, version: row.reportVersion } } : {}),
  }))
}

function claimSummaries(runtime: MemoryRuntime, scopeId: string): MemberClaimSummary[] {
  const { db } = runtime.store
  const rows = db.prepare(`
    SELECT id, revision, subject_person_id AS subjectPersonId, perspective_person_id AS perspectivePersonId,
      predicate, origin, state, recorded_at AS recordedAt, valid_from AS validFrom, valid_to AS validTo,
      json_type(value_json) AS valueType,
      CASE WHEN json_type(value_json) IN ('text', 'real', 'integer') THEN json_extract(value_json, '$') END AS scalarValue
    FROM memory_claim AS claim
    WHERE scope_id = ?
      AND revision = (SELECT MAX(revision) FROM memory_claim WHERE scope_id = claim.scope_id AND id = claim.id)
      AND NOT EXISTS (
        SELECT 1 FROM memory_claim_evidence AS link
        JOIN memory_evidence_withdrawal AS removed
          ON removed.scope_id = link.scope_id AND removed.evidence_id = link.evidence_id
        WHERE link.scope_id = claim.scope_id AND link.claim_id = claim.id AND link.claim_revision = claim.revision
      )
    ORDER BY recorded_at DESC, id LIMIT ?
  `).all(scopeId, claimLimit) as unknown as ClaimRow[]
  const readEvidence = db.prepare(`
    SELECT ev.id, link.stance, ev.kind, ev.occurred_from AS occurredFrom, ev.occurred_to AS occurredTo,
      removed.evidence_id IS NOT NULL AS withdrawn
    FROM memory_claim_evidence AS link
    JOIN memory_evidence AS ev ON ev.scope_id = link.scope_id AND ev.id = link.evidence_id
    LEFT JOIN memory_evidence_withdrawal AS removed ON removed.scope_id = ev.scope_id AND removed.evidence_id = ev.id
    WHERE link.scope_id = ? AND link.claim_id = ? AND link.claim_revision = ?
    ORDER BY ev.id, link.stance
  `)
  const claims: MemberClaimSummary[] = []
  for (const row of rows) {
    const evidenceRows = readEvidence.all(scopeId, row.id, row.revision) as unknown as ClaimEvidenceRow[]
    if (evidenceRows.some(item => item.withdrawn)) continue
    const predicate = safeLabel(row.predicate)
    const value = predicate === undefined ? undefined : scalarPreview(row)
    claims.push({
      id: row.id,
      revision: row.revision,
      ...(row.subjectPersonId === null ? {} : { subjectPersonId: row.subjectPersonId }),
      ...(row.perspectivePersonId === null ? {} : { perspectivePersonId: row.perspectivePersonId }),
      ...(predicate === undefined ? {} : { predicate }),
      ...(value === undefined ? {} : { value }),
      origin: row.origin,
      state: row.state,
      recordedAt: row.recordedAt,
      ...(row.validFrom === null ? {} : { validFrom: row.validFrom }),
      ...(row.validTo === null ? {} : { validTo: row.validTo }),
      evidence: evidenceRows.map(item => ({
        id: item.id,
        stance: item.stance,
        status: 'available',
        ...(displayEvidenceKinds.has(item.kind) ? { kind: item.kind } : {}),
        ...(item.occurredFrom === null ? {} : { occurredFrom: item.occurredFrom }),
        ...(item.occurredTo === null ? {} : { occurredTo: item.occurredTo }),
      })),
    })
  }
  return claims
}

function safeLabel(value: string): string | undefined {
  return summaryLabel.test(value) && !credentialLike.test(value) ? value : undefined
}

function scalarPreview(row: ClaimRow): MemberClaimSummary['value'] {
  if (row.valueType === 'true') return true
  if (row.valueType === 'false') return false
  if (typeof row.scalarValue === 'number' && Number.isFinite(row.scalarValue)) return row.scalarValue
  if (typeof row.scalarValue === 'string') return safeLabel(row.scalarValue)
}

function actionSummaries(runtime: MemoryRuntime, scopeId: string): MemberActionSummary[] {
  const rows = runtime.store.db.prepare(`
    SELECT id, json_extract(payload, '$.recipientId') AS recipientPersonId
    FROM v2_notice_action WHERE scope_id = ? ORDER BY rowid DESC LIMIT ?
  `).all(scopeId, actionLimit) as Array<{ id: string; recipientPersonId: string | null }>
  const actions: MemberActionSummary[] = []
  for (const { id, recipientPersonId } of rows) {
    const explanation = explainAction(runtime, scopeId, id)
    if (explanation) actions.push({
      ...explanation, ...(recipientPersonId === null ? {} : { recipientPersonId }),
    })
  }
  return actions
}
