import { createHash } from 'node:crypto'
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeIngress } from '../src/memory-v2/native.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { SourceAccess, sourceCredentialIssueSchema } from '../src/memory-v2/source-access.ts'
import type { ExternalIngressSource, SourceBindingSnapshot, SourceCredentialRoute } from '../src/memory-v2/source-access.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'

const connector = { source: 'connector', endpointId: 'phone-feed' } as const
const room = {
  source: 'room-dialogue', endpointId: 'room-feed', speakerKey: 'speaker-a', addresseeKey: 'speaker-b',
} as const

let store: MemoryStore | undefined
afterEach(() => {
  store?.close()
  store = undefined
})

function bindings() {
  const sources = new Map<string, SourceBindingSnapshot>()
  const set = (route: Pick<SourceCredentialRoute, 'source' | 'endpointId'>, snapshot: SourceBindingSnapshot) => {
    sources.set(JSON.stringify([route.source, route.endpointId]), snapshot)
  }
  const resolve = (source: ExternalIngressSource, endpointId: string) => sources.get(JSON.stringify([source, endpointId]))
  set(connector, { revision: 1 })
  set(room, { revision: 1, peopleBySender: { 'speaker-a': 'adult', 'speaker-b': 'child', 'alias-a': 'adult' } })
  return { set, resolve }
}

