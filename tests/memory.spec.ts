import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine, type Assessor, type Executor, type Thread, type Trigger } from '@upstream/core/index.ts'
import { Store } from '@upstream/app/store.ts'
import { SourceRegistry } from '@upstream/sources/registry.ts'
import { HealthBoard } from '@upstream/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '@upstream/policy.ts'
import { Commands } from '@upstream/infra/commands.ts'
import { sourceContextOf, type SourceContextDeps } from '@upstream/app/source-context.ts'
import { FactStore, factDelivery, type Fact } from '../src/facts.ts'
import { deliverCompleted, emitFact, factThreadKey, factTrigger, notifyFact, watchMemory, withdrawFactReminders } from '../src/source.ts'
import { EventStore } from '../src/events.ts'
import { MemoryGateway } from '../src/memory.ts'
import { UnitStore } from '../src/units.ts'
import { fileChannel } from '../src/channel.ts'
import { memoryKind, MEMORY_HEALTH, MEMORY_KIND } from '../src/kind.ts'
import type { SourceContextLike } from '../src/contracts.ts'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function harness(options: { admission?: 'inferred' | 'ignore'; enabled?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-memory-'))
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const admission = options.admission === undefined ? {} : { memory: { unlistedUnaddressed: options.admission } }
  store.saveSettings(SettingsSchema.parse({
    sources: { [MEMORY_KIND]: { enabled: options.enabled ?? true, config: {} } },
    policy: { sources: { [MEMORY_KIND]: { allowed: [], admission } } },
    eval: { mode: 'observe' },
  }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(memoryKind as never)
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const deployment = { stateDir: dir, repository: 'acme/widgets', branchPrefix: 'agent/', github: { login: 'kairos-bot' } }
  const outbox = {
    send: vi.fn((message: unknown) => { store.receipts.add(message as never) }),
    status: () => undefined,
    withdraw: (id: string) => { store.receipts.withdraw(id) },
  }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor, executor, outbox: outbox as never })
  const commands = new Commands(() => deployment as never, {}, new AbortController().signal)
  const receive = (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result }
  const deps = { store, engine, outbox: outbox as never, commands, sources, deployment: deployment as never,
    ready: Promise.resolve(), configured: () => true, receive } as unknown as SourceContextDeps
  const ctx = sourceContextOf(deps, { kind: MEMORY_KIND, health: [MEMORY_HEALTH] })
  const facts = new FactStore(ctx.state as never)
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, store, sources, engine, assessor, ctx, facts, outbox }
}

function gateOf(h: ReturnType<typeof harness>, fact: ReturnType<FactStore['record']>) {
  const policy = settingsPolicy(h.store.settings(), h.sources)
  return policy.gate(factTrigger(h.ctx, fact) as never, {} as Thread, [])
}

