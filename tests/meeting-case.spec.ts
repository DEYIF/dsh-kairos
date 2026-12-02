import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AvailabilityStore, nextAvailableAt } from '../src/availability.ts'
import type { RuntimeLike, SourceContextLike } from '../src/contracts.ts'
import { FactStore } from '../src/facts.ts'
import type { Fact } from '../src/facts.ts'
import { ReportStore } from '../src/reports.ts'
import { deliverCompleted, speechText, watchMemory } from '../src/source.ts'
import { EventStore } from '../src/events.ts'
import { UnitStore } from '../src/units.ts'
import { resolveTime } from '../src/time.ts'
import { readWorkspaceText, searchWorkspace } from '../src/workspace.ts'
import { tools } from '../src/tools.ts'

function state() {
  const values = new Map<string, unknown>()
  return {
    values,
    get<V>(key: string): V | undefined { return values.get(key) as V | undefined },
    set<V>(key: string, value: V | undefined): void {
      if (value === undefined) values.delete(key)
      else values.set(key, value)
    },
    keys(prefix: string): string[] { return [...values.keys()].filter(key => key.startsWith(prefix)) },
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for condition')
}

describe('availability', () => {
  it('finds the next free slot after a busy interval plus buffer', () => {
    const store = new AvailabilityStore(state())
    store.record({ title: '会议', startAt: '2026-12-01T14:00:00.000Z', endAt: '2026-12-01T16:00:00.000Z', source: 'manual' })
    const at = '2026-12-01T14:30:00.000Z'
    expect(store.nextAvailableAt(at)).toBe('2026-12-01T16:10:00.000Z')
    expect(nextAvailableAt(store.list(), '2026-12-01T13:40:00.000Z')).toBe('2026-12-01T13:40:00.000Z')
  })

  it('stores, renders, and cancels a global busy interval', () => {
    const store = new AvailabilityStore(state())
    const busy = store.record({ title: '项目讨论会', startAt: '2026-12-01T14:00:00.000Z', endAt: '2026-12-01T16:00:00.000Z', source: 'manual' })
    expect(store.busy('2026-12-01T14:30:00.000Z')).toHaveLength(1)
    expect(store.render(new Date('2026-12-01T14:30:00.000Z'))).toContain('项目讨论会')
    store.cancel(busy.id)
    expect(store.busy('2026-12-01T14:30:00.000Z')).toHaveLength(0)
  })

  it('keeps the buffer after an interval that starts during the previous buffer', () => {
    const store = new AvailabilityStore(state())
    store.record({ title: '会议', startAt: '2026-12-01T14:00:00Z', endAt: '2026-12-01T14:20:00Z' })
    store.record({ title: '问答', startAt: '2026-12-01T14:22:00Z', endAt: '2026-12-01T14:25:00Z' })
    expect(store.nextAvailableAt('2026-12-01T14:10:00Z')).toBe('2026-12-01T14:35:00.000Z')
  })
})

describe('shared scheduling intents', () => {
  const origin = { kind: 'observation', id: 'original-speech' } as const
  const timeContext = {
    timeZone: 'Asia/Hong_Kong',
    findOrigin: (reference: { id: string }) => reference.id === origin.id ? '2026-12-01T17:04:20+08:00' : undefined,
  }

  it('runs the Router schema with a late utterance, preserves separate event and reminder times and refuses unknown anchors', async () => {
    const values = state()
    const facts = new FactStore(values)
    const events = new EventStore(values)
    const units = new UnitStore(values)
    const availability = new AvailabilityStore(values)
    const registry = tools(facts, events, units, undefined, undefined, undefined, { timeContext, availability })
    const run = (name: string, input: unknown) => {
      const tool = registry.find(item => item.name === name)!
      return tool.execute(tool.schema.parse(input), undefined)
    }
    vi.setSystemTime(new Date('2026-12-01T09:13:00Z'))
    try {
      const eventInput = {
        eventKey: 'meeting', title: '评审会', timeIntent: { kind: 'after_source', minutes: 5, origin },
      }
      const service = { serviceKey: 'prep', subject: '评审会', text: '五分钟后有会', speech: '五分钟后有会',
        dueIntent: { kind: 'before_event', minutes: 2 }, delivery: 'notify' }
      expect(await run('kairos_memory_apply', { event: eventInput, services: [service] })).toMatchObject({ ok: true })
      const event = events.list()[0]!
      const [fact] = facts.list()
      expect(event).toMatchObject({ time: '2026-12-01T09:09:20.000Z',
        timeDetails: { anchorAt: '2026-12-01T09:04:20.000Z', timeZone: 'Asia/Hong_Kong', intent: { origin } } })
      expect(fact).toMatchObject({ dueAt: '2026-12-01T09:07:20.000Z', status: 'due' })
      expect(speechText(fact!)).toContain('17:09:20')
      expect(speechText(fact!)).not.toContain('五分钟后')
      expect(speechText({ ...fact!, speechMode: 'verbatim' })).toBe('五分钟后有会')

      expect(await run('kairos_memory_apply', { event: { ...eventInput,
        timeIntent: { kind: 'after_source', minutes: 5, origin: { ...origin, id: 'missing' } } }, services: [service],
      })).toMatchObject({ ok: false, error: expect.stringContaining('缺少可核验') })
      expect(events.get(event.id)?.revision).toBe(event.revision)
      expect(facts.list()).toHaveLength(1)

      const startAt = { kind: 'after_source', minutes: 0, origin }
      expect(await run('kairos_availability_set', { title: '忙碌', startAt, endAt: '2026-12-01T17:15:00+08:00' }))
        .toMatchObject({ ok: true })
      expect(await run('kairos_availability_next', { from: startAt }))
        .toEqual({ ok: true, nextAvailableAt: '2026-12-01T09:25:00.000Z' })
      expect(await run('kairos_event_upsert', {
        eventKey: 'midnight', title: '跨日通话', time: '2026-12-02T00:10:00+08:00',
      })).toMatchObject({ ok: true })
      expect(await run('kairos_event_list', { onDate: '2026-12-02' }))
        .toMatchObject({ events: [{ eventKey: 'midnight', time: '2026-12-01T16:10:00.000Z' }] })
    } finally {
      vi.useRealTimers()
    }
  })

  it('resolves local dates across midnight and rejects missing and repeated DST hours', () => {
    const calendar = { kind: 'source_calendar', days: 1, localTime: '00:10', origin } as const
    expect(resolveTime(calendar, timeContext).at).toBe('2026-12-01T16:10:00.000Z')
    expect(resolveTime(calendar, { ...timeContext, timeZone: 'America/Los_Angeles' }).at).toBe('2026-12-02T08:10:00.000Z')
    const spring = { kind: 'calendar', date: '2026-03-08', localTime: '02:30', timeZone: 'America/New_York' } as const
    expect(() => resolveTime(spring)).toThrow('歧义')
    expect(() => resolveTime({ ...spring, date: '2026-11-01', localTime: '01:30' })).toThrow('歧义')
    expect(resolveTime('2026-11-01T01:30:00-05:00').at).toBe('2026-11-01T06:30:00.000Z')
    expect(() => resolveTime('2026-02-30T10:30:00Z')).toThrow('ISO-8601')
    expect(() => resolveTime('2026-12-01T17:04:20')).toThrow('ISO-8601')
  })
})

describe('workspace', () => {
  let root = ''
  afterEach(() => { if (root !== '') rmSync(root, { recursive: true, force: true }) })

  it('searches text files and refuses paths outside the workspace', () => {
    root = mkdtempSync(join(tmpdir(), 'kairos-workspace-'))
    mkdirSync(join(root, 'notes'))
    writeFileSync(join(root, 'notes', 'agent.md'), '# Agent\nDeepSeek Harness 工程实现调研\n')
    const hits = searchWorkspace(root, 'Harness')
    expect(hits[0]?.path.endsWith(join('notes', 'agent.md'))).toBe(true)
    expect(readWorkspaceText(root, 'notes/agent.md').text).toContain('DeepSeek Harness')
    expect(() => readWorkspaceText(root, '../outside.txt')).toThrow()
  })
})

describe('reports', () => {
  it('records versions and points at the latest artifact', () => {
    const store = new ReportStore(state())
    const first = store.record({ id: 'agent-report', title: 'Agent 调研', path: 'v1.md', summary: '初版' })
    const second = store.record({ id: 'agent-report', title: 'Agent 调研', path: 'v2.md', summary: '精简版' })
    expect(first.currentVersion).toBe(1)
    expect(second.currentVersion).toBe(2)
    expect(store.latestPath(second)).toMatchObject({ path: 'v2.md' })
    expect(store.list()).toHaveLength(1)
  })
})

describe('plan delivery gate', () => {
  function harness() {
    const values = state()
    const facts = new FactStore(values)
    const sent: { id: string; text: string; source: string }[] = []
    const prompts: { requestId: string; text: string }[] = []
    const ctx = {
      deployment: { stateDir: 'C:/nonexistent', configDir: 'C:/nonexistent' },
      ready: Promise.resolve(),
      configured: () => true,
      config: () => ({}),
      state: values,
      receive: vi.fn(),
      threads: { get: () => undefined, describe: () => {} },
      tickets: { get: () => undefined, open: () => [] },
      triggers: { get: () => undefined, latest: () => undefined },
      notify: (message: { id: string; text: string; channel: { source: string } }) => sent.push({ id: message.id, text: message.text, source: message.channel.source }),
      report: () => {},
    } as unknown as SourceContextLike
    const host = {
      masterId: 'master',
      sessions: {
        prompt: vi.fn(async (_sessionId: string, requestId: string, text: string) => { prompts.push({ requestId, text }) }),
      },
    } as unknown as Pick<RuntimeLike, 'masterId' | 'sessions'>
    return { values, facts, ctx, host, sent, prompts }
  }

  it('keeps the original due time, honors a hard deadline and releases a flexible reminder when busy is cancelled', async () => {
    const h = harness()
    const availability = new AvailabilityStore(h.values)
    const busy = availability.record({
      title: '在开会', startAt: '2026-12-01T09:00:00Z', endAt: '2026-12-01T09:30:00Z',
    })
    const now = new Date('2026-12-01T09:10:00Z')
    const dueAt = '2026-12-01T09:09:20.000Z'
    const flexible = h.facts.record({ subject: '普通提醒', text: '带资料', delivery: 'notify', dueAt, timing: 'flexible' }, now)
    const hard = h.facts.record({ subject: '准点提醒', text: '带电脑', delivery: 'notify', dueAt, timing: 'hard' }, now)
    const controller = new AbortController()
    vi.setSystemTime(now)
    const watcher = watchMemory({ ctx: h.ctx, facts: h.facts, signal: controller.signal, availability, intervalMs: 5 })
    try {
      await vi.waitFor(() => {
        expect(h.facts.get(flexible.id)).toMatchObject({ dueAt, availableAt: '2026-12-01T09:40:00.000Z', status: 'due' })
        expect(h.facts.get(hard.id)?.status).toBe('done')
      })
      availability.cancel(busy.id, now)
      await vi.waitFor(() => expect(h.facts.get(flexible.id)?.status).toBe('done'))
      expect(h.sent).toHaveLength(2)
    } finally {
      controller.abort()
      await watcher
      vi.useRealTimers()
    }
  })

  it('asks the Router to plan when a plan fact is due', async () => {
    const h = harness()
    h.facts.record({
      subject: '准备调研报告',
      text: '16:10 前整理 DeepSeek Harness 调研',
      delivery: 'notify',
      interruptionPolicy: 'plan',
      dueAt: new Date(Date.now() - 1_000).toISOString(),
      channel: { source: 'kairos-inbox', thread: 'oc_test', address: { chatId: 'oc_test' } },
    })
    const controller = new AbortController()
    const watching = watchMemory({ ctx: h.ctx, facts: h.facts, host: h.host, signal: controller.signal, intervalMs: 20, workspaceDir: 'E:/kairos-test-workspace' })
    await waitFor(() => h.prompts.length === 1)
    expect(h.prompts[0]?.text).toContain('kairos_work_request')
    expect(h.prompts[0]?.text).toContain('E:/kairos-test-workspace')
    expect(h.sent).toHaveLength(0)
    controller.abort()
    await watching
  })

  it('turns a plan fact into a report work request with a stable report id', async () => {
    const h = harness()
    const fact = h.facts.record({
      subject: '准备调研报告',
      text: '整理材料',
      delivery: 'notify',
      interruptionPolicy: 'plan',
      dueAt: new Date(Date.now() - 1_000).toISOString(),
      channel: { source: 'kairos-inbox', thread: 'oc_test', address: { chatId: 'oc_test' } },
    })
    const availability = new AvailabilityStore(h.values)
    const reports = new ReportStore(h.values)
    const work = tools(h.facts, undefined, undefined, undefined, undefined, undefined, { availability, reports }).find(tool => tool.name === 'kairos_work_request')
    expect(work).toBeDefined()
    const result = await work!.execute({ factId: fact.id, subject: '调研报告', text: '生成报告' })
    expect(result).toMatchObject({ ok: true })
    const ticketFact = h.facts.list().find(item => item.delivery === 'ticket')
    expect(ticketFact).toMatchObject({ reportId: fact.id })
    expect(ticketFact?.channels?.[0]?.source).toBe('kairos-inbox')
  })

  it('copies a registered report into the bridge file root before delivery', async () => {
    const h = harness()
    const dir = mkdtempSync(join(tmpdir(), 'kairos-report-'))
    try {
      const source = join(dir, 'report.md')
      writeFileSync(source, '# report\n')
      const facts = h.facts
      const fact = facts.record({
        subject: '报告投递',
        text: '发报告',
        delivery: 'notify',
        interruptionPolicy: 'plan',
        dueAt: new Date().toISOString(),
        channel: { source: 'kairos-inbox', thread: 'oc_test', address: { chatId: 'oc_test' } },
      })
      const reports = new ReportStore(h.values)
      reports.record({ id: 'report-1', title: '报告', path: source, summary: 'v1' })
      const all = tools(facts, undefined, undefined, undefined, undefined, undefined, {
        reports,
        dataDir: join(dir, 'data'),
      })
      const deliver = all.find(tool => tool.name === 'kairos_fact_deliver')
      const result = await deliver!.execute({ factId: fact.id, mode: 'text', reportId: 'report-1' })
      expect(result).toMatchObject({ ok: true })
      const updated = facts.get(fact.id)
      expect(updated?.reportId).toBe('report-1')
      expect(updated?.attachments?.[0]).toContain(join('data', 'work', 'reports'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stages completed ticket attachments under the data root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kairos-result-stage-'))
    try {
      const work = join(dir, 'ticket-work')
      mkdirSync(work)
      writeFileSync(join(work, 'report.md'), '# report\n')
      const fact: Fact = {
        id: 'f-report', kind: 'need', subject: '答辩报告', text: '生成报告', status: 'done',
        delivery: 'notify', reportId: 'report-1', createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z', attempts: 0, emissions: 1,
      }
      const values = state()
      const sent: { attachments?: { path: string }[] }[] = []
      const ctx = {
        deployment: { stateDir: dir },
        state: values,
        threads: { get: () => ({ subscriptions: ['t1'] }), describe: () => {} },
        triggers: { latest: () => ({ channel: { source: 'kairos-inbox', thread: 'oc_test', address: {} } }) },
        tickets: {
          get: () => ({
            id: 't1', ended: { outcome: 'completed' }, execution: { directory: work },
            assignments: [{ report: { summary: '完成' } }],
          }),
        },
        notify: (message: { attachments?: { path: string }[] }) => sent.push(message),
      } as unknown as SourceContextLike
      deliverCompleted(ctx, fact, undefined, join(dir, 'data'))
      expect(sent[0]?.attachments?.[0]?.path).toContain(join('data', 'work', 'kairos-results', 't1'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not prompt while the user is busy', async () => {
    const h = harness()
    const availability = new AvailabilityStore(h.values)
    const now = Date.now()
    availability.record({ title: '会议', startAt: new Date(now - 60_000).toISOString(), endAt: new Date(now + 60_000).toISOString(), source: 'manual' })
    h.facts.record({
      subject: '忙碌时不应发送',
      text: '16:10 后再提醒',
      delivery: 'notify',
      interruptionPolicy: 'plan',
      dueAt: new Date(now - 1_000).toISOString(),
      channel: { source: 'kairos-inbox', thread: 'oc_test', address: { chatId: 'oc_test' } },
    })
    const controller = new AbortController()
    const watching = watchMemory({ ctx: h.ctx, facts: h.facts, host: h.host, availability, signal: controller.signal, intervalMs: 20 })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(h.prompts).toHaveLength(0)
    expect(h.sent).toHaveLength(0)
    controller.abort()
    await watching
  })
})
