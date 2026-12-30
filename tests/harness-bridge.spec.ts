import { createHash } from 'node:crypto'
import { startRuntime } from '@upstream-fixtures/host.ts'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { HarnessTelemetryEvent, RuntimeLike, TriggerLike } from '../src/contracts.ts'
import { esp32Kind } from '../src/esp32-kind.ts'
import { extractAssistantText, HarnessBridge } from '../src/harness-bridge.ts'
import { setup } from './run-fixture.ts'

async function announce(summary: string) {
  const h = setup()
  let listener: ((event: HarnessTelemetryEvent) => void) | undefined
  const host = {
    masterId: 'master-session',
    sessions: { prompt: async () => {} },
    telemetry: { subscribe: (fn: (e: HarnessTelemetryEvent) => void) => { listener = fn; return () => { listener = undefined } } },
  } as unknown as RuntimeLike
  const bridge = new HarnessBridge(host, h.control, () => h.now)
  const stop = bridge.start()
  try {
    const at = new Date(h.now).toISOString()
    await bridge.delegate({ task: '查询活动安排', deviceId: h.grant.device, turnId: 't', requestId: 't:c', at })
    listener?.({ type: 'engine.event', at, event: { type: 'ticket.reported', ticketId: 'tk', report: { state: 'done', summary } } })
    const queued = () => h.store.list('action', h.grant.epoch).filter(a => a.purpose === 'response')
    await expect.poll(() => queued()).toHaveLength(1)
    return queued()[0]!.content
  } finally {
    stop()
  }
}

async function routedVoice(fallback = false) {
  const h = setup()
  const deviceId = h.grant.device
  const at = new Date(h.now).toISOString()
  const requestId = 'voice-turn:c1'
  const id = 'kairos-harness:' + requestId
  const triggers = new Map<string, TriggerLike>()
  const tickets = new Map<string, unknown>()
  const lookup = vi.fn(() => ({
    tickets: { get: (id: string) => tickets.get(id), open: () => [] },
    triggers: { get: (id: string) => triggers.get(id), latest: () => undefined },
  }))
  let emit!: (event: HarnessTelemetryEvent) => void
  const host = {
    masterId: 'master',
    sessions: { prompt: async () => {}, promptedId: (key: string) => 'dsh-superagent:' + key },
    telemetry: { subscribe: (fn: typeof emit) => { emit = fn; return () => {} } },
  } as unknown as RuntimeLike
  const bridge = new HarnessBridge(host, h.control, () => h.now, {
    lookup, receiveTrigger: trigger => {
      triggers.set(trigger.id, trigger)
      return fallback ? 'filtered' : 'stored'
    },
  })
  onTestFinished(bridge.start())
  expect(await bridge.delegate({ task: '查询展馆开放时间', deviceId, turnId: 'voice-turn', requestId, at }))
    .toMatchObject({ status: 'running' })
  const voice = triggers.get(id)!
  const ticket = {
    id: 'voice', origin: { triggerId: id, triggerIds: [id] }, inputs: [] as { triggerId: string }[],
    channels: [voice.channel!], assignments: [{ report: { state: 'ready', summary: '展馆下周一开放。', at } }],
  }
  tickets.set('voice', ticket)
  const engine = (type: string, ticketId: string) => emit({ type: 'engine.event', at, event: { type, at, data: { ticketId } } })
  const session = (sessionId: string, type: string, data: unknown, calibrationVersions: Record<string, string> = {}) => emit({
    type: 'session.turn', sessionId, role: sessionId === 'master' ? 'orchestrator' : 'worker',
    calibrationVersions, event: { type, data }, at,
  })
  const answer = (sessionId: string, text: string, calibration?: Record<string, string>) => {
    session(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text }] } }, calibration)
    session(sessionId, 'turn/end', { turn: 1 }, calibration)
  }
  const sent = (messageId: string, ticketId?: string) => emit({
    type: 'outbox.settled', at, thread: voice.channel!.thread, source: voice.source, status: 'sent', ticketId, messageId,
  })
  const spoken = () => h.store.list('action', h.grant.epoch).filter(a => a.purpose === 'response').map(a => a.content)
  return { id, h, triggers, tickets, voice, ticket, lookup, engine, session, answer, sent, spoken }
}

