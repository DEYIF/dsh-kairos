import { afterEach, describe, expect, it } from 'vitest'
import { buildMemberMemoryView } from '../src/memory-v2/member-view.ts'
import { projectScopedEvidence } from '../src/memory-v2/projection.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import type { Claim, Scope } from '../src/memory-v2/types.ts'

let store: MemoryStore | undefined
afterEach(() => { store?.close(); store = undefined })

const now = 1_800_000_000_000
const raw = 'private microphone transcript and recording path'
const noticeText = 'private reminder content'
const secret = 'kairos-src-example-credential'

function setup() {
  const db = store = new MemoryStore(':memory:')
  return new MemoryRuntime(db, 'active')
}

function seedScope(runtime: MemoryRuntime, scopeId: string, kind: Scope['kind']) {
  const { store } = runtime
  store.putScope({ id: scopeId, kind, timeZone: 'Asia/Hong_Kong' })
  store.putPerson({ scopeId, id: 'member', displayName: scopeId === 'home' ? '小林' : '私有成员' })
  store.appendEvidence({ scopeId, id: 'basis', sourceKey: 'private-sensor-name', externalId: 'private-provider-id',
    kind: 'asr', receivedAt: now, occurredFrom: now - 10, occurredTo: now - 5,
    payload: { transcript: raw, path: '/private/voice.wav', token: secret } })
  store.putGrant({ scopeId, id: 'delivery', grantedByPersonId: 'member', subjectPersonId: 'member',
    granteeRef: 'kairos', purpose: 'support', operation: 'deliver', confirmationEvidenceId: 'basis',
    validFrom: now - 10, restrictions: { channels: ['local-file'] } })
  runtime.putIntent({ rule: { scope_id: scopeId, id: 'notice', source: 'explicit_request',
    due_at: now, valid_until: now + 500 }, basisEvidenceId: 'basis', recipientId: 'member',
    purpose: 'support', text: noticeText, channel: 'local-file', revision: 1, state: 'active' })
  const claim: Claim = { id: 'focus', revision: 1, scopeId,
    subjectPersonId: 'member', predicate: 'activity', value: 'homework', origin: 'observed',
    state: 'asserted', recordedAt: now, evidence: [{ evidenceId: 'basis', stance: 'supports' }],
  }
  store.putClaim(claim)
  return claim
}

