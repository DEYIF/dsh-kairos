import { createHash } from 'node:crypto'
import type { EventMemory, EventStore } from '../events.ts'
import type { Fact, FactStore } from '../facts.ts'
import type { LegacyEventDeletion } from '../memory.ts'
import type { Observation, ObservationStore } from '../observations.ts'
import { sourceTimestamp } from '../source-time.ts'
import { withdrawMemoryEvidence } from './correction.ts'
import type { MemoryRuntime } from './runtime.ts'
import type { MemoryStore } from './store.ts'
import type { Claim, JsonValue, Scope } from './types.ts'

export interface LegacyMemorySources {
  events: Pick<EventStore, 'list'>
  facts: Pick<FactStore, 'list'>
  observations: Pick<ObservationStore, 'list'>
  deletions?: () => readonly LegacyEventDeletion[]
}

export interface LegacyImportResult {
  observationsInserted: number
  eventRevisions: number
  factRevisions: number
}

type LegacyKind = 'observation' | 'event' | 'fact'
type LegacyMemoryValue = { [key: string]: JsonValue }
type ClaimImportStatus = 'inserted' | 'unchanged' | 'blocked'

export function legacyMemoryId(kind: LegacyKind, originalId: string): string {
  return `legacy:${kind}:${originalId}`
}

export function isLegacyDeleted(store: MemoryStore, kind: 'event' | 'fact', id: string): boolean {
  return store.db.prepare('SELECT 1 FROM v2_legacy_deletion WHERE kind=? AND original_id=?').get(kind, id) !== undefined
}