describe('isolated voice task receipts on the shared SuperAgent bus', () => {
  it('resolves a native DSH assignment through the registered source without speaking its acknowledgement twice', async ({ skip }) => {
    const h = setup()
    const fixture = await startRuntime()
    const runtime = fixture.runtime
    onTestFinished(() => fixture.stop())
    // dsh-superagent-prototype predates the telemetry hook.
    if (!runtime.telemetry) return skip('requires SuperAgent telemetry')
    const { kind } = esp32Kind
    const deviceId = h.grant.device
    const send = vi.fn(async () => 'sent' as const)
    runtime.sources.register({ ...esp32Kind, channel: { ...esp32Kind.channel!, send } } as never)
    const settings = runtime.store.settings()
    runtime.store.saveSettings({
      ...settings,
      sources: { ...settings.sources, [kind]: { enabled: true, config: { device: deviceId } } },
      policy: { ...settings.policy, sources: { ...settings.policy.sources, [kind]: { allowed: [{ id: deviceId }], admission: {} } } },
    })
    const source = runtime.context({ kind, health: [] })
    const bridge = new HarnessBridge(runtime as unknown as RuntimeLike, h.control, () => h.now, {
      lookup: () => source, receiveTrigger: trigger => source.receive(trigger as never),
    })
    onTestFinished(bridge.start())
    const task = { task: '查询展馆开放时间', deviceId, turnId: 'voice', requestId: 'voice:c1', at: new Date().toISOString() }
    expect(await bridge.delegate(task)).toMatchObject({ status: 'running' })
    await runtime.idle()
    const trigger = 'kairos-harness:' + task.requestId
    expect(fixture.candidates()).toContain(trigger)
    const routed = await fixture.route({
      kind: 'accept', trigger_id: trigger, title: '查询展馆开放时间', worktree_name: 'opening-hours', acknowledgement: '我查一下。',
    })
    await runtime.idle()
    const id = (routed.ticket as { ticket_id: string }).ticket_id
    expect(send).toHaveBeenCalled()
    await fixture.runTool('worker-' + id, 'orchestrator_report', { state: 'ready', summary: '上午九点开放。' })
    await runtime.idle()
    expect(h.store.list('action', h.grant.epoch).map(a => a.content)).toEqual(['上午九点开放。'])
  })

  it('only announces the current voice ticket report, ignoring Home, unrelated workers and acknowledgements', async () => {
    const { id, ticket, tickets, engine, answer, sent, spoken } = await routedVoice()
    const home = 'kairos-home:private'
    tickets.set('home', { ...ticket, id: 'home', origin: { triggerId: home, triggerIds: [home] },
      assignments: [{ report: { state: 'ready', summary: 'private worker result' } }] })
    engine('ticket.created', 'home')
    answer('master', 'private Router reply', { 'kairos-home': '1' })
    answer('master', 'unrelated answer')
    answer('worker-home', 'private worker reply')
    engine('ticket.ended', 'home')
    engine('ticket.created', 'voice')
    sent('run-123', 'voice')
    sent('unrelated')
    sent('other', 'home')
    sent(createHash('sha256').update(JSON.stringify(['ack', id])).digest('hex').slice(0, 32), 'voice')
    answer('worker-home', 'private worker reply')
    answer('worker-voice', 'calibrated private content', { 'kairos-home': '1' })
    engine('ticket.ended', 'voice')
    await expect.poll(spoken).toEqual(['展馆下周一开放。'])
  })

  it('keeps the exact worker answer when the store has no report yet, ignoring all other summaries', async () => {
    const { engine, session, ticket, spoken } = await routedVoice()
    ticket.assignments.length = 0
    engine('ticket.created', 'voice')
    session('worker-voice', 'assistant/message', { message: { content: '展馆上午开放。' } })
    session('worker-other', 'assistant/message', { message: { content: 'private' } })
    engine('ticket.ended', 'other')
    session('worker-voice', 'turn/end', { turn: 1 })
    await expect.poll(spoken).toEqual(['展馆上午开放。'])
  })

  it('revalidates the trigger, later inputs and the ticket origin before accepting a result', async () => {
    const { lookup, ticket, voice, id, triggers, engine, answer, spoken } = await routedVoice()
    lookup.mockImplementationOnce(() => { throw new Error('temporarily unavailable') })
    engine('ticket.ended', 'voice')
    triggers.set(id, { ...voice, source: 'kairos-home' })
    answer('worker-voice', 'wrong channel')
    triggers.set(id, voice)
    ticket.origin.triggerIds.push('private')
    answer('worker-voice', 'mixed origin')
    ticket.origin.triggerIds.pop()
    engine('ticket.created', 'voice')
    ticket.inputs.push({ triggerId: 'private' })
    answer('worker-voice', 'mixed followup')
    ticket.inputs.pop()
    answer('worker-voice', '可公开的展馆信息。')
    await expect.poll(spoken).toEqual(['可公开的展馆信息。'])
  })

  it('avoids repeating a final answer already sent to this device for the same ticket', async () => {
    const { engine, sent, h, spoken } = await routedVoice()
    engine('ticket.created', 'voice')
    sent('sent-answer', 'voice')
    engine('ticket.ended', 'voice')
    await expect.poll(() => h.store.events(h.grant.epoch).some(e => e.event === 'harness_done')).toBe(true)
    expect(spoken()).toEqual([])
  })

  it('accepts only the attributed queued fallback and abandons a turn that receives another message', async () => {
    const { id, session, answer, spoken } = await routedVoice(true)
    const own = { id: 'dsh-superagent:' + id, source: { kind: 'dsh-superagent', form: 'relay' } }
    answer('master', 'another request already running')
    session('master', 'user/message', own)
    session('master', 'user/message', { ...own, id: 'another' })
    answer('master', 'mixed request')
    session('master', 'turn/start', { turn: 2 })
    session('master', 'user/message', { ...own, id: 'another' })
    session('master', 'user/message', own)
    answer('master', 'mixed request in reverse order')
    session('master', 'turn/start', { turn: 3 })
    session('master', 'user/message', own)
    answer('master', '本周无展览。')
    await expect.poll(spoken).toEqual(['本周无展览。'])
  })

  it('never queues an old response after a fresh binding replaces the original grant', async () => {
    const { h, engine, spoken } = await routedVoice()
    h.control.setGrant({ ...h.grant, device: 'other-device' })
    engine('ticket.ended', 'voice')
    await new Promise(resolve => setImmediate(resolve))
    expect(spoken()).toEqual([])
  })
})