describe('external source access', () => {
  it('preserves only an explicitly enrolled activity permission when a source key rotates', () => {
    const db = store = new MemoryStore(':memory:')
    const timeZone = 'Asia/Hong_Kong'
    db.putScope({ id: 'personal', kind: 'personal', timeZone })
    db.putPerson({ id: 'self', scopeId: 'personal' })
    const native = new NativeIngress(new MemoryRuntime(db, 'active'), async () => ({ facts: [], intents: [] }))
    const binding = { scopeId: 'personal', timeZone, purpose: 'departure', source: 'connector' as const }
    native.bind({ ...binding, ...connector, sourceKey: 'entryway' })
    native.bind({ ...binding, endpointId: 'weather-feed', sourceKey: 'weather' })
    const access = new SourceAccess(db, (source, endpointId) => native.credentialBinding(source, endpointId),
      input => native.resolveConnectorActivityPlan(input))
    const ordinary = access.issue(connector)
    const approved = access.issue({ ...connector, activity: {
      actorId: 'self', endpoints: [{ source: 'connector', endpointId: 'weather-feed' }], maxDurationMs: 30_000,
    } })
    expect(access.authorizeActivity(ordinary.token)).toBeUndefined()
    const plan = access.authorizeActivity(approved.token)
    expect(plan).toMatchObject({ scopeId: 'personal', actorId: 'self', maxDurationMs: 30_000 })
    const replacement = access.rotate(approved.id)!
    expect(access.authorizeActivity(approved.token)).toBeUndefined()
    expect(access.withActivityCredential(replacement.token, current => current)).toEqual(plan)
    expect(access.revoke(replacement.id)).toBe(true)
    expect(access.authorizeActivity(replacement.token)).toBeUndefined()
    expect(access.authorize(ordinary.token, 'connector')).toEqual(connector)
  })

  it('keeps observed activity scoped to an approved typed value through rotation and revocation', () => {
    const db = store = new MemoryStore(':memory:')
    const timeZone = 'Asia/Hong_Kong'
    const scopeId = 'household'
    db.putScope({ id: scopeId, kind: 'household', timeZone })
    db.putPerson({ scopeId, id: 'participant' })
    const native = new NativeIngress(new MemoryRuntime(db, 'active'), async () => ({ facts: [], intents: [] }))
    const shared = { scopeId, timeZone, purpose: 'focus', devicePersonId: 'participant' }
    native.bind({ ...shared, ...connector, sourceKey: 'focus-session' })
    native.bind({ ...shared, source: 'esp32-sense', endpointId: 'desk-sensor', sourceKey: 'desk-vision' })
    const access = new SourceAccess(db, (source, endpointId) => native.credentialBinding(source, endpointId),
      input => native.resolveConnectorActivityPlan(input))
    const observed = { key: 'session.active', value: true }
    const activity = { actorId: shared.devicePersonId, endpoints: [{ source: 'esp32-sense' as const, endpointId: 'desk-sensor' }],
      maxDurationMs: 30_000, observed }
    expect(() => access.issue({ ...connector, activity })).toThrow(/exact typed connector value/)
    expect(() => access.issue({ ...connector, activity, evidence: [{ key: observed.key, values: [false] }] }))
      .toThrow(/exact typed connector value/)
    const allowed = access.issue({ ...connector, activity, evidence: [{ key: observed.key, values: [true] }] })
    const routed = access.authorizeObservedActivity(allowed.token)
    expect(routed).toMatchObject({ plan: { scopeId, actorId: shared.devicePersonId, endpointId: connector.endpointId },
      predicate: observed })
    expect(access.authorizeActivity(allowed.token)).toBeUndefined()

    const replacement = access.rotate(allowed.id)!
    expect(access.authorizeObservedActivity(allowed.token)).toBeUndefined()
    expect(access.authorizeObservedActivity(replacement.token)).toEqual({ ...routed, credentialId: replacement.id })
    expect(access.authorizeActivity(replacement.token)).toBeUndefined()
    expect(access.revoke(replacement.id)).toBe(true)
    expect(access.authorizeObservedActivity(replacement.token)).toBeUndefined()
  })

  it('enrolls capture for a named camera in an observed activity and rejects stale or revoked plans', () => {
    const db = store = new MemoryStore(':memory:')
    const timeZone = 'Asia/Hong_Kong'
    const scopeId = 'household'
    db.putScope({ id: scopeId, kind: 'household', timeZone })
    db.putPerson({ scopeId, id: 'participant' })
    const native = new NativeIngress(new MemoryRuntime(db, 'active'), async () => ({ facts: [], intents: [] }))
    const shared = { scopeId, timeZone, purpose: 'focus', devicePersonId: 'participant' }
    const camera = { ...shared, source: 'esp32-sense' as const, endpointId: 'desk-sensor', sourceKey: 'desk-vision' }
    const other = { ...shared, source: 'connector' as const, endpointId: 'task-feed', sourceKey: 'task-status' }
    native.bind({ ...shared, ...connector, sourceKey: 'focus-session' })
    native.bind(camera)
    native.bind(other)
    const access = new SourceAccess(db, (source, endpointId) => native.credentialBinding(source, endpointId),
      input => native.resolveConnectorActivityPlan(input))
    const capture = { endpointId: camera.endpointId, grantId: 'vision-grant', intervalMs: 1_000, maxWindowMs: 10_000, frameCount: 3 }
    const observed = { key: 'session.active', value: true }
    const evidence = [{ key: observed.key, values: [observed.value] }]
    const endpoints = [{ source: camera.source, endpointId: camera.endpointId },
      { source: other.source, endpointId: other.endpointId }]
    const setup = { actorId: shared.devicePersonId, endpoints, maxDurationMs: 30_000 }
    const activity = { ...setup, observed, capture }
    expect(() => access.issue({ ...connector, activity: { ...setup, capture } })).toThrow(/requires an observed condition/)
    expect(() => access.issue({ ...connector, evidence, activity: {
      ...activity, capture: { ...capture, endpointId: other.endpointId },
    } })).toThrow(/ESP32 endpoint/)
    expect(() => access.issue({ ...connector, evidence, activity: { ...activity, endpoints: [] } })).toThrow(/ESP32 endpoint/)
    expect(sourceCredentialIssueSchema.safeParse({ ...connector, evidence, activity: {
      ...activity, capture: { ...capture, intervalMs: 999 },
    } }).success).toBe(false)
    expect(sourceCredentialIssueSchema.safeParse({ ...connector, evidence, activity: {
      ...activity, capture: { ...capture, maxWindowMs: 0 },
    } }).success).toBe(false)
    for (const frameCount of [0, 2.5, 4]) expect(sourceCredentialIssueSchema.safeParse({ ...connector, evidence, activity: {
      ...activity, capture: { ...capture, frameCount },
    } }).success).toBe(false)

    const issued = access.issue({ ...connector, activity, evidence })
    const second = access.issue({ ...connector, activity, evidence })
    const withoutCapture = access.issue({ ...connector, activity: { ...setup, observed }, evidence })
    const current = access.observedCapturePermission(issued.id)
    expect(current).toEqual({ id: issued.id, activity: access.authorizeObservedActivity(issued.token), capture })
    expect(current?.activity.credentialId).toBe(issued.id)
    expect(access.observedCapturePermission('invalid')).toBeUndefined()
    expect(access.observedCapturePermission(withoutCapture.id)).toBeUndefined()
    expect(access.listObservedCapturePermissions().map(item => item.id)).toEqual(
      expect.arrayContaining([issued.id, second.id]),
    )
    expect(access.listObservedCapturePermissions()).toHaveLength(2)

    const rotated = access.rotate(issued.id)!
    expect(access.observedCapturePermission(issued.id)).toBeUndefined()
    expect(access.observedCapturePermission(rotated.id)).toEqual({
      id: rotated.id, activity: access.authorizeObservedActivity(rotated.token), capture,
    })
    expect(access.observedCapturePermission(rotated.id)?.activity.credentialId).toBe(rotated.id)
    expect(access.revoke(second.id)).toBe(true)
    expect(access.listObservedCapturePermissions().map(item => item.id)).toEqual([rotated.id])
    native.bind({ ...other, sourceKey: 'task-status-updated' })
    expect(access.observedCapturePermission(rotated.id)).toBeUndefined()
    expect(access.rotate(rotated.id)).toBeUndefined()
    const fresh = access.issue({ ...connector, activity, evidence })
    expect(access.observedCapturePermission(fresh.id)?.capture).toEqual(capture)
    native.bind({ ...camera, sourceKey: 'desk-vision-updated' })
    expect(access.listObservedCapturePermissions()).toEqual([])
  })

  it('requires enrolled endpoints and a fixed room pair and rejects neighboring privileges', () => {
    const db = store = new MemoryStore(':memory:')
    const access = new SourceAccess(db, bindings().resolve)
    expect(() => access.issue({ ...connector, endpointId: 'unknown' })).toThrow(/enrolled native endpoint/)
    expect(() => access.issue({ ...room, addresseeKey: 'unknown' })).toThrow(/distinct enrolled principals/)
    expect(() => access.issue({ ...room, addresseeKey: 'alias-a' })).toThrow(/distinct enrolled principals/)
    expect(sourceCredentialIssueSchema.safeParse({ ...connector, speakerKey: 'speaker-a' }).success).toBe(false)
    expect(sourceCredentialIssueSchema.safeParse({ ...room, scopeId: 'forged' }).success).toBe(false)

    const sensor = access.issue(connector)
    const speech = access.issue(room)
    expect(sensor.token).toMatch(/^kairos-src-[A-Za-z0-9_-]{43}$/u)
    expect(speech.token).not.toBe(sensor.token)
    expect(access.authorize(speech.token, 'connector')).toBeUndefined()
    expect(access.authorize(sensor.token, 'room-dialogue')).toBeUndefined()
    expect(access.authorize('unrelated-control-secret', 'connector')).toBeUndefined()
    expect(access.authorize(sensor.token, 'connector')).toEqual(connector)
    expect(access.authorize(speech.token, 'room-dialogue')).toEqual(room)

    const admit = vi.fn(() => false)
    expect(access.withCredential(speech.token, 'connector', admit)).toBeUndefined()
    expect(admit).not.toHaveBeenCalled()
    expect(access.withCredential(speech.token, 'room-dialogue', admit)).toBe(false)
    expect(admit).toHaveBeenCalledExactlyOnceWith(room)
  })

  it('stores and rotates a single-speaker addressed audio credential without a public addressee', () => {
    const db = store = new MemoryStore(':memory:')
    const { resolve, set } = bindings()
    const { addresseeKey: _addressee, ...speakerOnly } = room
    set(room, { revision: 1, peopleBySender: { 'speaker-a': 'adult' } })
    const route = { ...speakerOnly, audio: { addressees: [], addressedRequests: true, recall: true,
      addressAliases: ['星河助手'] } } as const
    const input = sourceCredentialIssueSchema.parse(route)
    const access = new SourceAccess(db, resolve)
    const issued = access.issue(input, 100)
    const stored = db.db.prepare('SELECT speaker_key, addressee_key FROM v2_source_credential WHERE id=?').get(issued.id)
    expect(stored).toEqual({ speaker_key: room.speakerKey, addressee_key: room.speakerKey })
    const authorized = access.authorize(issued.token, 'room-dialogue')
    expect(authorized).toEqual(route)
    expect(authorized).not.toHaveProperty('addresseeKey')
    expect(access.roomRecallCredential(issued.token)).toBe(issued.id)

    const rotated = access.rotate(issued.id, 200)!
    expect(access.authorize(issued.token, 'room-dialogue')).toBeUndefined()
    expect(access.roomRecallCredential(issued.token)).toBeUndefined()
    expect(access.authorize(rotated.token, 'room-dialogue')).toEqual(route)
    expect(access.roomRecallCredential(rotated.token)).toBe(rotated.id)
    set(room, { revision: 2, peopleBySender: { 'speaker-a': 'adult' } })
    expect(access.authorize(rotated.token, 'room-dialogue')).toBeUndefined()
  })

  it('keeps ambient access and mixed audio credentials restricted to distinct enrolled addressees', () => {
    const db = store = new MemoryStore(':memory:')
    const access = new SourceAccess(db, bindings().resolve)
    const { addresseeKey: _addressee, ...speakerOnly } = room
    const child = { key: room.addresseeKey, aliases: ['小雨'] }
    const mixed = { ...room, audio: { addressedRequests: true as const, addressees: [child] } }
    const legacyAudio = { ...room, audio: { addressees: [child] } }
    expect(sourceCredentialIssueSchema.safeParse({ ...mixed,
      audio: { ...mixed.audio, addressAliases: ['小雨'] } }).success).toBe(false)
    expect(sourceCredentialIssueSchema.safeParse({ ...mixed,
      audio: { ...mixed.audio, addressees: [{ ...child, aliases: ['＠Star Helper'] }], addressAliases: ['Star'] },
    }).success).toBe(false)
    expect(sourceCredentialIssueSchema.safeParse({ ...mixed,
      audio: { ...mixed.audio, addressAliases: ['Helper', 'ＨＥＬＰＥＲ'] } }).success).toBe(false)
    expect(sourceCredentialIssueSchema.safeParse({ ...legacyAudio,
      audio: { ...legacyAudio.audio, addressAliases: ['星河助手'] } }).success).toBe(false)
    for (const route of [mixed, legacyAudio]) {
      expect(access.authorize(access.issue(route).token, 'room-dialogue')).toEqual(route)
    }
    for (const invalid of [
      speakerOnly,
      { ...speakerOnly, audio: { addressees: [], recall: true } },
      { ...speakerOnly, audio: { addressees: [], addressedRequests: false } },
      { ...speakerOnly, audio: mixed.audio },
      { ...room, audio: { addressees: [], addressedRequests: true } },
    ]) {
      expect(sourceCredentialIssueSchema.safeParse(invalid).success).toBe(false)
    }
    expect(() => access.issue({ ...mixed, audio: { ...mixed.audio,
      addressees: [child, { key: 'alias-a', aliases: ['同一说话人'] }],
    } })).toThrow(/distinct enrolled principals/)
    expect(() => access.issue({ ...mixed, audio: { ...mixed.audio,
      addressees: [{ key: 'unknown', aliases: ['陌生人'] }],
    } })).toThrow(/distinct enrolled principals/)
  })

  it('persists only token hashes and makes rotation and revocation durable', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kairos-source-access-'))
    const filename = join(directory, 'memory.sqlite')
    try {
      const { resolve } = bindings()
      store = new MemoryStore(filename)
      let access = new SourceAccess(store, resolve)
      const first = access.issue(connector, 100)
      const row = store.db.prepare('SELECT * FROM v2_source_credential WHERE id = ?').get(first.id)!
      const expected = createHash('sha256').update(first.token).digest('hex')
      expect(Buffer.from(row.token_digest as Uint8Array).toString('hex')).toBe(expected)
      expect(JSON.stringify(row)).not.toContain(first.token)

      store.close()
      store = new MemoryStore(filename)
      access = new SourceAccess(store, resolve)
      expect(access.authorize(first.token, 'connector')).toEqual(connector)
      const second = access.rotate(first.id, 110)!
      expect(second.id).not.toBe(first.id)
      expect(second.token).not.toBe(first.token)
      expect(access.authorize(first.token, 'connector')).toBeUndefined()
      expect(access.rotate(first.id, 111)).toBeUndefined()
      expect(access.authorize(second.token, 'connector')).toEqual(connector)
      expect(access.revoke(second.id, 120)).toBe(true)
      expect(access.revoke(second.id, 121)).toBe(false)

      store.close()
      store = new MemoryStore(filename)
      access = new SourceAccess(store, resolve)
      expect(access.authorize(second.token, 'connector')).toBeUndefined()
      expect(access.rotate(second.id, 130)).toBeUndefined()
    } finally {
      store?.close()
      store = undefined
      for (const name of ['memory.sqlite', 'memory.sqlite-wal', 'memory.sqlite-shm', 'memory.sqlite-journal']) {
        rmSync(join(directory, name), { force: true })
      }
      rmdirSync(directory)
    }
  })

  it('invalidates outstanding credentials on endpoint rebinding and admits newly issued credentials', () => {
    const db = store = new MemoryStore(':memory:')
    const timeZone = 'Asia/Hong_Kong'
    db.putScope({ id: 'home', kind: 'household', timeZone })
    for (const id of ['adult', 'different-adult', 'child']) db.putPerson({ id, scopeId: 'home' })
    const native = new NativeIngress(new MemoryRuntime(db, 'active'), async () => ({ facts: [], intents: [] }))
    const shared = { scopeId: 'home', timeZone, purpose: 'household' }
    const roomBinding = { ...shared, source: room.source, endpointId: room.endpointId, sourceKey: 'room-audio',
      peopleBySender: { 'speaker-a': 'adult', 'speaker-b': 'child' } }
    native.bind(roomBinding)
    native.bind({ ...shared, ...connector, sourceKey: 'phone-app' })
    const access = new SourceAccess(db, (source, endpointId) => native.credentialBinding(source, endpointId))
    const first = access.issue(room)
    const siblingSource = access.issue(connector)
    native.bind({ ...roomBinding, peopleBySender: { 'speaker-a': 'different-adult', 'speaker-b': 'child' } })
    const admit = vi.fn()
    expect(access.authorize(first.token, 'room-dialogue')).toBeUndefined()
    expect(access.withCredential(first.token, 'room-dialogue', admit)).toBeUndefined()
    expect(access.rotate(first.id)).toBeUndefined()
    expect(admit).not.toHaveBeenCalled()
    expect(access.authorize(siblingSource.token, 'connector')).toEqual(connector)
    const replacement = access.issue(room)
    expect(access.authorize(replacement.token, 'room-dialogue')).toEqual(room)
  })
})
