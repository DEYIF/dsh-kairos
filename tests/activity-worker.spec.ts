import { randomUUID } from 'node:crypto'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startRuntime } from '@upstream-fixtures/host.ts'
import { ActivityWorker, type ActivityEvent } from '../src/activity-worker.ts'
import type { RuntimeLike } from '../src/contracts.ts'
import type { HarnessVision } from '../src/harness-vision.ts'

const quiet = { action: 'quiet' }
const wait = { action: 'wait' }
const unavailable = { action: 'unavailable' }
const observation = {
  kind: 'observation' as const, goal: { label: '目标', condition: '画面中是否有人在走动' },
  frames: [0, 1, 2].map(i => ({
    bytes: Buffer.from('test-private-frame-' + i), contentType: 'image/jpeg', capturedAt: new Date(i * 1000).toISOString(),
  })),
}
function event(patch: Partial<ActivityEvent> = {}): ActivityEvent {
  return { runId: 'test-activity', epoch: 2, kind: 'milestone', packet: { summary: '阶段数据' },
    signal: AbortSignal.timeout(4000), valid: () => true, ...patch }
}

async function fixture(provider = 'deepseek-account') {
  const h = await startRuntime()
  const select = vi.fn()
  const create = h.controller.create.getMockImplementation()!
  // The upstream fake creates the Agent but omits the native create() receipt.
  h.controller.create.mockImplementation(async args => {
    await create(args)
    const agent = h.agents.get(args.sessionId)!
    Object.assign(agent, { model: { current: () => ({ provider, model: 'deepseek-flash', reasoningEffort: 'high' }), select } })
    Object.assign(agent.session, { header: {} })
    h.ctx.emit('agent/created', { agent } as never)
    return { sessionId: args.sessionId } as never
  })
  const judge = vi.fn<HarnessVision['judge']>().mockResolvedValue([{ id: 'current', value: 'no', reason: '没有走动' }])
  const worker = new ActivityWorker(h.runtime as unknown as RuntimeLike, '按当前事件判断', { judge })
  const stop = worker.install(h.ctx as never)
  onTestFinished(async () => { stop(); await h.stop() })

  async function start(patch: Partial<ActivityEvent> = {}) {
    const before = h.deliveries.mock.calls.length
    const result = worker.decide(event(patch))
    await vi.waitFor(() => expect(h.deliveries.mock.calls.length).toBeGreaterThan(before), { interval: 5, timeout: 1200 })
    const { sessionId, text, mode } = h.deliveries.mock.calls.at(-1)![0]
    const { id } = JSON.parse(text)
    const agent = h.agents.get(sessionId)!
    const guard = vi.mocked(agent.ctx.tools.guard).mock.calls.at(-1)![0]
    const check = (name: string) => guard({ name, agent } as never)
    const prompt = () => h.systemPrompts.get(sessionId)!.find(item => item.name === 'kairos-activity')!.text({})
    const tool = (name: string, args: object, extra: object = {}) =>
      h.tools.get(sessionId)!.get(name)!.execute({ id, ...args }, { agent, signal: AbortSignal.timeout(3000), ...extra } as never)
    const submit = (args: object, extra?: object) => tool('kairos_activity', args, extra)
    const verify = (args: object = {}) => tool('kairos_verify', args)
    const emit = (type: string, data: unknown = {}) => h.ctx.emit('session/event', agent.session as never, { type, data } as never)
    const idle = () => {
      agent.status = 'idle'
      h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
    }
    return { result, sessionId, text, mode, agent, id, check, prompt, submit, verify, emit, idle }
  }
  return { h, start, worker, judge, stop, select }
}

