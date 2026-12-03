import type { ActionStatus, MemoryRuntime, NoticeAction } from './runtime.ts'
import type { Evidence } from './types.ts'

interface Withdrawal {
  evidenceIds: string[]
  actionIds: string[]
}

interface ActionRow {
  id: string
  intent_id: string
  occurrence_id: string
  status: ActionStatus
  payload: string
}

/** Redacts remembered content and prevents pending delivery from trusting a withdrawn input. */
export function withdrawMemoryEvidence(runtime: MemoryRuntime, scopeId: string, id: string, now = Date.now()): Withdrawal {
  const { store } = runtime
  return store.transaction(() => {
    const evidenceIds = store.withdrawEvidence(scopeId, id, now)
    const actionIds: string[] = []
    if (!evidenceIds.length) return { evidenceIds, actionIds }

    const ids = JSON.stringify(evidenceIds)
    const db = store.db
    db.prepare('DELETE FROM v2_semantic_observation WHERE scope_id=? AND evidence_id IN (SELECT value FROM json_each(?))')
      .run(scopeId, ids)
    if (hasTable(runtime, 'v2_evidence_projection')) {
      db.prepare("UPDATE v2_evidence_projection SET intents_json='[]' WHERE scope_id=? AND evidence_id IN (SELECT value FROM json_each(?))")
        .run(scopeId, ids)
      db.prepare('DELETE FROM v2_projection_predicates WHERE scope_id=? AND evidence_id IN (SELECT value FROM json_each(?))')
        .run(scopeId, ids)
    }
    if (hasTable(runtime, 'v2_native_job')) {
      db.prepare(`DELETE FROM v2_native_job WHERE json_extract(payload,'$.evidence.scopeId')=? AND (
        id IN (SELECT value FROM json_each(?))
        OR EXISTS (SELECT 1 FROM json_each(payload,'$.evidence.parentIds') WHERE value IN (SELECT value FROM json_each(?)))
      )`).run(scopeId, ids, ids)
    }

    const affectedIntents = db.prepare(`SELECT id FROM v2_notice_intent WHERE scope_id=?
      AND json_extract(payload,'$.basisEvidenceId') IN (SELECT value FROM json_each(?))`)
      .all(scopeId, ids).map(row => String(row.id))
    const intentIds = JSON.stringify(affectedIntents)
    db.prepare(`UPDATE v2_notice_intent SET state='canceled',payload=json_set(payload,'$.text','','$.state','canceled')
      WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))`).run(scopeId, intentIds)
    db.prepare(`DELETE FROM v2_temporary_standing_permission WHERE scope_id=? AND (
      evidence_id IN (SELECT value FROM json_each(?)) OR intent_id IN (SELECT value FROM json_each(?))
    )`).run(scopeId, ids, intentIds)

    const affected = new Set(evidenceIds)
    const rows = db.prepare('SELECT id,intent_id,occurrence_id,status,payload FROM v2_notice_action WHERE scope_id=?')
      .all(scopeId) as unknown as ActionRow[]
    const findApproval = db.prepare(`SELECT json_extract(payload,'$.result.evidence_ids') AS evidence FROM v2_notice_decision
      WHERE scope_id=? AND intent_id=? AND occurrence_id=? AND json_extract(payload,'$.revision')=?
        AND json_extract(payload,'$.result.kind')='deliver' AND (? IS NULL OR sequence=?)
      ORDER BY sequence DESC LIMIT 1`)
    const redact = db.prepare(`UPDATE v2_notice_action SET status=?,payload=json_set(payload,'$.text','') WHERE id=? AND scope_id=?`)
    for (const row of rows) {
      const action = JSON.parse(row.payload) as NoticeAction
      const basis = action.basisEvidenceId ?? runtime.getIntent(scopeId, row.intent_id)?.basisEvidenceId
      const sequence = action.decisionSequence ?? null
      const approval = findApproval.get(scopeId, row.intent_id, row.occurrence_id, action.revision, sequence, sequence)
      const usesWithdrawnEvidence = typeof approval?.evidence === 'string'
        && (JSON.parse(approval.evidence) as string[]).some(evidenceId => affected.has(evidenceId))
      if (!(basis && affected.has(basis)) && !usesWithdrawnEvidence) continue
      const cancel = row.status === 'queued' || row.status === 'dispatching' || row.status === 'submitted'
      redact.run(cancel ? 'canceled' : row.status, row.id, scopeId)
      if (cancel) actionIds.push(row.id)
    }
    db.prepare(`UPDATE v2_notice_decision SET payload=json_remove(payload,'$.result.predicates') WHERE scope_id=?
      AND EXISTS (SELECT 1 FROM json_each(payload,'$.result.evidence_ids') WHERE value IN (SELECT value FROM json_each(?)))`)
      .run(scopeId, ids)
    return { evidenceIds, actionIds }
  })
}

/** A correction keeps the original tombstone and uses a new source ID with its own provenance. */
export function correctMemoryEvidence(runtime: MemoryRuntime, scopeId: string, id: string, replacement: Evidence,
  now = Date.now()): Withdrawal & { replacementId: string } {
  if (replacement.scopeId !== scopeId || replacement.id === id) throw new Error('Correction must have a new identity in the original scope')
  return runtime.store.transaction(() => {
    const result = withdrawMemoryEvidence(runtime, scopeId, id, now)
    if (!result.evidenceIds.length) throw new Error('Unknown evidence to correct')
    const { evidence } = runtime.store.appendEvidence(replacement)
    if (evidence.id !== replacement.id || runtime.store.isEvidenceWithdrawn(scopeId, evidence.id)) {
      throw new Error('Correction must use new source evidence unrelated to the withdrawn lineage')
    }
    runtime.store.db.exec(`CREATE TABLE IF NOT EXISTS v2_evidence_correction (
      scope_id TEXT NOT NULL, evidence_id TEXT NOT NULL, replacement_id TEXT NOT NULL, corrected_at INTEGER NOT NULL,
      PRIMARY KEY(scope_id, evidence_id, replacement_id),
      FOREIGN KEY(scope_id, evidence_id) REFERENCES memory_evidence(scope_id,id),
      FOREIGN KEY(scope_id, replacement_id) REFERENCES memory_evidence(scope_id,id)
    ) STRICT`)
    runtime.store.db.prepare('INSERT INTO v2_evidence_correction VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(scopeId, id, replacement.id, now)
    return { ...result, replacementId: replacement.id }
  })
}

function hasTable(runtime: MemoryRuntime, name: string): boolean {
  return runtime.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined
}
