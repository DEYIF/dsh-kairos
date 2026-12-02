import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { JsonState } from '../src/data.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { ObservationStore } from '../src/observations.ts'
import { importLegacyMemory, legacyMemoryId } from '../src/memory-v2/legacy.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import type { Scope } from '../src/memory-v2/types.ts'

const scope: Scope = { id: 'legacy-office', kind: 'workspace', timeZone: 'Asia/Hong_Kong' }
const started = new Date('2026-12-02T01:00:00Z')
const next = new Date('2026-12-02T01:05:00Z')
const revisionTime = new Date('2026-12-02T01:10:00Z')
const importAt = Date.parse('2026-12-02T02:00:00Z')
const dueAt = '2026-12-02T03:00:00.000Z'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-v2-legacy-'))
  const oldPath = join(dir, 'state.json')
  const newPath = join(dir, 'memory.sqlite')
  const originalState = new JsonState(oldPath)
  const sources = { events: new EventStore(originalState), facts: new FactStore(originalState), observations: new ObservationStore(originalState) }
  const observation = sources.observations.record({ modality: 'image', summary: '白板上有评审时间',
    capturedAt: '2026-12-02T08:59:00+08:00', artifactPath: 'C:/raw/image.jpg', artifactBytes: 8, contentType: 'image/jpeg',
  }, started)
  const event = sources.events.upsert({ eventKey: 'weekly-review', title: '设计评审', time: dueAt, participants: ['张工'],
    facts: [{ observationIds: [observation.id, 'expired-observation'], text: '会议在设计室', kind: 'schedule' }],
  }, started)
  const pending = sources.facts.record({ kind: 'schedule', delivery: 'notify', subject: '评审提醒', text: '设计评审即将开始',
    observationIds: [observation.id], dueAt, eventId: event.id, attachments: ['C:/raw/agenda.pdf'],
    channel: { source: 'feishu', thread: 'private-thread', address: { chatId: 'private-chat' } },
  }, started)
  const done = sources.facts.record({ subject: '打印会议材料', text: '打印件已经准备', dueAt, eventId: event.id }, started)
  sources.facts.markEmitted(done.id, next)
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  return { sources, oldPath, newPath, observation, event, pending, done, cleanup }
}

it('imports old office records with provenance once and leaves pending and delivered records as historical claims', async () => {
  const f = fixture()
  const store = new MemoryStore(f.newPath)
  try {
    const before = readFileSync(f.oldPath, 'utf8')
    expect(importLegacyMemory(store, scope, f.sources, importAt)).toEqual({ observationsInserted: 1, eventRevisions: 1, factRevisions: 2 })
    expect(importLegacyMemory(store, scope, f.sources, importAt + 1)).toEqual({ observationsInserted: 0, eventRevisions: 0, factRevisions: 0 })
    expect(readFileSync(f.oldPath, 'utf8')).toBe(before)
    const observationId = legacyMemoryId('observation', f.observation.id)
    const event = store.getClaim(scope.id, legacyMemoryId('event', f.event.id))!
    const pending = store.getClaim(scope.id, legacyMemoryId('fact', f.pending.id))!
    const done = store.getClaim(scope.id, legacyMemoryId('fact', f.done.id))!
    expect(store.listClaims(scope.id)).toHaveLength(3)
    expect(store.listClaims('another-scope')).toEqual([])
    expect(store.getEvidence(scope.id, observationId)).toMatchObject({ externalId: f.observation.id, timeQuality: 'source',
      occurredFrom: Date.parse('2026-12-02T00:59:00Z'), payload: { summary: '白板上有评审时间' },
    })
    expect(store.getEvidence(scope.id, observationId)?.payload).not.toHaveProperty('artifactPath')
    expect(event).toMatchObject({ origin: 'imported', value: { originalId: f.event.id, sourceRevision: 1, title: '设计评审' } })
    const eventEvidenceId = event.evidence[0]!.evidenceId
    expect(store.getEvidence(scope.id, eventEvidenceId)).toMatchObject({ externalId: f.event.id, parentIds: [observationId] })
    expect(pending.value).toMatchObject({ status: 'waiting', dueAt, eventId: f.event.id })
    expect(pending.value).not.toHaveProperty('channel')
    expect(pending.value).not.toHaveProperty('attachments')
    expect(store.getEvidence(scope.id, pending.evidence[0]!.evidenceId)?.parentIds).toEqual([eventEvidenceId, observationId])
    expect(done.value).toMatchObject({ status: 'done', lastEmittedAt: next.toISOString(), emissions: 1 })

    const runtime = new MemoryRuntime(store, 'active')
    expect(runtime.evaluateDue(Date.parse(dueAt) + 1_000)).toEqual([])
    expect(runtime.listActions(scope.id)).toEqual([])
    expect(await runtime.dispatchNext(() => { throw new Error('Unexpected dispatch') }, Date.parse(dueAt) + 1_000)).toBe(false)
  } finally {
    store.close()
    f.cleanup()
  }
})

