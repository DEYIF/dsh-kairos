import { afterEach, describe, expect, it } from 'vitest'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import type { SemanticEpisode, SemanticFact } from '../src/memory-v2/semantics.ts'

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
