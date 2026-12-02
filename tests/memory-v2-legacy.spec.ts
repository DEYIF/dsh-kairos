import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { JsonState } from '../src/data.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { ObservationStore } from '../src/observations.ts'
import { withdrawMemoryEvidence } from '../src/memory-v2/correction.ts'
import { importLegacyMemory, legacyMemoryId, reconcileLegacyMemoryDeletions } from '../src/memory-v2/legacy.ts'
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

it('continues importing unrelated records without restoring material derived from a withdrawn observation', () => {
  const f = fixture()
  let store = new MemoryStore(f.newPath)
  try {
    importLegacyMemory(store, scope, f.sources, importAt)
    const observationId = legacyMemoryId('observation', f.observation.id)
    withdrawMemoryEvidence(new MemoryRuntime(store, 'active'), scope.id, observationId, importAt + 1)

    f.sources.events.update(f.event.id, { title: '调整后的评审' }, revisionTime)
    f.sources.facts.update(f.pending.id, { text: '更新评审材料' }, revisionTime)
    const newBlockedEvent = f.sources.events.upsert({ eventKey: 'review-reopened', title: '重新整理评审',
      facts: [{ kind: 'note', text: '引用原始白板内容', observationIds: [f.observation.id] }] }, revisionTime)
    const blockedByNewEvent = f.sources.facts.record({ subject: '整理会议',
      text: '跟进新事件', eventId: newBlockedEvent.id }, revisionTime)
    const blockedByHistoricalEvent = f.sources.facts.record({ subject: '补充旧评审',
      text: '跟进旧事件', eventId: f.event.id }, revisionTime)
    const blockedDirectly = f.sources.facts.record({ subject: '旧观察',
      text: '整理白板观察', observationIds: [f.observation.id] }, revisionTime)
    const independentEvent = f.sources.events.upsert({ eventKey: 'independent', title: '其他会议' }, revisionTime)
    const independentFact = f.sources.facts.record({ subject: '其他会议准备',
      text: '另发会议材料', eventId: independentEvent.id }, revisionTime)
    const originalState = readFileSync(f.oldPath, 'utf8')

    store.close()
    store = new MemoryStore(f.newPath)
    expect(importLegacyMemory(store, scope, f.sources, importAt + 2)).toEqual({
      observationsInserted: 0, eventRevisions: 1, factRevisions: 1,
    })
    expect(importLegacyMemory(store, scope, f.sources, importAt + 3)).toEqual({
      observationsInserted: 0, eventRevisions: 0, factRevisions: 0,
    })
    expect(store.isEvidenceWithdrawn(scope.id, observationId)).toBe(true)
    expect(store.listClaims(scope.id).map(claim => claim.id).sort()).toEqual([
      legacyMemoryId('event', independentEvent.id), legacyMemoryId('fact', independentFact.id),
    ].sort())
    expect(store.db.prepare('SELECT MAX(revision) AS current FROM memory_claim WHERE scope_id=? AND id=?')
      .get(scope.id, legacyMemoryId('event', f.event.id))?.current).toBe(1)
    for (const fact of [blockedByNewEvent, blockedByHistoricalEvent, blockedDirectly]) {
      expect(store.getClaim(scope.id, legacyMemoryId('fact', fact.id))).toBeUndefined()
    }

    // A resumed fact-only scan still sees the tombstoned parent by source time.
    expect(importLegacyMemory(store, scope, {
      ...f.sources, events: { list: () => [] }, facts: { list: () => [blockedByHistoricalEvent] },
    }, importAt + 4).factRevisions).toBe(0)
    expect(store.getClaim(scope.id, legacyMemoryId('fact', blockedByHistoricalEvent.id))).toBeUndefined()
    expect(readFileSync(f.oldPath, 'utf8')).toBe(originalState)
  } finally {
    store.close()
    f.cleanup()
  }
})

