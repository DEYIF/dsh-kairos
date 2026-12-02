import type { ActionStatus, MemoryRuntime } from './runtime.ts'
import type { SemanticDecision } from './semantics.ts'

type EvidenceRelation = 'intent_basis' | 'approval' | 'latest_decision'

export interface ActionEvidenceReference {
  id: string
  relations: EvidenceRelation[]
  status: 'available' | 'withdrawn'
  kind?: string
  receivedAt?: number
  occurredFrom?: number
  occurredTo?: number
}

export interface ActionDecisionExplanation {
  sequence: number
  kind: SemanticDecision['kind']
  reason: SemanticDecision['reason']
  evaluatedAt: number
  wakeAt?: number
}

export interface ActionExplanation {
  action: {
    id: string
    intentId: string
    revision: number
    status: ActionStatus
    channel: string
    attempted: boolean
    terminalUncertain: boolean
    dueAt?: number
    expiresAt?: number
  }
  /** Recorded action approval, or the latest approval for its revision on older records. */
  decision?: ActionDecisionExplanation
  latestDecision?: ActionDecisionExplanation
  evidence: ActionEvidenceReference[]
}

interface ActionRow {
  intentId: string; occurrenceId: string; revision: number; status: ActionStatus; channel: string;
  attempted: number; terminalUncertain: number; expiresAt: number | null;
  decisionSequence: number | null; basisEvidenceId: string | null;
}

interface DecisionRow {
  sequence: number; evaluatedAt: number; kind: SemanticDecision['kind']; reason: SemanticDecision['reason'];
  evidenceJson: string | null; wakeAt: number | null;
}

type EvidenceRow = { kind: string; receivedAt: number; occurredFrom: number | null; occurredTo: number | null }
const publicEvidenceKinds = new Set(['message', 'asr', 'vlm', 'connector', 'image', 'audio', 'confirmation',
  'legacy.image', 'legacy.audio', 'legacy.event', 'legacy.fact'])

/** Reads one scope's audit trail with a metadata-only response. */
export function explainAction(runtime: MemoryRuntime, scopeId: string, actionId: string): ActionExplanation | undefined {
  const { store } = runtime
  const action = store.db.prepare(`
    SELECT intent_id AS intentId, occurrence_id AS occurrenceId, status, attempted,
      terminal_uncertain AS terminalUncertain, json_extract(payload,'$.revision') AS revision,
      json_extract(payload,'$.channel') AS channel, json_extract(payload,'$.expiresAt') AS expiresAt,
      json_extract(payload,'$.decisionSequence') AS decisionSequence, json_extract(payload,'$.basisEvidenceId') AS basisEvidenceId
    FROM v2_notice_action WHERE scope_id=? AND id=?
  `).get(scopeId, actionId) as ActionRow | undefined
  if (!action) return

  const decisionSql = `SELECT sequence, evaluated_at AS evaluatedAt, json_extract(payload,'$.result.kind') AS kind,
      json_extract(payload,'$.result.reason') AS reason, json_extract(payload,'$.result.evidence_ids') AS evidenceJson,
      json_extract(payload,'$.result.wake_at') AS wakeAt
    FROM v2_notice_decision WHERE scope_id=? AND intent_id=? AND occurrence_id=?
      AND json_extract(payload,'$.revision')=?`
  const key = [scopeId, action.intentId, action.occurrenceId, action.revision] as const
  const latest = store.db.prepare(`${decisionSql} ORDER BY sequence DESC LIMIT 1`).get(...key) as DecisionRow | undefined
  const approved = store.db.prepare(`
    ${decisionSql} AND json_extract(payload,'$.result.kind')='deliver' AND (? IS NULL OR sequence=?)
    ORDER BY sequence DESC LIMIT 1
  `).get(...key, action.decisionSequence, action.decisionSequence) as DecisionRow | undefined
  const later = latest && latest.sequence !== approved?.sequence ? latest : undefined
  const intent = store.db.prepare(`SELECT due_at AS dueAt, json_extract(payload,'$.basisEvidenceId') AS basis
    FROM v2_notice_intent WHERE scope_id=? AND id=? AND revision=?
  `).get(scopeId, action.intentId, action.revision) as { dueAt: number | null; basis: string | null } | undefined

  const references = new Map<string, EvidenceRelation[]>()
  const basis = action.basisEvidenceId ?? intent?.basis
  if (basis) references.set(basis, ['intent_basis'])
  addDecisionReferences(references, approved, 'approval')
  addDecisionReferences(references, later, 'latest_decision')
  const readEvidence = store.db.prepare(`SELECT kind, received_at AS receivedAt, occurred_from AS occurredFrom,
    occurred_to AS occurredTo FROM memory_evidence WHERE scope_id=? AND id=?`)
  const evidence: ActionEvidenceReference[] = []
  for (const [id, relations] of references) {
    const item = readEvidence.get(scopeId, id) as EvidenceRow | undefined
    if (!item) continue
    if (store.isEvidenceWithdrawn(scopeId, id)) evidence.push({ id, relations, status: 'withdrawn' })
    else evidence.push({ id, relations, status: 'available', receivedAt: item.receivedAt,
      ...(publicEvidenceKinds.has(item.kind) ? { kind: item.kind } : {}),
      ...(item.occurredFrom === null ? {} : { occurredFrom: item.occurredFrom }),
      ...(item.occurredTo === null ? {} : { occurredTo: item.occurredTo }),
    })
  }
  const clockAt = action.occurrenceId.startsWith('clock:') ? Number(action.occurrenceId.slice('clock:'.length)) : NaN
  const dueAt = intent?.dueAt ?? (Number.isSafeInteger(clockAt) ? clockAt : undefined)
  return {
    action: { id: actionId, intentId: action.intentId, revision: action.revision, status: action.status, channel: action.channel,
      attempted: action.attempted !== 0, terminalUncertain: action.terminalUncertain !== 0,
      ...(dueAt === undefined ? {} : { dueAt }),
      ...(action.expiresAt === null ? {} : { expiresAt: action.expiresAt }),
    },
    ...(approved ? { decision: summary(approved) } : {}),
    ...(later ? { latestDecision: summary(later) } : {}),
    evidence,
  }
}

function summary(row: DecisionRow): ActionDecisionExplanation {
  return { sequence: row.sequence, kind: row.kind, reason: row.reason, evaluatedAt: row.evaluatedAt,
    ...(row.wakeAt === null ? {} : { wakeAt: row.wakeAt }),
  }
}

function addDecisionReferences(references: Map<string, EvidenceRelation[]>, row: DecisionRow | undefined, relation: EvidenceRelation): void {
  if (!row?.evidenceJson) return
  const ids = JSON.parse(row.evidenceJson) as unknown
  if (!Array.isArray(ids)) return
  for (const id of new Set(ids)) {
    if (typeof id !== 'string') continue
    const existing = references.get(id)
    if (existing) existing.push(relation)
    else references.set(id, [relation])
  }
}
