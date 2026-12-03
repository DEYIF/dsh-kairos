import { afterEach, describe, expect, it } from 'vitest'
import { correctMemoryEvidence, withdrawMemoryEvidence } from '../src/memory-v2/correction.ts'
import { queryMemory } from '../src/memory-v2/query.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import type { Claim, Evidence, Grant } from '../src/memory-v2/types.ts'

let memory: MemoryStore | undefined
afterEach(() => { memory?.close(); memory = undefined })

const scopeId = 'household'
const purpose = 'assist'
const context = { scopeId, principalId: 'child', purpose }
const now = 120
const room = 'room-dialogue'
const camera = 'desk-camera'
const raw = 'private transcript nebular-hush and /private/recording.wav'

function seedScope(store: MemoryStore, id = scopeId) {
  store.putScope({ id, kind: 'household', timeZone: 'Asia/Hong_Kong' })
  for (const person of ['child', 'parent', 'sibling']) {
    store.putPerson({ scopeId: id, id: person })
  }
  store.appendEvidence({ scopeId: id, id: 'confirmation', sourceKey: 'setup', externalId: 'confirmation',
    kind: 'confirmation', receivedAt: 1 })
}

function setup() {
  const store = memory = new MemoryStore(':memory:')
  seedScope(store)
  return store
}

function evidence(id: string, overrides: Partial<Evidence> = {}): Evidence {
  return {
    id, scopeId, sourceKey: room, kind: 'asr', externalId: 'provider-' + id,
    receivedAt: 50, occurredFrom: 40, occurredTo: 45, payload: { transcript: raw },
    participants: [{ ref: 'child', personId: 'child', relation: 'data_subject' }],
    ...overrides,
  }
}

function claim(id: string, evidenceId: string, overrides: Partial<Claim> = {}): Claim {
  return {
    id, scopeId, revision: 1, subjectPersonId: 'child', predicate: 'study.plan',
    value: '共同作业', origin: 'reported', state: 'asserted', recordedAt: 53,
    evidence: [{ evidenceId, stance: 'supports' }],
    ...overrides,
  }
}

function grant(store: MemoryStore, id: string, subjectPersonId: string, overrides: Partial<Grant> = {}) {
  return store.putGrant({
    id, scopeId, subjectPersonId, grantedByPersonId: subjectPersonId, granteeRef: 'person:child',
    operation: 'read', purpose, confirmationEvidenceId: 'confirmation', validFrom: 5,
    restrictions: { sourceKeys: [room] }, ...overrides,
  })
}

const phone = 'phone-source'
const foreground = 'digital.phone.foreground_category'
const foregroundFact = { key: foreground, value: 'entertainment', truth: true }

function recordPhoneState(runtime: MemoryRuntime, id: string, eventAt: number, options: {
  scopeId?: string; episodeId?: string; sourceKey?: string; endpointId?: string; bindingRevision?: number
  purpose?: string; personId?: string; receivedAt?: number; unknownKeys?: string[]
} = {}) {
  const {
    scopeId: scope = scopeId, episodeId = 'study', sourceKey = phone, endpointId = 'phone-device',
    bindingRevision = 1, purpose: observationPurpose = purpose, personId = 'child',
    receivedAt = eventAt + 1, unknownKeys,
  } = options
  runtime.recordObservation(evidence(id, {
    scopeId: scope, sourceKey, kind: 'connector', receivedAt, occurredFrom: eventAt, occurredTo: eventAt + 1,
    payload: undefined, participants: [{ ref: personId, personId, relation: 'data_subject' }],
  }), {
    id: episodeId, scope_id: scope, event_at: eventAt, actor: { person_id: personId, certainty: 'confirmed' },
  }, unknownKeys ? [] : [foregroundFact], receivedAt, {
    access: { kind: 'connector', subjectIds: [personId] }, purpose: observationPurpose,
    structuredState: { endpointId, bindingRevision, unknownKeys, validUntil: 100 },
  })
}