it('keeps deletion across restarts and stale imports while retrying pending delivery withdrawal', async () => {
  const f = fixture()
  let store = new MemoryStore(f.newPath)
  try {
    const copyScope = { ...scope, id: 'legacy-copy' }
    const neighbor = f.sources.events.upsert({ eventKey: 'related-review', title: '另一次评审',
      facts: [{ kind: 'schedule', text: '也引用白板', observationIds: [f.observation.id] }] }, started)
    importLegacyMemory(store, scope, f.sources, importAt)
    f.sources.events.update(f.event.id, { title: '设计评审改期' }, revisionTime)
    importLegacyMemory(store, scope, f.sources, importAt + 1)
    importLegacyMemory(store, copyScope, f.sources, importAt + 1)
    const eventId = legacyMemoryId('event', f.event.id)
    const pendingId = legacyMemoryId('fact', f.pending.id)
    const basis = store.getClaim(scope.id, pendingId)!.evidence[0]!.evidenceId
    const due = importAt + 5
    const runtime = new MemoryRuntime(store, 'active')
    store.putPerson({ scopeId: scope.id, id: 'owner' })
    store.appendEvidence({ scopeId: scope.id, id: 'owner-permission', sourceKey: 'fixture', externalId: 'confirmation',
      kind: 'confirmation', receivedAt: importAt })
    store.putGrant({ scopeId: scope.id, id: 'deliver', subjectPersonId: 'owner', grantedByPersonId: 'owner',
      granteeRef: 'kairos', purpose: 'office', operation: 'deliver', validFrom: importAt,
      confirmationEvidenceId: 'owner-permission', restrictions: { channels: ['local-file'] } })
    for (const id of ['sent', 'submitted', 'queued']) {
      runtime.putIntent({ rule: { scope_id: scope.id, id, source: 'explicit_request', due_at: due },
        basisEvidenceId: basis, recipientId: 'owner', purpose: 'office', channel: 'local-file',
        state: 'active', revision: 1, text: '需要删除的评审提醒' })
    }
    runtime.evaluateDue(due)
    await runtime.dispatchNext(() => 'sent', due)
    await runtime.dispatchNext(() => 'submitted', due)
    const original = runtime.listActions(scope.id)
    expect(original.map(row => row.status)).toEqual(['sent', 'submitted', 'queued'])

    const deletion = { eventId: f.event.id, factIds: [f.pending.id], deletedAt: due + 1 }
    const reportFailure = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      reconcileLegacyMemoryDeletions(runtime, [deletion], () => { throw new Error('DSH unavailable') })
      expect(reportFailure).toHaveBeenCalledTimes(2)
    } finally {
      reportFailure.mockRestore()
    }
    expect(runtime.listActions(scope.id).map(row => [row.status, row.action.text]))
      .toEqual([['sent', ''], ['canceled', ''], ['canceled', '']])
    store.close()
    store = new MemoryStore(f.newPath)
    const restarted = new MemoryRuntime(store, 'active')
    const withdrawals: string[] = []
    const withdraw = (actionId: string) => withdrawals.push(actionId)
    reconcileLegacyMemoryDeletions(restarted, [deletion], withdraw)
    reconcileLegacyMemoryDeletions(restarted, [deletion], withdraw)
    expect(withdrawals.sort()).toEqual(original.slice(1).map(row => row.action.id).sort())
    expect(restarted.evaluateDue(due + 50)).toEqual([])

    for (const partition of [scope, copyScope, { ...scope, id: 'first-import-after-deletion' }]) {
      expect(importLegacyMemory(store, partition, f.sources, due + 50).factRevisions).toBe(0)
      expect(store.listClaims(partition.id).filter(claim => claim.state === 'asserted').map(claim => claim.id))
        .toEqual([legacyMemoryId('event', neighbor.id)])
      expect(store.getEvidence(partition.id, legacyMemoryId('observation', f.observation.id))?.payload)
        .toMatchObject({ summary: '白板上有评审时间' })
    }
    expect(store.getClaim(scope.id, eventId, 1)).toBeUndefined()
    expect(store.getClaim(scope.id, eventId, 2)).toBeUndefined()
    expect(store.getClaim(scope.id, pendingId)).toBeUndefined()
    expect(store.getClaim(scope.id, legacyMemoryId('fact', f.done.id))).toBeUndefined()
    expect(store.db.prepare('SELECT revision,state,value_json FROM memory_claim WHERE scope_id=? AND id=? ORDER BY revision')
      .all(scope.id, eventId)).toEqual([
      { revision: 1, state: 'retracted', value_json: 'null' },
      { revision: 2, state: 'retracted', value_json: 'null' },
    ])
  } finally {
    store.close()
    f.cleanup()
  }
})