it.each(['deepseek-account', 'deepseek-official', 'other'])('limits quick decisions to new native DeepSeek activity sessions (%s)', async provider => {
  const { start, select } = await fixture(provider)
  for (let i = 0; i < 2; i++) {
    const a = await start()
    expect(await a.submit(quiet)).toEqual({ ok: true })
    await a.result
    a.idle()
  }
  if (provider === 'other') expect(select).not.toHaveBeenCalled()
  else expect(select).toHaveBeenCalledExactlyOnceWith({ provider, model: 'deepseek-flash', reasoningEffort: 'off' })
})

it('uses only a restricted native Session, reuses it per grant/run and never feeds the Router', async () => {
  const { h, start } = await fixture()
  const a = await start()
  expect(a.sessionId).toMatch(/^kairos-activity-[0-9a-f]{32}$/)
  expect(a.mode).toBe('queue')
  expect(JSON.parse(a.text)).toEqual({ kind: 'kairos_activity', id: a.id })
  expect(a.prompt()).toContain('阶段数据')
  expect(a.agent.ctx.tools.restrict).toHaveBeenCalledWith({ allow: [] })
  for (const name of ['orchestrator_route', 'read', 'pwsh', 'kairos_device_say', 'kairos_verify']) expect(a.check(name)).toBeTruthy()
  expect(a.check('kairos_activity')).toBeUndefined()
  const reply = { action: 'speak', text: '进展不错！' }
  expect(await a.submit(wait)).toMatchObject({ ok: false })
  for (const args of [{ ...reply, id: randomUUID() }, { ...reply, action: 'report' }, { ...reply, target: 'other' },
    { action: 'speak' }, { ...reply, text: '<tts>插话</tts>' }, { ...reply, action: 'quiet' }]) {
    expect(await a.submit(args)).toMatchObject({ ok: false })
  }
  expect(await a.submit(reply, { agent: { ...a.agent } })).toMatchObject({ ok: false })
  expect(await a.submit(reply, { signal: AbortSignal.abort() })).toMatchObject({ ok: false })
  const concludeTurn = vi.fn()
  expect(await a.submit(reply, { concludeTurn })).toEqual({ ok: true })
  expect(concludeTurn).toHaveBeenCalledOnce()
  expect(await a.result).toEqual(reply)
  expect(await a.submit(reply)).toMatchObject({ ok: false })
  expect(a.prompt()).not.toContain('阶段数据')
  a.idle()

  const b = await start({ kind: 'report' })
  expect(b.sessionId).toEqual(a.sessionId)
  expect(await b.submit(wait)).toMatchObject({ ok: false })
  expect(await b.submit(reply)).toMatchObject({ ok: false })
  expect(await b.submit({ id: a.id, ...quiet })).toMatchObject({ ok: false })
  const summary = { action: 'report', text: '完成第一阶段。' }
  expect(await b.submit(summary)).toEqual({ ok: true })
  expect(await b.result).toEqual(summary)
  const c = await start({ epoch: 3 })
  const d = await start({ runId: 'other' })
  expect(new Set([a.sessionId, c.sessionId, d.sessionId]).size).toBe(3)
  expect(await d.submit({ id: c.id, ...quiet })).toMatchObject({ ok: false })
  expect(h.relays(h.runtime.masterId)).toEqual([])
  expect(h.controller.prompt).not.toHaveBeenCalled()
})

it('requires a matching native claim and committed relay, ignoring trusted loop reminders only', async () => {
  const { h, start } = await fixture()
  const a = await start()
  a.emit('turn/end')
  expect(await a.result).toEqual(quiet)
  a.agent.status = 'running'
  const b = await start()
  const message = b.agent.inbox.nextTurn.at(-1)!
  expect(b.prompt()).not.toContain('阶段数据')
  h.ctx.emit('agent/inbox/claimed', { agent: b.agent, message, turn: 2 } as never)
  expect(b.prompt()).toContain('阶段数据')
  expect(await b.submit(quiet)).toMatchObject({ ok: false })
  h.ctx.emit('session/event', { id: b.sessionId } as never, { type: 'user/message', data: message } as never)
  expect(b.check('kairos_activity')).toBeTruthy()
  b.emit('user/message', message)
  b.emit('user/message', { id: randomUUID(), source: { kind: 'time-context', form: 'snapshot' } })
  expect(b.check('kairos_activity')).toBeUndefined()
  b.emit('user/message', { id: randomUUID(), source: { kind: 'other' } })
  expect(await b.result).toEqual(quiet)
  expect(await b.submit(quiet)).toMatchObject({ ok: false })
})

