import type { NativeIngress } from './native.ts'
import { projectedIntentId, type ProjectedIntent } from './projection.ts'
import type { MemoryRuntime, NoticeIntent } from './runtime.ts'
import { missingPersonalPrerequisites } from './standing-extractor.ts'

/** Checks pre-upgrade rules against the original native projection before DSH resumes outbound delivery. */
export function reconcilePersonalStandingPrerequisites(runtime: MemoryRuntime, native?: NativeIngress, now = Date.now()): string[] {
  if (runtime.mode !== 'active') return []
  const { store } = runtime
  if (store.db.prepare(`SELECT count(*) AS count FROM sqlite_master WHERE type='table'
    AND name IN ('v2_evidence_projection','v2_native_event_receipt')`).get()?.count !== 2) return []
  const rows = store.db.prepare(`
    SELECT notice.payload AS notice_json, projected.value AS projection_json
    FROM v2_notice_intent AS notice
    JOIN v2_native_event_receipt AS receipt ON receipt.id=json_extract(notice.payload,'$.basisEvidenceId')
    JOIN v2_evidence_projection AS projection ON projection.scope_id=notice.scope_id
      AND projection.evidence_id=receipt.id AND projection.purpose=json_extract(notice.payload,'$.purpose')
    JOIN json_each(projection.intents_json) AS projected
      ON json_extract(projected.value,'$.id')=notice.id AND json_extract(projected.value,'$.state')='active'
    WHERE notice.state IN ('active','paused') AND notice.due_at IS NULL
      AND json_extract(notice.payload,'$.rule.source')='explicit_request'
      AND (json_type(notice.payload,'$.prerequisiteReview') IS NULL
        OR json_type(notice.payload,'$.rule.valid_from') IS NULL)
  `).all() as { notice_json: string; projection_json: string }[]
  const withdrawn: string[] = []
  for (const row of rows) {
    const intent = JSON.parse(row.notice_json) as NoticeIntent
    const { candidate, id } = JSON.parse(row.projection_json) as ProjectedIntent
    const { scope_id: scopeId } = intent.rule
    const { basisEvidenceId, basisAccess, recipientId, purpose } = intent
    if (intent.report || intent.episodeId || intent.rule.actor?.person_id !== recipientId
      || !basisAccess || basisAccess.subjectIds.length !== 1 || basisAccess.subjectIds[0] !== recipientId
      || candidate.appliesTo !== 'future_episodes' || candidate.time !== null || candidate.actor?.personId !== recipientId
      || candidate.recipientPersonId !== recipientId || candidate.message !== intent.text
      || candidate.evidenceIds.length !== 1 || candidate.evidenceIds[0] !== basisEvidenceId
      || !candidate.when.length || !candidate.when.every(item => item.key === 'condition' && typeof item.value === 'string')
      || id !== projectedIntentId(basisEvidenceId, purpose, candidate)) continue
    const evidence = store.getEvidence(scopeId, basisEvidenceId)
    if (!evidence || store.isEvidenceWithdrawn(scopeId, evidence.id) || evidence.kind !== basisAccess.kind
      || (evidence.kind !== 'message' && evidence.kind !== 'asr')
      || !evidence.participants?.some(part => part.relation === 'speaker' && part.personId === recipientId)
      || evidence.participants.some(part => part.relation === 'addressee' || (part.personId && part.personId !== recipientId))) continue
    const payload = evidence.payload
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue
    const text = evidence.kind === 'asr' ? payload.transcript : payload.text
    if (typeof text !== 'string') continue
    const sourceTimestamp = evidence.occurredFrom
    const prospectiveFrom = sourceTimestamp !== undefined && Number.isSafeInteger(sourceTimestamp)
      && sourceTimestamp >= 0 && sourceTimestamp <= now ? sourceTimestamp : undefined
    const required = !intent.prerequisiteReview
      && missingPersonalPrerequisites(text, intent.text, candidate.when.map(item => String(item.value)))
    if (required) {
      const when = native?.rebindRepairedPersonalConditions(intent, candidate,
        required.map(value => ({ key: 'condition', value })), evidence.sourceKey, now)
      withdrawn.push(...runtime.reconcilePersonalPrerequisites(scopeId, id, intent.revision, when, prospectiveFrom))
    } else if (intent.rule.valid_from === undefined && prospectiveFrom !== undefined) {
      withdrawn.push(...runtime.reconcilePersonalProspectiveStart(scopeId, id, intent.revision, prospectiveFrom))
    }
  }
  return withdrawn
}