/** The legacy source is profile-local; imported copies in all scopes share its stable IDs. */
export function reconcileLegacyMemoryDeletions(runtime: MemoryRuntime, deletions: readonly LegacyEventDeletion[],
  withdrawOutbox?: (id: string) => void): void {
  const { store } = runtime
  for (const { eventId, factIds, deletedAt } of deletions) {
    if (isLegacyDeleted(store, 'event', eventId)) continue
    store.transaction(() => {
      const remember = store.db.prepare('INSERT INTO v2_legacy_deletion VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      if (!remember.run('event', eventId, deletedAt).changes) return
      const historicalFacts = store.db.prepare(`SELECT DISTINCT external_id FROM memory_evidence
        WHERE source_key='legacy:fact' AND json_extract(payload_json,'$.eventId')=?`).all(eventId)
      const allFacts = [...new Set([...factIds, ...historicalFacts.map(row => String(row.external_id))])]
      for (const id of allFacts) remember.run('fact', id, deletedAt)
      const imported = store.db.prepare(`SELECT scope_id, id FROM memory_evidence AS evidence
        WHERE (source_key='legacy:event' AND external_id=? OR
               source_key='legacy:fact' AND external_id IN (SELECT value FROM json_each(?)))
          AND NOT EXISTS (SELECT 1 FROM memory_evidence_withdrawal AS withdrawal
            WHERE withdrawal.scope_id=evidence.scope_id AND withdrawal.evidence_id=evidence.id)
        ORDER BY source_key`).all(eventId, JSON.stringify(allFacts))
      const enqueue = store.db.prepare('INSERT INTO v2_legacy_deletion_withdrawal VALUES (?) ON CONFLICT DO NOTHING')
      for (const { scope_id: scopeId, id } of imported) {
        if (store.isEvidenceWithdrawn(String(scopeId), String(id))) continue
        const { actionIds } = withdrawMemoryEvidence(runtime, String(scopeId), String(id), deletedAt)
        for (const actionId of actionIds) enqueue.run(actionId)
      }
    })
  }
  if (runtime.mode !== 'active' || !withdrawOutbox) return
  const finish = store.db.prepare('DELETE FROM v2_legacy_deletion_withdrawal WHERE action_id=?')
  for (const row of store.db.prepare('SELECT action_id FROM v2_legacy_deletion_withdrawal').all()) {
    const id = String(row.action_id)
    try {
      withdrawOutbox(id)
      finish.run(id)
    } catch {
      console.error('Kairos will retry a legacy event notice withdrawal', id)
    }
  }
}

/** Imports the current v1 snapshot into the legacy owner's scope, committing each complete record independently. */
export function importLegacyMemory(
  store: MemoryStore,
  scope: Scope,
  sources: LegacyMemorySources,
  now = Date.now(),
): LegacyImportResult {
  if (!Number.isSafeInteger(now) || Math.abs(now) > 8_640_000_000_000_000) throw new RangeError('Invalid import time')
  store.putScope(scope)
  const result: LegacyImportResult = { observationsInserted: 0, eventRevisions: 0, factRevisions: 0 }
  for (const observation of sources.observations.list(Number.MAX_SAFE_INTEGER)) {
    if (importObservation(store, scope.id, observation, now)) result.observationsInserted++
  }
  const blockedEvents = new Set<string>()
  for (const event of sources.events.list()) {
    const parents = (event.facts ?? []).flatMap(fact => fact.observationIds ?? []).map(id => legacyMemoryId('observation', id))
    const status = importClaim(store, scope.id, 'event', event.id, eventValue(event), parents, now)
    if (status === 'inserted') result.eventRevisions++
    if (status === 'blocked') blockedEvents.add(event.id)
  }
  for (const fact of sources.facts.list()) {
    if (fact.eventId && blockedEvents.has(fact.eventId)) continue
    const parents = (fact.observationIds ?? []).map(id => legacyMemoryId('observation', id))
    const eventEvidence = eventEvidenceForFact(store, scope.id, fact)
    if (eventEvidence) parents.push(eventEvidence)
    if (importClaim(store, scope.id, 'fact', fact.id, factValue(fact), parents, now) === 'inserted') result.factRevisions++
  }
  return result
}

function eventEvidenceForFact(store: MemoryStore, scopeId: string, fact: Fact): string | undefined {
  const factTime = epoch(fact.updatedAt) ?? epoch(fact.createdAt)
  if (!fact.eventId || factTime === undefined) return
  // The historical parent is relevant even when getClaim hides its withdrawn contents.
  const row = store.db.prepare(`
    SELECT evidence.id FROM memory_claim_evidence AS link
    JOIN memory_evidence AS evidence ON evidence.scope_id=link.scope_id AND evidence.id=link.evidence_id
    WHERE link.scope_id=? AND link.claim_id=? AND evidence.source_key='legacy:event' AND evidence.occurred_from<=?
    ORDER BY link.claim_revision DESC
    LIMIT 1
  `).get(scopeId, legacyMemoryId('event', fact.eventId), factTime)
  return row?.id as string | undefined
}

function importObservation(store: MemoryStore, scopeId: string, observation: Observation, now: number): boolean {
  const id = legacyMemoryId('observation', observation.id)
  const occurredAt = observation.captureTimeKnown ? epoch(observation.capturedAt) : undefined
  const receivedAt = epoch(observation.createdAt) ?? occurredAt ?? now
  const value = jsonObject({
    originalId: observation.id,
    device: observation.device,
    modality: observation.modality,
    sessionId: observation.sessionId,
    trigger: observation.trigger,
    summary: observation.summary,
    transcript: observation.transcript,
    createdAt: observation.createdAt,
    capturedAt: observation.capturedAt,
    captureTimeKnown: observation.captureTimeKnown,
    model: observation.model,
    confidence: observation.confidence,
    tags: observation.tags,
    changes: observation.changes,
    entities: observation.entities,
    uncertain: observation.uncertain,
    durationMs: observation.durationMs,
  })
  return store.appendEvidence({
    scopeId, id, sourceKey: 'legacy:observation', externalId: observation.id,
    kind: `legacy.${observation.modality}`, receivedAt, ...interval(occurredAt),
    timeQuality: occurredAt === undefined ? 'unknown' : 'source', payload: value,
  }).status === 'inserted'
}

function importClaim(
  store: MemoryStore,
  scopeId: string,
  kind: 'event' | 'fact',
  originalId: string,
  value: LegacyMemoryValue,
  candidates: string[],
  now: number,
): ClaimImportStatus {
  return store.transaction(() => {
    if (isLegacyDeleted(store, kind, originalId)
      || (kind === 'fact' && typeof value.eventId === 'string' && isLegacyDeleted(store, 'event', value.eventId))) return 'blocked'
    const id = legacyMemoryId(kind, originalId)
    const previous = store.getClaim(scopeId, id)
    const updatedAt = epoch(value.updatedAt) ?? epoch(value.createdAt)
    if (isOlderSnapshot(kind, value, updatedAt, previous)) return 'unchanged'
    if (candidates.some(candidate => store.isEvidenceWithdrawn(scopeId, candidate))) return 'blocked'
    if (!previous && store.db.prepare('SELECT 1 FROM memory_claim WHERE scope_id=? AND id=?').get(scopeId, id)) {
      // A legacy update cannot replace a redacted record after its parent links have changed.
      return 'blocked'
    }

    const parentIds = [...new Set(candidates)].filter(candidate => store.getEvidence(scopeId, candidate)).sort()
    const part = createHash('sha256').update(JSON.stringify(canonical({ value, parentIds }))).digest('hex')
    const record = store.appendEvidence({
      scopeId,
      id: `${id}@${part}`,
      sourceKey: `legacy:${kind}`,
      externalId: originalId,
      part,
      kind: `legacy.${kind}`,
      receivedAt: updatedAt ?? now,
      ...interval(updatedAt),
      timeQuality: updatedAt === undefined ? 'unknown' : 'source',
      payload: value,
      parentIds,
    })
    if (record.status === 'duplicate') return 'unchanged'
    store.putClaim({
      scopeId, id, revision: (previous?.revision ?? 0) + 1, predicate: `legacy.${kind}`, value, origin: 'imported',
      state: kind === 'fact' && value.status === 'cancelled' ? 'retracted' : 'asserted',
      recordedAt: Math.max(updatedAt ?? now, previous?.recordedAt ?? -Infinity),
      evidence: [{ evidenceId: record.evidence.id, stance: 'supports' }],
    })
    return 'inserted'
  })
}

function isOlderSnapshot(
  kind: 'event' | 'fact',
  incoming: LegacyMemoryValue,
  updatedAt: number | undefined,
  previous: Claim | undefined,
): boolean {
  const last = previous?.value
  if (!last || typeof last !== 'object' || Array.isArray(last)) return false
  if (kind === 'event' && typeof incoming.sourceRevision === 'number' && typeof last.sourceRevision === 'number'
    && incoming.sourceRevision !== last.sourceRevision) return incoming.sourceRevision < last.sourceRevision
  const lastUpdate = epoch(last.updatedAt) ?? epoch(last.createdAt)
  return updatedAt !== undefined && lastUpdate !== undefined && updatedAt < lastUpdate
}

function eventValue(event: EventMemory): LegacyMemoryValue {
  return jsonObject({
    originalId: event.id, eventKey: event.eventKey, title: event.title, sourceRevision: event.revision,
    time: event.time, timeDetails: event.timeDetails, context: event.context, participants: event.participants,
    facts: event.facts, cues: event.cues, links: event.links, status: event.status,
    createdAt: event.createdAt, updatedAt: event.updatedAt,
  })
}

function factValue(fact: Fact): LegacyMemoryValue {
  return jsonObject({
    originalId: fact.id, kind: fact.kind, subject: fact.subject, text: fact.text, speech: fact.speech, evidence: fact.evidence,
    status: fact.status, delivery: fact.delivery, audience: fact.audience,
    interruptionPolicy: fact.interruptionPolicy, channelSource: fact.channelSource, channelReason: fact.channelReason,
    speechMode: fact.speechMode, timing: fact.timing,
    dueAt: fact.dueAt, dueDetails: fact.dueDetails, availableAt: fact.availableAt, deferredFrom: fact.deferredFrom, eventTime: fact.eventTime,
    observationIds: fact.observationIds, eventId: fact.eventId, unitId: fact.unitId, serviceKey: fact.serviceKey,
    generation: fact.generation, reportId: fact.reportId, importance: fact.importance, deliveryVersion: fact.deliveryVersion,
    attempts: fact.attempts, emissions: fact.emissions, lastAttemptAt: fact.lastAttemptAt, lastEmittedAt: fact.lastEmittedAt,
    createdAt: fact.createdAt, updatedAt: fact.updatedAt,
  })
}

function epoch(value: unknown): number | undefined {
  const stamp = sourceTimestamp(value)
  return stamp === undefined ? undefined : Date.parse(stamp)
}

function interval(at: number | undefined): { occurredFrom?: number; occurredTo?: number } {
  return at === undefined || at === 8_640_000_000_000_000 ? {} : { occurredFrom: at, occurredTo: at + 1 }
}

function jsonObject(object: Record<string, unknown>): LegacyMemoryValue {
  return JSON.parse(JSON.stringify(object)) as LegacyMemoryValue
}

function canonical(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, entry]) => [key, canonical(entry)]))
}