describe('member memory view', () => {
  it('returns scoped member intent titles and action causes while omitting raw evidence', () => {
    const runtime = setup()
    const home = seedScope(runtime, 'home', 'household')
    seedScope(runtime, 'private', 'personal')
    runtime.store.putClaim({ ...home, revision: 2, value: 'reading', recordedAt: now + 1 })
    runtime.evaluateDue(now)

    const result = buildMemberMemoryView(runtime, 'home')
    expect(result.selectedScopeId).toBe('home')
    expect(result.scopes.map(item => item.id)).toEqual(['home', 'private'])
    expect(result.members).toEqual([{ id: 'member', scopeId: 'home', displayName: '小林' }])
    expect(result.claims).toEqual([{ id: 'focus', revision: 2, subjectPersonId: 'member',
      predicate: 'activity', value: 'reading', origin: 'observed', state: 'asserted', recordedAt: now + 1,
      evidence: [{ id: 'basis', stance: 'supports', status: 'available', kind: 'asr', occurredFrom: now - 10, occurredTo: now - 5 }],
    }])
    expect(result.actions).toHaveLength(1)
    expect(result.actions[0]).toMatchObject({
      recipientPersonId: 'member',
      action: { status: 'queued', channel: 'local-file', dueAt: now, expiresAt: now + 500 },
      decision: { kind: 'deliver', reason: 'clock_due' },
      evidence: [{ id: 'basis', relations: ['intent_basis'], status: 'available' }],
    })
    expect(result.intents).toMatchObject([{ id: 'notice', title: noticeText, revision: 1, state: 'active' }])
    expect(JSON.stringify(result.actions)).not.toContain(noticeText)
    const resultJson = JSON.stringify(result)
    for (const excluded of [raw, secret, '/private/voice.wav', 'private-sensor-name', 'private-provider-id', '私有成员']) {
      expect(resultJson).not.toContain(excluded)
    }
  })

  it('only previews structured scalars and avoids suggesting a different scope for an unknown selection', () => {
    const runtime = setup()
    expect(buildMemberMemoryView(runtime)).toEqual({
      scopes: [], selectedScopeId: null, members: [], claims: [], actions: [], intents: [], proposals: [], work: [],
    })
    const home = seedScope(runtime, 'home', 'household')
    runtime.store.putClaim({ ...home, id: 'detail', predicate: 'routine', value: { note: raw } })
    runtime.store.putClaim({ ...home, id: 'quote', predicate: 'original quote', value: raw })
    runtime.store.putClaim({ ...home, id: 'auth', predicate: 'backup_token', value: secret })
    runtime.store.putClaim({ ...home, id: 'latest-count', predicate: 'attempts', value: 3 })
    runtime.store.putClaim({ ...home, id: 'completed', predicate: 'routine.complete', value: false })
    const view = buildMemberMemoryView(runtime)
    expect(view.selectedScopeId).toBe('home')
    expect(view.claims.find(claim => claim.id === 'detail')).toHaveProperty('predicate', 'routine')
    for (const id of ['detail', 'quote', 'auth']) expect(view.claims.find(claim => claim.id === id)).not.toHaveProperty('value')
    for (const id of ['quote', 'auth']) expect(view.claims.find(claim => claim.id === id)).not.toHaveProperty('predicate')
    expect(view.claims.find(claim => claim.id === 'latest-count')).toHaveProperty('value', 3)
    expect(view.claims.find(claim => claim.id === 'completed')).toHaveProperty('value', false)
    expect(buildMemberMemoryView(runtime, 'unknown')).toEqual({
      scopes: [{ id: 'home', kind: 'household', timeZone: 'Asia/Hong_Kong' }],
      selectedScopeId: null, members: [], claims: [], actions: [], intents: [], proposals: [], work: [],
    })
  })

  it('removes withdrawn claims and keeps a metadata-only causal reference on an existing action', () => {
    const runtime = setup()
    const home = seedScope(runtime, 'home', 'household')
    runtime.evaluateDue(now)
    runtime.store.appendEvidence({ scopeId: 'home', id: 'other-basis', sourceKey: 'other', externalId: 'other', kind: 'message', receivedAt: now })
    runtime.store.putClaim({ ...home, id: 'later', evidence: [{ evidenceId: 'other-basis', stance: 'supports' }] })
    runtime.store.withdrawEvidence('home', 'basis', now + 1)
    const result = buildMemberMemoryView(runtime, 'home')
    expect(result.claims.map(claim => claim.id)).toEqual(['later'])
    expect(result.actions[0]?.evidence).toEqual([{ id: 'basis', relations: ['intent_basis'], status: 'withdrawn' }])
    expect(result.intents[0]?.title).toBeUndefined()
    expect(result.intents[0]?.evidence).toEqual({ id: 'basis', status: 'withdrawn' })
    expect(result.intents[0]?.conditions).toBeUndefined()
  })

  it('summarizes active and paused rule conditions without exposing bindings or secret values', () => {
    const runtime = setup()
    seedScope(runtime, 'home', 'household')
    const before = runtime.getIntent('home', 'notice')!
    runtime.putIntent({ ...before, revision: 2, rule: { ...before.rule, actor: { person_id: 'member', role: 'child' },
      when: [
        { key: 'condition', value: '正在写作业' },
        { key: 'condition', value: '玩手机', exclusive: true, connector: {
          sourceKey: 'private-device-source', endpointId: 'private-provider-id', bindingRevision: 7,
          key: 'app.category', value: 'recreation',
        } },
        { key: 'configuration', value: 'kairos-read-' + 'a'.repeat(43) },
      ],
      exceptions: [[{ key: 'condition', value: '查资料' }, { key: 'exception', value: true }],
        [{ key: 'note', value: '/private/voice.wav' }], [{ key: 'auth_token', value: 'private raw secret' }]],
    } })
    const summarize = () => buildMemberMemoryView(runtime, 'home').intents[0]
    expect(summarize()).toMatchObject({ id: 'notice', state: 'active', actor: { personId: 'member', role: 'child' },
      conditions: [{ key: 'condition', value: '正在写作业' }, { key: 'condition', value: '玩手机', exclusive: true },
        { key: 'configuration' }],
      exceptions: [[{ key: 'condition', value: '查资料' }, { key: 'exception', value: true }], [{ key: 'note' }], [{}]],
      evidence: { id: 'basis', status: 'available', kind: 'asr', occurredFrom: now - 10, occurredTo: now - 5 },
    })
    const encoded = JSON.stringify(summarize())
    expect(encoded).not.toMatch(/app\.category|recreation|private-device-source|private-provider-id|kairos-read-|private raw|voice\.wav|auth_token/u)
    runtime.setIntentState('home', 'notice', 2, 'paused')
    expect(summarize()).toMatchObject({ state: 'paused', conditions: [{ value: '正在写作业' }, { value: '玩手机' }, { key: 'configuration' }] })
  })

  it('shows only stored nonactivated proposals in the selected scope and drops withdrawn originals', async () => {
    const runtime = setup()
    for (const scopeId of ['home', 'private']) {
      seedScope(runtime, scopeId, scopeId === 'home' ? 'household' : 'personal')
      runtime.store.putPerson({ scopeId, id: 'guardian' })
      for (const subjectPersonId of ['guardian', 'member']) runtime.store.putGrant({
        scopeId, id: 'remember-' + subjectPersonId, grantedByPersonId: subjectPersonId, subjectPersonId,
        granteeRef: 'kairos', operation: 'remember', purpose: 'support', confirmationEvidenceId: 'basis',
        validFrom: now - 100, restrictions: { sourceKeys: ['fixture-dialogue'], kinds: ['asr'] },
      })
      runtime.store.putGrant({
        scopeId, id: 'deliver-dialogue', grantedByPersonId: 'member', subjectPersonId: 'member',
        granteeRef: 'kairos', operation: 'deliver', purpose: 'support', confirmationEvidenceId: 'basis',
        validFrom: now - 100, restrictions: { sourceKeys: ['fixture-dialogue'], channels: ['local-file'] },
      })
    }
    async function project(scopeId: string, id: string, message: string, futureEpisodeWindowMs?: number) {
      const sourceKey = 'fixture-dialogue'
      const projected = await projectScopedEvidence(runtime, async () => ({ facts: [], intents: [{
        evidenceIds: [id], actor: { personId: 'member' }, recipientPersonId: 'member', appliesTo: 'future_episodes',
        when: [{ key: 'condition', value: '做功课' }, { key: 'condition', value: '看视频' }],
        exceptions: [[{ key: 'condition', value: '课程视频' }]], time: null, message,
      }] }), {
        evidence: { scopeId, id, sourceKey, kind: 'asr', externalId: 'provider-' + id, receivedAt: now,
          occurredFrom: now - 10, occurredTo: now - 5, payload: { transcript: raw },
          participants: [{ ref: 'speaker', personId: 'guardian', relation: 'speaker' },
            { ref: 'listener', personId: 'member', relation: 'addressee' }],
        }, kind: 'asr', mode: 'ambient', subjectPersonIds: ['guardian', 'member'],
        requesterPersonId: 'guardian', addresseePersonId: 'member', now,
      }, { scopeId, purpose: 'support', timeZone: 'Asia/Hong_Kong', sourceKeys: [sourceKey], acceptFacts: false,
        ambientReminders: { channelsBySpeakerAndRecipient: { guardian: { member: 'local-file' } } }, futureEpisodeWindowMs,
      })
      return projected.intents[0]!
    }
    const proposed = await project('home', 'proposal', '提醒继续做功课')
    const privateProposal = await project('private', 'other-proposal', '其他作用域的提案')
    const active = await project('home', 'already-active', '已启用的约定', 5000)
    expect(active.state).toBe('active')
    const result = buildMemberMemoryView(runtime, 'home')
    expect(result.proposals).toEqual([{ id: proposed.id, state: 'proposed', reason: 'standing_window_unavailable',
      title: '提醒继续做功课', actor: { personId: 'member' }, recipientPersonId: 'member', appliesTo: 'future_episodes',
      conditions: [{ key: 'condition', value: '做功课' }, { key: 'condition', value: '看视频' }],
      exceptions: [[{ key: 'condition', value: '课程视频' }]],
      evidence: { id: 'proposal', status: 'available', kind: 'asr', occurredFrom: now - 10, occurredTo: now - 5 },
    }])
    expect(JSON.stringify(result.proposals)).not.toMatch(new RegExp('provider-|fixture-dialogue|' + privateProposal.id))
    expect(JSON.stringify(result.proposals)).not.toContain(raw)
    runtime.store.db.prepare(`UPDATE v2_evidence_projection SET intents_json=json_remove(intents_json, '$[0].reason')
      WHERE scope_id=? AND evidence_id=?`).run('home', 'proposal')
    expect(buildMemberMemoryView(runtime, 'home').proposals[0]?.reason).toBe('not_activated')
    runtime.store.withdrawEvidence('home', 'proposal', now + 1)
    expect(buildMemberMemoryView(runtime, 'home').proposals).toEqual([])
  })
})
