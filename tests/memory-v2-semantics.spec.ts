import { describe, expect, it } from 'vitest'
import {
  evaluateOpportunity,
  type SemanticEpisode,
  type SemanticEvaluationInput,
  type SemanticEvidence,
  type SemanticFact,
  type SemanticIntent,
} from '../src/memory-v2/semantics.ts'

const now = Date.UTC(2026, 11, 2, 11, 30)
const scopeId = 'household:family'
const episode: SemanticEpisode = {
  id: 'study-episode',
  scope_id: scopeId,
  event_at: now - 2_000,
  actor: { person_id: 'child-a', roles: ['child'], certainty: 'confirmed' },
}
const intent: SemanticIntent = {
  id: 'study-agreement',
  scope_id: scopeId,
  source: 'ambient_claim',
  actor: { person_id: 'child-a', role: 'child' },
  when: [
    { key: 'activity.kind', value: 'study', exclusive: true },
    { key: 'handheld.in_use', value: true, exclusive: true },
  ],
  exceptions: [[{ key: 'handheld.purpose', value: 'study-reference', exclusive: true }]],
  valid_from: now - 600_000,
  valid_until: now + 600_000,
}

function evidence(
  id: string,
  roots: readonly string[],
  facts: readonly SemanticFact[],
  overrides: Partial<SemanticEvidence> = {},
): SemanticEvidence {
  return {
    id,
    roots,
    facts,
    scope_id: scopeId,
    episode_id: episode.id,
    person_id: 'child-a',
    event_at: now - 1_000,
    ...overrides,
  }
}

const camera = evidence('camera', ['room-camera'], [
  { key: 'handheld.in_use', value: true },
])
const schoolApp = evidence('school-app', ['school-app-session'], [
  { key: 'activity.kind', value: 'study' },
])
const useEntertainment = evidence('app-purpose', ['phone-activity'], [
  { key: 'handheld.purpose', value: 'entertainment' },
])

function decide(overrides: Partial<SemanticEvaluationInput> = {}) {
  return evaluateOpportunity({
    now,
    intent,
    episode,
    evidence: [camera, schoolApp, useEntertainment],
    authorization: 'allowed',
    ...overrides,
  })
}