it('resumes after an interrupted scan, keeps changed versions, and ignores stale snapshots', () => {
  const f = fixture()
  let store = new MemoryStore(f.newPath)
  try {
    const stale = { events: f.sources.events.list(), facts: f.sources.facts.list() }
    expect(() => importLegacyMemory(store, scope, {
      ...f.sources, facts: { list() { throw new Error('legacy source unavailable') } },
    }, importAt)).toThrow('legacy source unavailable')
    expect(store.listClaims(scope.id)).toHaveLength(1)
    store.close()
    store = new MemoryStore(f.newPath)
    expect(importLegacyMemory(store, scope, f.sources, importAt)).toEqual({ observationsInserted: 0, eventRevisions: 0, factRevisions: 2 })

    f.sources.events.update(f.event.id, { title: '评审会改期' }, revisionTime)
    f.sources.facts.update(f.pending.id, { status: 'cancelled', text: '原评审提醒已撤回' }, revisionTime)
    expect(importLegacyMemory(store, scope, f.sources, importAt)).toEqual({ observationsInserted: 0, eventRevisions: 1, factRevisions: 1 })
    expect(importLegacyMemory(store, scope, {
      ...f.sources, events: { list: () => stale.events }, facts: { list: () => stale.facts },
    }, importAt)).toEqual({ observationsInserted: 0, eventRevisions: 0, factRevisions: 0 })
    const eventId = legacyMemoryId('event', f.event.id)
    const factId = legacyMemoryId('fact', f.pending.id)
    expect(store.getClaim(scope.id, eventId, 1)?.value).toMatchObject({ title: '设计评审' })
    expect(store.getClaim(scope.id, eventId)).toMatchObject({ revision: 2, value: { title: '评审会改期' } })
    expect(store.getClaim(scope.id, factId, 1)?.value).toMatchObject({ status: 'waiting' })
    expect(store.getClaim(scope.id, factId)).toMatchObject({ revision: 2, state: 'retracted', value: { status: 'cancelled' } })
    expect(store.getClaim(scope.id, legacyMemoryId('fact', f.done.id))?.revision).toBe(1)
  } finally {
    store.close()
    f.cleanup()
  }
})

it('imports observations past the legacy recent limit without passing storage time off as capture time', () => {
  const f = fixture()
  const store = new MemoryStore(f.newPath)
  try {
    const observations = Array.from({ length: 23 }, (_, index) => f.sources.observations.record({
      modality: 'audio', artifactPath: `fixture-${index}.wav`, artifactBytes: 8, contentType: 'audio/wav', summary: `summary ${index}`,
    }, started))
    expect(f.sources.observations.list()).toHaveLength(20)
    expect(importLegacyMemory(store, scope, f.sources, importAt).observationsInserted).toBe(24)
    const unknown = store.getEvidence(scope.id, legacyMemoryId('observation', observations[0]!.id))!
    expect(unknown).toMatchObject({ receivedAt: started.getTime(), timeQuality: 'unknown' })
    expect(unknown.occurredFrom).toBeUndefined()
  } finally {
    store.close()
    f.cleanup()
  }
})
