import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import type { SemanticEpisode, SemanticFact } from '../src/memory-v2/semantics.ts'
import { correctMemoryEvidence, withdrawMemoryEvidence } from '../src/memory-v2/correction.ts'
import { explainAction } from '../src/memory-v2/explain.ts'

const now = 1_800_000_000_000
let db: MemoryStore | undefined
afterEach(() => db?.close())

function setup(mode: 'active' | 'shadow' = 'active', path = ':memory:') {
  db = new MemoryStore(path)
  const runtime = new MemoryRuntime(db, mode)
  db.putScope({ id: 'home', kind: 'household', timeZone: 'Asia/Hong_Kong' })
  db.putPerson({ scopeId: 'home', id: 'guardian' })
  db.putPerson({ scopeId: 'home', id: 'child' })
  db.putPerson({ scopeId: 'home', id: 'sibling' })
  db.appendEvidence({ scopeId: 'home', id: 'talk', sourceKey: 'room-audio', externalId: 'talk',
    kind: 'message', receivedAt: now - 200, participants: [
      { ref: 'speaker', relation: 'speaker', personId: 'guardian' },
      { ref: 'addressee', relation: 'addressee', personId: 'child' },
    ],
  })
  db.putGrant({ scopeId: 'home', id: 'permission', grantedByPersonId: 'guardian', subjectPersonId: 'child',
    granteeRef: 'kairos', purpose: 'household-assistance', operation: 'deliver',
    confirmationEvidenceId: 'talk', validFrom: now - 200, restrictions: { channels: ['local-file'] },
  })
  return runtime
}

function episode(id: string, actor = 'child'): SemanticEpisode {
  return { id, scope_id: 'home', event_at: now, actor: { person_id: actor, certainty: 'confirmed' } }
}

function observe(runtime: MemoryRuntime, context: SemanticEpisode, sourceKey: string, facts: SemanticFact[], part = '') {
  const id = [context.id, sourceKey, part].join('/')
  return runtime.recordObservation({ scopeId: context.scope_id, id, sourceKey, externalId: id,
    kind: 'observation', receivedAt: now, occurredFrom: now - 1, occurredTo: now + 1 }, context, facts, now)
}

function installAmbientRule(runtime: MemoryRuntime) {
  runtime.putIntent({ rule: {
    id: 'study', scope_id: 'home', source: 'ambient_claim', actor: { person_id: 'child' },
    when: [{ key: 'activity', value: 'homework', exclusive: true }, { key: 'phone.activity', value: 'entertainment', exclusive: true }],
    exceptions: [[{ key: 'phone.activity', value: 'reference', exclusive: true }]],
    valid_until: now + 10_000,
  }, basisEvidenceId: 'talk', recipientId: 'child', purpose: 'household-assistance', text: '先把作业做完。',
    channel: 'local-file', revision: 1, state: 'active' })
}

function installProspectiveIntent(runtime: MemoryRuntime, scopeId: string, id: string, episodeId: string, dueAt = now) {
  runtime.putIntent({ rule: {
    id, scope_id: scopeId, source: 'explicit_request', due_at: dueAt,
    actor: { person_id: 'child' }, when: [{ key: 'destination.state', value: 'arrived' }],
  }, episodeId, basisEvidenceId: 'talk', recipientId: 'child', purpose: 'household-assistance',
  text: '记得归还借阅材料。', channel: 'local-file', revision: 1, state: 'active' })
}

function observeArrival(runtime: MemoryRuntime, scopeId: string, id: string) {
  const context = { ...episode(id), scope_id: scopeId }
  for (const source of ['entry-sensor', 'location-service']) {
    observe(runtime, context, source, [{ key: 'destination.state', value: 'arrived' }])
  }
}