describe('queryMemory', () => {
  it('uses the trusted scope, purpose and role and rechecks permissions for all people represented', () => {
    const store = setup()
    seedScope(store, 'neighbor')
    store.appendEvidence(evidence('agreement', {
      participants: [
        { ref: 'child', personId: 'child', relation: 'addressee' },
        { ref: 'parent', personId: 'parent', relation: 'speaker' },
      ],
    }))
    store.appendEvidence(evidence('sibling-evidence', {
      participants: [{ ref: 'sibling', personId: 'sibling', relation: 'data_subject' }],
    }))
    store.appendEvidence(evidence('agreement', { scopeId: 'neighbor' }))
    store.putClaim(claim('agreement', 'agreement', { perspectivePersonId: 'parent' }), { purpose })
    store.putClaim(claim('agreement', 'agreement', { scopeId: 'neighbor' }), { purpose })
    store.putClaim(claim('sibling-plan', 'sibling-evidence', { subjectPersonId: 'sibling' }), { purpose })
    grant(store, 'child-remember', 'child', { operation: 'remember' })
    grant(store, 'sibling-self', 'sibling', { granteeRef: 'person:sibling' })
    expect(queryMemory(store, context, {}, now)).toEqual([])
    grant(store, 'child-read', 'child')
    grant(store, 'parent-read-for-sibling', 'parent', { granteeRef: 'person:sibling' })
    grant(store, 'parent-other-purpose', 'parent', { purpose: 'office' })
    grant(store, 'sibling-grant-by-parent', 'sibling', { grantedByPersonId: 'parent' })
    expect(queryMemory(store, context, {}, now)).toEqual([])
    expect(queryMemory(store, context, { subjectPersonId: 'sibling' }, now)).toEqual([])
    expect(queryMemory(store, context, { subjectPersonId: 'unknown' }, now)).toEqual([])
    expect(queryMemory(store, { ...context, scopeId: 'neighbor' }, {}, now)).toEqual([])
    expect(queryMemory(store, { ...context, principalId: 'stranger' }, {}, now)).toEqual([])

    grant(store, 'parent-read-for-child', 'parent')
    const results = queryMemory(store, context, {}, now)
    expect(results).toEqual([{
      id: 'agreement', revision: 1, subjectPersonId: 'child', perspectivePersonId: 'parent',
      predicate: 'study.plan', value: '共同作业', origin: 'reported', state: 'asserted', recordedAt: 53,
      evidence: [{ id: 'agreement', kind: 'asr', stance: 'supports', occurredFrom: 40, occurredTo: 45 }],
    }])
    grant(store, 'sibling-read-for-child', 'sibling')
    expect(queryMemory(store, context, { subjectPersonId: 'sibling' }, now).map(item => item.id)).toEqual(['sibling-plan'])
  })

  it('keeps separate purposes on claims derived from the same evidence and excludes unbound and inferred claims', () => {
    const store = setup()
    store.appendEvidence(evidence('one-source'))
    store.putClaim(claim('assist-claim', 'one-source'), { purpose })
    store.putClaim(claim('work-claim', 'one-source'), { purpose: 'office' })
    store.putClaim(claim('no-purpose', 'one-source'))
    store.putClaim(claim('inferred', 'one-source', { origin: 'inferred' }), { purpose })
    grant(store, 'assist-read', 'child')
    grant(store, 'office-read', 'child', { purpose: 'office' })
    expect(queryMemory(store, context, {}, now).map(item => item.id)).toEqual(['assist-claim'])
    expect(queryMemory(store, { ...context, purpose: 'office' }, {}, now).map(item => item.id)).toEqual(['work-claim'])
  })

  it('applies half-open validity only to the latest revision and uses current permissions for historical queries', () => {
    const store = setup()
    store.appendEvidence(evidence('initial'))
    store.appendEvidence(evidence('revision'))
    const initial = claim('study-plan', 'initial', { validFrom: 35, validTo: 100 })
    store.putClaim(initial, { purpose })
    store.putClaim({ ...initial, revision: 2, value: '新版', recordedAt: 69, validFrom: 60, validTo: 95,
      evidence: [{ evidenceId: 'revision', stance: 'supports' }] }, { purpose })
    grant(store, 'historical-read', 'child', { validFrom: 115, validTo: 130 })
    expect(queryMemory(store, context, { at: 59 }, now)).toEqual([])
    expect(queryMemory(store, context, { at: 60 }, now)).toMatchObject([{ id: 'study-plan', revision: 2, value: '新版' }])
    expect(queryMemory(store, context, { at: 69 }, now)).toMatchObject([{ id: 'study-plan', revision: 2, value: '新版' }])
    expect(queryMemory(store, context, { at: 95 }, now)).toEqual([])
    expect(queryMemory(store, context, { at: 69 }, 130)).toEqual([])
    store.revokeGrant(scopeId, 'historical-read', 121)
    expect(queryMemory(store, context, { at: 69 }, 122)).toEqual([])

    grant(store, 'renewed-read', 'child')
    store.putClaim({ ...initial, revision: 3, state: 'retracted', recordedAt: 123 }, { purpose })
    expect(queryMemory(store, context, { at: 69 }, 124)).toEqual([])
  })

  it('can recall a short observation at the capture time after projection finishes', () => {
    const store = setup()
    store.appendEvidence(evidence('frame', { kind: 'vlm', occurredFrom: 40, occurredTo: 41 }))
    store.putClaim(claim('writing-observation', 'frame', {
      predicate: 'visible.action', value: 'writing', origin: 'observed', recordedAt: 80, validFrom: 40, validTo: 41,
    }), { purpose })
    grant(store, 'visual-read', 'child')
    expect(queryMemory(store, context, { at: 40 }, now)).toMatchObject([{ id: 'writing-observation', value: 'writing' }])
    expect(queryMemory(store, context, { at: 41 }, now)).toEqual([])
    expect(queryMemory(store, context, { at: 40 }, 79)).toEqual([])
  })

  it('recalls a connector observation before its unknown field report and recovers on a newer observation', () => {
    const store = setup()
    const runtime = new MemoryRuntime(store, 'active')
    grant(store, 'phone-read', 'child', { restrictions: { sourceKeys: [phone] } })
    recordPhoneState(runtime, 'before', 40)
    const before = claim('before', 'before', { predicate: foreground, value: foregroundFact.value, origin: 'observed',
      recordedAt: 41, validFrom: 40, validTo: 100 })
    store.putClaim(before, { purpose })
    recordPhoneState(runtime, 'unknown', 60, { receivedAt: 80, unknownKeys: [foreground] })
    const idsAt = (at: number, asOf = now) => queryMemory(store, context, { at }, asOf).map(item => item.id)
    expect(idsAt(59)).toEqual(['before'])
    expect(idsAt(60, 79)).toEqual(['before'])
    expect(idsAt(60, 80)).toEqual([])

    recordPhoneState(runtime, 'fresh', 81)
    store.putClaim({ ...before, id: 'fresh', recordedAt: 82, validFrom: 81,
      evidence: [{ evidenceId: 'fresh', stance: 'supports' }] }, { purpose })
    expect(idsAt(81)).toEqual(['fresh'])
    recordPhoneState(runtime, 'same-time-unknown', 81, { receivedAt: 83, unknownKeys: [foreground] })
    expect(idsAt(81)).toEqual([])
    expect(withdrawMemoryEvidence(runtime, scopeId, 'same-time-unknown', 83).evidenceIds).toEqual(['same-time-unknown'])
    expect(idsAt(81)).toEqual([])
    recordPhoneState(runtime, 'reacquired', 84)
    store.putClaim({ ...before, id: 'reacquired', recordedAt: 85, validFrom: 84,
      evidence: [{ evidenceId: 'reacquired', stance: 'supports' }] }, { purpose })
    expect(idsAt(84)).toEqual(['reacquired'])
  })

  it('requires the marker and directly cited fact to have the same field and exact bound observation identity', () => {
    const store = setup()
    seedScope(store, 'neighbor')
    const runtime = new MemoryRuntime(store, 'active')
    grant(store, 'phone-read', 'child', { restrictions: { sourceKeys: [phone] } })
    recordPhoneState(runtime, 'current', 40)
    const original = claim('current', 'current', { predicate: foreground, value: foregroundFact.value, origin: 'observed',
      recordedAt: 41, validFrom: 40, validTo: 100 })
    store.putClaim(original, { purpose })
    const marker = { unknownKeys: [foreground] }
    recordPhoneState(runtime, 'older', 39, marker)
    recordPhoneState(runtime, 'other-episode', 50, { ...marker, episodeId: 'other' })
    recordPhoneState(runtime, 'other-scope', 50, { ...marker, scopeId: 'neighbor' })
    recordPhoneState(runtime, 'other-purpose', 50, { ...marker, purpose: 'work' })
    recordPhoneState(runtime, 'other-source', 50, { ...marker, sourceKey: 'other-source' })
    recordPhoneState(runtime, 'other-endpoint', 50, { ...marker, endpointId: 'other-device' })
    recordPhoneState(runtime, 'other-revision', 50, { ...marker, bindingRevision: 2 })
    recordPhoneState(runtime, 'other-person', 50, { ...marker, personId: 'sibling' })
    recordPhoneState(runtime, 'other-field', 50, { unknownKeys: ['digital.phone.other'] })
    expect(queryMemory(store, context, { at: 60 }, now).map(item => item.id)).toEqual(['current'])

    store.appendEvidence(evidence('unbound', { sourceKey: phone, kind: 'connector' }))
    store.putClaim({ ...original, id: 'unbound', evidence: [{ evidenceId: 'unbound', stance: 'supports' }] }, { purpose })
    store.putClaim({ ...original, id: 'different-literal', value: 'study' }, { purpose })
    recordPhoneState(runtime, 'matching-marker', 55, marker)
    expect(queryMemory(store, context, { at: 60 }, now).map(item => item.id)).toEqual(['different-literal', 'unbound'])
  })

  it('requires source, kind and predicate access for every evidenced ancestor and rejects unmapped evidence participants', () => {
    const store = setup()
    store.appendEvidence(evidence('original', { sourceKey: camera, kind: 'image',
      participants: [{ ref: 'parent', personId: 'parent', relation: 'data_subject' }] }))
    store.appendEvidence(evidence('derived', { parentIds: ['original'] }))
    store.appendEvidence(evidence('unknown-person', {
      participants: [{ ref: 'unknown-person', relation: 'mentioned' }],
    }))
    store.appendEvidence(evidence('unattributed-original', { participants: [] }))
    store.appendEvidence(evidence('derived-from-unattributed', { parentIds: ['unattributed-original'] }))
    store.putClaim(claim('derived-claim', 'derived'), { purpose })
    store.putClaim(claim('unknown-claim', 'unknown-person'), { purpose })
    store.putClaim(claim('unattributed-ancestor-claim', 'derived-from-unattributed'), { purpose })
    grant(store, 'room-read', 'child')
    grant(store, 'wrong-source', 'parent', { restrictions: { sourceKeys: [room], kinds: ['image'] } })
    grant(store, 'wrong-kind', 'parent', { restrictions: { sourceKeys: [camera], kinds: ['vlm'] } })
    grant(store, 'wrong-predicate', 'parent', { restrictions: {
      sourceKeys: [camera], kinds: ['image'], predicates: ['activity.other'],
    } })
    expect(queryMemory(store, context, {}, now)).toEqual([])

    grant(store, 'camera-read', 'parent', { restrictions: {
      sourceKeys: [camera], kinds: ['image'], predicates: ['study.plan'],
    } })
    expect(queryMemory(store, context, {}, now)).toEqual([])
    grant(store, 'child-camera-read', 'child', { restrictions: { sourceKeys: [camera], kinds: ['image'] } })
    expect(queryMemory(store, context, {}, now)).toMatchObject([{
      id: 'derived-claim', evidence: [{ id: 'derived', kind: 'asr', stance: 'supports' }],
    }])
    store.withdrawEvidence(scopeId, 'confirmation', now + 1)
    expect(queryMemory(store, context, {}, now + 2)).toEqual([])
  })

  it('drops withdrawn lineage and requires a separately projected replacement before recall resumes', () => {
    const store = setup()
    const runtime = new MemoryRuntime(store, 'active')
    store.appendEvidence(evidence('old-parent'))
    store.appendEvidence(evidence('old-child', { parentIds: ['old-parent'] }))
    store.appendEvidence(evidence('independent'))
    const first = claim('same-logical-claim', 'independent')
    store.putClaim(first, { purpose })
    store.putClaim({ ...first, revision: 2, value: 'outdated', recordedAt: 60,
      evidence: [{ evidenceId: 'old-child', stance: 'supports' }] }, { purpose })
    store.putClaim(claim('independent-claim', 'independent'), { purpose })
    grant(store, 'child-read', 'child')
    expect(queryMemory(store, context, {}, now).map(item => item.id)).toEqual(['same-logical-claim', 'independent-claim'])

    const correction = correctMemoryEvidence(runtime, scopeId, 'old-parent', evidence('replacement'), now + 1)
    expect(correction.evidenceIds).toEqual(['old-child', 'old-parent'])
    expect(queryMemory(store, context, {}, now + 2).map(item => item.id)).toEqual(['independent-claim'])
    store.putClaim({ ...first, revision: 3, value: 'corrected', recordedAt: now + 3,
      evidence: [{ evidenceId: 'replacement', stance: 'supports' }] }, { purpose })
    expect(queryMemory(store, context, {}, now + 4).find(item => item.id === first.id)).toMatchObject({
      revision: 3, value: 'corrected', evidence: [{ id: 'replacement', stance: 'supports' }],
    })
  })

  it('ranks authorized lexical matches, preserves disputed stances and omits raw evidence', () => {
    const store = setup()
    store.appendEvidence(evidence('source-a'))
    store.appendEvidence(evidence('source-b'))
    store.appendEvidence(evidence('forbidden-source', { sourceKey: 'private-room' }))
    store.putClaim(claim('exact', 'source-a', { state: 'disputed',
      evidence: [{ evidenceId: 'source-a', stance: 'supports' }, { evidenceId: 'source-b', stance: 'contradicts' }] }), { purpose })
    store.putClaim(claim('value-only', 'source-a', { predicate: 'activity', value: 'study.plan', recordedAt: 65 }), { purpose })
    store.putClaim(claim('forbidden-exact', 'forbidden-source', { recordedAt: 75 }), { purpose })
    grant(store, 'room-read', 'child')
    expect(queryMemory(store, context, { query: 'study.plan', limit: 1 }, now)).toMatchObject([{
      id: 'exact', state: 'disputed',
      evidence: [{ id: 'source-a', stance: 'supports' }, { id: 'source-b', stance: 'contradicts' }],
    }])
    expect(queryMemory(store, context, { query: '共同作业' }, now).map(item => item.id)).toEqual(['exact'])
    expect(queryMemory(store, context, { query: 'nebular-hush' }, now)).toEqual([])
    const plainResults = JSON.stringify(queryMemory(store, context, {}, now))
    expect(plainResults).not.toContain(raw)
    expect(plainResults).not.toContain('provider-source-a')
    expect(plainResults).not.toContain('private-room')
  })
})
