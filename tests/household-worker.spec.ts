import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Effects } from '@upstream/app/effects.ts'
import { Outbox } from '@upstream/app/outbox.ts'
import { sourceContextOf } from '@upstream/app/source-context.ts'
import { Store } from '@upstream/app/store.ts'
import { Engine, type Trigger } from '@upstream/core/index.ts'
import { Commands } from '@upstream/infra/commands.ts'
import { HealthBoard } from '@upstream/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '@upstream/policy.ts'
import { SourceRegistry } from '@upstream/sources/registry.ts'
import type { OutboundMessage, RuntimeLike } from '../src/contracts.ts'
import { HouseholdWorker } from '../src/household-worker.ts'

const source = 'kairos-home'
const at = Date.parse('2026-12-29T08:00:00+08:00')
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'home-worker-'))
  const store = new Store(join(directory, 'test.sqlite'))
  const health = new HealthBoard()
  const effects = new Effects(store, health)
  const sources = new SourceRegistry(() => store.settings(), health)
  const deployment = { stateDir: directory }
  const commands = new Commands(() => deployment as never, {}, new AbortController().signal)
  const outbox = new Outbox({ store, effects, commands, sources, paused: () => false })
  store.saveSettings(SettingsSchema.parse({
    policy: { sources: { [source]: { allowed: [{ id: 'parent', name: 'Kairos Home' }] } } },
  }))
  const policy = () => settingsPolicy(store.settings(), sources)
  const engine = new Engine({
    repo: store, scope: sources, policy, outbox, now: () => new Date(at).toISOString(),
    assessor: { request: async () => {} },
    executor: { start: async () => {}, deliver: async () => {}, stop: async () => {} },
    prepareTicket: t => ({ ...t, execution: { directory, name: 'isolated', assignment: 'offline fixture' } }),
  })
  const receive = vi.fn((t: Trigger) => engine.receive(t))
  const ctx = sourceContextOf({
    store, engine, outbox, sources, commands, deployment: deployment as never,
    ready: Promise.resolve(), configured: () => true, receive,
  }, { kind: source, health: [] })
  const host = { sources, context: () => ctx, sessions: { prompt: vi.fn() } }
  const id = randomUUID()
  const trusted = new Set<string>([id])
  const deliver = vi.fn((_id: string, _message: OutboundMessage) => {})
  const worker = new HouseholdWorker(host as unknown as RuntimeLike, id => trusted.has(id), deliver)
  const dispose = worker.install()
  onTestFinished(async () => {
    await effects.drain()
    dispose()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const accept = (trigger: Trigger) => {
    const ticket = engine.decide(trigger.id, { kind: 'accept', title: '检索', scope: '查询材料',
      reason: '家长明确请求', acknowledgement: '稍后回复' }).ticketId!
    engine.assignmentStarted(ticket, store.tickets.get(ticket)!.assignments[0]!.id)
    return ticket
  }
  return { id, trusted, host, store, effects, sources, policy, engine, commands, outbox, receive, deliver, worker, dispose, accept }
}

it('routes one parent request over a dedicated thread and delivers the acknowledged worker result through the native Outbox', async () => {
  const h = setup()
  const text = '研究一下几种不同的跳绳材质'
  expect(h.sources.instance(source)?.enabled).toBe(true)
  expect(await h.worker.submit(h.id, text, at)).toBe(true)
  const trigger = h.receive.mock.calls[0]![0]
  expect(trigger).toMatchObject({
    source, threads: [{ source, id: h.id }], human: true, actor: { source, id: 'parent' }, addressed: 'direct',
    at: new Date(at).toISOString(), meta: { kind: 'home_task', requestId: h.id },
    channel: { source, thread: source + ':' + h.id, address: { requestId: h.id } },
  })
  expect(JSON.parse(trigger.text.split('\n').at(-1)!)).toEqual({ text })
  expect(JSON.stringify(trigger)).not.toMatch(/bridgeUrl|esp32|feishu|turnId|deviceId|runId|history/i)
  const ticketId = h.accept(trigger)
  expect(h.store.tickets.get(ticketId)?.mandate.strength).toBe('explicit')
  h.engine.report(ticketId, { state: 'ready', summary: '材料对比' })
  const result = h.engine.reply({ purpose: 'result', ticketId, text: '材料对比' })
  expect(h.outbox.status(result.id)).toBe('pending')
  h.effects.start()
  await h.outbox.sent()
  expect(h.outbox.status(result.id)).toBe('sent')
  expect(h.deliver.mock.calls).toMatchObject([
    [h.id, { kind: 'acknowledgement', text: '稍后回复', ticketId }],
    [h.id, { kind: 'reply', text: '材料对比', ticketId }],
  ])
  h.engine.reply({ purpose: 'result', ticketId, text: '材料对比' })
  await h.outbox.sent()
  expect(h.deliver).toHaveBeenCalledTimes(2)
  expect(h.host.sessions.prompt).not.toHaveBeenCalled()
})

it('restricts source policy, scope and active binding independently', async () => {
  const h = setup()
  const allowed = [{ id: 'parent' }]
  expect(h.sources.validatePolicy({ [source]: { allowed } })[source]?.allowed).toEqual(allowed)
  for (const other of [[{ id: 'anyone' }], [...allowed, ...allowed]]) {
    expect(() => h.sources.validatePolicy({ [source]: { allowed: other } })).toThrow()
  }
  expect(h.sources.scope({ source, meta: { kind: 'voice', requestId: h.id } }).listened).toBe(false)
  expect(h.sources.scope({ source, meta: { kind: 'home_task', requestId: randomUUID() } }).listened).toBe(false)
  expect(await h.worker.submit(h.id, '请调查', at)).toBe(true)
  const t = h.receive.mock.calls[0]![0]
  const thread = h.store.threads.get(t.channel!.thread)!
  const gate = (trigger: Trigger) => h.policy().gate(trigger, thread, [])
  expect(gate(t)).toMatchObject({ admissible: true, strength: 'explicit' })
  expect(gate({ ...t, actor: { source, id: 'other' } }).admissible).toBe(false)
  expect(gate({ ...t, addressed: undefined }).admissible).toBe(false)
  expect(gate({ ...t, human: false }).admissible).toBe(false)
  expect(await h.worker.submit(h.id, '重复提交', at)).toBe(false)
  h.store.saveSettings(SettingsSchema.parse({}))
  expect(h.sources.channelAllowed(t.channel!)).toBe(false)
  expect(await h.worker.submit(h.id, '缺少名单', at)).toBe(false)
  h.store.saveSettings(SettingsSchema.parse({ sources: { [source]: { enabled: false, config: {} } },
    policy: { sources: { [source]: { allowed } } } }))
  expect(await h.worker.submit(h.id, '请调查', at)).toBe(false)
  expect(h.receive).toHaveBeenCalledTimes(2)
  expect(h.host.sessions.prompt).not.toHaveBeenCalled()
})

it('fails closed before receipt and at dispatch, rejects cross-ticket or cross-request routing, and respects disposal', async () => {
  const h = setup()
  expect(await h.worker.submit(randomUUID(), '未委派', at)).toBe(false)
  expect(await h.worker.submit(h.id, ' ', at)).toBe(false)
  expect(await h.worker.submit(h.id, '无有效时间', NaN)).toBe(false)
  expect(h.receive).not.toHaveBeenCalled()
  expect(await h.worker.submit(h.id, '第一个任务', at)).toBe(true)
  const other = randomUUID()
  h.trusted.add(other)
  expect(await h.worker.submit(other, '第二个任务', at)).toBe(true)
  const [first, second] = h.receive.mock.calls.map(([trigger]) => trigger)
  const ticketId = h.accept(first!)
  const channel = first!.channel!
  const message = { id: 'fixture', kind: 'reply' as const, channel, ticketId, text: '第一个结果' }
  const send = h.sources.kind(source)!.channel!.send
  for (const wrong of [
    { ...channel, source: 'kairos-esp32' }, { ...channel, thread: second!.channel!.thread },
    { ...channel, address: { ...channel.address, gateway: 'not-used' } }, second!.channel!,
  ]) expect(await send({ commands: h.commands }, { ...message, channel: wrong })).toBe('gone')
  expect(await send({ commands: h.commands }, { ...message, ticketId: undefined })).toBe('gone')
  h.engine.attach(ticketId, second!.id)
  expect(await send({ commands: h.commands }, message)).toBe('gone')
  const mandate = h.store.tickets.get(ticketId)!.mandate
  expect(h.policy().revalidate(mandate)).toBe(true)
  h.trusted.delete(h.id)
  expect(h.policy().revalidate(mandate)).toBe(false)
  expect(h.sources.channelAllowed(channel)).toBe(false)
  expect(await send({ commands: h.commands }, message)).toBe('gone')
  h.effects.start()
  await h.outbox.sent()
  expect(h.deliver).not.toHaveBeenCalled()
  h.dispose()
  expect(h.sources.kind(source)).toBeUndefined()
  expect(await h.worker.submit(other, '已关闭', at)).toBe(false)
})