describe('memory Source', () => {
  it('withdraws an old pending Outbox receipt and persists a distinct receipt after rescheduling', () => {
    const h = harness()
    const state = h.ctx.state as ConstructorParameters<typeof FactStore>[0]
    const events = new EventStore(state)
    const units = new UnitStore(state)
    const now = new Date('2026-12-01T09:10:00Z')
    const gateway = () => new MemoryGateway(events, units, new FactStore(state), {}, fact => withdrawFactReminders(fact, h.outbox))
    const apply = (time: string, speechMode: 'auto' | 'verbatim' = 'auto') => gateway().apply({
      now,
      event: { eventKey: 'meeting', title: '评审会', time },
      services: [{ serviceKey: 'reminder', subject: '评审会', text: '五分钟后有会', speech: '五分钟后有会',
        speechMode, delivery: 'notify', dueIntent: { kind: 'before_event', minutes: 0 } }],
    })
    const first = apply('2026-12-01T17:09:20+08:00').facts[0]!
    notifyFact(h.ctx, h.facts, first)
    const staleId = 'kairos-reminder:' + first.id
    expect(h.store.receipts.get(staleId)).toMatchObject({ status: 'pending', text: expect.stringContaining('17:09:20') })
    const rescheduled = apply('2026-12-01T17:19:20+08:00').facts[0]!
    expect(rescheduled).toMatchObject({ id: first.id, status: 'waiting', deliveryVersion: 1 })
    expect(h.store.receipts.get(staleId)).toBeUndefined()
    expect(h.facts.due(now.getTime())).toEqual([])
    const restartedFacts = new FactStore(state)
    const at = Date.parse('2026-12-01T09:19:20Z')
    const due = restartedFacts.due(at)[0]!
    notifyFact(h.ctx, restartedFacts, due)
    notifyFact(h.ctx, restartedFacts, due)
    const updatedId = staleId + ':v1'
    expect(h.store.receipts.get(updatedId)).toMatchObject({ status: 'pending', text: expect.stringContaining('17:19:20') })
    expect(h.store.receipts.get(updatedId)?.text).not.toContain('五分钟后')
    expect(apply('2026-12-01T17:19:20+08:00').facts[0]).toMatchObject({ status: 'done', deliveryVersion: 1 })
    gateway().apply({ event: { eventKey: 'meeting', title: '评审会' }, services: [], now })
    expect(h.store.receipts.get(updatedId)).toBeUndefined()
  })

  it('registers, claims its health entry, and observes one memory row', () => {
    const h = harness()
    expect(h.sources.kind(MEMORY_KIND)).toBe(memoryKind)
    expect(h.store.settings().sources[MEMORY_KIND]).toMatchObject({ enabled: true })
    expect(h.sources.scope({ source: MEMORY_KIND, meta: {} })).toEqual({ listened: true, observed: true, row: 'memory' })
    expect(h.ctx.deployment.stateDir).toBe(h.dir)
  })

  it('admits a senderless fact as inferred only after the memory row is set to inferred', () => {
    const h = harness({ admission: 'inferred' })
    const fact = h.facts.record({ subject: '买水', text: '家里的水喝完了，需要采购' })
    const gate = gateOf(h, fact)
    expect(gate).toMatchObject({
      admissible: true,
      strength: 'inferred',
      basis: { via: 'admission', cell: 'unlistedUnaddressed', row: 'memory', observation: { mode: 'observe' } },
    })
  })

  it('filters a fact with the default admission and records why', () => {
    const h = harness()
    const fact = h.facts.record({ subject: '买水', text: '家里的水喝完了' })
    const gate = gateOf(h, fact)
    expect(gate).toEqual({ admissible: false, reason: 'admission_ignored' })
  })

  it('turns a due fact into one stored trigger and marks it done', async () => {
    const h = harness({ admission: 'inferred' })
    const fact = h.facts.record({ subject: '周五评审会', text: '周五 14:00 评审，需要准备材料' })
    const result = await emitFact(h.ctx, h.facts, fact)
    expect(result).toBe('stored')
    const trigger = factTrigger(h.ctx, fact)
    expect(h.store.triggers.get(trigger.id)).toBeDefined()
    expect(h.facts.get(fact.id)).toMatchObject({ status: 'done', emissions: 1 })
    const thread = h.store.threads.get(factThreadKey(fact))
    expect(thread?.meta.label).toContain('周五评审会')
    const facts = thread?.meta.facts as Record<string, { value: string }> | undefined
    expect(facts?.subject.value).toBe('周五评审会')
  })

  it('treats a replayed fact trigger as a duplicate', async () => {
    const h = harness({ admission: 'inferred' })
    const fact = h.facts.record({ subject: '买水', text: '家里的水喝完了' })
    const first = await h.ctx.receive(factTrigger(h.ctx, fact) as never)
    const second = await h.ctx.receive(factTrigger(h.ctx, fact) as never)
    expect(first).toBe('stored')
    expect(second).toBe('duplicate')
  })

  it('records a filtered attempt instead of losing the fact when the Source is disabled', async () => {
    const h = harness({ enabled: false })
    const fact = h.facts.record({ subject: '买水', text: '家里的水喝完了', dueAt: new Date(Date.now() - 1_000).toISOString() })
    const result = await emitFact(h.ctx, h.facts, fact)
    expect(result).toBe('filtered')
    expect(h.facts.get(fact.id)).toMatchObject({ status: 'due', attempts: 1 })
    const disposition = h.store.triggers.disposition(factTrigger(h.ctx, fact).id)
    expect(disposition?.filtered?.code).toBe('source_disabled')
  })

  it('delivers a completed ticket summary once through the fact channel', () => {
    const map = new Map<string, unknown>()
    const state = {
      get: <V,>(key: string) => map.get(key) as V | undefined,
      set: <V,>(key: string, value: V | undefined) => { if (value === undefined) map.delete(key); else map.set(key, value) },
      keys: (prefix: string) => [...map.keys()].filter(key => key.startsWith(prefix)),
    }
    const fact: Fact = {
      id: 'f1', kind: 'need', subject: '家里的水喝完了', text: '需要采购', status: 'done',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', attempts: 0, emissions: 1,
    }
    const sent: unknown[] = []
    const thread = factThreadKey(fact)
    const ctx = {
      deployment: { stateDir: 'C:/tmp' },
      state,
      threads: {
        get: (key: string) => key === thread ? { subscriptions: ['t1'] } : undefined,
        describe: () => {},
      },
      triggers: {
        latest: (key: string) => {
          expect(key).toBe(thread)
          return { channel: { source: MEMORY_KIND, thread, address: { dir: 'C:/tmp/out' } } }
        },
      },
      tickets: {
        get: (id: string) => id === 't1'
          ? { id, ended: { outcome: 'completed' }, assignments: [{ report: { summary: '已完成' } }] }
          : undefined,
      },
      notify: (message: unknown) => { sent.push(message) },
    } as unknown as SourceContextLike
    deliverCompleted(ctx, fact)
    deliverCompleted(ctx, fact)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ id: 'kairos-result:t1', kind: 'reply', text: '已完成', ticketId: 't1' })
  })

  it('never sends a completed ticket result back to the origin group when the owner is bound', () => {
    const map = new Map<string, unknown>()
    const state = {
      get: <V,>(key: string) => map.get(key) as V | undefined,
      set: <V,>(key: string, value: V | undefined) => { if (value === undefined) map.delete(key); else map.set(key, value) },
      keys: (prefix: string) => [...map.keys()].filter(key => key.startsWith(prefix)),
    }
    const fact: Fact = {
      id: 'ticket-origin-group', kind: 'task', subject: '交付件', text: '交付件', status: 'done',
      delivery: 'ticket', audience: 'origin_thread',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', attempts: 0, emissions: 1,
    }
    const sent: Array<{ channel?: { address?: { userId?: string; chatId?: string } } }> = []
    const thread = factThreadKey(fact)
    const ctx = {
      deployment: { stateDir: 'C:/tmp' },
      state,
      threads: {
        get: (key: string) => key === thread ? { subscriptions: ['t1'] } : undefined,
        describe: () => {},
      },
      triggers: {
        latest: () => ({ channel: { source: 'kairos-inbox', thread: 'oc_group', address: { chatId: 'oc_group' } } }),
      },
      tickets: {
        get: (id: string) => id === 't1'
          ? { id, ended: { outcome: 'completed' }, assignments: [{ report: { summary: '已完成' } }] }
          : undefined,
      },
      notify: (message: { channel?: { address?: { userId?: string; chatId?: string } } }) => { sent.push(message) },
    } as unknown as SourceContextLike
    deliverCompleted(ctx, fact, undefined, undefined, { feishuUserId: 'ou_owner' })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.channel?.address?.userId).toBe('ou_owner')
    expect(sent[0]?.channel?.address?.chatId).toBeUndefined()
  })

  it('attaches documents and tables from a completed ticket workspace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kairos-deliverable-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'report.md'), '# 报告')
    writeFileSync(join(dir, 'table.xlsx'), 'xlsx')
    writeFileSync(join(dir, '_helper.js'), 'not a deliverable')
    writeFileSync(join(dir, 'notes.json'), '{}')

    const map = new Map<string, unknown>()
    const fact: Fact = {
      id: 'f2', kind: 'need', subject: '整理报告', text: '需要报告', status: 'done',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', attempts: 0, emissions: 1,
    }
    const sent: { attachments?: { name: string }[] }[] = []
    const thread = factThreadKey(fact)
    const ctx = {
      deployment: { stateDir: dir },
      state: {
        get: <V,>(key: string) => map.get(key) as V | undefined,
        set: <V,>(key: string, value: V | undefined) => { if (value === undefined) map.delete(key); else map.set(key, value) },
        keys: (prefix: string) => [...map.keys()].filter(key => key.startsWith(prefix)),
      },
      threads: {
        get: (key: string) => key === thread ? { subscriptions: ['t2'] } : undefined,
        describe: () => {},
      },
      triggers: {
        latest: () => ({ channel: { source: MEMORY_KIND, thread, address: { dir: join(dir, 'kairos-outbox') } } }),
      },
      tickets: {
        get: (id: string) => id === 't2'
          ? { id, ended: { outcome: 'completed' }, execution: { directory: dir }, assignments: [{ report: { summary: '报告和表格已生成' } }] }
          : undefined,
      },
      notify: (message: { attachments?: { name: string }[] }) => { sent.push(message) },
    } as unknown as SourceContextLike

    deliverCompleted(ctx, fact)
    deliverCompleted(ctx, fact)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.attachments?.map(item => item.name)).toEqual(['report.md', 'table.xlsx'])
  })

  it('sends a due reminder directly without creating a trigger', () => {
    const h = harness()
    const fact = h.facts.record({
      subject: '打印合同',
      text: '明天 15:00 打印合同',
      dueAt: new Date(Date.now() - 1_000).toISOString(),
      delivery: 'notify',
    })
    expect(factDelivery(fact)).toBe('notify')
    expect(notifyFact(h.ctx, h.facts, fact)).toBe('sent')
    expect(h.outbox.send).toHaveBeenCalledTimes(1)
    expect(h.outbox.send.mock.calls[0]?.[0]).toMatchObject({
      id: `kairos-reminder:${fact.id}`,
      kind: 'notice',
      channel: { source: MEMORY_KIND, thread: factThreadKey(fact), address: { dir: join(h.dir, 'kairos-outbox') } },
    })
    expect(h.facts.get(fact.id)?.status).toBe('done')
    expect(h.ctx.state.get<boolean>(`kairos-memory:notified:${fact.id}`)).toBe(true)
    expect(h.store.triggers.get(factTrigger(h.ctx, fact).id)).toBeUndefined()
    expect(notifyFact(h.ctx, h.facts, fact)).toBe('sent')
    expect(h.outbox.send).toHaveBeenCalledTimes(1)
  })

  it('keeps a reminder retryable when its channel fails', () => {
    const h = harness()
    const fact = h.facts.record({
      subject: '打印合同',
      text: '明天 15:00 打印合同',
      dueAt: new Date(Date.now() - 1_000).toISOString(),
      delivery: 'notify',
    })
    vi.spyOn(h.ctx, 'notify').mockImplementation(() => { throw new Error('channel offline') })
    expect(notifyFact(h.ctx, h.facts, fact)).toBe('failed')
    expect(h.facts.get(fact.id)).toMatchObject({ status: 'due', attempts: 1 })
  })

  it('watches a due notify fact without handing it to the engine', async () => {
    const h = harness()
    const fact = h.facts.record({
      subject: '打印合同',
      text: '明天 15:00 打印合同',
      dueAt: new Date(Date.now() - 1_000).toISOString(),
      delivery: 'notify',
    })
    const receive = vi.spyOn(h.ctx, 'receive')
    const controller = new AbortController()
    const watching = watchMemory({ ctx: h.ctx, facts: h.facts, signal: controller.signal, intervalMs: 10 })
    try {
      await vi.waitFor(() => expect(h.outbox.send).toHaveBeenCalledTimes(1), { interval: 10 })
    } finally {
      controller.abort()
      await watching
    }
    expect(receive).not.toHaveBeenCalled()
    expect(h.outbox.send).toHaveBeenCalledTimes(1)
    expect(h.facts.get(fact.id)?.status).toBe('done')
  })
})

