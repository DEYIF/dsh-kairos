import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSemanticExtractor } from '../src/memory-v2/extractor.ts'
import type { SemanticExtractionResult, SemanticExtractor } from '../src/memory-v2/extractor.ts'
import { withdrawMemoryEvidence } from '../src/memory-v2/correction.ts'
import { projectScopedEvidence } from '../src/memory-v2/projection.ts'
import type { ScopedEvidenceProjectionInput, ScopedEvidenceProjectionPolicy } from '../src/memory-v2/projection.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import type { SemanticEpisode } from '../src/memory-v2/semantics.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import type { Evidence, Scope } from '../src/memory-v2/types.ts'

const now = Date.parse('2026-12-02T05:00:00Z')
const open = new Set<MemoryStore>()
const temporaryDirectories = new Set<string>()
afterEach(() => {
  for (const db of open) db.close()
  open.clear()
  for (const path of temporaryDirectories) rmSync(path, { recursive: true, force: true })
  temporaryDirectories.clear()
})

function setup(scopeId: string, kind: Scope['kind'], people: string[], purpose: string, path = ':memory:') {
  const store = new MemoryStore(path)
  open.add(store)
  const runtime = new MemoryRuntime(store, 'active')
  store.putScope({ id: scopeId, kind, timeZone: 'Asia/Hong_Kong' })
  for (const id of people) store.putPerson({ scopeId, id, displayName: id })
  const [owner] = people
  if (!owner) throw new Error('Missing owner')
  store.appendEvidence({ scopeId, id: 'confirmation', externalId: 'confirmation', sourceKey: 'settings', kind: 'message', receivedAt: now })
  for (const id of people) {
    store.putGrant({ scopeId, id: 'remember-' + id, grantedByPersonId: owner, subjectPersonId: id,
      granteeRef: 'kairos', operation: 'remember', purpose, confirmationEvidenceId: 'confirmation', validFrom: now - 1 })
  }
  return runtime
}

function grantChannel(runtime: MemoryRuntime, policy: ScopedEvidenceProjectionPolicy, recipient: string, source: string) {
  runtime.store.putGrant({
    scopeId: policy.scopeId, id: 'delivery', grantedByPersonId: recipient, subjectPersonId: recipient,
    granteeRef: 'kairos', operation: 'deliver', purpose: policy.purpose, confirmationEvidenceId: 'confirmation',
    validFrom: now - 1, restrictions: { channels: ['local-file'], sourceKeys: [source] },
  })
}

function model(candidate: SemanticExtractionResult) {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    choices: [{ message: { content: JSON.stringify(candidate) } }],
  }))
  return { extract: createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake', fetchImpl }), fetchImpl }
}

const homePolicy: ScopedEvidenceProjectionPolicy = {
  scopeId: 'home',
  timeZone: 'Asia/Hong_Kong',
  purpose: 'household',
  sourceKeys: ['room-audio', 'room-camera', 'study-app'],
  acceptFacts: true,
}

function episode(at: number, id = 'study', personId = 'child'): SemanticEpisode {
  return { id, scope_id: 'home', event_at: at, actor: { person_id: personId, certainty: 'confirmed' } }
}

const ambientBasis: ScopedEvidenceProjectionInput = {
  kind: 'asr', mode: 'ambient', subjectPersonIds: ['adult', 'child'], now, episode: episode(now),
  evidence: {
    scopeId: 'home', id: 'basis', externalId: 'room-utterance-1', sourceKey: 'room-audio', kind: 'audio',
    occurredFrom: now, occurredTo: now + 1, receivedAt: now,
    payload: { transcript: '苗苗，做作业时手机如果在放短视频，就先把作业写完。' },
    participants: [{ ref: 'speaker', relation: 'speaker', personId: 'adult' },
      { ref: 'listener', relation: 'addressee', personId: 'child' }],
  },
}

const ambientIntent: SemanticExtractionResult = {
  intents: [{
    evidenceIds: ['basis'], actor: { personId: 'child' }, recipientPersonId: 'child',
    when: [{ key: 'activity', value: 'homework' }, { key: 'phone_activity', value: 'short_video' }],
    exceptions: [], time: null, message: '先把作业做完。',
  }],
  facts: [],
}

const standingBasis: ScopedEvidenceProjectionInput = {
  ...ambientBasis,
  now: now + 60_000,
  episode: undefined,
  evidence: {
    ...ambientBasis.evidence,
    payload: { transcript: '苗苗，以后你做作业时，如果手机在放短视频，就先把作业写完。' },
  },
}

const standingAgreement: SemanticExtractionResult = {
  ...ambientIntent,
  intents: ambientIntent.intents.map(intent => ({ ...intent, appliesTo: 'future_episodes' })),
}

