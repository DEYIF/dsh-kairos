import { afterEach, describe, expect, it } from 'vitest'
import { buildMemberMemoryView } from '../src/memory-v2/member-view.ts'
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
      scopes: [], selectedScopeId: null, members: [], claims: [], actions: [], intents: [], work: [],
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
      selectedScopeId: null, members: [], claims: [], actions: [], intents: [], work: [],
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
  })
})