describe('FactStore', () => {
  function mapState() {
    const map = new Map<string, unknown>()
    return {
      get: <V,>(key: string) => map.get(key) as V | undefined,
      set: <V,>(key: string, value: V | undefined) => { if (value === undefined) map.delete(key); else map.set(key, value) },
      keys: (prefix: string) => [...map.keys()].filter(key => key.startsWith(prefix)),
    }
  }

  it('waits for dueAt, retries a blocked fact after five minutes, and cancels without emitting', () => {
    const store = new FactStore(mapState())
    const due = Date.now() + 3_600_000
    const fact = store.record({ kind: 'schedule', subject: '评审', text: '周五 14:00', dueAt: new Date(due).toISOString() })
    expect(fact.status).toBe('waiting')
    expect(store.due()).toHaveLength(0)
    expect(store.due(due + 1)).toHaveLength(1)
    store.attempt(fact.id, new Date(due + 2))
    expect(store.due(due + 3)).toHaveLength(0)
    expect(store.due(due + 2 + 5 * 60_000)).toHaveLength(1)
    const cancelled = store.cancel(fact.id)
    expect(cancelled?.status).toBe('cancelled')
    expect(store.due(due + 2 + 10 * 60_000)).toHaveLength(0)
  })

  it('stores a fact without a due time and never turns it into a reminder', () => {
    const store = new FactStore(mapState())
    const fact = store.record({ subject: '常喝无糖茶', text: '用户偏好无糖茶' })
    expect(fact.status).toBe('stored')
    expect(store.due()).toHaveLength(0)
    expect(store.list()).toHaveLength(1)
  })

  it('marks an emitted fact done and counts emissions', () => {
    const store = new FactStore(mapState())
    const fact = store.record({ subject: '买水', text: '水喝完了', dueAt: new Date(Date.now() - 1_000).toISOString() })
    expect(store.due()).toHaveLength(1)
    expect(store.markEmitted(fact.id)?.status).toBe('done')
    expect(store.due()).toHaveLength(0)
    expect(store.list()).toHaveLength(1)
  })

  it('defaults delivery to ticket and keeps an explicit notify', () => {
    const store = new FactStore(mapState())
    const ticket = store.record({ subject: '评审材料', text: '准备评审材料' })
    const reminder = store.record({ subject: '打印合同', text: '15:00 打印合同', delivery: 'notify' })
    expect(factDelivery(ticket)).toBe('ticket')
    expect(factDelivery(reminder)).toBe('notify')
  })
})

describe('file Channel', () => {
  it('writes one JSON file per message id and accepts a replay as already sent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kairos-outbox-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const channel = fileChannel()
    const message = { id: 'ticket-1:reply-1', channel: { source: MEMORY_KIND, thread: 't', address: { dir } }, text: '做好了', kind: 'reply' as const }
    await channel.send({ commands: {} } as never, message)
    await channel.send({ commands: {} } as never, message)
    const files = readdirSync(dir)
    expect(files).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(dir, files[0]!), 'utf8'))).toMatchObject({ id: message.id, text: '做好了' })
    expect(channel.allowed?.({ dir }, {})).toBe(true)
    expect(channel.allowed?.({}, {})).toBe(false)
  })
})