function standingPolicy(futureEpisodeWindowMs?: number): ScopedEvidenceProjectionPolicy {
  return {
    ...homePolicy,
    ambientReminders: { channelsBySpeakerAndRecipient: { adult: { child: 'local-file' } } },
    futureEpisodeWindowMs,
  }
}

async function observe(
  runtime: MemoryRuntime, source: string, id: string, key: string, value: string,
  episodeId = 'study', at = now + 100, personId = 'child',
) {
  const kind = source === 'room-camera' ? 'vlm' : 'connector'
  const evidence: Evidence = {
    scopeId: 'home', id, externalId: id, sourceKey: source, kind,
    occurredFrom: at, occurredTo: at + 1, receivedAt: at,
    payload: kind === 'vlm' ? { summary: '孩子正在摊开的作业本上写字。' } : { text: '短视频播放器开始播放。' },
  }
  const output = model({ intents: [], facts: [{ evidenceIds: [id], personId, key, value, truth: true, origin: 'observed' }] })
  return projectScopedEvidence(runtime, output.extract, {
    evidence, kind, mode: 'ambient', subjectPersonIds: [personId], now: at, episode: episode(at, episodeId, personId),
  }, homePolicy)
}

describe('evidence projection', () => {
  it.each(['allowed', 'wrong_author', 'unverified_link', 'revoked_during_inference'] as const)(
    'refines the existing standing agreement only from an authorized related turn (%s)', async scenario => {
      const runtime = setup('home', 'household', ['adult', 'child'], 'household')
      const policy = { ...standingPolicy(60_000), verifyRoomContinuations: true as const }
      grantChannel(runtime, policy, 'child', 'room-audio')
      const original = { ...standingBasis, now: now + 100, evidence: { ...standingBasis.evidence, kind: 'asr' } }
      const initial = (await projectScopedEvidence(runtime, async () => standingAgreement, original, policy)).intents[0]!
      const next: ScopedEvidenceProjectionInput = {
        ...original,
        now: now + 400,
        evidence: { ...original.evidence, id: 'clarification', externalId: 'different-turn', occurredFrom: now + 200,
          occurredTo: now + 300, receivedAt: now + 400, parentIds: ['basis'],
          payload: { transcript: '你查课程资料时可以用手机。' },
          ...(scenario === 'wrong_author' && { participants: [{ ref: 'speaker', relation: 'speaker', personId: 'child' },
            { ref: 'listener', relation: 'addressee', personId: 'adult' }] }),
        },
      }
      const exceptions = [[{ key: 'course_lookup', value: 'required' }]]
      const extraction = vi.fn<SemanticExtractor>(async input => {
        if (scenario === 'wrong_author' || scenario === 'unverified_link') expect(input.standingException).toBeUndefined()
        else expect(input.standingException).toMatchObject({ originalText: expect.stringContaining('苗苗'), action: '先把作业做完。' })
        if (scenario === 'revoked_during_inference') runtime.store.revokeGrant('home', 'delivery', input.evidence[0]!.occurredAt!)
        return { intents: [], facts: [], standingException: { exceptions } }
      })
      const activePolicy = scenario === 'unverified_link' ? { ...policy, verifyRoomContinuations: undefined } : policy
      await projectScopedEvidence(runtime, extraction, next, activePolicy)
      const current = runtime.getIntent('home', initial.id)
      expect(current?.revision).toBe(scenario === 'allowed' ? 2 : 1)
      expect(current?.basisEvidenceId).toBe(scenario === 'allowed' ? 'clarification' : 'basis')
      expect(current?.rule.exceptions).toEqual(scenario === 'allowed' ? exceptions : [])
      expect(current?.rule.valid_until).toBe(now + 60_000)
      expect((await projectScopedEvidence(runtime, extraction, next, activePolicy)).status).toBe('duplicate')
      expect(extraction).toHaveBeenCalledOnce()
    },
  )

  it('keeps one standing rule through multiple additions and cancels it if supporting speech is withdrawn', async () => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    const policy = { ...standingPolicy(60_000), verifyRoomContinuations: true as const }
    grantChannel(runtime, policy, 'child', 'room-audio')
    const original = { ...standingBasis, now: now + 100, evidence: { ...standingBasis.evidence, kind: 'asr' } }
    const initial = (await projectScopedEvidence(runtime, async () => standingAgreement, original, policy)).intents[0]!
    const first = { key: 'condition', value: '查资料' }
    const second = { key: 'condition', value: '老师要求录音' }
    const additions = [
      { id: 'first-addition', parent: 'basis', condition: first, expectedRevision: 2 },
      { id: 'repeated-permission', parent: 'first-addition', condition: first, expectedRevision: 2 },
      { id: 'second-addition', parent: 'repeated-permission', condition: second, expectedRevision: 3 },
    ]
    for (const [index, addition] of additions.entries()) {
      const at = now + 200 + index * 100
      const next = { ...original, now: at + 20, evidence: {
        ...original.evidence, id: addition.id, externalId: addition.id, parentIds: [addition.parent],
        occurredFrom: at, occurredTo: at + 10, receivedAt: at + 20,
      } }
      await projectScopedEvidence(runtime, async input => {
        expect(input.standingException?.action).toBe('先把作业做完。')
        return { intents: [], facts: [], standingException: { exceptions: [[addition.condition]] } }
      }, next, policy)
      expect(runtime.getIntent('home', initial.id)?.revision).toBe(addition.expectedRevision)
    }
    expect(runtime.getIntent('home', initial.id)?.rule.exceptions).toEqual([[first], [second]])
    expect(withdrawMemoryEvidence(runtime, 'home', 'first-addition', now + 500).evidenceIds)
      .toEqual(expect.arrayContaining(['first-addition', 'repeated-permission', 'second-addition']))
    expect(runtime.getIntent('home', initial.id)?.state).toBe('canceled')
  })

  it('applies and reverses a day permission only within the original members’ linked dialogue', async () => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    const policy = { ...standingPolicy(60_000), verifyRoomContinuations: true as const }
    grantChannel(runtime, policy, 'child', 'room-audio')
    const original = { ...standingBasis, now: now + 100, evidence: { ...standingBasis.evidence,
      kind: 'asr', payload: { transcript: '苗苗，以後做作業時不要玩手機。' },
    } }
    const [candidate] = standingAgreement.intents
    const initial = (await projectScopedEvidence(runtime, async () => ({ intents: [{ ...candidate!, message: '不要玩手機' }], facts: [] }),
      original, policy)).intents[0]!
    const extractor = vi.fn<SemanticExtractor>(async () => ({ intents: [], facts: [] }))
    const follow = (id: string, parent: string, at: number, transcript: string, originalSpeaker = true) =>
      projectScopedEvidence(runtime, extractor, { ...original, now: at + 2, evidence: { ...original.evidence,
        id, externalId: id, parentIds: [parent], occurredFrom: at, occurredTo: at + 1, receivedAt: at + 2,
        payload: { transcript },
        ...(!originalSpeaker && { participants: [{ ref: 'speaker', relation: 'speaker', personId: 'child' },
          { ref: 'listener', relation: 'addressee', personId: 'adult' }] }),
      } }, policy)
    const proof = async (suffix: string, at: number) => {
      await observe(runtime, 'room-camera', 'camera-' + suffix, 'activity', 'homework', suffix, at)
      return (await observe(runtime, 'study-app', 'activity-' + suffix, 'phone_activity', 'short_video', suffix, at + 1)).decisions[0]
    }
    expect((await follow('allow', 'basis', now + 200, '今天可以玩手机。')).status).toBe('projected')
    expect(await proof('initial-allowance', now + 300)).toMatchObject({ reason: 'temporary_exception_applies', evidence_ids: ['allow'] })
    expect((await follow('wrong-speaker', 'allow', now + 400, '你今天还是不能玩手机。', false)).status).toBe('projected')
    expect((await follow('wrong-behavior', 'wrong-speaker', now + 500, '你今天还是不能开平板。')).status).toBe('projected')
    expect(extractor.mock.calls.map(([input]) => input.evidence[0]?.id)).toEqual(['wrong-speaker', 'wrong-behavior'])
    expect(await proof('still-allowed', now + 600)).toMatchObject({ reason: 'temporary_exception_applies', evidence_ids: ['allow'] })
    const revoked = await follow('revoke', 'wrong-behavior', now + 700, '你今天還是不能玩手機。')
    expect(revoked.status).toBe('projected')
    expect(revoked.intents).toHaveLength(0)
    expect(runtime.getIntent('home', initial.id)?.revision).toBe(1)
    expect(await proof('restored', now + 800)).toMatchObject({ kind: 'deliver', reason: 'conditions_supported' })
    expect(extractor).toHaveBeenCalledTimes(2)
  })

  it.each(['matched', 'missing-attestation', 'ambiguous', 'rebound', 'other-speaker', 'reported'] as const)(
    'checks the exact room, member pair and one live rule before a standalone day amendment (%s)', async scenario => {
      const runtime = setup('home', 'household', ['adult', 'child', 'other'], 'household')
      const roomSourceBinding = { endpointId: 'room', revision: 1 }
      const policy = { ...standingPolicy(86_400_000), verifyRoomContinuations: true as const, roomSourceBinding }
      grantChannel(runtime, policy, 'child', 'room-audio')
      const original = { ...standingBasis, now: now + 100, evidence: { ...standingBasis.evidence,
        kind: 'asr', payload: { transcript: '苗苗，以後做作業時不要玩手機。' },
      } }
      const [candidate] = standingAgreement.intents
      const rule = async (evidenceId: string) => ({ intents: [{ ...candidate!, evidenceIds: [evidenceId], message: '不要玩手機' }], facts: [] })
      const projected = await projectScopedEvidence(runtime, () => rule('basis'), original, policy)
      expect(projected.intents[0]?.state).toBe('active')
      if (scenario === 'ambiguous') {
        const another = await projectScopedEvidence(runtime, () => rule('second-rule'), { ...original, evidence: {
          ...original.evidence, id: 'second-rule', externalId: 'second-rule',
        } }, policy)
        expect(another.intents[0]?.state).toBe('active')
      }
      const capture = now + 90_000
      const amendment: ScopedEvidenceProjectionInput = { ...original, now: capture + 2,
        subjectPersonIds: scenario === 'other-speaker' ? ['other', 'child'] : original.subjectPersonIds,
        evidence: { ...original.evidence, id: 'new-day-statement', externalId: 'new-day-statement',
          occurredFrom: capture, occurredTo: capture + 1, receivedAt: capture + 2,
          payload: { transcript: scenario === 'reported' ? '苗苗，今天老师说可以玩手机。' : '苗苗。今天可以玩手机。',
            ...(scenario !== 'missing-attestation' && { addresseeVocative: '苗苗' }) },
          ...(scenario === 'other-speaker' && { participants: [{ ref: 'speaker', relation: 'speaker', personId: 'other' },
            { ref: 'listener', relation: 'addressee', personId: 'child' }] }),
        },
      }
      const extractor = vi.fn<SemanticExtractor>(async () => ({ intents: [], facts: [] }))
      const activePolicy = scenario === 'rebound' ? { ...policy, roomSourceBinding: { ...roomSourceBinding, revision: 2 } } : policy
      const current = await projectScopedEvidence(runtime, extractor, amendment, activePolicy)
      expect(current.status).toBe('projected')
      expect(current.intents).toHaveLength(0)
      const entries = runtime.store.db.prepare('SELECT intent_id, evidence_id, valid_from FROM v2_temporary_standing_permission').all()
      expect(entries).toEqual(scenario === 'matched' ? [{ intent_id: projected.intents[0]!.id,
        evidence_id: 'new-day-statement', valid_from: capture + 1 }] : [])
      expect(extractor).toHaveBeenCalledTimes(scenario === 'matched' ? 0 : 1)
    },
  )

  it.each([false, true])('projects an overheard obligation and uses two independent observations with opt-in %s', async enabled => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    grantChannel(runtime, homePolicy, 'child', 'room-audio')
    const configured: ScopedEvidenceProjectionPolicy = {
      ...homePolicy,
      ambientReminders: enabled ? { channelsBySpeakerAndRecipient: { adult: { child: 'local-file' } } } : undefined,
    }
    const output = model(ambientIntent)
    const result = await projectScopedEvidence(runtime, output.extract, ambientBasis, configured)
    expect(result.status).toBe('projected')
    const intent = result.intents[0]!
    expect(intent.state).toBe(enabled ? 'active' : 'proposed')
    expect(intent.reason).toBe(enabled ? undefined : 'channel_unavailable')
    expect(runtime.getIntent('home', intent.id)?.rule.source).toBe(enabled ? 'ambient_claim' : undefined)
    expect(runtime.getIntent('home', intent.id)?.episodeId).toBe(enabled ? 'study' : undefined)
    expect(runtime.listActions('home')).toEqual([])

    expect((await observe(runtime, 'room-camera', 'wrong-episode', 'activity', 'homework', 'other')).decisions).toEqual([])
    const camera = await observe(runtime, 'room-camera', 'camera-1', 'activity', 'homework')
    expect(camera.claims[0]).toMatchObject({ subjectPersonId: 'child', predicate: 'activity', origin: 'observed' })
    expect(runtime.listActions('home')).toEqual([])
    const app = await observe(runtime, 'study-app', 'app-1', 'phone_activity', 'short_video')
    expect(app.decisions.map(decision => decision.kind)).toEqual(enabled ? ['deliver'] : [])
    expect(runtime.listActions('home').map(item => item.action.recipientId)).toEqual(enabled ? ['child'] : [])
    expect((await projectScopedEvidence(runtime, output.extract, ambientBasis, configured)).status).toBe('duplicate')
    expect(output.fetchImpl).toHaveBeenCalledOnce()
  })

  it('restores a standing ambient agreement and applies it to the same actor in a later episode', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kairos-ambient-episodes-'))
    temporaryDirectories.add(directory)
    const path = join(directory, 'memory.sqlite')
    const before = setup('home', 'household', ['adult', 'child', 'sibling'], 'household', path)
    const window = 24 * 60 * 60_000
    const configured = standingPolicy(window)
    grantChannel(before, configured, 'child', 'room-audio')

    const output = model(standingAgreement)
    const captured = await projectScopedEvidence(before, output.extract, standingBasis, configured)
    const intent = captured.intents[0]!
    expect(intent.state).toBe('active')
    expect(captured.decisions).toEqual([])
    expect(before.listActions('home')).toEqual([])
    before.store.close()
    open.delete(before.store)

    const store = new MemoryStore(path)
    open.add(store)
    const runtime = new MemoryRuntime(store, 'active')
    expect(runtime.getIntent('home', intent.id)).toMatchObject({
      basisAccess: { kind: 'asr', subjectIds: ['adult', 'child'] },
      rule: {
        source: 'ambient_claim',
        actor: { person_id: 'child' },
        valid_from: now,
        valid_until: now + window,
      },
    })
    expect(runtime.getIntent('home', intent.id)?.episodeId).toBeUndefined()

    const later = now + 2 * 60 * 60_000
    const sibling = await observe(runtime, 'room-camera', 'sibling-1', 'activity', 'homework', 'sibling-study', later, 'sibling')
    expect(sibling.decisions[0]?.reason).toBe('actor_mismatch')
    expect(runtime.listActions('home')).toEqual([])

    const camera = await observe(runtime, 'room-camera', 'camera-evening', 'activity', 'homework', 'evening-study', later)
    expect(camera.decisions.map(decision => decision.kind)).toEqual(['observe'])
    const app = await observe(runtime, 'study-app', 'app-evening', 'phone_activity', 'short_video', 'evening-study', later)
    expect(app.decisions.map(decision => decision.kind)).toEqual(['deliver'])
    expect(runtime.listActions('home').map(item => item.action.recipientId)).toEqual(['child'])

    const expired = await observe(runtime, 'room-camera', 'camera-expired', 'activity', 'homework', 'tomorrow-study', now + window)
    expect(expired.decisions[0]?.reason).toBe('expired')
    await observe(runtime, 'study-app', 'app-expired', 'phone_activity', 'short_video', 'tomorrow-study', now + window)
    expect(runtime.listActions('home')).toHaveLength(1)
  })

  it.each(['no_window', 'unknown_capture', 'expired_source'] as const)(
    'keeps a future-episode candidate proposed for %s',
    async condition => {
      const runtime = setup('home', 'household', ['adult', 'child'], 'household')
      const configured = standingPolicy(condition === 'no_window' ? undefined : 10 * 60_000)
      grantChannel(runtime, configured, 'child', 'room-audio')
      const input = condition === 'unknown_capture'
        ? { ...standingBasis, evidence: { ...standingBasis.evidence, occurredFrom: undefined, occurredTo: undefined } }
        : { ...standingBasis, now: condition === 'expired_source' ? now + 10 * 60_000 : standingBasis.now }
      const result = await projectScopedEvidence(runtime, model(standingAgreement).extract, input, configured)
      expect(result.intents[0]).toMatchObject({ state: 'proposed',
        reason: condition === 'expired_source' ? 'standing_window_expired' : 'standing_window_unavailable',
      })
      expect(runtime.getIntent('home', result.intents[0]!.id)).toBeUndefined()
    },
  )

  it('checks remembered subjects of a standing agreement again at dispatch', async () => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    const configured = standingPolicy(24 * 60 * 60_000)
    grantChannel(runtime, configured, 'child', 'room-audio')
    await projectScopedEvidence(runtime, model(standingAgreement).extract, standingBasis, configured)

    const later = now + 2 * 60 * 60_000
    await observe(runtime, 'room-camera', 'camera-evening', 'activity', 'homework', 'evening-study', later)
    await observe(runtime, 'study-app', 'app-evening', 'phone_activity', 'short_video', 'evening-study', later)
    expect(runtime.listActions('home')[0]?.status).toBe('queued')
    runtime.store.revokeGrant('home', 'remember-adult', later + 1)
    const send = vi.fn(() => 'sent' as const)
    expect(await runtime.dispatchNext(send, later + 1)).toBe(true)
    expect(send).not.toHaveBeenCalled()
    expect(runtime.listActions('home')[0]?.status).toBe('canceled')
  })

  it('preserves an uncited conditional fallback as a proposal without activating delivery', async () => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    const policy = standingPolicy(86_400_000)
    grantChannel(runtime, policy, 'child', 'room-audio')
    const result = await projectScopedEvidence(runtime,
      async () => ({ ...standingAgreement, standingReviewRequired: 'conditional' }), standingBasis, policy)
    expect(result.intents).toMatchObject([{ state: 'proposed', reason: 'review_required' }])
    expect(runtime.getIntent('home', result.intents[0]!.id)).toBeUndefined()
    expect(runtime.listActions('home')).toEqual([])
  })

  it('permits a bounded fallback in the verified episode while reviewing a model-proposed persistent intent', async () => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    const policy = standingPolicy(86_400_000)
    grantChannel(runtime, policy, 'child', 'room-audio')
    const [candidate] = ambientIntent.intents
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      choices: [{ message: { content: JSON.stringify({ facts: [], intents: [
        { ...candidate!, appliesTo: 'current_episode' }, { ...candidate!, appliesTo: 'future_episodes' },
      ] }) } }],
    }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake', compactStanding: true, fetchImpl })
    const result = await projectScopedEvidence(runtime, extract, {
      ...ambientBasis, evidence: { ...ambientBasis.evidence, payload: { transcript: '苗苗，今天这次写作业的时候不要玩手机。' } },
    }, policy)
    expect(result.intents).toMatchObject([{ state: 'active' }, { state: 'proposed', reason: 'review_required' }])
    expect(runtime.getIntent('home', result.intents[0]!.id)?.episodeId).toBe('study')
    expect(runtime.getIntent('home', result.intents[1]!.id)).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each(['delivery_not_authorized', 'condition_binding_unavailable', 'party_mismatch', 'episode_unverified'] as const)(
    'persists the actual proposal gate %s while leaving delivery unavailable',
    async expected => {
      const runtime = setup('home', 'household', ['adult', 'child'], 'household')
      const policy = { ...standingPolicy(86_400_000), bindStandingConditions: () => undefined }
      if (expected !== 'delivery_not_authorized') grantChannel(runtime, policy, 'child', 'room-audio')
      const input = expected === 'episode_unverified' ? { ...ambientBasis, episode: undefined } : standingBasis
      const output = expected === 'episode_unverified' ? ambientIntent
        : expected === 'party_mismatch' ? { ...standingAgreement,
          intents: [{ ...standingAgreement.intents[0]!, actor: { personId: 'adult' } }],
        } : standingAgreement
      const result = await projectScopedEvidence(runtime, async () => ({
        ...output, compiledStanding: true,
      }), input, policy)
      expect(result.intents[0]).toMatchObject({ state: 'proposed', reason: expected })
      const row = runtime.store.db.prepare('SELECT intents_json FROM v2_evidence_projection WHERE scope_id=? AND evidence_id=?')
        .get('home', input.evidence.id)
      expect(JSON.parse(String(row?.intents_json))).toEqual(result.intents)
      expect(runtime.getIntent('home', result.intents[0]!.id)).toBeUndefined()
      expect(runtime.listActions('home')).toEqual([])
    },
  )

  it('only supplies exact predicate hints for the verified actor and currently authorized agreement', async () => {
    const runtime = setup('home', 'household', ['adult', 'child', 'sibling'], 'household')
    const policy = standingPolicy(24 * 60 * 60_000)
    grantChannel(runtime, policy, 'child', 'room-audio')
    const [agreement] = standingAgreement.intents
    const exception = { key: 'phone_activity', value: 'school_research' }
    await projectScopedEvidence(runtime, model({ facts: [], intents: [{ ...agreement!, exceptions: [[exception]] }] }).extract,
      standingBasis, policy)

    const at = now + 120_000
    async function observerRequest(person: string, id: string) {
      const controlled = model({ facts: [], intents: [] })
      await projectScopedEvidence(runtime, controlled.extract, {
        kind: 'vlm', mode: 'ambient', subjectPersonIds: [person], now: at, episode: episode(at, 'study', person),
        evidence: { scopeId: 'home', id, externalId: id, sourceKey: 'room-camera', kind: 'vlm', occurredFrom: at,
          occurredTo: at + 1, receivedAt: at, payload: { summary: '桌前的参与者翻开笔记本。' } },
      }, policy)
      const body = JSON.parse(String(controlled.fetchImpl.mock.calls[0]?.[1]?.body))
      return JSON.parse(body.messages[1].content) as Record<string, unknown>
    }

    expect(await observerRequest('child', 'child-observation')).toMatchObject({ interactionMode: 'ambient',
      evidence: [{ observedPersonId: 'child' }], predicateHints: [...agreement!.when, exception] })
    expect(await observerRequest('sibling', 'sibling-observation')).not.toHaveProperty('predicateHints')
    runtime.store.revokeGrant('home', 'remember-adult', at)
    expect(await observerRequest('child', 'after-revocation')).not.toHaveProperty('predicateHints')
  })

  it('keeps an uncertain focused observation in the active episode without supplying support', async () => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    const policy = standingPolicy(86_400_000)
    grantChannel(runtime, policy, 'child', 'room-audio')
    await projectScopedEvidence(runtime, model(standingAgreement).extract, standingBasis, policy)
    const at = now + 120_000
    const didNotResolve = await projectScopedEvidence(runtime,
      async () => ({ intents: [], facts: [], observationGrounding: 'judged' }), {
        kind: 'vlm', mode: 'ambient', subjectPersonIds: ['child'], now: at, episode: episode(at),
        evidence: { scopeId: 'home', id: 'unclear', externalId: 'unclear', sourceKey: 'room-camera', kind: 'vlm',
          occurredFrom: at, occurredTo: at + 1, receivedAt: at, payload: '手机的屏幕内容无法辨认。' },
      }, policy)
    expect(didNotResolve.decisions).toMatchObject([{ kind: 'observe', reason: 'evidence_missing' }])
    expect(runtime.listActions('home')).toEqual([])
  })

  it('constrains observation hints, claims and secondary refutations by exact value', async () => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    const policy = standingPolicy(86_400_000)
    grantChannel(runtime, policy, 'child', 'room-audio')
    await projectScopedEvidence(runtime, model(standingAgreement).extract, standingBasis, policy)

    const at = now + 120_000
    const id = 'scoped-connector'
    const activity = { key: 'activity', value: 'homework' }
    const observationBinding = { source: 'connector' as const, endpointId: 'study-app-device', bindingRevision: 3 }
    const scopes = { ...policy, observationPredicates: [activity], observationBinding }
    const observed = { evidenceIds: [id], personId: 'child', origin: 'observed' as const }
    const extractor = vi.fn<SemanticExtractor>().mockResolvedValue({ intents: [], observationGrounding: 'judged', facts: [
      { ...observed, ...activity, truth: true },
      { ...observed, key: activity.key, value: 'reading', truth: true },
      { ...observed, key: 'phone_activity', value: 'short_video', truth: false, refutationOnly: true },
    ] })
    const record = vi.spyOn(runtime, 'recordObservation')
    const result = await projectScopedEvidence(runtime, extractor, {
      kind: 'connector', mode: 'ambient', subjectPersonIds: ['child'], now: at, episode: episode(at),
      evidence: { scopeId: 'home', id, externalId: id, sourceKey: 'study-app', kind: 'connector',
        occurredFrom: at, occurredTo: at + 1, receivedAt: at, payload: { text: 'Current study activity.' } },
    }, scopes)
    expect(extractor.mock.calls[0]?.[0]).toMatchObject({ predicateHints: [activity], predicateKeys: [activity.key] })
    expect(result.claims.map(({ predicate, value }) => ({ key: predicate, value }))).toEqual([activity])
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ id }), episode(at),
      [{ ...activity, truth: true }], at, expect.objectContaining({ observationBinding }))
    expect(result.decisions).toMatchObject([{ kind: 'observe', reason: 'evidence_missing' }])
    expect(runtime.listActions('home')).toEqual([])
  })

  it.each([{ observationPredicates: [] }, { observationPredicates: [{ key: 'activity', value: 'reading' }] }])(
    'records an empty observation and reevaluates when the scope excludes all current hints %#', async ({ observationPredicates }) => {
      const runtime = setup('home', 'household', ['adult', 'child'], 'household')
      const policy = standingPolicy(86_400_000)
      grantChannel(runtime, policy, 'child', 'room-audio')
      await projectScopedEvidence(runtime, model(standingAgreement).extract, standingBasis, policy)
      const at = now + 120_000
      const id = 'unrecognized-observation'
      const extractor = vi.fn<SemanticExtractor>()
      const record = vi.spyOn(runtime, 'recordObservation')
      const result = await projectScopedEvidence(runtime, extractor, {
        kind: 'vlm', mode: 'ambient', subjectPersonIds: ['child'], now: at, episode: episode(at),
        evidence: { scopeId: 'home', id, externalId: id, sourceKey: 'room-camera', kind: 'vlm',
          occurredFrom: at, occurredTo: at + 1, receivedAt: at, payload: { summary: 'Unrestricted caption.' } },
      }, { ...policy, observationPredicates })
      expect(extractor).not.toHaveBeenCalled()
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ id }), episode(at), [], at, expect.anything())
      expect(result).toMatchObject({ status: 'projected', claims: [], decisions: [{ kind: 'observe', reason: 'evidence_missing' }] })
      expect(runtime.listActions('home')).toEqual([])
    },
  )

  it('keeps dialogue extraction outside a visual or connector predicate restriction', async () => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    const policy = { ...standingPolicy(86_400_000), observationPredicates: [] }
    grantChannel(runtime, policy, 'child', 'room-audio')
    const extractor = vi.fn<SemanticExtractor>().mockResolvedValue({ ...standingAgreement, facts: [{
      evidenceIds: ['basis'], personId: 'child', key: 'activity', value: 'homework', truth: true, origin: 'reported',
    }] })
    const result = await projectScopedEvidence(runtime, extractor, standingBasis, policy)
    expect(extractor).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ claims: [{ predicate: 'activity', value: 'homework' }], intents: [{ state: 'active' }] })
  })

  it.each([undefined, true] as const)('anchors a workspace reminder to capture and applies the historical fence (%s)', async legacyRequestHistory => {
    const runtime = setup('office', 'workspace', ['operator'], 'operations')
    const policy: ScopedEvidenceProjectionPolicy = {
      scopeId: 'office', timeZone: 'Asia/Hong_Kong', purpose: 'operations', sourceKeys: ['work-chat'], acceptFacts: true,
      addressedReminders: { channelsByRecipient: { operator: 'local-file' } },
    }
    grantChannel(runtime, policy, 'operator', 'work-chat')
    const eventAt = now - 60_000
    const dueAt = eventAt + 120_000
    const output = model({
      intents: [{
        evidenceIds: ['chat'], actor: null, recipientPersonId: 'operator', when: [], exceptions: [],
        time: { kind: 'after_source', minutes: 2, origin: { kind: 'message', id: 'chat' } }, message: '复查包裹标签。',
      }],
      facts: [{ evidenceIds: ['chat'], personId: 'operator', key: 'packing_completed', value: true, truth: true, origin: 'reported' }],
    })
    const result = await projectScopedEvidence(runtime, output.extract, {
      kind: 'message', mode: 'addressed_to_agent', requesterPersonId: 'operator', subjectPersonIds: ['operator'],
      legacyRequestHistory, now,
      evidence: {
        scopeId: 'office', id: 'chat', externalId: 'ext', sourceKey: 'work-chat', kind: 'message',
        occurredFrom: eventAt, occurredTo: eventAt + 1, receivedAt: now,
        payload: { text: '包裹已装好，Kairos，两分钟后提醒我复查标签。' },
      },
    }, policy)
    expect(result.claims[0]).toMatchObject({ perspectivePersonId: 'operator', predicate: 'packing_completed' })
    expect(runtime.store.getEvidence('office', 'chat')?.occurredFrom).toBe(eventAt)
    const active = runtime.getIntent('office', result.intents[0]!.id)
    if (legacyRequestHistory) {
      expect(result.intents[0]).toMatchObject({ state: 'proposed', reason: 'legacy_request_history' })
      expect(active).toBeUndefined()
      expect(runtime.evaluateDue(dueAt)).toEqual([])
      expect(runtime.listActions('office')).toEqual([])
      return
    }
    expect(active?.rule.due_at).toBe(dueAt)
    expect(runtime.evaluateDue(dueAt - 1)).toEqual([])
    expect(runtime.evaluateDue(dueAt).map(decision => decision.kind)).toEqual(['deliver'])
    expect(runtime.listActions('office')[0]?.action.text).toBe('复查包裹标签。')
  })

  it('denies unauthorized excerpts before inference and refuses replay with a changed route', async () => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    const output = model(ambientIntent)
    const wrongScope = { ...homePolicy, scopeId: 'office' }
    expect((await projectScopedEvidence(runtime, output.extract, ambientBasis, wrongScope)).status).toBe('denied')
    expect((await projectScopedEvidence(runtime, output.extract, { ...ambientBasis, subjectPersonIds: ['adult'] }, homePolicy)).status).toBe('denied')
    expect(output.fetchImpl).not.toHaveBeenCalled()
    expect(runtime.store.getEvidence('home', 'basis')).toBeUndefined()

    await projectScopedEvidence(runtime, output.extract, ambientBasis, homePolicy)
    expect((await projectScopedEvidence(runtime, output.extract, { ...ambientBasis, mode: 'addressed_to_agent' }, homePolicy)).status)
      .toBe('denied')
  })

  it('checks ongoing remember grants again when the extractor completes', async () => {
    const runtime = setup('home', 'household', ['adult', 'child'], 'household')
    const output = await projectScopedEvidence(runtime, async () => {
      runtime.store.revokeGrant('home', 'remember-child', now + 1)
      return ambientIntent
    }, ambientBasis, { ...homePolicy, clock: () => now + 1 })
    expect(output.status).toBe('denied')
    expect(runtime.store.listClaims('home')).toEqual([])
    expect(runtime.listActions('home')).toEqual([])
  })
})
