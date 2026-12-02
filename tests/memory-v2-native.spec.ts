import { afterEach, expect, it, vi } from 'vitest'
import type { SemanticExtractor } from '../src/memory-v2/extractor.ts'
import { NativeIngress } from '../src/memory-v2/native.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'

let store: MemoryStore | undefined
afterEach(() => { store?.close() })

function setup(extractor: SemanticExtractor) {
  const db = store = new MemoryStore(':memory:')
  const runtime = new MemoryRuntime(db, 'active')
  const ingress = new NativeIngress(runtime, extractor)
  const now = Date.now()
  db.putScope({ id: 'home', kind: 'household', timeZone: 'Asia/Hong_Kong' })
  db.putPerson({ scopeId: 'home', id: 'actor' })
  db.appendEvidence({ id: 'permission', externalId: 'permission', sourceKey: 'setup',
    scopeId: 'home', kind: 'confirmation', receivedAt: now })
  const grant = { scopeId: 'home', id: 'remember', grantedByPersonId: 'actor',
    subjectPersonId: 'actor', granteeRef: 'kairos', purpose: 'assist', operation: 'remember' as const,
    confirmationEvidenceId: 'permission', validFrom: now - 1, restrictions: { sourceKeys: ['gateway'], kinds: ['vlm'] } }
  const binding = { scopeId: 'home', timeZone: 'Asia/Hong_Kong', source: 'esp32-sense' as const,
    endpointId: 'dev-1', sourceKey: 'gateway', purpose: 'assist' }
  ingress.bind(binding)
  ingress.setActivity({ source: 'esp32-sense', endpointId: 'dev-1', episodeId: 'episode',
    actorId: 'actor', startsAt: now - 1000, endsAt: now + 1000 })
  const signal = { source: 'esp32-sense' as const, endpointId: 'dev-1', externalId: 'native-1',
    kind: 'vlm' as const, mode: 'ambient' as const, text: 'identified observation excerpt',
    capturedFrom: new Date(now).toISOString(), capturedTo: new Date(now + 35).toISOString() }
  return { db, runtime, ingress, binding, grant, signal, now }
}

it('projects a bound device only after its member grants access and preserves capture time', async () => {
  const extractor = vi.fn<SemanticExtractor>(async () => ({ intents: [], facts: [] }))
  const { db, ingress, grant, signal, now } = setup(extractor)
  expect(ingress.enqueue({ ...signal, endpointId: 'other' }, now)).toBe(false)
  expect(ingress.enqueue(signal, now)).toBe(false)
  db.putGrant(grant)
  expect(ingress.enqueue({ ...signal, capturedFrom: undefined }, now)).toBe(false)
  expect(ingress.enqueue(signal, now)).toBe(true)
  expect(ingress.enqueue(signal, now)).toBe(false)
  ingress.tick(now)
  await ingress.idle()
  expect(extractor).toHaveBeenCalledTimes(1)
  expect(extractor.mock.calls[0]?.[0].evidence[0]?.occurredAt).toBe(now)
  expect(db.db.prepare('SELECT COUNT(*) AS n FROM v2_native_job').get()?.n).toBe(0)
})

it('drops a queued projection on revoke and rejects a concurrent response after a binding changes', async () => {
  let complete: (() => void) | undefined
  const extractor = vi.fn<SemanticExtractor>((input) => new Promise(resolve => {
    complete = () => resolve({ intents: [], facts: [{
      key: 'activity', value: 'reading', truth: true, origin: 'observed',
      personId: 'actor', evidenceIds: [input.evidence[0]!.id],
    }] })
  }))
  const { db, ingress, grant, binding, signal, now } = setup(extractor)
  db.putGrant(grant)
  expect(ingress.enqueue(signal, now)).toBe(true)
  db.revokeGrant('home', grant.id, now)
  ingress.tick(now)
  await ingress.idle()
  expect(extractor).not.toHaveBeenCalled()
  db.putGrant({ ...grant, id: 'remember-new' })
  expect(ingress.enqueue({ ...signal, externalId: 'new' }, now)).toBe(true)
  ingress.tick(now)
  expect(extractor).toHaveBeenCalledTimes(1)
  ingress.bind({ ...binding, devicePersonId: 'actor' })
  complete?.()
  await ingress.idle()
  expect(db.listClaims('home')).toEqual([])
})
