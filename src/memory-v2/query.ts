import type { MemoryStore } from './store.ts'
import type { Claim, Evidence, Grant } from './types.ts'

export interface MemoryQueryContext {
  scopeId: string
  principalId: string
  purpose: string
}

export interface MemoryQueryInput {
  subjectPersonId?: string
  query?: string
  at?: number
  limit?: number
  selfOnly?: boolean
}

export type MemoryQueryHit = Pick<Claim, 'id' | 'revision' | 'perspectivePersonId' | 'predicate' | 'origin'
  | 'state' | 'recordedAt' | 'validFrom' | 'validTo'> & {
  subjectPersonId: string
  value: string | number | boolean
  evidence: Array<Pick<Evidence, 'id' | 'kind' | 'occurredFrom' | 'occurredTo'> & { stance: 'supports' | 'contradicts' }>
}

const secretLabel = /secret|password|passwd|credential|api[_. -]?key|token|bearer|cookie|authorization|private[_. -]?key/iu
const secretValue = /\b(?:bearer\s|(?:sk|kairos-(?:src|read))-[\w-]{16,}|-----BEGIN\b)|(?:password|secret|token)\s*[:=]/iu
const label = /^\p{L}[\p{L}\p{M}\p{N}_.-]{0,79}$/u

/** Projected facts are read only within the server-authenticated member context. */
export function queryMemory(store: MemoryStore, context: MemoryQueryContext, input: MemoryQueryInput,
  now = Date.now()): MemoryQueryHit[] {
  const { scopeId, principalId, purpose } = context
  const subjectPersonId = input.subjectPersonId ?? principalId
  const at = input.at ?? now
  const limit = Math.min(input.limit ?? 8, 40)
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(at) || at < 0 || at > now
    || !Number.isSafeInteger(limit) || limit < 1 || !store.getPerson(scopeId, principalId)
    || !store.getPerson(scopeId, subjectPersonId) || (input.selfOnly && subjectPersonId !== principalId)) return []

  const grantsBySubject = new Map<string, Grant[]>()
  for (const grant of store.listGrants(scopeId, now)) {
    if (grant.operation !== 'read' || grant.purpose !== purpose || grant.granteeRef !== 'person:' + principalId
      || grant.grantedByPersonId !== grant.subjectPersonId) continue
    const grants = grantsBySubject.get(grant.subjectPersonId) ?? []
    grants.push(grant)
    grantsBySubject.set(grant.subjectPersonId, grants)
  }
  if (!grantsBySubject.has(subjectPersonId)) return []

  const search = normalize(input.query ?? '')
  const terms = searchTerms(search)
  const evidenceCache = new Map<string, Evidence | undefined>()
  const ranked: Array<{ hit: MemoryQueryHit; score: number }> = []
  let connectorStateWasInvalidated: ReturnType<typeof connectorStateInvalidationCheck> | undefined
  for (const claim of store.readContextClaims(scopeId, subjectPersonId, purpose, at, now)) {
    const value = previewValue(claim.value)
    if (value === undefined || !label.test(claim.predicate) || secretLabel.test(claim.predicate)) continue
    if (evidenceCache.size >= 512) evidenceCache.clear()
    const evidence = authorizedEvidence(store, claim, subjectPersonId, grantsBySubject, evidenceCache, input.selfOnly === true)
    if (!evidence) continue
    const score = searchScore(search, terms, claim.predicate, String(value))
    if (score === 0) continue
    if (evidence.some(item => item.kind === 'connector')) {
      connectorStateWasInvalidated ??= connectorStateInvalidationCheck(store, context, subjectPersonId, at, now)
      if (connectorStateWasInvalidated(claim, evidence)) continue
    }
    const { id, revision, perspectivePersonId, predicate, origin, state, recordedAt, validFrom, validTo } = claim
    const hit = { id, revision, subjectPersonId, perspectivePersonId, predicate, value, origin, state, recordedAt, validFrom, validTo, evidence }
    ranked.push({ hit, score })
    if (!search && ranked.length === limit) break
    if (search) {
      ranked.sort((left, right) => right.score - left.score || right.hit.recordedAt - left.hit.recordedAt
        || left.hit.id.localeCompare(right.hit.id))
      if (ranked.length > limit) ranked.pop()
    }
  }
  return ranked.map(({ hit }) => hit)
}

