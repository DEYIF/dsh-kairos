import { open } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { listLegacyEventDeletions } from '../src/memory.ts'
import { ObservationStore } from '../src/observations.ts'
import { importLegacyMemory, isLegacyDeleted, legacyMemoryId, reconcileLegacyMemoryDeletions } from '../src/memory-v2/legacy.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { sourceTimestamp } from '../src/source-time.ts'

class RehearsalError extends Error {}

function check(condition, message) {
  if (!condition) throw new RehearsalError(message)
}

function same(actual, expected, message) {
  check(isDeepStrictEqual(actual, expected), message)
}

const retainedFactFields = [
  'kind', 'subject', 'text', 'status', 'dueAt', 'dueDetails', 'eventId', 'reportId', 'deliveryVersion',
  'speech', 'delivery', 'audience', 'channelSource', 'channelReason', 'interruptionPolicy',
  'availableAt', 'deferredFrom', 'speechMode', 'timing', 'lastAttemptAt',
]
const excludedFields = ['channel', 'channels', 'address', 'attachments', 'artifactPath', 'audioPath', 'frames', 'deliveryDefinition']

async function readSnapshot(path) {
  const file = await open(path, 'r')
  try {
    check((await file.stat()).isFile(), 'A legacy state file is required.')
    const snapshot = JSON.parse(await file.readFile('utf8'))
    check(snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot), 'Legacy state must be a JSON object.')
    return snapshot
  } finally {
    await file.close()
  }
}

function readLegacy(state) {
  const observations = new ObservationStore(state)
  const events = new EventStore(state)
  const facts = new FactStore(state)
  const listed = {
    observations: observations.list(Number.MAX_SAFE_INTEGER),
    events: events.list(),
    facts: facts.list(),
  }
  for (const [store, records] of [[observations, listed.observations], [events, listed.events], [facts, listed.facts]]) {
    for (const record of records) same(store.get(record.id), record, 'Legacy lookup disagrees with its snapshot list.')
  }
  return { sources: { observations, events, facts }, listed }
}

function verifyProjection(store, scopeId, expected) {
  const { observations, events, facts } = expected
  const count = table => store.db.prepare('SELECT count(*) AS total FROM ' + table).get().total
  same(count('memory_evidence'), observations.length + events.length + facts.length, 'Unexpected Evidence count.')
  same(count('memory_claim'), events.length + facts.length, 'Unexpected Claim count.')
  same(count('memory_claim_evidence'), events.length + facts.length, 'Unexpected Claim evidence count.')
  same(count('v2_notice_intent'), 0, 'Migration unexpectedly created a NoticeIntent.')
  same(count('v2_notice_decision'), 0, 'Migration unexpectedly created a notice decision.')
  same(count('v2_notice_action'), 0, 'Migration unexpectedly created an outbound action.')
  const observationIds = new Set()
  let knownCaptureTimes = 0
  function verifyExcluded(payload) {
    check(payload && excludedFields.every(field => !Object.hasOwn(payload, field)), 'Evidence contains an excluded routing or media field.')
  }
  for (const observation of observations) {
    const id = legacyMemoryId('observation', observation.id)
    const evidence = store.getEvidence(scopeId, id)
    check(evidence?.sourceKey === 'legacy:observation' && evidence.externalId === observation.id,
      'An Observation was not preserved as Evidence.')
    verifyExcluded(evidence.payload)
    for (const field of ['modality', 'summary', 'transcript']) {
      same(evidence.payload[field], observation[field], 'An imported Observation field did not match.')
    }
    const sourceTime = observation.captureTimeKnown ? sourceTimestamp(observation.capturedAt) : undefined
    same(evidence.timeQuality, sourceTime ? 'source' : 'unknown', 'Observation time quality changed.')
    same(evidence.occurredFrom, sourceTime ? Date.parse(sourceTime) : undefined, 'Observation capture time changed.')
    if (sourceTime) knownCaptureTimes++
    observationIds.add(id)
  }

  const eventEvidence = new Map()
  let parentLinks = 0
  function verifyClaim(kind, record) {
    const claim = store.getClaim(scopeId, legacyMemoryId(kind, record.id))
    check(claim?.origin === 'imported' && claim.predicate === 'legacy.' + kind && claim.revision === 1
      && claim.value?.originalId === record.id && claim.evidence.length === 1, 'A legacy record was not preserved as an imported Claim.')
    same(claim.state, kind === 'fact' && record.status === 'cancelled' ? 'retracted' : 'asserted', 'A Claim state changed.')
    const evidence = store.getEvidence(scopeId, claim.evidence[0].evidenceId)
    check(evidence?.sourceKey === 'legacy:' + kind && evidence.externalId === record.id,
      'An imported Claim has missing or mismatched Evidence.')
    same(evidence.payload, claim.value, 'Claim and linked Evidence disagree on the imported value.')
    verifyExcluded(evidence.payload)
    return evidence
  }

  function verifyParents(evidence, observationRefs, eventParent) {
    const parents = observationRefs.map(id => legacyMemoryId('observation', id)).filter(id => observationIds.has(id))
    if (eventParent) parents.push(eventParent.id)
    same([...(evidence.parentIds ?? [])].sort(), [...new Set(parents)].sort(), 'Imported evidence parent links changed.')
    parentLinks += new Set(parents).size
  }

  for (const event of events) {
    const evidence = verifyClaim('event', event)
    for (const field of ['title', 'time', 'timeDetails', 'status']) {
      same(evidence.payload[field], event[field], 'An imported Event field did not match.')
    }
    same(evidence.payload.sourceRevision, event.revision, 'The Event source revision changed.')
    verifyParents(evidence, (event.facts ?? []).flatMap(fact => fact.observationIds ?? []))
    eventEvidence.set(event.id, evidence)
  }
  for (const fact of facts) {
    const evidence = verifyClaim('fact', fact)
    for (const field of retainedFactFields) {
      same(evidence.payload[field], fact[field], 'An imported Fact metadata field did not match.')
    }
    const parent = eventEvidence.get(fact.eventId)
    const time = sourceTimestamp(fact.updatedAt) ?? sourceTimestamp(fact.createdAt)
    verifyParents(evidence, fact.observationIds ?? [], time && parent?.occurredFrom <= Date.parse(time) ? parent : undefined)
  }
  same(count('memory_evidence_parent'), parentLinks, 'Unexpected evidence parent count.')
  return { evidence: count('memory_evidence'), claims: count('memory_claim'), parentLinks, knownCaptureTimes,
    unknownCaptureTimes: observations.length - knownCaptureTimes, noticeIntents: 0, noticeDecisions: 0, outboundActions: 0 }
}

