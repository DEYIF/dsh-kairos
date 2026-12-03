import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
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
import { createInboxKind, inboxKind, INBOX_KIND, INBOX_SEND_URL } from '../src/inbox-kind.ts'
import { allowsStoredLegacyNoticeDelivery } from '../src/memory-v2/host.ts'
import { reconcileLegacyMemoryDeletions } from '../src/memory-v2/legacy.ts'
import { allowsCurrentLegacyReminder, LegacyNoticeHandoff } from '../src/memory-v2/legacy-notices.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { notifyFact, reminderOutboundId, reminderText, watchMemory } from '../src/source.ts'

const now = Date.now()
const principal = { feishuUserId: 'ou_approved' }
const channel = { source: INBOX_KIND, thread: `feishu:user:${principal.feishuUserId}`, address: { userId: principal.feishuUserId } }
const approval = { scopeId: 'office', recipientId: 'owner', purpose: 'office-reminders', grantId: 'grant', channel }

it('holds a previously claimed reminder when its local V2 approval record is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-legacy-notice-missing-'))
  const text = 'Keep the original notice'
  const fact = new FactStore({ get: () => undefined, set() {}, keys: () => [] })
    .record({ kind: 'schedule', subject: 'Cleanup', text, delivery: 'notify', channel })
  const message = { id: reminderOutboundId(fact), kind: 'notice', channel, text } as const
  const getFact = (id: string) => id === fact.id ? fact : undefined
  try {
    expect(allowsStoredLegacyNoticeDelivery(dir, message, getFact)).toBe(true)
    expect(allowsStoredLegacyNoticeDelivery(dir, message, () => undefined)).toBe(false)
    expect(allowsStoredLegacyNoticeDelivery(dir, message, getFact, true)).toBe(false)
    const memoryDir = join(dir, 'memory-v2')
    mkdirSync(memoryDir)
    const store = new MemoryStore(join(memoryDir, 'kairos.sqlite'))
    try {
      new LegacyNoticeHandoff(store, () => undefined)
      expect(allowsStoredLegacyNoticeDelivery(dir, message, getFact)).toBe(true)
      expect(allowsStoredLegacyNoticeDelivery(dir, message, () => ({ ...fact, deliveryVersion: 1 }))).toBe(false)
      expect(allowsStoredLegacyNoticeDelivery(dir, message, () => ({ ...fact, status: 'cancelled' }))).toBe(false)
      expect(allowsStoredLegacyNoticeDelivery(dir, message, getFact, true)).toBe(false)
    } finally { store.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

function setup(paused = () => false) {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-legacy-notice-'))
  const memoryDir = join(dir, 'memory-v2')
  mkdirSync(memoryDir)
  const sqlite = join(memoryDir, 'kairos.sqlite')
  let store = new MemoryStore(sqlite)
  store.putScope({ id: approval.scopeId, kind: 'personal', timeZone: 'Asia/Hong_Kong' })
  store.putPerson({ id: approval.recipientId, scopeId: approval.scopeId })
  store.appendEvidence({ id: 'confirmed', scopeId: approval.scopeId, sourceKey: 'manual', externalId: 'confirmed', kind: 'confirmation', receivedAt: now })
  store.putGrant({ id: approval.grantId, scopeId: approval.scopeId, granteeRef: 'kairos', purpose: approval.purpose,
    operation: 'deliver', subjectPersonId: approval.recipientId, grantedByPersonId: approval.recipientId,
    confirmationEvidenceId: 'confirmed', validFrom: now - 2_000,
    restrictions: { channels: [INBOX_KIND], feishuUserId: principal.feishuUserId },
  })
  const dshFile = join(dir, 'dsh.sqlite')
  const delivered = vi.fn(async () => 'sent' as const)
  function openDelivery(kind: typeof inboxKind, isPaused: () => boolean) {
    const dsh = new Store(dshFile)
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => dsh.settings(), board)
    sources.register(kind as never)
    const effects = new Effects(dsh, board, () => now)
    const commands = new Commands(() => ({ stateDir: dir }) as never, {}, new AbortController().signal)
    const outbox = new Outbox({ store: dsh, effects, sources, commands, paused: isPaused })
    return { dsh, effects, outbox }
  }
  let delivery = openDelivery({ ...inboxKind, channel: { ...inboxKind.channel!, send: delivered } }, paused)
  const values = new Map<string, unknown>()
  const state = { get: <T>(key: string) => values.get(key) as T | undefined,
    set: (key: string, value: unknown) => { values.set(key, value) }, keys: (prefix: string) => [...values.keys()].filter(key => key.startsWith(prefix)) }
  const ctx = { state, deployment: { stateDir: dir }, ready: Promise.resolve(), configured: () => true,
    config: () => ({}), notify: vi.fn((message: OutboundMessage) => delivery.outbox.send(message)),
    threads: { describe() {}, get() {} }, report() {},
  } as unknown as SourceContextLike
  const facts = new FactStore(state)
  const makeFact = (subject: string, due = now - 1_000) => facts.record({
    subject, text: '会前准备', kind: 'schedule', dueAt: new Date(due).toISOString(), audience: 'owner_private', delivery: 'notify', channel,
  }, new Date(due - 1_000))
  const handoff = () => new LegacyNoticeHandoff(store, id => delivery.outbox.status(id), undefined, id => facts.get(id))
  return { ctx, facts, makeFact, handoff, delivered, get store() { return store },
    get dsh() { return delivery.dsh }, get effects() { return delivery.effects }, get outbox() { return delivery.outbox },
    restart() { store.close(); store = new MemoryStore(sqlite); return handoff() },
    async restartDelivery() {
      const guardedInbox = createInboxKind(message => allowsStoredLegacyNoticeDelivery(dir, message, id => facts.get(id)))
      await delivery.effects.drain()
      delivery.dsh.close()
      delivery = openDelivery(guardedInbox, () => false)
    },
    async close() {
      await delivery.effects.drain()
      delivery.dsh.close()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

it('preserves legacy reply and current fanout IDs while checking queued reminder revisions', async () => {
  const h = setup()
  try {
    const original = h.makeFact('定时提醒')
    const revised = { ...original, deliveryVersion: 1 }
    const getRevised = (id: string) => id === revised.id ? revised : undefined
    expect(allowsCurrentLegacyReminder('kairos-esp32-reply:session', () => undefined)).toBe(true)
    expect(allowsCurrentLegacyReminder(reminderOutboundId(original, 1), () => original)).toBe(true)
    expect(allowsCurrentLegacyReminder(reminderOutboundId(original, 1), getRevised)).toBe(false)
    expect(allowsCurrentLegacyReminder(reminderOutboundId(revised, 1), getRevised)).toBe(true)
    expect(allowsCurrentLegacyReminder(reminderOutboundId(revised), () => undefined)).toBe(false)
    expect(allowsCurrentLegacyReminder(reminderOutboundId(revised), () => ({ ...revised, status: 'cancelled' }))).toBe(false)
  } finally { await h.close() }
})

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
    const message = { id: outboundId, kind: 'notice', channel, text: 'already queued' } as const
    expect(handoff.allowsDelivery(message, now, true)).toBe(false)
    h.outbox.send(message)
    notifyFact(h.ctx, h.facts, fact, undefined, principal, attempt => handoff.handle(attempt), now)
    expect(h.ctx.notify).not.toHaveBeenCalled()
    expect(h.facts.get(fact.id)?.status).toBe('done')
    expect(handoff.get(approval.scopeId, outboundId)).toMatchObject({ owner: 'legacy', state: 'submitted' })
    expect(handoff.hasFactOwnership(fact.id)).toBe(false)
    expect(handoff.allowsDelivery(message, now, true)).toBe(true)
  } finally { await h.close() }
})

it('holds a rescheduled managed reminder until its new exact version is enrolled', async () => {
  const h = setup(() => true)
  try {
    const initial = h.makeFact('受保护的会议提醒')
    const originalGrant = h.store.getGrant(approval.scopeId, approval.grantId)!
    const handoff = h.handoff()
    const initialId = handoff.enroll(initial, approval, now)
    notifyFact(h.ctx, h.facts, initial, undefined, principal, attempt => handoff.handle(attempt), now)
    expect(handoff.hasFactOwnership(initial.id)).toBe(true)
    expect(h.outbox.status(initialId)).toBe('pending')

    const at = Date.now() + 1_000
    const current = h.facts.update(initial.id, { text: '已改期', dueAt: new Date(at).toISOString(), deliveryVersion: 1 }, new Date(at))!
    const revisedId = reminderOutboundId(current)
    const revisedMessage = { id: revisedId, channel, kind: 'notice', text: reminderText(current) } as const
    const getFact = (id: string) => h.facts.get(id)
    expect(allowsStoredLegacyNoticeDelivery(h.ctx.deployment.stateDir, {
      ...revisedMessage, id: initialId, text: reminderText(initial),
    }, getFact)).toBe(false)
    h.store.revokeGrant(approval.scopeId, approval.grantId, now)

    const reopened = h.restart()
    notifyFact(h.ctx, h.facts, current, undefined, principal, attempt => reopened.handle(attempt), at)
    expect(h.ctx.notify).toHaveBeenCalledOnce()
    expect(h.outbox.status(revisedId)).toBeUndefined()
    expect(h.facts.get(initial.id)?.status).toBe('due')
    expect(allowsStoredLegacyNoticeDelivery(h.ctx.deployment.stateDir, revisedMessage, getFact)).toBe(false)
    expect(allowsStoredLegacyNoticeDelivery(h.ctx.deployment.stateDir, {
      ...revisedMessage, id: reminderOutboundId(current, 1),
    }, getFact)).toBe(false)

    const reconcile = new LegacyNoticeHandoff(h.store, id => h.outbox.status(id), id => h.outbox.withdraw(id), getFact)
    reconcile.reconcile(at)
    expect(h.outbox.status(initialId)).toBeUndefined()
    const nextGrant = h.store.putGrant({ ...originalGrant, id: 'new-grant' })
    expect(reopened.enroll(current, { ...approval, grantId: nextGrant.id }, at)).toBe(revisedId)
    expect(allowsStoredLegacyNoticeDelivery(h.ctx.deployment.stateDir, revisedMessage, getFact)).toBe(false)
    notifyFact(h.ctx, h.facts, current, undefined, principal, attempt => reopened.handle(attempt), at)
    expect(h.ctx.notify).toHaveBeenCalledTimes(2)
    expect(h.outbox.status(revisedId)).toBe('pending')
    expect(allowsStoredLegacyNoticeDelivery(h.ctx.deployment.stateDir, revisedMessage, getFact)).toBe(true)
  } finally { await h.close() }
})

it('validates a pending revision under managed authorization even when the receipt predates its exact enrollment', async () => {
  const h = setup(() => true)
  try {
    const fact = h.makeFact('保护已接管的私聊提醒')
    const handoff = h.handoff()
    handoff.enroll(fact, approval, now)
    notifyFact(h.ctx, h.facts, fact, undefined, principal, attempt => handoff.handle(attempt), now)

    const at = Date.now() + 1_000
    const current = h.facts.update(fact.id, { text: '新文案', dueAt: new Date(at).toISOString(), deliveryVersion: 1 }, new Date(at))!
    const id = reminderOutboundId(current)
    const stale = { id, channel, kind: 'notice', text: '先前队列里未经核准的正文' } as const
    h.outbox.send(stale)
    expect(handoff.enroll(current, approval, at)).toBe(id)
    expect(handoff.allowsDelivery(stale, at)).toBe(false)
    notifyFact(h.ctx, h.facts, current, undefined, principal, attempt => handoff.handle(attempt), at)
    expect(handoff.get(approval.scopeId, id)?.owner).toBe('v2')
    expect(handoff.allowsDelivery(stale, at)).toBe(false)
    expect(h.ctx.notify).toHaveBeenCalledOnce()
    expect(h.facts.get(fact.id)?.status).toBe('due')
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

it.each(['revoked grant', 'withdrawn confirmation'])(
  'rechecks a %s before draining a persisted legacy handoff receipt',
  async change => {
    const h = setup(() => true)
    try {
      const handoff = h.handoff()
      const approved = h.makeFact('已接管的提醒')
      const ordinary = h.makeFact('普通旧提醒')
      const stillAuthorized = h.makeFact('授权仍有效的提醒')
      const approvedId = handoff.enroll(approved, approval, now)
      const ordinaryId = reminderOutboundId(ordinary)
      const otherConfirmationId = 'confirmed-other'
      h.store.appendEvidence({ id: otherConfirmationId, scopeId: approval.scopeId, sourceKey: 'manual',
        externalId: otherConfirmationId, kind: 'confirmation', receivedAt: now })
      const originalGrant = h.store.getGrant(approval.scopeId, approval.grantId)!
      const otherGrant = h.store.putGrant({ ...originalGrant, id: 'grant-other', confirmationEvidenceId: otherConfirmationId })
      const stillAuthorizedId = handoff.enroll(stillAuthorized, { ...approval, grantId: otherGrant.id }, now)
      h.effects.start()
      for (const fact of [approved, ordinary, stillAuthorized]) {
        notifyFact(h.ctx, h.facts, fact, undefined, principal, attempt => handoff.handle(attempt), now)
      }
      await h.outbox.sent()
      expect(h.dsh.receipts.get(approvedId)).toMatchObject({ status: 'pending', channel })
      expect(h.dsh.receipts.get(ordinaryId)).toMatchObject({ status: 'pending', channel })
      expect(h.dsh.receipts.get(stillAuthorizedId)).toMatchObject({ status: 'pending', channel })
      expect(handoff.get(approval.scopeId, approvedId)).toMatchObject({ state: 'submitted', owner: 'v2' })

      const nowAfterPause = Date.now()
      if (change === 'revoked grant') h.store.revokeGrant(approval.scopeId, approval.grantId, nowAfterPause)
      else h.store.withdrawEvidence(approval.scopeId, 'confirmed', nowAfterPause)
      const reopened = h.restart()
      // The DSH queue resumes its own work before the periodic Kairos handoff reconciliation.
      await h.restartDelivery()
      expect(h.outbox.status(approvedId)).toBe('pending')
      expect(h.outbox.status(ordinaryId)).toBe('pending')
      expect(h.outbox.status(stillAuthorizedId)).toBe('pending')
      const fetchBridge = vi.fn<typeof fetch>(async () => Response.json({ ok: true }))
      vi.stubGlobal('fetch', fetchBridge)
      try {
        h.effects.start()
        await h.outbox.sent()
        expect(h.dsh.receipts.get(approvedId)).toMatchObject({ status: 'dropped', dropped: { reason: 'channelGone' } })
        expect(h.dsh.receipts.get(ordinaryId)).toMatchObject({ status: 'sent', channel })
        expect(h.dsh.receipts.get(stillAuthorizedId)).toMatchObject({ status: 'sent', channel })
        expect(fetchBridge).toHaveBeenCalledTimes(2)
        const actualDeliveries = fetchBridge.mock.calls.map(([url, init]) => {
          expect(url).toBe(INBOX_SEND_URL)
          expect(init?.method).toBe('POST')
          return JSON.parse(String(init?.body))
        })
        expect(actualDeliveries).toEqual([
          { id: ordinaryId, userId: principal.feishuUserId, text: reminderText(ordinary) },
          { id: stillAuthorizedId, userId: principal.feishuUserId, text: reminderText(stillAuthorized) },
        ])
        reopened.reconcile(nowAfterPause)
        expect(reopened.get(approval.scopeId, approvedId)).toMatchObject({ state: 'dropped', owner: 'v2' })
      } finally { vi.unstubAllGlobals() }
    } finally { await h.close() }
  },
)