function connectorStateInvalidationCheck(store: MemoryStore, context: MemoryQueryContext, subject: string, at: number, now: number) {
  const { db } = store
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v2_semantic_observation'").get()) {
    return () => false
  }
  const marker = db.prepare(`
    SELECT 1
    FROM v2_semantic_observation AS cited
    JOIN memory_evidence AS original ON original.scope_id=cited.scope_id AND original.id=cited.evidence_id
    JOIN v2_semantic_observation AS later ON later.scope_id=cited.scope_id AND later.episode_id=cited.episode_id
    JOIN memory_evidence AS observation ON observation.scope_id=later.scope_id AND observation.id=later.evidence_id
    WHERE cited.scope_id=$scope AND cited.evidence_id=$id
      AND json_extract(cited.payload,'$.purpose')=$purpose
      AND json_extract(later.payload,'$.purpose')=$purpose
      AND json_extract(cited.payload,'$.person_id')=$subject
      AND json_extract(later.payload,'$.person_id')=$subject
      AND original.source_key=json_extract(cited.payload,'$.state_source')
      AND observation.source_key=original.source_key
      AND json_extract(later.payload,'$.state_source')=original.source_key
      AND json_extract(later.payload,'$.connector.endpointId')=json_extract(cited.payload,'$.connector.endpointId')
      AND json_extract(later.payload,'$.connector.bindingRevision')=json_extract(cited.payload,'$.connector.bindingRevision')
      AND json_extract(later.payload,'$.event_at') BETWEEN json_extract(cited.payload,'$.event_at') AND $at
      AND observation.kind='connector' AND observation.received_at<=$now
      AND (json_extract(later.payload,'$.withdrawnState')=1 OR NOT EXISTS (
        SELECT 1 FROM memory_evidence_withdrawal WHERE scope_id=later.scope_id AND evidence_id=later.evidence_id
      ))
      AND EXISTS (SELECT 1 FROM json_each(later.payload,'$.unknown_keys') WHERE value=$predicate)
      AND EXISTS (
        SELECT 1 FROM json_each(cited.payload,'$.facts') AS fact
        WHERE json_extract(fact.value,'$.key')=$predicate
          AND json_type(fact.value,'$.value')=json_type($value,'$')
          AND json_extract(fact.value,'$.value')=json_extract($value,'$')
          AND json_extract(fact.value,'$.truth')=$truth
      )
    LIMIT 1
  `)
  return (claim: Claim, evidence: MemoryQueryHit['evidence']): boolean => {
    const value = JSON.stringify(claim.value)
    return evidence.some(({ id, kind, stance }) => kind === 'connector' && marker.get({
      scope: context.scopeId, purpose: context.purpose, subject, at, now, id,
      predicate: claim.predicate, value, truth: stance === 'supports' ? 1 : 0,
    }) !== undefined)
  }
}

function authorizedEvidence(store: MemoryStore, claim: Claim, subject: string, grants: Map<string, Grant[]>,
  cache: Map<string, Evidence | undefined>, selfOnly: boolean): MemoryQueryHit['evidence'] | undefined {
  const mandatory = claim.perspectivePersonId && claim.perspectivePersonId !== subject
    ? [subject, claim.perspectivePersonId] : [subject]
  const checked = new Set<string>()
  const pending = claim.evidence.map(({ evidenceId }) => evidenceId)
  while (pending.length) {
    const id = pending.pop()!
    if (checked.has(id)) continue
    if (checked.size >= 128) return
    checked.add(id)
    if (!cache.has(id)) cache.set(id, store.isEvidenceWithdrawn(claim.scopeId, id) ? undefined : store.getEvidence(claim.scopeId, id, false))
    const evidence = cache.get(id)
    if (!evidence?.participants?.length || evidence.participants.some(person => !person.personId)) return
    const people = new Set([...mandatory, ...evidence.participants.map(person => person.personId!)])
    if (selfOnly && people.size !== 1) return
    if ([...people].some(person => !grants.get(person)?.some(grant => permits(grant, evidence, claim.predicate)))) return
    for (const parent of evidence.parentIds ?? []) pending.push(parent)
  }
  return claim.evidence.map(({ evidenceId, stance }) => {
    const { id, kind, occurredFrom, occurredTo } = cache.get(evidenceId)!
    return { id, kind, stance, occurredFrom, occurredTo }
  })
}

function permits(grant: Grant, evidence: Evidence, predicate: string): boolean {
  const limits = grant.restrictions
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)
    || Object.keys(limits).some(key => !['sourceKeys', 'kinds', 'predicates'].includes(key))) return false
  return Array.isArray(limits.sourceKeys) && limits.sourceKeys.includes(evidence.sourceKey)
    && (limits.kinds === undefined || (Array.isArray(limits.kinds) && limits.kinds.includes(evidence.kind)))
    && (limits.predicates === undefined || (Array.isArray(limits.predicates) && limits.predicates.includes(predicate)))
}

function previewValue(value: Claim['value']): MemoryQueryHit['value'] | undefined {
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
  if (typeof value === 'string' && value.length <= 160 && value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value)
    && !secretValue.test(value)) return value
}

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')
}

function searchTerms(text: string): string[] {
  const terms = new Set<string>()
  for (const word of text.match(/\p{Script=Han}+|[\p{L}\p{N}_.-]+/gu) ?? []) {
    const chars = Array.from(word)
    if (chars.length === 1 || !/\p{Script=Han}/u.test(word)) terms.add(word)
    else for (let i = 1; i < chars.length; i++) terms.add(chars[i - 1]! + chars[i]!)
  }
  return [...terms]
}

function searchScore(search: string, terms: string[], predicate: string, value: string): number {
  if (!search) return 1
  const key = normalize(predicate)
  const content = normalize(value)
  if (key === search) return 1000
  if (content === search) return 100
  if (key.includes(search)) return 20
  if (content.includes(search)) return 10
  return terms.reduce((score, term) => score + Number(key.includes(term)) + Number(content.includes(term)), 0)
}
