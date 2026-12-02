import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Effects } from '@upstream/app/effects.ts'
import { Outbox } from '@upstream/app/outbox.ts'
import { Store } from '@upstream/app/store.ts'
import { Commands } from '@upstream/infra/commands.ts'
import { HealthBoard } from '@upstream/infra/health.ts'
import { SourceRegistry } from '@upstream/sources/registry.ts'
import type { OutboundMessage, SourceContextLike } from '../src/contracts.ts'
import { FactStore } from '../src/facts.ts'
import { inboxKind, INBOX_KIND } from '../src/inbox-kind.ts'
import { reconcileLegacyMemoryDeletions } from '../src/memory-v2/legacy.ts'
import { LegacyNoticeHandoff } from '../src/memory-v2/legacy-notices.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { notifyFact, reminderOutboundId, watchMemory } from '../src/source.ts'

const now = Date.now()
const principal = { feishuUserId: 'ou_approved' }
const channel = { source: INBOX_KIND, thread: `feishu:user:${principal.feishuUserId}`, address: { userId: principal.feishuUserId } }
const approval = { scopeId: 'office', recipientId: 'owner', purpose: 'office-reminders', grantId: 'grant', channel }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-legacy-notice-'))
  const sqlite = join(dir, 'memory.sqlite')
  let store = new MemoryStore(sqlite)
  store.putScope({ id: approval.scopeId, kind: 'personal', timeZone: 'Asia/Hong_Kong' })
  store.putPerson({ id: approval.recipientId, scopeId: approval.scopeId })
  store.appendEvidence({ id: 'confirmed', scopeId: approval.scopeId, sourceKey: 'manual', externalId: 'confirmed', kind: 'confirmation', receivedAt: now })
  store.putGrant({ id: approval.grantId, scopeId: approval.scopeId, granteeRef: 'kairos', purpose: approval.purpose,
    operation: 'deliver', subjectPersonId: approval.recipientId, grantedByPersonId: approval.recipientId,
    confirmationEvidenceId: 'confirmed', validFrom: now - 2_000,
    restrictions: { channels: [INBOX_KIND], feishuUserId: principal.feishuUserId },
  })
  const dsh = new Store(join(dir, 'dsh.sqlite'))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => dsh.settings(), board)
  const delivered = vi.fn(async () => 'sent' as const)
  sources.register({ ...inboxKind, channel: { ...inboxKind.channel!, send: delivered } } as never)
  const effects = new Effects(dsh, board, () => now)
  const commands = new Commands(() => ({ stateDir: dir }) as never, {}, new AbortController().signal)
  const outbox = new Outbox({ store: dsh, effects, sources, commands, paused: () => false })
  const values = new Map<string, unknown>()
  const state = { get: <T>(key: string) => values.get(key) as T | undefined,
    set: (key: string, value: unknown) => { values.set(key, value) }, keys: (prefix: string) => [...values.keys()].filter(key => key.startsWith(prefix)) }
  const ctx = { state, deployment: { stateDir: dir }, ready: Promise.resolve(), configured: () => true,
    config: () => ({}), notify: vi.fn((message: OutboundMessage) => outbox.send(message)),
    threads: { describe() {}, get() {} }, report() {},
  } as unknown as SourceContextLike
  const facts = new FactStore(state)
  const makeFact = (subject: string, due = now - 1_000) => facts.record({
    subject, text: '会前准备', kind: 'schedule', dueAt: new Date(due).toISOString(), audience: 'owner_private', delivery: 'notify', channel,
  }, new Date(due - 1_000))
  const handoff = () => new LegacyNoticeHandoff(store, id => outbox.status(id))
  return { dsh, effects, outbox, ctx, facts, makeFact, handoff, delivered, get store() { return store },
    restart() { store.close(); store = new MemoryStore(sqlite); return handoff() },
    async close() { await effects.drain(); dsh.close(); store.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

it('uses the native legacy watcher and Outbox ID while persisting a scoped clock decision and one owner', async () => {
  const h = setup()
  try {
    const own = h.makeFact('受保护的提醒')
    const ordinary = h.makeFact('普通提醒')
    const handoff = h.handoff()
    expect(() => handoff.enroll({ ...own, channels: [channel, { source: 'memory', thread: 'fallback', address: {} }] }, approval, now))
      .toThrow('not authorized')
    const outboundId = handoff.enroll(own, approval, now)
    expect(outboundId).toBe(reminderOutboundId(own))
    const abort = new AbortController()
    const watching = watchMemory({ ctx: h.ctx, facts: h.facts, principal, signal: abort.signal, intervalMs: 5,
      handoffReminder: attempt => handoff.handle(attempt),
    })
    try { await vi.waitFor(() => expect(h.facts.list().every(fact => fact.status === 'done')).toBe(true)) }
    finally { abort.abort(); await watching }
    expect(h.ctx.notify).toHaveBeenCalledTimes(2)
    expect(h.dsh.receipts.get(outboundId)).toMatchObject({ status: 'pending', channel })
    expect(h.dsh.receipts.get(reminderOutboundId(ordinary))).toMatchObject({ status: 'pending' })
    expect(handoff.get(approval.scopeId, outboundId)).toMatchObject({ owner: 'v2', state: 'submitted', decision: { kind: 'deliver', reason: 'clock_due' } })
    expect(handoff.get(approval.scopeId, reminderOutboundId(ordinary))).toBeUndefined()
    const reopened = h.restart()
    h.effects.start()
    await h.outbox.sent()
    reopened.reconcile()
    expect(reopened.get(approval.scopeId, outboundId)).toMatchObject({ owner: 'v2', state: 'sent' })
    expect(h.delivered).toHaveBeenCalledTimes(2)
  } finally { await h.close() }
})

it('adopts a pending native receipt without submitting it again', async () => {
  const h = setup()
  try {
    const fact = h.makeFact('队列里的提醒')
    const handoff = h.handoff()
    const outboundId = handoff.enroll(fact, approval, now)
    h.outbox.send({ id: outboundId, kind: 'notice', channel, text: 'already queued' })
    notifyFact(h.ctx, h.facts, fact, undefined, principal, attempt => handoff.handle(attempt), now)
    expect(h.ctx.notify).not.toHaveBeenCalled()
    expect(h.facts.get(fact.id)?.status).toBe('done')
    expect(handoff.get(approval.scopeId, outboundId)).toMatchObject({ owner: 'legacy', state: 'submitted' })
  } finally { await h.close() }
})

it('withdraws every enrolled delivery version of a deleted legacy reminder and blocks re-enrollment', async () => {
  const h = setup()
  try {
    const fact = { ...h.makeFact('已删除提醒'), eventId: 'deleted-event' }
    const revised = { ...fact, deliveryVersion: 2 }
    const handoff = new LegacyNoticeHandoff(h.store, id => h.outbox.status(id), id => h.outbox.withdraw(id))
    const olderId = handoff.enroll(fact, approval, now)
    const currentId = handoff.enroll(revised, approval, now)
    expect(currentId).not.toBe(olderId)
    for (const id of [olderId, currentId]) {
      h.outbox.send({ id, kind: 'notice', channel, text: 'pending receipt' })
    }
    notifyFact(h.ctx, h.facts, fact, undefined, principal, attempt => handoff.handle(attempt), now)
    expect(handoff.get(approval.scopeId, olderId)).toMatchObject({ owner: 'legacy', state: 'submitted' })
    reconcileLegacyMemoryDeletions(new MemoryRuntime(h.store, 'active'), [{
      eventId: fact.eventId, factIds: [fact.id], deletedAt: now + 1,
    }])
    handoff.reconcile(now + 1)
    for (const id of [olderId, currentId]) {
      expect(h.outbox.status(id)).toBeUndefined()
      expect(handoff.get(approval.scopeId, id)?.state).toBe('unknown')
    }
    h.dsh.receipts.settle({ id: olderId, kind: 'notice', channel, text: 'already in flight' }, 'sent')
    handoff.reconcile(now + 2)
    expect(handoff.get(approval.scopeId, olderId)).toMatchObject({ owner: 'legacy', state: 'sent' })
    expect(() => handoff.enroll(revised, approval, now + 2)).toThrow('was deleted')
    expect(h.ctx.notify).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it('retains the owner in legacy state and withholds a replay after an ambiguous Outbox attempt', async () => {
  const h = setup()
  try {
    const ambiguous = h.makeFact('状态未知的提醒')
    const handoff = h.handoff()
    const outboundId = handoff.enroll(ambiguous, approval, now)
    vi.mocked(h.ctx.notify).mockImplementationOnce(() => { throw new Error('receipt unavailable') })
    notifyFact(h.ctx, h.facts, ambiguous, undefined, principal, attempt => handoff.handle(attempt), now)
    expect(handoff.get(approval.scopeId, outboundId)).toMatchObject({ owner: 'v2', state: 'unknown' })
    expect(h.dsh.receipts.get(outboundId)).toBeUndefined()
    const reopened = h.restart()
    notifyFact(h.ctx, h.facts, ambiguous, undefined, principal, attempt => reopened.handle(attempt), now + 1_000)
    notifyFact(h.ctx, h.facts, ambiguous, undefined, principal)
    expect(h.ctx.notify).toHaveBeenCalledTimes(1)
    expect(reopened.get('other-scope', outboundId)).toBeUndefined()
  } finally { await h.close() }
})

it('waits for the approved timestamp and suppresses the old revision if its recipient or grant changes', async () => {
  const h = setup()
  try {
    const fact = h.makeFact('等待授权时间', now + 5_000)
    const handoff = h.handoff()
    const outboundId = handoff.enroll(fact, approval, now)
    const route = (input: Parameters<typeof handoff.handle>[0]) => handoff.handle(input)
    notifyFact(h.ctx, h.facts, fact, undefined, principal, route, now)
    expect(handoff.get(approval.scopeId, outboundId)?.decision).toMatchObject({ kind: 'wait', wake_at: now + 5_000 })
    notifyFact(h.ctx, h.facts, fact, undefined, { feishuUserId: 'ou_other' }, route, now + 6_000)
    expect(handoff.get(approval.scopeId, outboundId)?.decision).toMatchObject({ kind: 'silent', reason: 'authorization_denied' })
    h.store.revokeGrant(approval.scopeId, approval.grantId, now + 7_000)
    notifyFact(h.ctx, h.facts, fact, undefined, principal, route, now + 8_000)
    expect(h.ctx.notify).not.toHaveBeenCalled()
    expect(handoff.get(approval.scopeId, outboundId)?.decision).toMatchObject({ kind: 'silent', reason: 'authorization_denied' })
  } finally { await h.close() }
})
