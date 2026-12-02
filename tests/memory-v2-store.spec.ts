import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore } from '../src/memory-v2/store.ts'
import type { Claim, Evidence, Grant } from '../src/memory-v2/types.ts'

const stores = new Set<MemoryStore>()
const directories = new Set<string>()

function open(path = ':memory:') {
  const store = new MemoryStore(path)
  stores.add(store)
  return store
}

function close(store: MemoryStore) {
  store.close()
  stores.delete(store)
}

afterEach(() => {
  for (const store of stores) close(store)
  for (const directory of directories) rmSync(directory, { recursive: true, force: true })
  directories.clear()
})

function createScope(store: MemoryStore, id = 'home') {
  store.putScope({ id, kind: 'household', timeZone: 'Asia/Hong_Kong' })
}

const audio: Evidence = {
  scopeId: 'home',
  id: 'audio-1',
  sourceKey: 'study-device',
  externalId: 'clip-1',
  kind: 'audio',
  receivedAt: 30,
  occurredFrom: 10,
  occurredTo: 20,
  payload: { transcript: '把门关一下' },
  participants: [{ ref: 'speaker-1', relation: 'speaker' }],
}

describe('MemoryStore', () => {
  it('deduplicates provenance and returns the original record after reopening the database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kairos-memory-'))
    directories.add(directory)
    const path = join(directory, 'memory.sqlite')
    const first = open(path)
    createScope(first)
    expect(first.appendEvidence(audio)).toEqual({ status: 'inserted', evidence: audio })
    close(first)

    const second = open(path)
    const retry: Evidence = { ...audio, id: 'retry-id', receivedAt: 99, occurredFrom: 11 }
    expect(second.appendEvidence(retry)).toEqual({ status: 'duplicate', evidence: audio })
    expect(second.getEvidence('home', 'retry-id')).toBeUndefined()
    expect(() => second.appendEvidence({ ...audio, externalId: 'other-clip' })).toThrow(/different source/)
    expect(second.appendEvidence({ ...retry, externalId: 'different-clip', parentIds: ['audio-1'] }).evidence.parentIds)
      .toEqual(['audio-1'])
  })

  it('rejects cross-scope references and rolls back the enclosing transaction', () => {
    const store = open()
    createScope(store)
    createScope(store, 'other')
    store.putPerson({ scopeId: 'other', id: 'external-person' })
    store.appendEvidence({ ...audio, scopeId: 'other' })
    expect(() => store.appendEvidence({ ...audio, id: 'child', parentIds: ['audio-1'] })).toThrow(/FOREIGN KEY/)
    expect(store.getEvidence('home', 'child')).toBeUndefined()
    expect(() => store.transaction(() => {
      store.appendEvidence(audio)
      store.appendEvidence({
        ...audio,
        id: 'second',
        externalId: 'clip-2',
        participants: [{ ref: 'speaker-2', relation: 'speaker', personId: 'external-person' }],
      })
    })).toThrow(/FOREIGN KEY/)
    expect(store.getEvidence('home', 'audio-1')).toBeUndefined()
    expect(store.getEvidence('other', 'audio-1')).toBeDefined()
  })

  it('preserves immutable claim revisions and applies validity to the latest version', () => {
    const store = open()
    createScope(store)
    store.putPerson({ scopeId: 'home', id: 'child' })
    store.appendEvidence(audio)
    const claim: Claim = {
      scopeId: 'home',
      id: 'c1',
      revision: 1,
      subjectPersonId: 'child',
      predicate: 'doorClosingRequested',
      value: true,
      origin: 'reported',
      state: 'asserted',
      recordedAt: 31,
      validFrom: 10,
      validTo: 45,
      evidence: [{ evidenceId: audio.id, stance: 'supports' }],
    }
    expect(store.putClaim(claim)).toEqual(claim)
    expect(store.putClaim(claim)).toEqual(claim)
    expect(() => store.putClaim({ ...claim, value: false })).toThrow(/immutable/)
    expect(() => store.putClaim({ ...claim, revision: 3 })).toThrow(/out of order/)
    const bad: Claim = { ...claim, revision: 2, evidence: [{ evidenceId: 'missing', stance: 'supports' }] }
    expect(() => store.putClaim(bad)).toThrow(/FOREIGN KEY/)
    expect(store.getClaim('home', claim.id)).toEqual(claim)
    const revision: Claim = { ...claim, revision: 2, state: 'disputed', validFrom: 15, validTo: 40 }
    expect(store.putClaim(revision)).toEqual(revision)
    expect(store.getClaim('home', claim.id, 1)).toEqual(claim)
    expect(store.listClaims('home', { subjectPersonId: 'child', at: 30 })).toEqual([revision])
    expect(store.listClaims('home', { at: 40 })).toEqual([])
    expect(store.listClaims('home', { at: 11 })).toEqual([])
    expect(store.listClaims('other')).toEqual([])
  })

  it('applies grant start, end and revocation without reactivating a revoked ID on retry', () => {
    const store = open()
    createScope(store)
    store.putPerson({ scopeId: 'home', id: 'adult' })
    store.putPerson({ scopeId: 'home', id: 'child' })
    store.appendEvidence(audio)
    const grant: Grant = {
      scopeId: 'home',
      id: 'g1',
      grantedByPersonId: 'adult',
      subjectPersonId: 'child',
      granteeRef: 'study-device',
      purpose: 'studying',
      operation: 'remember',
      confirmationEvidenceId: audio.id,
      validFrom: 40,
      validTo: 50,
      restrictions: { kinds: ['audio'] },
    }
    expect(store.putGrant(grant)).toEqual(grant)
    expect(store.listGrants('home', 39)).toEqual([])
    expect(store.listGrants('home', 40)).toEqual([grant])
    expect(store.listGrants('home', 50)).toEqual([])
    expect(store.revokeGrant('home', grant.id, 41)).toEqual({ ...grant, revokedAt: 41 })
    expect(store.putGrant(grant)).toMatchObject({ revokedAt: 41 })
    expect(store.revokeGrant('home', grant.id, 42)).toMatchObject({ revokedAt: 41 })
    expect(store.listGrants('home', 41)).toEqual([])
    expect(() => store.putGrant({ ...grant, purpose: 'other' })).toThrow(/immutable/)
    expect(() => store.putGrant({ ...grant, id: 'g2', confirmationEvidenceId: 'missing' })).toThrow(/FOREIGN KEY/)
  })
})