describe('Universal Omni-to-DSH HarnessBridge', () => {
  it('extracts clean spoken text from both string and content-block assistant messages', () => {
    expect(extractAssistantText({ content: '**最新消息**：`中国空间站`运行正常。' })).toBe('最新消息 ： 中国空间站 运行正常。')
    expect(extractAssistantText({
      content: [
        { type: 'thinking', text: 'internal' },
        { type: 'text', text: '今天科技新闻：新芯片发布了。' },
      ],
    })).toBe('今天科技新闻：新芯片发布了。')
  })

  it('reads the conclusion, keeping uncertainty and attribution but dropping links and dispatch receipts', async () => {
    const answer = await announce([
      '查询完成，结论已提交。',
      '根据[主办方公告](https://example.org/a_b)，开放时间暂定为周五 14:30[1]。仍有变动的可能。',
      '来源：https://example.org/news?topic=a_2&ref=week。',
    ].join('\n'))
    expect(answer).toBe('根据主办方公告，开放时间暂定为周五 14:30。仍有变动的可能。')
    expect(await announce('查询完成，结论已提交。')).toBe('这次我还没拿到明确的结果。')
    expect(await announce('https://example.org/only-a-link')).toBe('这次我还没拿到明确的结果。')
    expect(await announce('目前没有可靠来源，不能确认。')).toBe('目前没有可靠来源，不能确认。')
  })

  it('keeps qualifiers beyond the old 260-character cutoff and never sends half a sentence', async () => {
    const answer = '每场活动预计持续二十分钟。'.repeat(22) + '具体安排还要看当天的天气。'
    expect(answer.length).toBeGreaterThan(260)
    expect(await announce(answer)).toBe(answer)
    const long = await announce(answer.repeat(3))
    expect(long.length).toBeLessThanOrEqual(600)
    expect(long).toMatch(/^内容比较长，我先说一部分。.*。$/u)
  })

  it('releases the foreground while a private turn is still running and speaks the later ticket once', async () => {
    const h = setup()
    const gate = Promise.withResolvers<void>()
    const receiveTrigger = vi.fn(() => 'stored' as const)
    let emit!: (event: HarnessTelemetryEvent) => void
    const host = { telemetry: { subscribe: (fn: typeof emit) => { emit = fn; return () => {} } } } as unknown as RuntimeLike
    const bridge = new HarnessBridge(host, h.control, () => h.now, {
      receiveTrigger, beforeDispatch: () => gate.promise,
    })
    const stop = bridge.start()
    vi.useFakeTimers()
    try {
      const at = new Date(h.now).toISOString()
      const result = vi.fn()
      const submit = bridge.delegate({ task: '查一下票价', deviceId: h.grant.device, at, turnId: 'q', requestId: 'q:c' }).then(result)
      await vi.advanceTimersByTimeAsync(2500)
      expect(result).toHaveBeenCalledWith(expect.objectContaining({ ok: true, status: 'running', summary: expect.stringContaining('排队') }))
      expect(receiveTrigger).not.toHaveBeenCalled()
      gate.resolve()
      await submit
      await vi.advanceTimersByTimeAsync(0)
      expect(receiveTrigger).toHaveBeenCalledOnce()
      emit({ type: 'engine.event', at, event: { type: 'ticket.reported', ticketId: 'q1', report: { state: 'done', summary: '票价二十元。' } } })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.store.list('action', h.grant.epoch).map(a => a.content)).toEqual(['票价二十元。'])
    } finally {
      stop()
      gate.resolve()
      vi.useRealTimers()
    }
  })

  it('returns running immediately by default (syncWaitMs=0) once DSH accepts prompt and announces completion aloud', async () => {
    const h = setup()
    let listener: ((event: HarnessTelemetryEvent) => void) | undefined
    const prompt = vi.fn(async () => {})
    const host = {
      masterId: 'master-session',
      sessions: { prompt },
      telemetry: { subscribe: (fn: (e: HarnessTelemetryEvent) => void) => { listener = fn; return () => { listener = undefined } } },
    } as unknown as RuntimeLike

    const bridge = new HarnessBridge(host, h.control, () => h.now)
    const stop = bridge.start()
    try {
      const started = Date.now()
      const result = await bridge.delegate({
        task: '调研 DeepSeek Harness 的详细技术实现方案',
        deviceId: h.grant.device,
        turnId: 'turn-fast',
        requestId: 'turn-fast:c1',
        at: new Date(h.now).toISOString(),
      })
      expect(Date.now() - started).toBeLessThan(200)
      expect(prompt).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({ ok: true, status: 'running' })

      // Background DSH turn completes later (e.g. via Worker or Router)
      listener?.({ type: 'session.turn', sessionId: 'master-session', role: 'orchestrator', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'turn/start', data: { turn: 1 } } })
      listener?.({ type: 'session.turn', sessionId: 'master-session', role: 'orchestrator', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'assistant/message', data: { message: { content: 'DeepSeek Harness 调研已经完成，采用 Router 加 Worker 编排架构。' } } } })
      listener?.({ type: 'session.turn', sessionId: 'master-session', role: 'orchestrator', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'turn/end', data: { turn: 1 } } })
      await new Promise(resolve => setTimeout(resolve, 20))

      const queued = h.store.list('action', h.grant.epoch).filter(a => a.purpose === 'response')
      expect(queued).toHaveLength(1)
      expect(queued[0]?.content).toContain('DeepSeek Harness 调研已经完成')
    } finally {
      stop()
    }
  })

  it('returns completed answer synchronously when syncWaitMs > 0 and DSH finishes in time', async () => {
    const h = setup()
    let listener: ((event: HarnessTelemetryEvent) => void) | undefined
    const prompt = vi.fn(async (sessionId: string) => {
      queueMicrotask(() => {
        listener?.({ type: 'session.turn', sessionId, role: 'orchestrator', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'turn/start', data: { turn: 1 } } })
        listener?.({ type: 'session.turn', sessionId, role: 'orchestrator', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'assistant/message', data: { message: { content: '刚刚查到了，今天北京晴转多云，最高气温 12 度。' } } } })
        listener?.({ type: 'session.turn', sessionId, role: 'orchestrator', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'turn/end', data: { turn: 1 } } })
      })
    })
    const host = {
      masterId: 'master-session',
      sessions: { prompt },
      telemetry: { subscribe: (fn: (e: HarnessTelemetryEvent) => void) => { listener = fn; return () => { listener = undefined } } },
    } as unknown as RuntimeLike

    const bridge = new HarnessBridge(host, h.control, () => h.now, { syncWaitMs: 500, maxWaitMs: 2000 })
    const stop = bridge.start()
    try {
      const result = await bridge.delegate({
        task: '帮我查一下今天最新科技动态',
        deviceId: h.grant.device,
        turnId: 'turn-1',
        requestId: 'turn-1:c1',
        at: new Date(h.now).toISOString(),
      })
      expect(result).toEqual({
        ok: true,
        status: 'completed',
        answer: '刚刚查到了，今天北京晴转多云，最高气温 12 度。',
      })
    } finally {
      stop()
    }
  })

  it('waits for spawned Worker completion before announcing aloud and fails fast when prompt throws', async () => {
    const h = setup()
    let listener: ((event: HarnessTelemetryEvent) => void) | undefined
    const prompt = vi.fn(async () => {})
    const host = {
      masterId: 'master-session',
      sessions: { prompt },
      telemetry: { subscribe: (fn: (e: HarnessTelemetryEvent) => void) => { listener = fn; return () => { listener = undefined } } },
    } as unknown as RuntimeLike

    const bridge = new HarnessBridge(host, h.control, () => h.now)
    const stop = bridge.start()
    try {
      const result = await bridge.delegate({
        task: '查询黎曼猜想最新进展并整理思路',
        deviceId: h.grant.device,
        turnId: 'turn-3',
        requestId: 'turn-3:c3',
        at: new Date(h.now).toISOString(),
      })
      expect(result).toMatchObject({ ok: true, status: 'running' })

      listener?.({ type: 'engine.event', at: new Date().toISOString(), event: { type: 'ticket.created', ticketId: 'tk-1' } })
      listener?.({ type: 'session.turn', sessionId: 'master-session', role: 'orchestrator', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'turn/end', data: { turn: 1 } } })
      await new Promise(resolve => setTimeout(resolve, 15))
      expect(h.store.list('action', h.grant.epoch).filter(a => a.purpose === 'response')).toHaveLength(0)

      listener?.({ type: 'session.turn', sessionId: 'worker:tk-1', role: 'worker', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'assistant/message', data: { message: { content: '黎曼猜想目前尚无公认证明，最新进展集中在零点密度估计改进。' } } } })
      listener?.({ type: 'session.turn', sessionId: 'worker:tk-1', role: 'worker', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'turn/end', data: { turn: 1 } } })
      await new Promise(resolve => setTimeout(resolve, 20))

      const queued = h.store.list('action', h.grant.epoch).filter(a => a.purpose === 'response')
      expect(queued).toHaveLength(1)
      expect(queued[0]?.content).toContain('黎曼猜想目前尚无公认证明')

      prompt.mockRejectedValueOnce(new Error('session offline'))
      const failed = await bridge.delegate({
        task: '离线测试',
        deviceId: h.grant.device,
        turnId: 'turn-4',
        requestId: 'turn-4:c4',
        at: new Date(h.now).toISOString(),
      })
      expect(failed).toMatchObject({ ok: false, status: 'failed' })
    } finally {
      stop()
    }
  })

  it('submits a direct Trigger with owner Feishu guidance when receiveTrigger is provided, and falls back if filtered', async () => {
    const h = setup()
    let listener: ((event: HarnessTelemetryEvent) => void) | undefined
    const prompt = vi.fn(async () => {})
    const receiveTrigger = vi.fn(async () => 'stored' as const)
    const host = {
      masterId: 'master-session',
      sessions: { prompt },
      telemetry: { subscribe: (fn: (e: HarnessTelemetryEvent) => void) => { listener = fn; return () => { listener = undefined } } },
    } as unknown as RuntimeLike

    const bridge = new HarnessBridge(host, h.control, () => h.now, { receiveTrigger })
    const stop = bridge.start()
    try {
      const result = await bridge.delegate({
        task: '调研 DeepSeek Harness 并把结果私发到飞书',
        deviceId: h.grant.device,
        turnId: 'turn-trigger',
        requestId: 'turn-trigger:c1',
        at: new Date(h.now).toISOString(),
      })
      expect(result).toMatchObject({ ok: true, status: 'running' })
      expect(receiveTrigger).toHaveBeenCalledTimes(1)
      expect(prompt).not.toHaveBeenCalled()
      const trigger = (receiveTrigger.mock.calls[0] as unknown[] | undefined)?.[0] as {
        source: string
        human: boolean
        addressed?: string
        actor: { source: string; id: string }
        text: string
      }
      expect(trigger).toMatchObject({
        source: 'kairos-esp32',
        human: true,
        addressed: 'direct',
        actor: { source: 'kairos-esp32', id: h.grant.device },
      })
      expect(trigger.text).toContain('orchestrator_route')
      expect(trigger.text).toContain('第一句点明所问对象和结论')
      expect(trigger.text).toContain('未能核实或执行失败就说清楚')
      expect(trigger.text).toContain(`open_id=${h.grant.owner}`)

      listener?.({ type: 'engine.event', at: new Date().toISOString(), event: { type: 'ticket.created', ticketId: 'tk-2' } })
      listener?.({ type: 'session.turn', sessionId: 'worker:tk-2', role: 'worker', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'assistant/message', data: { message: { content: '调研报告已整理并发送到你的飞书。' } } } })
      listener?.({ type: 'session.turn', sessionId: 'worker:tk-2', role: 'worker', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'turn/end', data: { turn: 1 } } })
      await new Promise(resolve => setTimeout(resolve, 20))

      // If receiveTrigger filters a subsequent trigger, fall back to sessions.prompt so it never drops
      receiveTrigger.mockResolvedValueOnce('filtered' as never)
      const fallback = await bridge.delegate({
        task: '回退提交测试',
        deviceId: h.grant.device,
        turnId: 'turn-fallback',
        requestId: 'turn-fallback:c2',
        at: new Date(h.now).toISOString(),
      })
      expect(fallback).toMatchObject({ ok: true, status: 'running' })
      expect(prompt).toHaveBeenCalledTimes(1)
    } finally {
      stop()
    }
  })

  it('ignores unrelated run-* outbox.settled events so completion playback is not suppressed', async () => {
    const h = setup()
    let listener: ((event: HarnessTelemetryEvent) => void) | undefined
    const prompt = vi.fn(async () => {})
    const host = {
      masterId: 'master-session',
      sessions: { prompt },
      telemetry: { subscribe: (fn: (e: HarnessTelemetryEvent) => void) => { listener = fn; return () => { listener = undefined } } },
    } as unknown as RuntimeLike

    const bridge = new HarnessBridge(host, h.control, () => h.now)
    const stop = bridge.start()
    try {
      const result = await bridge.delegate({
        task: '调研 DeepSeek Harness 架构',
        deviceId: h.grant.device,
        turnId: 'turn-outbox',
        requestId: 'turn-outbox:c1',
        at: new Date(h.now).toISOString(),
      })
      expect(result).toMatchObject({ ok: true, status: 'running' })

      // Simulate a racing RunControl action finishing playback while DSH is still working
      listener?.({
        type: 'outbox.settled',
        messageId: 'run-156b11b76f3ebe4a34b179d2a0db1511',
        source: 'kairos-esp32',
        thread: `esp32:${h.grant.device}`,
        status: 'sent',
        at: new Date().toISOString(),
      })

      listener?.({ type: 'session.turn', sessionId: 'master-session', role: 'orchestrator', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'assistant/message', data: { message: { content: 'DeepSeek Harness 调研已经完成并已发到你的飞书。' } } } })
      listener?.({ type: 'session.turn', sessionId: 'master-session', role: 'orchestrator', calibrationVersions: {}, at: new Date().toISOString(), event: { type: 'turn/end', data: { turn: 1 } } })
      await new Promise(resolve => setTimeout(resolve, 20))

      const queued = h.store.list('action', h.grant.epoch).filter(a => a.purpose === 'response')
      expect(queued).toHaveLength(1)
      expect(queued[0]?.content).toContain('DeepSeek Harness 调研已经完成并已发到你的飞书')
    } finally {
      stop()
    }
  })
})