it('lets only an observation request more evidence and reserves unavailable for technical failures', async () => {
  const { start } = await fixture()
  const a = await start(observation)
  expect(await a.submit(unavailable)).toMatchObject({ ok: false })
  expect(await a.submit({ ...wait, text: '需要更多证据' })).toMatchObject({ ok: false })
  const concludeTurn = vi.fn()
  expect(await a.submit(wait, { concludeTurn })).toEqual({ ok: true })
  expect(concludeTurn).toHaveBeenCalledOnce()
  expect(await a.result).toEqual(wait)
  expect(await a.submit(quiet)).toMatchObject({ ok: false })
  a.idle()
  const b = await start(observation)
  expect(await b.submit(quiet)).toEqual({ ok: true })
  expect(await b.result).toEqual(quiet)
})

it.each(['idle', 'turn/end', 'cancel', 'revoked', 'mixed', 'stop'])(
  'does not mistake an unfinished observation for intentional silence (%s)', async reason => {
    const { start, stop } = await fixture()
    let valid = true
    const controller = new AbortController()
    const a = await start({ ...observation, signal: controller.signal, valid: () => valid })
    if (reason === 'idle') a.idle()
    if (reason === 'turn/end') a.emit('turn/end', { reason: { kind: 'completed' } })
    if (reason === 'cancel') controller.abort()
    if (reason === 'mixed') a.emit('user/message', { id: randomUUID(), source: { kind: 'other' } })
    if (reason === 'stop') stop()
    if (reason === 'revoked') {
      valid = false
      expect(await a.submit(quiet)).toMatchObject({ ok: false })
      a.idle()
    }
    expect(await a.result).toEqual(unavailable)
    expect(await a.submit(wait)).toMatchObject({ ok: false })
  })

it('reports a missing Worker or a failed handoff without polluting milestone and report outcomes', async () => {
  const { h, worker, stop } = await fixture()
  h.controller.create.mockRejectedValueOnce(new Error('session creation failed'))
  expect(await worker.decide(event(observation))).toEqual(unavailable)
  expect(await worker.decide(event({ ...observation, signal: AbortSignal.abort() }))).toEqual(unavailable)
  expect(await worker.decide(event({ ...observation, valid: () => false }))).toEqual(unavailable)
  expect(await worker.decide(event({ ...observation, valid: () => { throw new Error('revoked') } }))).toEqual(unavailable)
  stop()
  expect(await worker.decide(event(observation))).toEqual(unavailable)
  expect(await worker.decide(event({ kind: 'report' }))).toEqual(quiet)
  expect(await worker.decide(event())).toEqual(quiet)
  expect(h.deliveries).not.toHaveBeenCalled()
})

it('rechecks current frames once with no raw image in the model-facing Session', async () => {
  const { start, judge } = await fixture()
  const a = await start(observation)
  expect(a.text + a.prompt()).not.toMatch(/test-private-frame|Buffer|image\/jpeg/)
  expect(a.check('kairos_verify')).toBeUndefined()
  expect(await a.verify({ condition: '另一个目标' })).toMatchObject({ ok: false })
  expect(await a.verify()).toEqual({ ok: true, value: 'no', reason: '没有走动' })
  expect(judge).toHaveBeenCalledExactlyOnceWith([{ id: 'current', condition: observation.goal.condition }],
    observation.frames.slice(-2), expect.any(AbortSignal))
  expect(await a.verify()).toMatchObject({ ok: false })
  expect(a.check('kairos_verify')).toBeTruthy()
  expect(await a.submit({ action: 'speak', text: '别走动' })).toMatchObject({ ok: false })
  expect(await a.submit(quiet)).toEqual({ ok: true })
  expect(await a.result).toEqual(quiet)
})