async function rehearse(path) {
  const snapshot = await readSnapshot(path)
  const before = JSON.stringify(snapshot)
  const keys = Object.keys(snapshot)
  const state = {
    keys: prefix => keys.filter(key => key.startsWith(prefix)),
    get: key => Object.hasOwn(snapshot, key) ? snapshot[key] : undefined,
  }
  const { sources, listed } = readLegacy(state)
  const deletions = listLegacyEventDeletions(state)
  const scope = { id: 'offline-migration-rehearsal', kind: 'personal', timeZone: 'Asia/Hong_Kong' }
  const store = new MemoryStore(':memory:')
  try {
    const runtime = new MemoryRuntime(store, 'shadow')
    reconcileLegacyMemoryDeletions(runtime, deletions)
    const expected = {
      observations: listed.observations,
      events: listed.events.filter(event => !isLegacyDeleted(store, 'event', event.id)),
      facts: listed.facts.filter(fact => !isLegacyDeleted(store, 'fact', fact.id)
        && !(fact.eventId && isLegacyDeleted(store, 'event', fact.eventId))),
    }
    const now = Date.now()
    const first = importLegacyMemory(store, scope, sources, now)
    same(first, { observationsInserted: expected.observations.length, eventRevisions: expected.events.length,
      factRevisions: expected.facts.length }, 'Initial import does not match the legacy entries eligible for migration.')
    const projected = verifyProjection(store, scope.id, expected)
    const repeat = importLegacyMemory(store, scope, sources, now)
    same(repeat, { observationsInserted: 0, eventRevisions: 0, factRevisions: 0 }, 'Repeating the import changed the projection.')
    same(verifyProjection(store, scope.id, expected), projected, 'The repeated import changed the validated projection.')
    check(store.db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok', 'SQLite integrity check failed.')
    same(store.db.prepare('PRAGMA foreign_key_check').all(), [], 'The projection has invalid foreign keys.')
    same(JSON.stringify(snapshot), before, 'The in-memory legacy snapshot changed during import.')
    same(readLegacy(state).listed, listed, 'Legacy readback changed after the import.')
    return {
      legacy: { observations: listed.observations.length, events: listed.events.length, facts: listed.facts.length,
        deletionMarkers: deletions.length },
      excludedByDeletion: { events: listed.events.length - expected.events.length, facts: listed.facts.length - expected.facts.length },
      first, repeat, projected, sqliteIntegrity: 'ok', legacyReadback: 'unchanged',
    }
  } finally {
    store.close()
  }
}

const [path] = process.argv.slice(2)
try {
  check(path && process.argv.length === 3,
    'Usage: node --experimental-transform-types scripts/memory-v2-migration-rehearsal.mjs <legacy-state.json>')
  console.log(JSON.stringify(await rehearse(path), null, 2))
} catch (error) {
  console.error(error instanceof RehearsalError ? error.message : 'Unable to read or rehearse the supplied legacy snapshot.')
  process.exitCode = 1
}
