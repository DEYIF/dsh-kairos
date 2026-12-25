import { describe, expect, it, vi } from 'vitest'
import type { HarnessTelemetryEvent, RuntimeLike } from '../src/contracts.ts'
import { extractAssistantText, HarnessBridge } from '../src/harness-bridge.ts'
import { setup } from './run-fixture.ts'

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