it.each(['no', 'unknown'] as const)('does not classify a completed %s recheck as a technical fallback', async value => {
  const { start, judge } = await fixture()
  judge.mockResolvedValueOnce([{ id: 'current', value, reason: '需更多依据' }])
  const a = await start(observation)
  expect(await a.verify()).toMatchObject({ ok: true, value })
  a.idle()
  expect(await a.result).toEqual(wait)
})

it('interrupts verification for the final report and blocks late responses and overlapping events', async () => {
  const { start, worker, judge } = await fixture()
  const pending = Promise.withResolvers<Awaited<ReturnType<HarnessVision['judge']>>>()
  judge.mockReturnValueOnce(pending.promise)
  const a = await start(observation)
  const check = a.verify()
  expect(await a.submit(quiet)).toMatchObject({ ok: false })
  expect(await worker.decide(event())).toEqual(quiet)
  const b = await start({ kind: 'report' })
  expect(await a.result).toEqual(unavailable)
  expect(await worker.decide(event(observation))).toEqual(unavailable)
  expect(judge.mock.calls[0]![2].aborted).toBe(true)
  pending.resolve([{ id: 'current', value: 'yes', reason: '迟到' }])
  expect(await check).toMatchObject({ ok: false })
  expect(await a.submit(quiet)).toMatchObject({ ok: false })
  expect(b.sessionId).toBe(a.sessionId)
  expect(await b.submit({ action: 'report', text: '本次已结束。' })).toEqual({ ok: true })
  expect((await b.result).action).toBe('report')
})

it('lets evidence preempt a milestone and waits for another goal only while it is still valid', async () => {
  const { start, worker, h } = await fixture()
  const a = await start()
  const first = await start(observation)
  expect(await a.result).toEqual(quiet)
  expect(await a.submit({ action: 'speak', text: '鼓励' })).toMatchObject({ ok: false })
  const abort = new AbortController()
  const late = worker.decide(event({ ...observation, signal: abort.signal }))
  const second = start({ ...observation, packet: { summary: '另一个目标' } })
  abort.abort()
  expect(await late).toEqual(unavailable)
  expect(h.deliveries).toHaveBeenCalledTimes(2)
  expect(await first.submit(quiet)).toEqual({ ok: true })
  first.idle()
  const b = await second
  expect(b.prompt()).toContain('另一个目标')
  expect(await b.submit(quiet)).toEqual({ ok: true })
  expect(await b.result).toEqual(quiet)
  expect(h.deliveries).toHaveBeenCalledTimes(3)
})

it('rejects mismatched session IDs and authorization changes before or during native delivery', async () => {
  const { h, worker, start, stop } = await fixture()
  h.controller.create.mockResolvedValueOnce({ sessionId: 'wrong' } as never)
  expect(await worker.decide(event())).toEqual(quiet)
  expect(await worker.decide(event({ valid: () => false }))).toEqual(quiet)
  expect(h.deliveries).not.toHaveBeenCalled()
  let valid = true
  const a = await start({ valid: () => valid })
  valid = false
  expect(await a.submit({ action: 'speak', text: '迟到' })).toMatchObject({ ok: false })
  expect(a.prompt()).not.toContain('阶段数据')
  a.idle()
  expect(await a.result).toEqual(quiet)
  const abort = new AbortController()
  const b = await start({ signal: abort.signal })
  abort.abort()
  expect(await b.result).toEqual(quiet)
  const c = await start({ runId: 'next' })
  stop()
  expect(await c.result).toEqual(quiet)
  expect(await c.submit(quiet)).toMatchObject({ ok: false })
  expect(await worker.decide(event())).toEqual(quiet)
})