describe('memory v2 persistent runtime', () => {
  it.each(['negative', 'unknown'] as const)('does not revive an older positive when the newer %s report is corrected', kind => {
    const directory = mkdtempSync(join(tmpdir(), 'kairos-corrected-device-state-'))
    const path = join(directory, 'memory.sqlite')
    try {
      let runtime = setup('active', path)
      installAmbientRule(runtime)
      const context = episode('corrected')
      const different = episode('independent')
      const state = { sourceKey: 'phone', endpointId: 'enrolled-phone', bindingRevision: 3 }
      const purpose = 'household-assistance'
      const foreground = { key: 'phone.activity', value: 'entertainment' }
      const checkBinding = () => runtime.setStructuredSourceCurrent(binding => binding.scopeId === 'home'
        && binding.sourceKey === state.sourceKey && binding.endpointId === state.endpointId && binding.bindingRevision === state.bindingRevision)
      checkBinding()
      runtime.store.putGrant({ scopeId: 'home', id: 'phone-remember', grantedByPersonId: 'child', subjectPersonId: 'child',
        purpose, granteeRef: 'kairos', operation: 'remember', confirmationEvidenceId: 'talk', validFrom: now - 100,
        restrictions: { sourceKeys: [state.sourceKey], kinds: ['connector'] },
      })
      const report = (id: string, at: number, truth: boolean | undefined, occurrence = context) => runtime.recordObservation({
        scopeId: 'home', id, externalId: id, sourceKey: state.sourceKey, kind: 'connector', receivedAt: at,
        occurredFrom: at, occurredTo: at + 1, payload: { detail: 'private-foreground-content' },
      }, { ...occurrence, event_at: at }, truth === undefined ? [] : [{ ...foreground, truth }], at, {
        purpose, access: { kind: 'connector', subjectIds: ['child'] }, structuredState: {
          endpointId: state.endpointId, bindingRevision: state.bindingRevision,
          ...(truth === undefined ? { unknownKeys: [foreground.key] } : {}),
        },
      })
      for (const occurrence of [context, different]) {
        observe(runtime, occurrence, 'camera', [{ key: 'activity', value: 'homework' }])
        expect(report(occurrence.id + '-initial', now + 1, true, occurrence)[0]?.kind).toBe('deliver')
      }
      expect(report('state-to-correct', now + 2, kind === 'negative' ? false : undefined)[0]?.kind).not.toBe('deliver')
      const corrected = correctMemoryEvidence(runtime, 'home', 'state-to-correct', {
        id: 'new-note', scopeId: 'home', sourceKey: 'manual', externalId: 'note', kind: 'message', receivedAt: now + 3,
        payload: { text: 'This observation was inaccurate.' },
      }, now + 3)
      expect(corrected.evidenceIds).toEqual(['state-to-correct'])
      expect(runtime.store.getEvidence('home', 'state-to-correct')?.payload).toBeUndefined()
      const marker = runtime.store.db.prepare('SELECT payload FROM v2_semantic_observation WHERE evidence_id=?').get('state-to-correct')
      expect(JSON.parse(String(marker?.payload))).toMatchObject({ facts: [], unknown_keys: [foreground.key], withdrawnState: true })
      expect(String(marker?.payload)).not.toMatch(/private-foreground-content|entertainment/)

      runtime.store.close()
      db = new MemoryStore(path)
      runtime = new MemoryRuntime(db, 'active')
      checkBinding()
      expect(runtime.evaluateEpisode(context, now + 4)[0]).toMatchObject({ kind: 'observe', reason: 'evidence_missing' })
      expect(runtime.evaluateEpisode(different, now + 4)[0]?.kind).toBe('deliver')
      expect(report('late-reading', now + 2, true)[0]).toMatchObject({ kind: 'observe', reason: 'evidence_missing' })
      expect(report('new-reading', now + 5, true)[0]?.kind).toBe('deliver')
    } finally {
      db?.close()
      db = undefined
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('withholds current and future notices only for the muted recipient and purpose', () => {
    const runtime = setup()
    installAmbientRule(runtime)
    const intent = runtime.getIntent('home', 'study')!
    const otherPurpose = 'personal-desk'
    runtime.store.putGrant({ scopeId: 'home', id: 'other-purpose-deliver', grantedByPersonId: 'child', subjectPersonId: 'child',
      granteeRef: 'kairos', purpose: otherPurpose, operation: 'deliver', confirmationEvidenceId: 'talk', validFrom: now - 200,
      restrictions: { channels: ['local-file'] } })
    runtime.putIntent({ ...intent, rule: { ...intent.rule, id: 'other-purpose' }, purpose: otherPurpose })
    const qualify = (id: string) => {
      const context = episode(id)
      observe(runtime, context, 'camera', [{ key: 'activity', value: 'homework' }])
      observe(runtime, context, 'phone', [{ key: 'phone.activity', value: 'entertainment' }])
    }
    qualify('before')
    const own = runtime.listActions('home').find(row => row.action.intentId === 'study')!
    expect(runtime.setRecipientPurposeMuted('home', 'child', intent.purpose, true, now + 5)).toEqual([own.action.id])
    qualify('during')
    expect(runtime.listActions('home').filter(row => row.action.intentId === 'study').map(row => row.status)).toEqual(['canceled'])
    expect(runtime.listActions('home').filter(row => row.action.intentId === 'other-purpose')).toHaveLength(2)
    runtime.setRecipientNoticeMuted('home', 'study', 'child', intent.purpose, true, now + 7)
    runtime.setRecipientPurposeMuted('home', 'child', intent.purpose, false, now + 10)
    qualify('after-resume')
    expect(runtime.listActions('home').filter(row => row.action.intentId === 'study').map(row => row.status)).toEqual(['canceled'])
  })

  it('re-evaluates a current episode after an ordered reversal and honors reversal withdrawal across restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kairos-day-permission-order-'))
    try {
      const path = join(directory, 'memory.sqlite')
      let runtime = setup('active', path)
      installAmbientRule(runtime)
      const intent = runtime.getIntent('home', 'study')!
      const access = { kind: 'asr', subjectIds: ['guardian', 'child'] }
      for (const personId of access.subjectIds) runtime.store.putGrant({ scopeId: 'home', id: 'remember-' + personId,
        operation: 'remember', grantedByPersonId: personId, subjectPersonId: personId, purpose: intent.purpose,
        granteeRef: 'kairos', confirmationEvidenceId: 'talk', validFrom: now - 100,
        restrictions: { sourceKeys: ['room-audio'], kinds: ['asr'] },
      })
      const statement = (id: string, from: number, at: number, effect: 'allow' | 'revoke') => {
        runtime.store.appendEvidence({ id, scopeId: 'home', externalId: id, sourceKey: 'room-audio', kind: 'asr',
          occurredFrom: from - 1, occurredTo: from, receivedAt: at })
        return runtime.addTemporaryStandingPermission('home', 'study', 1, id, access, from, now + 900, at, effect)
      }
      const context = episode('same-activity')
      observe(runtime, context, 'camera', [{ key: 'activity', value: 'homework' }])
      observe(runtime, context, 'phone', [{ key: 'phone.activity', value: 'entertainment' }])
      const action = runtime.listActions('home')[0]!.action
      expect(statement('allow-first', now + 10, now + 10, 'allow')).toEqual([action.id])
      expect(runtime.currentTemporaryStandingPermission(intent, now + 10)).toEqual({ evidenceId: 'allow-first', validUntil: now + 900 })
      expect(runtime.listActions('home')[0]?.status).toBe('canceled')

      expect(statement('revoke-first', now + 20, now + 20, 'revoke')).toEqual([])
      expect(runtime.currentTemporaryStandingPermission(intent, now + 20)).toBeUndefined()
      expect(runtime.listActions('home')[0]).toMatchObject({ action: { id: action.id }, status: 'queued' })
      expect(statement('old-late', now + 15, now + 21, 'allow')).toEqual([])
      expect(statement('same-time', now + 20, now + 22, 'allow')).toEqual([])
      expect(runtime.listActions('home')[0]?.status).toBe('queued')

      runtime.store.close()
      db = new MemoryStore(path)
      runtime = new MemoryRuntime(db, 'active')
      expect(runtime.evaluateEpisode(context, now + 23)[0]?.kind).toBe('deliver')
      expect(withdrawMemoryEvidence(runtime, 'home', 'revoke-first', now + 24).evidenceIds).toEqual(['revoke-first'])
      expect(runtime.evaluateEpisode(context, now + 24)[0]).toMatchObject({ reason: 'temporary_exception_applies', evidence_ids: ['same-time'] })
      expect(runtime.listActions('home')[0]?.status).toBe('canceled')

      statement('revoke-later', now + 25, now + 25, 'revoke')
      await runtime.dispatchNext(() => 'submitted', now + 26)
      expect(runtime.validateDelivery(action.id, action.id, action.text, now + 26)?.id).toBe(action.id)
      runtime.markDelivered(action.id)
      statement('allow-later', now + 27, now + 27, 'allow')
      statement('revoke-again', now + 28, now + 28, 'revoke')
      expect(runtime.listActions('home')).toMatchObject([{ status: 'sent', action: { id: action.id } }])
      expect(await runtime.dispatchNext(() => 'submitted', now + 29)).toBe(false)
    } finally {
      db?.close()
      db = undefined
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('keeps scoped temporary permission through restart and restores the standing rule on expiry or withdrawal', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kairos-temporary-permission-'))
    try {
      const path = join(directory, 'memory.sqlite')
      let runtime = setup('active', path)
      installAmbientRule(runtime)
      const baseRule = runtime.getIntent('home', 'study')!
      const record = { scopeId: 'home', id: 'today-permission', externalId: 'today-permission', kind: 'asr',
        sourceKey: 'room-audio', receivedAt: now, occurredFrom: now - 100, occurredTo: now }
      const access = { kind: 'asr' as const, subjectIds: ['guardian', 'child'] }
      for (const personId of access.subjectIds) {
        runtime.store.putGrant({ scopeId: 'home', id: 'remember-' + personId, operation: 'remember',
          grantedByPersonId: personId, subjectPersonId: personId, purpose: baseRule.purpose, granteeRef: 'kairos',
          confirmationEvidenceId: 'talk', validFrom: now - 1, restrictions: { sourceKeys: ['room-audio'], kinds: ['asr'] },
        })
      }
      runtime.store.appendEvidence(record)
      const deliverable = episode('pending')
      observe(runtime, deliverable, 'activity', [{ key: 'activity', value: 'homework' }])
      observe(runtime, deliverable, 'phone', [{ key: 'phone.activity', value: 'entertainment' }])
      const pending = runtime.listActions('home')[0]!.action
      await runtime.dispatchNext(() => 'submitted', now)
      expect(runtime.addTemporaryStandingPermission('home', 'study', 1, record.id, access, now, now + 500, now)).toEqual([pending.id])
      const stored = runtime.store.db.prepare('SELECT payload FROM v2_temporary_standing_permission WHERE evidence_id=?').get(record.id)
      expect(JSON.parse(String(stored?.payload))).toMatchObject({ textDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) })
      expect(String(stored?.payload)).not.toContain(baseRule.text)
      expect(runtime.validateDelivery(pending.id, pending.id, pending.text, now)).toBeUndefined()
      expect(runtime.getIntent('home', 'study')).toEqual(baseRule)

      runtime.store.close()
      db = new MemoryStore(path)
      runtime = new MemoryRuntime(db, 'active')
      const facts = [...baseRule.rule.when!]
      const proof = (name: string, at: number) => {
        const context = { ...episode(name), event_at: at }
        return ['activity', 'phone'].flatMap(sourceKey => runtime.recordObservation({
          scopeId: 'home', id: name + ':' + sourceKey, externalId: name + ':' + sourceKey,
          kind: 'observation', sourceKey, receivedAt: at, occurredFrom: at, occurredTo: at + 1,
        }, context, facts, at)).at(-1)
      }
      expect(proof('while-permitted', now + 499)).toMatchObject({
        kind: 'silent', reason: 'temporary_exception_applies', evidence_ids: [record.id],
      })
      expect(proof('next-window', now + 500)).toMatchObject({ kind: 'deliver' })

      const corrected = { ...record, id: 'permission-to-withdraw', externalId: 'permission-to-withdraw' }
      runtime.store.appendEvidence(corrected)
      runtime.addTemporaryStandingPermission('home', 'study', 1, corrected.id, access, now + 500, now + 900, now + 500)
      expect(proof('before-withdrawal', now + 501)).toMatchObject({ reason: 'temporary_exception_applies' })
      expect(withdrawMemoryEvidence(runtime, 'home', corrected.id, now + 502).evidenceIds).toEqual([corrected.id])
      expect(runtime.store.db.prepare('SELECT 1 FROM v2_temporary_standing_permission WHERE evidence_id=?').get(corrected.id))
        .toBeUndefined()
      expect(runtime.getIntent('home', 'study')).toEqual(baseRule)
      expect(proof('after-withdrawal', now + 503)).toMatchObject({ kind: 'deliver' })
      withdrawMemoryEvidence(runtime, 'home', baseRule.basisEvidenceId, now + 504)
      expect(runtime.store.db.prepare('SELECT 1 FROM v2_temporary_standing_permission WHERE scope_id=?').get('home')).toBeUndefined()
    } finally {
      db?.close()
      db = undefined
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('withdraws pending actions from a derived basis and preserves a sending receipt', async () => {
    const runtime = setup()
    const publish = (id: string, evidenceId: string) => runtime.putIntent({
      rule: { id, scope_id: 'home', source: 'explicit_request', due_at: now },
      basisEvidenceId: evidenceId, recipientId: 'child', purpose: 'household-assistance',
      text: 'Scoped reminder', channel: 'local-file', revision: 1, state: 'active',
    })
    const add = (id: string, parentIds?: string[]) => runtime.store.appendEvidence({
      scopeId: 'home', id, externalId: id, sourceKey: 'room-audio', kind: 'asr', receivedAt: now,
      payload: 'Spoken context', parentIds,
    })
    add('affected-parent')
    add('affected-child', ['affected-parent'])
    add('independent')
    publish('pending-reminder', 'affected-child')
    publish('sending-reminder', 'affected-child')
    publish('other-reminder', 'independent')
    runtime.evaluateDue(now)
    await runtime.dispatchNext(() => 'submitted', now)
    await runtime.dispatchNext(() => 'submitted', now)
    const before = runtime.listActions('home')
    const pending = before.find(item => item.action.intentId === 'pending-reminder')!.action
    const sending = before.find(item => item.action.intentId === 'sending-reminder')!.action
    expect(runtime.beginDelivery(sending.id)).toBe(true)
    const replacement = { scopeId: 'home', id: 'verified', externalId: 'verified', sourceKey: 'room-audio',
      receivedAt: now + 1, kind: 'asr', payload: 'Verified context' }
    expect(() => correctMemoryEvidence(runtime, 'home', 'affected-parent', { ...replacement, parentIds: ['affected-child'] }, now + 1))
      .toThrow('withdrawn')
    expect(runtime.store.isEvidenceWithdrawn('home', 'affected-child')).toBe(false)
    const corrected = correctMemoryEvidence(runtime, 'home', 'affected-parent', replacement, now + 1)
    expect(corrected).toEqual({ evidenceIds: ['affected-child', 'affected-parent'], actionIds: [pending.id], replacementId: 'verified' })
    expect(withdrawMemoryEvidence(runtime, 'home', 'affected-parent', now + 2).actionIds).toEqual([])
    expect(runtime.store.getEvidence('home', 'affected-child')?.payload).toBeUndefined()
    expect(runtime.store.getEvidence('home', 'verified')?.payload).toBe('Verified context')
    expect(runtime.validateDelivery(pending.id, pending.id, pending.text, now + 2)).toBeUndefined()
    expect(explainAction(runtime, 'home', pending.id)?.evidence)
      .toEqual([{ id: 'affected-child', relations: ['intent_basis'], status: 'withdrawn' }])
    runtime.markDelivered(sending.id)
    expect(runtime.listActions('home').map(item => item.status)).toEqual(['canceled', 'sent', 'queued'])
  })
  it('learns from an ambient agreement and checks activity, identity, exception and independent source', async () => {
    const runtime = setup()
    installAmbientRule(runtime)
    const child = episode('studying')
    const sibling = episode('sibling', 'sibling')
    const homework = [{ key: 'activity', value: 'homework' }]
    const entertainment = [{ key: 'phone.activity', value: 'entertainment' }]
    const dictionary = [{ key: 'phone.activity', value: 'reference' }]
    expect(observe(runtime, sibling, 'room-camera', homework)[0]?.reason).toBe('actor_mismatch')
    expect(observe(runtime, episode('lookup'), 'room-camera', homework)[0]?.kind).toBe('observe')
    expect(observe(runtime, episode('lookup'), 'learning-app', dictionary)[0]?.kind).toBe('silent')
    expect(observe(runtime, child, 'room-camera', homework)[0]?.kind).toBe('observe')
    expect(observe(runtime, child, 'room-camera', entertainment, 'second-view')[0]?.reason)
      .toBe('independent_sources_missing')
    expect(observe(runtime, child, 'phone-activity', entertainment)[0]?.kind).toBe('deliver')
    expect(observe(runtime, child, 'phone-activity', entertainment)).toEqual([])
    const [queued] = runtime.listActions('home')
    expect(queued?.status).toBe('queued')
    expect(await runtime.dispatchNext(() => 'submitted', now)).toBe(true)
    expect(runtime.validateDelivery(queued!.action.id, queued!.action.id, queued!.action.text, now)).toEqual(queued!.action)
    runtime.markDelivered(queued!.action.id)
    expect(runtime.listActions('home').map(row => row.status)).toEqual(['sent'])
    expect(observe(runtime, child, 'phone-activity', entertainment, 'repeat')[0]?.kind).toBe('deliver')
    expect(runtime.listActions('home')).toHaveLength(1)
  })

  it('offers a visual predicate only to the current camera and rechecks it before delivery', async () => {
    const runtime = setup()
    const purpose = 'household-assistance'
    const context = episode('scoped-camera')
    const camera = { source: 'esp32-sense', sourceKey: 'desk-camera', endpointId: 'desk', bindingRevision: 3 } as const
    const other = { ...camera, sourceKey: 'other-camera', endpointId: 'other-desk' }
    const writing = { key: 'visible.action', value: 'writing', observation: camera }
    const phone = { key: 'phone.activity', value: 'entertainment' }
    let revision = 3
    runtime.setObservationBindingCurrent(binding => binding.scopeId === 'home' && binding.purpose === purpose
      && binding.source === 'esp32-sense' && (binding.endpointId === camera.endpointId
        ? binding.sourceKey === camera.sourceKey && binding.bindingRevision === revision
        : binding.endpointId === other.endpointId && binding.sourceKey === other.sourceKey && binding.bindingRevision === 3))
    runtime.store.putGrant({ scopeId: 'home', id: 'camera-memory', grantedByPersonId: 'child', subjectPersonId: 'child',
      granteeRef: 'kairos', purpose, operation: 'remember', confirmationEvidenceId: 'talk', validFrom: now - 200,
      restrictions: { sourceKeys: [camera.sourceKey, other.sourceKey], kinds: ['vlm'] },
    })
    runtime.putIntent({ rule: { id: 'camera-rule', scope_id: 'home', source: 'ambient_claim', actor: { person_id: 'child' },
      when: [writing, phone],
    }, basisEvidenceId: 'talk', recipientId: 'child', purpose, text: 'Stay focused', channel: 'local-file', revision: 1, state: 'active' })

    expect(runtime.observationPredicateHints(context, purpose, now)).toEqual([phone])
    expect(runtime.observationPredicateHints(context, purpose, now, undefined, other)).toEqual([phone])
    expect(runtime.observationPredicateHints(context, purpose, now, undefined, { ...camera, bindingRevision: 2 })).toEqual([phone])
    expect(runtime.observationPredicateHints(episode('sibling-camera', 'sibling'), purpose, now, undefined, camera)).toEqual([])
    expect(runtime.observationPredicateHints(context, purpose, now, undefined, camera)).toEqual([writing, phone])

    const frame = (id: string, { sourceKey, ...observationBinding }: typeof camera | typeof other) =>
      runtime.recordObservation({ scopeId: 'home', id, sourceKey, externalId: id, kind: 'vlm', receivedAt: now,
        occurredFrom: now - 1, occurredTo: now,
      }, context, [{ key: writing.key, value: writing.value }], now, {
        access: { kind: 'vlm', subjectIds: ['child'] }, purpose, observationBinding,
      })
    expect(observe(runtime, context, 'phone', [phone])[0]?.reason).toBe('evidence_missing')
    expect(frame('other-frame', other)[0]?.reason).toBe('evidence_missing')
    expect(runtime.listActions('home')).toEqual([])
    expect(frame('desk-frame', camera)[0]).toMatchObject({
      kind: 'deliver', reason: 'conditions_supported', evidence_ids: ['desk-frame', 'scoped-camera/phone/'],
    })
    const [queued] = runtime.listActions('home')
    expect(queued?.status).toBe('queued')
    await runtime.dispatchNext(() => 'submitted', now)
    revision++
    expect(runtime.observationPredicateHints(context, purpose, now, undefined, camera)).toEqual([phone])
    expect(runtime.validateDelivery(queued!.action.id, queued!.action.id, queued!.action.text, now + 1)).toBeUndefined()
    expect(runtime.listActions('home')[0]?.status).toBe('canceled')
  })

  it.each(['submitted', 'sending'] as const)(
    'rechecks the newer proof in a %s notice when its source validity expires', async status => {
      const runtime = setup()
      const purpose = 'household-assistance'
      const phone = { sourceKey: 'phone-activity', endpointId: 'assigned-phone', bindingRevision: 3 }
      runtime.setStructuredSourceCurrent(identity => identity.scopeId === 'home'
        && identity.sourceKey === phone.sourceKey && identity.endpointId === phone.endpointId
        && identity.bindingRevision === phone.bindingRevision)
      runtime.store.putGrant({ scopeId: 'home', id: 'phone-memory', grantedByPersonId: 'child', subjectPersonId: 'child',
        granteeRef: 'kairos', purpose, operation: 'remember', confirmationEvidenceId: 'talk', validFrom: now - 200,
        restrictions: { sourceKeys: [phone.sourceKey], kinds: ['connector'] },
      })
      runtime.putIntent({ rule: { id: 'study-current', scope_id: 'home', source: 'ambient_claim', actor: { person_id: 'child' },
        when: [{ key: 'activity', value: 'homework' }, { key: 'condition', value: 'using phone for entertainment',
          connector: { ...phone, key: 'foreground', value: 'entertainment' } }],
        exceptions: [[{ key: 'condition', value: 'looking up references', exclusive: true,
          connector: { ...phone, key: 'foreground', value: 'reference' } }]],
      }, basisEvidenceId: 'talk', recipientId: 'child', purpose, text: '先把作业做完。', channel: 'local-file', revision: 1, state: 'active' })

      const context = episode('study-current')
      const recordPhone = (id: string, at: number, expiresAt: number) => runtime.recordObservation({
        scopeId: 'home', id, sourceKey: phone.sourceKey, externalId: id, kind: 'connector', receivedAt: at,
        occurredFrom: at, occurredTo: at + 1,
      }, { ...context, event_at: at }, [{ key: 'foreground', value: 'entertainment' }], at, {
        access: { kind: 'connector', subjectIds: ['child'] }, purpose,
        structuredState: { endpointId: phone.endpointId, bindingRevision: phone.bindingRevision, validUntil: expiresAt },
      })
      observe(runtime, context, 'room-camera', [{ key: 'activity', value: 'homework' }])
      expect(recordPhone('original-phone', now, now + 900)[0]?.kind).toBe('deliver')
      const { action } = runtime.listActions('home')[0]!
      expect(action.expiresAt).toBe(now + 900)
      await runtime.dispatchNext(() => 'submitted', now)
      if (status === 'sending') expect(runtime.beginDelivery(action.id)).toBe(true)
      expect(recordPhone('new-phone', now + 10, now + 40)[0]?.evidence_ids).toEqual(['new-phone', 'study-current/room-camera/'])
      if (status === 'sending') {
        expect(runtime.allowsSendingPlayback(action, now + 39)).toBe(true)
        expect(runtime.allowsSendingPlayback(action, now + 40)).toBe(false)
        expect(runtime.listActions('home')[0]?.status).toBe('sending')
      } else {
        expect(runtime.validateDelivery(action.id, action.id, action.text, now + 39)).toEqual(action)
        expect(runtime.validateDelivery(action.id, action.id, action.text, now + 40)).toBeUndefined()
        expect(runtime.listActions('home')[0]?.status).toBe('canceled')
      }
    },
  )

  it('records shadow decisions and honors grant withdrawal between submit and channel send', async () => {
    for (const mode of ['shadow', 'active'] as const) {
      const runtime = setup(mode)
      runtime.putIntent({ rule: { id: 'clock', scope_id: 'home', source: 'explicit_request',
        due_at: now + 20, valid_until: now + 1000 }, basisEvidenceId: 'talk', recipientId: 'child',
        purpose: 'household-assistance', text: '交作业', channel: 'local-file', revision: 1, state: 'active' })
      expect(runtime.evaluateDue(now)).toEqual([])
      expect(runtime.evaluateDue(now + 20)[0]?.reason).toBe('clock_due')
      if (mode === 'shadow') {
        expect(runtime.listActions('home')).toEqual([])
        runtime.store.close()
        continue
      }
      await runtime.dispatchNext(() => 'submitted', now + 20)
      const [submitted] = runtime.listActions('home')
      expect(submitted?.status).toBe('submitted')
      runtime.store.revokeGrant('home', 'permission', now + 21)
      const { id, text } = submitted!.action
      expect(runtime.validateDelivery(id, id, text, now + 22)).toBeUndefined()
      expect(runtime.listActions('home')[0]?.status).toBe('canceled')
    }
  })

  it('persists scoped episode closure across restart and keeps other occurrences and clock reminders live', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kairos-episode-end-'))
    const path = join(directory, 'memory.sqlite')
    let runtime = setup('active', path)
    try {
      const sharedId = `clock:${now}`
      runtime.store.putScope({ id: 'other', kind: 'personal', timeZone: 'Asia/Hong_Kong' })
      runtime.store.putPerson({ scopeId: 'other', id: 'child' })
      runtime.store.appendEvidence({ scopeId: 'other', id: 'talk', externalId: 'other-talk', sourceKey: 'inbox', kind: 'message', receivedAt: now })
      runtime.store.putGrant({ scopeId: 'other', id: 'permission', grantedByPersonId: 'child', subjectPersonId: 'child',
        granteeRef: 'kairos', purpose: 'household-assistance', operation: 'deliver', confirmationEvidenceId: 'talk',
        validFrom: now, restrictions: { channels: ['local-file'] },
      })
      installProspectiveIntent(runtime, 'home', 'return-book', sharedId)
      installProspectiveIntent(runtime, 'home', 'later-return', sharedId, now + 500)
      installProspectiveIntent(runtime, 'other', 'return-book', sharedId)
      runtime.putIntent({ rule: { id: 'clock', scope_id: 'home', source: 'explicit_request', due_at: now },
        basisEvidenceId: 'talk', recipientId: 'child', purpose: 'household-assistance', text: '定时提醒',
        channel: 'local-file', revision: 1, state: 'active',
      })
      observeArrival(runtime, 'home', sharedId)
      observeArrival(runtime, 'other', sharedId)
      runtime.evaluateDue(now)
      expect(runtime.listActions('home').map(item => item.status)).toEqual(['queued', 'queued'])

      const closed = runtime.closeEpisode('home', sharedId, now + 10, now + 20)
      expect(closed).toEqual(Array.from({ length: 2 }, () => ({ kind: 'silent', reason: 'episode_outside_validity', evidence_ids: [] })))
      expect(runtime.closeEpisode('home', sharedId, now + 10, now + 21)).toEqual([])
      expect(() => runtime.closeEpisode('home', sharedId, now + 100, now + 99)).toThrow('Invalid episode end')
      runtime.store.close()
      db = new MemoryStore(path)
      runtime = new MemoryRuntime(db, 'active')

      expect(observe(runtime, episode(sharedId), 'late-camera', [{ key: 'destination.state', value: 'arrived' }])).toEqual([])
      expect(runtime.evaluateEpisode(episode(sharedId), now + 100)).toEqual([])
      runtime.evaluateDue(now + 600)
      expect(runtime.listActions('home').map(({ action, status }) => [action.intentId, status]))
        .toEqual([['return-book', 'canceled'], ['clock', 'queued']])
      expect(runtime.listActions('other').map(item => item.status)).toEqual(['queued'])
    } finally {
      runtime.store.close()
      db = undefined
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('cancels pre-terminal notices and preserves in-flight and uncertain terminal receipts', async () => {
    const runtime = setup()
    const session = 'library-visit'
    for (let index = 0; index < 6; index++) installProspectiveIntent(runtime, 'home', `report-${index}`, session)
    observeArrival(runtime, 'home', session)
    const ids = runtime.listActions('home').map(({ action }) => action.id)
    const [submitted, sent, sending, uncertain, dispatching] = ids as [string, string, string, string, string]
    for (let index = 0; index < 4; index++) await runtime.dispatchNext(() => 'submitted', now)
    runtime.markDelivered(sent)
    expect(runtime.beginDelivery(sending)).toBe(true)
    expect(runtime.beginDelivery(uncertain)).toBe(true)
    runtime.markUnknown(uncertain)

    let settle!: (status: 'submitted') => void
    const handoff = new Promise<'submitted'>(resolve => { settle = resolve })
    const pending = runtime.dispatchNext(() => handoff, now)
    expect(runtime.listActions('home').map(item => item.status)).toEqual(['submitted', 'sent', 'sending', 'unknown', 'dispatching', 'queued'])
    expect(runtime.closeEpisode('home', session, now + 3, now + 5)).toHaveLength(6)
    settle('submitted')
    await pending
    expect(runtime.beginDelivery(dispatching)).toBe(false)
    expect(runtime.validateDelivery(submitted, submitted, '记得归还借阅材料。', now + 6)).toBeUndefined()
    expect(runtime.listActions('home').map(item => item.status)).toEqual(['canceled', 'sent', 'sending', 'unknown', 'canceled', 'canceled'])

    runtime.markDelivered(sending)
    expect(runtime.listActions('home').map(item => item.status)).toEqual(['canceled', 'sent', 'sent', 'unknown', 'canceled', 'canceled'])
  })

  it('atomically revises exceptions while retiring only actions that have not entered terminal delivery', async () => {
    const runtime = setup()
    installAmbientRule(runtime)
    const current = runtime.getIntent('home', 'study')!
    const { store } = runtime
    const firstBasis = store.getEvidence('home', 'talk')!
    store.appendEvidence({ ...firstBasis, id: 'follow-up', externalId: 'follow-up', parentIds: ['talk'], receivedAt: now })
    const revisedExceptions = [[{ key: 'phone.activity', value: 'reference', exclusive: true }],
      [{ key: 'break.allowed', value: true }]]
    const occurrences = ['submitted', 'sent', 'sending', 'uncertain', 'unknown', 'dispatching', 'queued']
    for (const occurrence of occurrences) {
      const context = episode(occurrence)
      observe(runtime, context, 'camera', [{ key: 'activity', value: 'homework' }])
      observe(runtime, context, 'phone', [{ key: 'phone.activity', value: 'entertainment' }])
      observe(runtime, context, 'agreement-panel', [{ key: 'break.allowed', value: true, truth: false }])
    }
    const ids = runtime.listActions('home').map(({ action }) => action.id)
    const [submitted, sent, sending, uncertain, unknown, dispatching, queued] = ids as
      [string, string, string, string, string, string, string]
    for (let index = 0; index < 4; index++) await runtime.dispatchNext(() => 'submitted', now)
    await runtime.dispatchNext(() => 'unknown', now)
    runtime.markDelivered(sent)
    expect(runtime.beginDelivery(sending)).toBe(true)
    expect(runtime.beginDelivery(uncertain)).toBe(true)
    runtime.markUnknown(uncertain)
    const handoff = Promise.withResolvers<'submitted'>()
    const pending = runtime.dispatchNext(() => handoff.promise, now)

    const revised = runtime.reviseStandingExceptions('home', 'study', 1, 'follow-up', revisedExceptions)
    expect(revised?.intent).toEqual({ ...current, revision: 2, basisEvidenceId: 'follow-up',
      rule: { ...current.rule, exceptions: revisedExceptions } })
    expect(revised?.withdrawnActionIds).toHaveLength(4)
    expect(revised?.withdrawnActionIds).toEqual(expect.arrayContaining([submitted, unknown, dispatching, queued]))
    handoff.resolve('submitted')
    await pending
    expect(runtime.listActions('home').map(({ status }) => status))
      .toEqual(['canceled', 'sent', 'sending', 'unknown', 'canceled', 'canceled', 'canceled'])
    expect(runtime.validateDelivery(submitted, submitted, current.text, now + 1)).toBeUndefined()
    runtime.markDelivered(sending)

    for (const occurrence of occurrences) runtime.evaluateEpisode(episode(occurrence), now + 1)
    const actions = runtime.listActions('home')
    expect(actions.map(({ status }) => status)).toEqual(['canceled', 'sent', 'sent', 'unknown', 'canceled', 'canceled', 'queued'])
    expect(actions.at(-1)?.action).toMatchObject({ id: queued, revision: 2, basisEvidenceId: 'follow-up' })
    expect(actions.find(({ action }) => action.id === sent)?.action.revision).toBe(1)
    const future = episode('future-study')
    observe(runtime, future, 'camera', [{ key: 'activity', value: 'homework' }])
    observe(runtime, future, 'phone', [{ key: 'phone.activity', value: 'entertainment' }])
    expect(observe(runtime, future, 'agreement-panel', [{ key: 'break.allowed', value: true }]))
      .toMatchObject([{ kind: 'silent', reason: 'exception_applies' }])
    expect(runtime.listActions('home')).toHaveLength(7)
  })

  it('preserves a paused and muted agreement and rejects stale, missing and withdrawn revisions', () => {
    const runtime = setup()
    installAmbientRule(runtime)
    const { store } = runtime
    const firstBasis = store.getEvidence('home', 'talk')!
    for (const id of ['follow-up', 'withdrawn']) store.appendEvidence({ ...firstBasis, id, externalId: id })
    store.withdrawEvidence('home', 'withdrawn', now)
    runtime.setIntentState('home', 'study', 1, 'paused')
    runtime.setRecipientNoticeMuted('home', 'study', 'child', 'household-assistance', true, now)
    const exceptions = [[{ key: 'phone.activity', value: 'reference' }]]
    expect(runtime.reviseStandingExceptions('home', 'study', 1, 'follow-up', exceptions)).toBeUndefined()
    expect(runtime.reviseStandingExceptions('home', 'study', 2, 'missing', exceptions)).toBeUndefined()
    expect(runtime.reviseStandingExceptions('home', 'study', 2, 'withdrawn', exceptions)).toBeUndefined()
    const revised = runtime.reviseStandingExceptions('home', 'study', 2, 'follow-up', exceptions)
    expect(revised).toMatchObject({ intent: { revision: 3, state: 'paused', recipientId: 'child', basisEvidenceId: 'follow-up' },
      withdrawnActionIds: [] })
    expect(runtime.listRecipientNotices('home', 'child', 'household-assistance')).toEqual([{ intent: revised?.intent, muted: true }])
    runtime.setIntentState('home', 'study', 3, 'canceled')
    expect(runtime.reviseStandingExceptions('home', 'study', 4, 'talk', exceptions)).toBeUndefined()
    expect(runtime.getIntent('home', 'study')).toMatchObject({ revision: 4, state: 'canceled', basisEvidenceId: 'follow-up' })
  })

  it('repairs only a standing personal rule and retires its pre-terminal actions', async () => {
    const runtime = setup()
    const required = { key: 'doorway', value: 'ready' }
    const added = { key: 'supplies', value: 'packed' }
    runtime.putIntent({ rule: {
      id: 'pack', scope_id: 'home', source: 'explicit_request', actor: { person_id: 'child' },
      when: [required], valid_until: now + 10_000,
    }, basisEvidenceId: 'talk', recipientId: 'child', purpose: 'household-assistance',
    text: 'Carry the kit.', channel: 'local-file', revision: 1, state: 'active' })
    const prior = runtime.getIntent('home', 'pack')!
    const occurrences = ['submitted', 'sent', 'sending', 'uncertain', 'unknown', 'dispatching', 'queued']
    for (const occurrence of occurrences) {
      observe(runtime, episode(occurrence), 'doorway', [required])
      observe(runtime, episode(occurrence), 'motion', [required])
    }
    const [submitted, sent, sending, uncertain, unknown, dispatching, queued] =
      runtime.listActions('home').map(({ action }) => action.id) as [string, string, string, string, string, string, string]
    for (let index = 0; index < 4; index++) await runtime.dispatchNext(() => 'submitted', now)
    await runtime.dispatchNext(() => 'unknown', now)
    runtime.markDelivered(sent)
    expect(runtime.beginDelivery(sending)).toBe(true)
    expect(runtime.beginDelivery(uncertain)).toBe(true)
    runtime.markUnknown(uncertain)
    const handoff = Promise.withResolvers<'submitted'>()
    const pending = runtime.dispatchNext(() => handoff.promise, now)

    expect(runtime.reconcilePersonalPrerequisites('home', 'pack', 2, [required, added])).toEqual([])
    expect(runtime.reconcilePersonalPrerequisites('home', 'pack', 1, [])).toEqual([])
    const retired = runtime.reconcilePersonalPrerequisites('home', 'pack', 1, [required, added])
    expect(retired.sort()).toEqual([submitted, unknown, dispatching, queued].sort())
    expect(runtime.getIntent('home', 'pack')).toEqual({
      ...prior, revision: 2, prerequisiteReview: 'repaired', rule: { ...prior.rule, when: [required, added] },
    })
    expect(runtime.reconcilePersonalPrerequisites('home', 'pack', 2)).toEqual([])
    handoff.resolve('submitted')
    await pending
    expect(runtime.listActions('home').map(({ status }) => status))
      .toEqual(['canceled', 'sent', 'sending', 'unknown', 'canceled', 'canceled', 'canceled'])
    expect(runtime.validateDelivery(submitted, submitted, prior.text, now + 1)).toBeUndefined()

    const fresh = episode('after-repair')
    observe(runtime, fresh, 'doorway', [required])
    expect(observe(runtime, fresh, 'motion', [required])).toMatchObject([{ reason: 'evidence_missing' }])
    expect(observe(runtime, fresh, 'supply-check', [added])).toMatchObject([{ reason: 'conditions_supported' }])
    expect(runtime.listActions('home').at(-1)).toMatchObject({ action: { revision: 2 }, status: 'queued' })
  })

  it('persists required review across restart and keeps repaired pauses and recipient mute', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kairos-prerequisites-'))
    const path = join(directory, 'memory.sqlite')
    let runtime = setup('active', path)
    try {
      const rule = { scope_id: 'home', source: 'explicit_request' as const, actor: { person_id: 'child' },
        when: [{ key: 'doorway', value: 'ready' }] }
      const common = { basisEvidenceId: 'talk', recipientId: 'child', purpose: 'household-assistance',
        text: 'Carry the kit.', channel: 'local-file', revision: 1 }
      runtime.putIntent({ ...common, rule: { ...rule, id: 'repair' }, state: 'paused' })
      runtime.putIntent({ ...common, rule: { ...rule, id: 'review' }, state: 'active' })
      runtime.putIntent({ ...common, rule: { id: 'clock', scope_id: 'home', source: 'explicit_request', due_at: now }, state: 'active' })
      runtime.setRecipientNoticeMuted('home', 'repair', 'child', 'household-assistance', true, now)
      const beforeReview = runtime.getIntent('home', 'review')!
      observe(runtime, episode('before-review'), 'doorway', rule.when)
      observe(runtime, episode('before-review'), 'motion', rule.when)
      const pending = runtime.listActions('home')[0]!
      expect(runtime.reconcilePersonalPrerequisites('home', 'repair', 1, rule.when)).toEqual([])
      expect(runtime.reconcilePersonalPrerequisites('home', 'review', 1)).toEqual([pending.action.id])
      expect(runtime.reconcilePersonalPrerequisites('home', 'clock', 1)).toEqual([])
      expect(runtime.getIntent('home', 'clock')).toMatchObject({ revision: 1, state: 'active' })

      runtime.store.close()
      db = new MemoryStore(path)
      runtime = new MemoryRuntime(db, 'active')
      expect(runtime.getIntent('home', 'review')).toEqual({
        ...beforeReview, state: 'paused', revision: 2, prerequisiteReview: 'required',
      })
      expect(runtime.listActions('home')[0]?.status).toBe('canceled')
      expect(runtime.reconcilePersonalPrerequisites('home', 'review', 2, rule.when)).toEqual([])
      expect(() => runtime.setIntentState('home', 'review', 2, 'active')).toThrow(/prerequisites require review/)
      expect(() => runtime.putIntent({ ...beforeReview, revision: 3 })).toThrow(/prerequisites require review/)
      expect(runtime.setIntentState('home', 'review', 2, 'canceled')).toMatchObject({ revision: 3, state: 'canceled' })
      expect(runtime.listRecipientNotices('home', 'child', 'household-assistance')).toEqual(expect.arrayContaining([
        { muted: true, intent: expect.objectContaining({ revision: 2, state: 'paused', prerequisiteReview: 'repaired' }) },
      ]))
      expect(runtime.setIntentState('home', 'repair', 2, 'active')).toMatchObject({ revision: 3, state: 'active' })
    } finally {
      runtime.store.close()
      db = undefined
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