describe('proactive memory semantics', () => {
  it('delivers a household agreement against independent current evidence for its member', () => {
    expect(decide()).toEqual({
      kind: 'deliver',
      reason: 'conditions_supported',
      evidence_ids: ['app-purpose', 'camera', 'school-app'],
    })
  })

  it('stays silent for study reference use and observes unknown purpose', () => {
    const reference = evidence('reference', ['phone-activity'], [
      { key: 'handheld.purpose', value: 'study-reference' },
    ])
    expect(decide({ evidence: [schoolApp, camera, reference] })).toEqual({
      kind: 'silent',
      reason: 'exception_applies',
      evidence_ids: ['reference'],
    })
    expect(decide({ evidence: [schoolApp, camera] })).toMatchObject({
      kind: 'observe',
      reason: 'exception_uncertain',
      predicates: [{ key: 'handheld.purpose', value: 'study-reference' }],
    })
  })

  it('distinguishes a disproved activity from contradictory observations', () => {
    const resting = evidence('resting', ['presence'], [
      { key: 'activity.kind', value: 'rest' },
    ])
    expect(decide({ evidence: [camera, resting, useEntertainment] })).toMatchObject({
      kind: 'silent', reason: 'condition_refuted',
    })
    expect(decide({ evidence: [camera, schoolApp, resting, useEntertainment] })).toMatchObject({
      kind: 'observe',
      reason: 'evidence_conflicting',
      predicates: [{ key: 'activity.kind' }],
    })
  })

  it('uses a secondary refutation as proof only for an otherwise unknown required condition', () => {
    const secondary = evidence('verified-secondary', ['school-app-session'], [
      { key: 'activity.kind', value: 'study', truth: false, refutationOnly: true },
    ], { state_source: 'school-app-session' })
    expect(decide({ evidence: [camera, useEntertainment, secondary] })).toEqual({
      kind: 'silent', reason: 'condition_refuted', evidence_ids: ['verified-secondary'],
    })

    const ordinary = { ...schoolApp, state_source: 'school-app-session', event_at: now - 2_000 }
    expect(decide({ evidence: [camera, useEntertainment, ordinary, secondary] })).toEqual({
      kind: 'deliver', reason: 'conditions_supported', evidence_ids: [useEntertainment.id, camera.id, ordinary.id].sort(),
    })
  })

  it('keeps secondary evidence out of exception truth and ignores malformed or nonmatching secondary facts', () => {
    const secondary = evidence('secondary-purpose', ['app-context'], [
      { key: 'handheld.purpose', value: 'study-reference', truth: false, refutationOnly: true },
    ])
    const positiveSecondary = evidence('secondary-rest', ['presence'], [
      { key: 'activity.kind', value: 'rest', truth: true, refutationOnly: true },
      { key: 'activity.kind', value: 'study', refutationOnly: true },
      { key: 'activity.kind', value: 'training', truth: false, refutationOnly: true },
    ])
    expect(decide({ evidence: [schoolApp, camera, secondary] })).toMatchObject({
      kind: 'observe', reason: 'exception_uncertain', evidence_ids: [camera.id, schoolApp.id],
    })
    expect(decide({ evidence: [camera, useEntertainment, positiveSecondary] })).toMatchObject({
      kind: 'observe', reason: 'evidence_missing', predicates: [{ key: 'activity.kind' }],
    })
  })

  it('keeps simultaneous connector states in conflict and never revives a superseded state after expiry', () => {
    const structured = (id: string, truth: boolean, eventAt: number, validUntil?: number) => evidence(
      id, ['phone-activity'], [{ key: 'handheld.in_use', value: true, truth }],
      { event_at: eventAt, state_source: 'phone-activity', valid_until: validUntil },
    )
    const wet = structured('first-on', true, now - 1_000)
    const simultaneous = structured('same-time-off', false, now - 1_000)
    const revised = structured('fresh-off', false, now - 500, now + 100)
    expect(decide({ evidence: [wet, simultaneous, schoolApp, useEntertainment] })).toMatchObject({
      kind: 'observe', reason: 'evidence_conflicting',
    })
    expect(decide({ evidence: [wet, simultaneous, revised, schoolApp, useEntertainment] })).toEqual({
      kind: 'silent', reason: 'condition_refuted', evidence_ids: [revised.id],
    })
    expect(decide({ now: now + 100, evidence: [wet, simultaneous, revised, schoolApp, useEntertainment] })).toMatchObject({
      kind: 'observe', reason: 'evidence_missing',
    })
  })

  it('matches a bound phrase against typed evidence from its exact connector revision', () => {
    const binding = { sourceKey: 'office-weather', endpointId: 'weather-registered', bindingRevision: 3,
      key: 'weather.rain_soon', value: true }
    const bound = { ...intent, when: [
      { key: 'activity.kind', value: 'study' },
      { key: 'condition', value: '公司附近接下来一小时会下雨', connector: binding },
    ], exceptions: [] }
    const structured = (id: string, truth: boolean, connector = binding, stateSource = binding.sourceKey) => evidence(
      id, [stateSource], [{ key: binding.key, value: binding.value, truth }],
      { connector: { endpointId: connector.endpointId, bindingRevision: connector.bindingRevision }, state_source: stateSource },
    )
    const imitation = evidence('text-weather', ['office-weather'], [
      { key: 'condition', value: '公司附近接下来一小时会下雨' },
      { key: binding.key, value: binding.value },
    ])
    const wrongEndpoint = structured('wrong-endpoint', true, { ...binding, endpointId: 'different' })
    const olderRevision = structured('older-revision', true, { ...binding, bindingRevision: 2 })
    const wrongSource = structured('wrong-source', true, binding, 'other-weather')
    const untrusted = [imitation, wrongEndpoint, olderRevision, wrongSource]
    expect(decide({ intent: bound, evidence: [schoolApp, ...untrusted] })).toMatchObject({
      kind: 'observe', reason: 'evidence_missing',
    })
    const dry = structured('registered-dry', false)
    expect(decide({ intent: bound, evidence: [schoolApp, ...untrusted, dry] })).toEqual({
      kind: 'silent', reason: 'condition_refuted', evidence_ids: [dry.id],
    })
    const wet = structured('registered-wet', true)
    expect(decide({ intent: bound, evidence: [schoolApp, ...untrusted, wet] })).toEqual({
      kind: 'deliver', reason: 'conditions_supported', evidence_ids: [wet.id, schoolApp.id].sort(),
    })
  })

  it('treats cleared structured fields as unknown against older readings, including equal timestamps', () => {
    const state = { key: 'digital.foreground.category', value: 'known-category' }
    const connector = { endpointId: 'personal-device', bindingRevision: 7 }
    const sourceKey = 'mobile-source'
    const bound = { ...intent, when: [
      { key: 'activity.kind', value: 'study' },
      { ...state, connector: { ...connector, sourceKey, ...state } },
    ], exceptions: [] }
    const atSameTime = now - 2_000
    const earlier = evidence('previous-category', [sourceKey], [{ ...state, truth: true }],
      { connector, state_source: sourceKey, event_at: atSameTime })
    const clear = evidence('unavailable-category', [sourceKey], [],
      { connector, state_source: sourceKey, unknown_keys: [state.key], event_at: atSameTime, valid_until: now - 1 })
    const foreign = [
      { ...clear, id: 'other-device', connector: { ...connector, endpointId: 'other-device' } },
      { ...clear, id: 'previous-revision', connector: { ...connector, bindingRevision: 6 } },
      { ...clear, id: 'unattributed', person_id: undefined },
      { ...clear, id: 'other-source', state_source: 'other-source' },
      { ...clear, id: 'another-field', unknown_keys: ['unrelated.field'] },
      { ...clear, id: 'sibling', person_id: 'child-b' },
      { ...clear, id: 'earlier-unavailable', event_at: atSameTime - 1 },
    ]
    expect(decide({ intent: bound, evidence: [schoolApp, earlier, ...foreign] })).toMatchObject({ kind: 'deliver' })
    expect(decide({ intent: bound, evidence: [schoolApp, clear, earlier] })).toMatchObject({
      kind: 'observe', reason: 'evidence_missing', evidence_ids: [schoolApp.id],
    })
    const newer = { ...earlier, id: 'fresh-category', event_at: atSameTime + 1 }
    expect(decide({ intent: bound, evidence: [schoolApp, clear, earlier, newer] })).toMatchObject({ kind: 'deliver' })
    const withException = { ...bound, when: [bound.when[0]!, { key: 'handheld.in_use', value: true }],
      exceptions: [[bound.when[1]!]],
    }
    expect(decide({ intent: withException, evidence: [schoolApp, camera, earlier, clear] })).toMatchObject({
      kind: 'observe', reason: 'exception_uncertain',
    })
  })

  it('uses only the enrolled camera revision to prove a required visual observation', () => {
    const observation = { source: 'esp32-sense', sourceKey: 'desk-camera', endpointId: 'desk', bindingRevision: 3 } as const
    const writing = { key: 'visible.action', value: 'writing', observation }
    const bound = { ...intent, when: [{ key: 'activity.kind', value: 'study' }, writing], exceptions: [] }
    const fromCamera = evidence('right-camera', ['desk-camera'], [{ key: writing.key, value: writing.value }], {
      observationBinding: observation,
    })
    const untrusted = [
      { ...fromCamera, id: 'unstamped', observationBinding: undefined },
      { ...fromCamera, id: 'wrong-endpoint', observationBinding: { ...observation, endpointId: 'other-desk' } },
      { ...fromCamera, id: 'retired-revision', observationBinding: { ...observation, bindingRevision: 2 } },
      { ...fromCamera, id: 'wrong-source-key', observationBinding: { ...observation, sourceKey: 'other-camera' } },
      { ...fromCamera, id: 'text-connector', observationBinding: { ...observation, source: 'connector' as const } },
      { ...fromCamera, id: 'typed-digital', state_source: 'desk-camera', connector: { endpointId: 'desk', bindingRevision: 3 } },
      { ...fromCamera, id: 'sibling', person_id: 'child-b' },
    ]
    expect(decide({ intent: bound, evidence: [schoolApp, ...untrusted] })).toMatchObject({
      kind: 'observe', reason: 'evidence_missing', predicates: [writing],
    })
    expect(decide({ intent: bound, evidence: [schoolApp, ...untrusted, fromCamera] })).toEqual({
      kind: 'deliver', reason: 'conditions_supported', evidence_ids: [fromCamera.id, schoolApp.id].sort(),
    })
  })

  it('requires membership attribution when a shared device could be used by a sibling', () => {
    const sibling: SemanticEpisode = {
      ...episode,
      actor: { person_id: 'child-b', roles: ['child'], certainty: 'confirmed' },
    }
    expect(decide({ episode: sibling })).toMatchObject({ kind: 'silent', reason: 'actor_mismatch' })
    expect(decide({
      episode: { ...sibling, actor: { ...sibling.actor, certainty: 'ambiguous' } },
    })).toMatchObject({ kind: 'observe', reason: 'actor_uncertain' })
    expect(decide({
      intent: { ...intent, actor: { role: 'child' } },
      episode: { ...sibling, actor: { roles: ['child'], certainty: 'confirmed' } },
    })).toMatchObject({ kind: 'observe', reason: 'actor_uncertain' })
  })

  it('excludes other members, other episodes, other scopes and stale or future evidence', () => {
    const wrongScope = { ...schoolApp, scope_id: 'personal:child-a' }
    const differentEpisode = { ...schoolApp, episode_id: 'yesterday' }
    const sibling = { ...schoolApp, person_id: 'child-b' }
    const stale = { ...schoolApp, event_at: now - 120_001 }
    const future = { ...schoolApp, event_at: now + 1 }
    const unassociated = { ...schoolApp, episode_id: undefined, person_id: undefined }
    expect(decide({
      evidence: [camera, useEntertainment, wrongScope, differentEpisode, sibling, stale, future, unassociated],
    })).toMatchObject({
      kind: 'observe',
      reason: 'evidence_missing',
      predicates: [{ key: 'activity.kind' }],
    })
    expect(decide({
      episode: { ...episode, scope_id: 'other-household' },
    })).toMatchObject({ kind: 'silent', reason: 'scope_mismatch', evidence_ids: [] })
  })

  it('counts two independent roots only when the supporting evidence comes from disjoint origins', () => {
    const caption = { ...schoolApp, id: 'camera-caption', roots: ['room-camera'] }
    const fusion = { ...camera, id: 'fused-camera', roots: ['room-camera', 'school-app-session'] }
    expect(decide({ evidence: [camera, caption, useEntertainment] })).toMatchObject({
      kind: 'observe', reason: 'independent_sources_missing',
    })
    expect(decide({ evidence: [fusion, schoolApp, useEntertainment] })).toMatchObject({
      kind: 'observe', reason: 'independent_sources_missing',
    })
  })

  it('uses the episode time for rule applicability and the caller clock for expiry', () => {
    expect(decide({ episode: { ...episode, event_at: now - 600_001 } })).toMatchObject({
      kind: 'silent', reason: 'episode_outside_validity',
    })
    expect(decide({ now: now + 600_000 })).toMatchObject({
      kind: 'silent', reason: 'expired',
    })
    expect(decide({ now: now - 600_001 })).toMatchObject({
      kind: 'wait', reason: 'not_yet_valid', wake_at: now - 600_000,
    })
  })

  it('applies the same engine in a personal context unrelated to the household', () => {
    const personalScope = 'personal:jo'
    const packing: SemanticEpisode = {
      id: 'departure',
      scope_id: personalScope,
      event_at: now - 2_000,
      actor: { person_id: 'jo', roles: ['borrower'], certainty: 'confirmed' },
    }
    const returnItem: SemanticIntent = {
      id: 'return-loan',
      scope_id: personalScope,
      source: 'explicit_request',
      actor: { role: 'borrower' },
      when: [
        { key: 'journey.phase', value: 'departing' },
        { key: 'destination.has_dropoff', value: true },
      ],
      exceptions: [[{ key: 'loan.returned', value: true }]],
    }
    const sources: SemanticEvidence[] = [
      evidence('departure-signal', ['presence-sensor'], [
        { key: 'journey.phase', value: 'departing' },
      ]),
      evidence('dropoff', ['trip-planner'], [
        { key: 'destination.has_dropoff', value: true },
      ]),
      evidence('loan-record', ['library-account'], [
        { key: 'loan.returned', value: true, truth: false },
      ]),
    ].map(record => ({
      ...record, scope_id: personalScope, episode_id: packing.id, person_id: 'jo',
    }))
    expect(decide({ intent: returnItem, episode: packing, evidence: sources })).toMatchObject({
      kind: 'deliver', evidence_ids: ['departure-signal', 'dropoff', 'loan-record'],
    })
    expect(decide({
      intent: returnItem, episode: packing, evidence: sources, authorization: 'denied',
    })).toMatchObject({ kind: 'silent', reason: 'authorization_denied' })
  })

  it('handles explicit clock work without sensors, while retaining authorization and expiry', () => {
    const reminder: SemanticIntent = {
      id: 'deadline',
      scope_id: scopeId,
      source: 'explicit_request',
      due_at: now,
      valid_until: now + 60_000,
    }
    const clock = { intent: reminder, episode: undefined, evidence: [] }
    expect(decide({ ...clock, now: now - 1 })).toMatchObject({
      kind: 'wait', reason: 'not_due', wake_at: now,
    })
    expect(decide(clock)).toEqual({ kind: 'deliver', reason: 'clock_due', evidence_ids: [] })
    expect(decide({ ...clock, authorization: 'pending' })).toMatchObject({
      kind: 'silent', reason: 'authorization_pending',
    })
    expect(decide({ ...clock, now: now + 60_000 })).toMatchObject({
      kind: 'silent', reason: 'expired',
    })
    expect(decide({ ...clock, intent: { ...reminder, source: 'ambient_claim' } })).toMatchObject({
      kind: 'silent', reason: 'invalid_intent',
    })
    expect(decide({ ...clock, intent: { ...reminder, when: [{ key: 'presence', value: true }] } }))
      .toMatchObject({ kind: 'observe', reason: 'episode_missing' })
  })
})
