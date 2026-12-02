import { afterEach, describe, expect, it } from 'vitest'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import type { SemanticEpisode, SemanticFact } from '../src/memory-v2/semantics.ts'
import { correctMemoryEvidence, withdrawMemoryEvidence } from '../src/memory-v2/correction.ts'
import { explainAction } from '../src/memory-v2/explain.ts'

const now = 1_800_000_000_000
let db: MemoryStore | undefined
afterEach(() => db?.close())

function setup(mode: 'active' | 'shadow' = 'active') {
  db = new MemoryStore(':memory:')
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

describe('memory v2 persistent runtime', () => {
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
})
