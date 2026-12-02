import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Effects } from '@upstream/app/effects.ts'
import { Outbox } from '@upstream/app/outbox.ts'
import { sourceContextOf, type SourceContextDeps } from '@upstream/app/source-context.ts'
import { Store } from '@upstream/app/store.ts'
import { Commands } from '@upstream/infra/commands.ts'
import { HealthBoard } from '@upstream/infra/health.ts'
import { SourceRegistry } from '@upstream/sources/registry.ts'
import { createLocalNoticeTransport, createNoticeChannel, LOCAL_NOTICE_CHANNEL, NOTICE_KIND, submitNotice } from '../src/memory-v2/channel.ts'
import { MemoryRuntime, type NoticeAction } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { TerminalRoutes } from '../src/memory-v2/terminal-routes.ts'

const idFor = (digit: string) => `kairos-v2:${digit.repeat(64)}`
const local: NoticeAction = {
  id: idFor('a'), scopeId: 'home', intentId: 'intent', revision: 1, recipientId: 'member',
  channel: LOCAL_NOTICE_CHANNEL, text: '这是一条主动提醒',
}

it('routes only registered notice messages to the local sink through DSH SourceContext and Outbox', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-action-outbox-'))
  const deliveryDir = join(dir, 'deliveries')
  mkdirSync(deliveryDir)
  const store = new Store(join(dir, 'dsh.sqlite'))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  const tick = Date.parse('2026-12-02T08:00:00Z')
  const effects = new Effects(store, board, () => tick)
  const deployment = { stateDir: dir } as SourceContextDeps['deployment']
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const outbox = new Outbox({ store, effects, sources, commands, paused: () => false })
  const trusted = new Map<string, NoticeAction>([
    [local.id, local],
    [idFor('b'), { ...local, id: idFor('b'), channel: 'physical-speaker' }],
    [idFor('c'), { ...local, id: idFor('c') }],
  ])
  const validateDelivery = vi.fn((id: string, routeId: string, text: string) => {
    const action = trusted.get(id)
    return id === routeId && action?.text === text ? action : undefined
  })
  const markDelivered = vi.fn()
  const transport = vi.fn(createLocalNoticeTransport(deliveryDir))
  const ready = Promise.withResolvers<boolean>()
  const beforeDelivery = vi.fn(() => ready.promise)
  const kind = createNoticeChannel({ validateDelivery, markDelivered }, transport, () => tick, beforeDelivery)
  const unregister = sources.register(kind as never)
  const ctx = sourceContextOf({
    store, outbox, commands, sources, deployment,
    engine: { bindThread: () => {}, threadClosed: () => {} },
    ready: Promise.resolve(), configured: () => true,
    receive: () => { throw new Error('Unexpected inbound trigger') },
  }, kind)

  try {
    expect(submitNotice(ctx, local)).toBe('submitted')
    expect(submitNotice(ctx, local)).toBe('submitted')
    expect(store.receipts.get(local.id)).toMatchObject({
      status: 'pending', channel: { source: NOTICE_KIND, thread: local.id, address: { routeId: local.id } },
    })
    submitNotice(ctx, trusted.get(idFor('b'))!)
    submitNotice(ctx, { ...local, id: idFor('c'), text: 'Altered text' })
    submitNotice(ctx, { ...local, id: idFor('d') })
    const mismatchedRouteId = idFor('e')
    ctx.notify({ id: mismatchedRouteId, kind: 'notice', text: local.text,
      channel: { source: NOTICE_KIND, thread: mismatchedRouteId, address: { routeId: local.id } },
    })
    const nativeReplyId = idFor('f')
    ctx.notify({ id: nativeReplyId, kind: 'reply', text: local.text,
      channel: { source: NOTICE_KIND, thread: nativeReplyId, address: { routeId: nativeReplyId } },
    })

    effects.start()
    await vi.waitFor(() => expect(beforeDelivery).toHaveBeenCalled())
    expect(validateDelivery).not.toHaveBeenCalled()
    expect(transport).not.toHaveBeenCalled()
    ready.resolve(true)
    await outbox.sent()
    expect(store.receipts.get(local.id)?.status).toBe('sent')
    for (const digit of ['b', 'c', 'd', 'e', 'f']) {
      expect(store.receipts.get(idFor(digit))).toMatchObject({ status: 'dropped', dropped: { reason: 'channelGone' } })
    }
    expect(validateDelivery).toHaveBeenCalledTimes(4)
    expect(validateDelivery).toHaveBeenCalledWith(local.id, local.id, local.text, tick)
    expect(transport).toHaveBeenCalledTimes(2)
    expect(markDelivered.mock.calls).toEqual([[local.id]])
    const files = readdirSync(deliveryDir)
    expect(files).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(deliveryDir, files[0]!), 'utf8'))).toEqual({
      id: local.id, scopeId: local.scopeId, recipientId: local.recipientId, text: local.text,
    })
  } finally {
    ready.resolve(false)
    await effects.drain()
    unregister()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('treats a replay after a local sink restart as the same delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-action-replay-'))
  try {
    expect(await createLocalNoticeTransport(dir)(local)).toBe('sent')
    expect(await createLocalNoticeTransport(dir)(local)).toBe('sent')
    expect(await createLocalNoticeTransport(dir)({ ...local, recipientId: 'another-recipient' })).toBe('gone')
    expect(readdirSync(dir)).toHaveLength(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('pins the original external route and keeps ambiguous transport responses from being retried', async () => {
  const db = new MemoryStore(':memory:')
  const dir = mkdtempSync(join(tmpdir(), 'kairos-external-outbox-'))
  const dsh = new Store(join(dir, 'dsh.sqlite'))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => dsh.settings(), board)
  const at = Date.parse('2026-12-02T08:00:00Z')
  const effects = new Effects(dsh, board, () => at)
  const deployment = { stateDir: dir } as SourceContextDeps['deployment']
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const outbox = new Outbox({ store: dsh, effects, sources, commands, paused: () => false })
  try {
    const scopeId = local.scopeId
    const recipientId = local.recipientId
    const purpose = 'office-reminders'
    const channel = 'feishu-private' as const
    db.putScope({ id: scopeId, kind: 'household', timeZone: 'Asia/Hong_Kong' })
    db.putPerson({ scopeId, id: recipientId })
    db.appendEvidence({ id: 'basis', scopeId, sourceKey: 'message', externalId: 'm1',
      kind: 'message', receivedAt: at })
    const routes = new TerminalRoutes(db, [channel])
    const original = routes.bind({ scopeId, recipientId, channel, destination: 'ou_first' })
    const runtime = new MemoryRuntime(db, 'active', undefined, routes)
    const transport = vi.fn(async () => ({ status: 'unknown' as const, detail: 'partial reply' }))
    const kind = createNoticeChannel(runtime, transport, () => at)
    sources.register(kind as never)
    const addGrant = (routeId: string, id: string) => db.putGrant({
      id, scopeId, operation: 'deliver', granteeRef: 'kairos', purpose,
      grantedByPersonId: recipientId, subjectPersonId: recipientId, confirmationEvidenceId: 'basis', validFrom: at,
      restrictions: { channels: [channel], routeIds: [routeId] },
    })
    const addIntent = (id: string) => runtime.putIntent({
      rule: { id, scope_id: scopeId, source: 'explicit_request', due_at: at },
      basisEvidenceId: 'basis', recipientId, purpose, text: local.text, channel, revision: 1, state: 'active',
    })
    addGrant(original.id, 'g1')
    addIntent('first')
    runtime.evaluateDue(at)
    await runtime.dispatchNext(action => submitNotice({ notify: message => outbox.send(message) }, action), at)
    const replacement = routes.bind({ scopeId, recipientId, channel, destination: 'ou_second' })
    addGrant(replacement.id, 'g2')
    addIntent('second')
    runtime.evaluateDue(at)
    await runtime.dispatchNext(action => submitNotice({ notify: message => outbox.send(message) }, action), at)
    effects.start()
    await outbox.sent()
    const [first, second] = runtime.listActions(scopeId)
    expect(first?.status).toBe('canceled')
    expect(second?.status).toBe('unknown')
    expect(transport).toHaveBeenCalledTimes(1)
    expect(transport).toHaveBeenCalledWith(expect.objectContaining({ terminal: { id: replacement.id, revision: replacement.revision } }))
    expect(dsh.receipts.get(second!.action.id)?.status).toBe('dropped')
    const { action } = second!
    expect(runtime.validateDelivery(action.id, action.id, action.text, at)).toBeUndefined()
    expect(runtime.listActions(scopeId)[1]?.status).toBe('unknown')
  } finally {
    await effects.drain()
    dsh.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
