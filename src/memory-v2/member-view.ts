import { explainAction, type ActionExplanation } from './explain.ts'
import type { MemoryRuntime } from './runtime.ts'
import type { Claim, ClaimEvidence, Person, Scope } from './types.ts'

export interface MemberClaimEvidence {
  id: string
  stance: ClaimEvidence['stance']
  status: 'available' | 'withdrawn'
  kind?: string
  occurredFrom?: number
  occurredTo?: number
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

export interface MemberMemoryView {
  scopes: Scope[]
  selectedScopeId: string | null
  members: Person[]
  claims: MemberClaimSummary[]
  actions: MemberActionSummary[]
}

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
const summaryLabel = /^\p{L}[\p{L}\p{M}\p{N}_.-]{0,47}$/u
const credentialLike = /(?:secret|password|passwd|credential|api[_.-]?key|token|bearer|cookie|authorization|signature|private[_.-]?key)/iu
const displayEvidenceKinds = new Set(['message', 'asr', 'vlm', 'connector', 'image', 'audio', 'confirmation',
  'legacy.image', 'legacy.audio', 'legacy.event', 'legacy.fact'])

/** Read the already-authorized panel selection from one scope. */
export function buildMemberMemoryView(runtime: MemoryRuntime, selectedScopeId?: string): MemberMemoryView {
  const { store } = runtime
  const scopes = store.db.prepare(`SELECT id, kind, time_zone AS timeZone
    FROM memory_scope ORDER BY kind, id`).all() as unknown as Scope[]
  const selected = selectedScopeId === undefined ? scopes[0] : scopes.find(scope => scope.id === selectedScopeId)
  if (!selected) return { scopes, selectedScopeId: null, members: [], claims: [], actions: [] }

  const scopeId = selected.id
  const members = store.listPeople(scopeId)
  return { scopes, selectedScopeId: scopeId, members, claims: claimSummaries(runtime, scopeId), actions: actionSummaries(runtime, scopeId) }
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
