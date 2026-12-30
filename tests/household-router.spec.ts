import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { startRuntime } from '@upstream-fixtures/host.ts'
import type { CalibrationProvider, RuntimeLike } from '../src/contracts.ts'
import { HouseholdRouter, type HouseholdRequest } from '../src/household-router.ts'

afterEach(() => vi.useRealTimers())

function request(): HouseholdRequest {
  return { id: randomUUID(), valid: vi.fn(() => true), packet: vi.fn(() => ({ data: '家庭聚会需要准备饮用水' })),
    handle: vi.fn(() => 'private answer'), finish: vi.fn() }
}

async function fixture() {
  const h = await startRuntime()
  const { runtime, ctx, agents, tools } = h
  const sessionId = runtime.masterId
  const master = agents.get(sessionId)!
  const register = vi.spyOn(master.ctx.tools, 'register')
  const role = 'orchestrator' as const
  // The older prototype fixture has no calibration hook, but provides the
  // same native Sessions, AgentDelivery and scoped tool registration.
  let read!: CalibrationProvider
  const host = {
    masterId: sessionId, sessions: runtime.sessions,
    calibration: {
      register(provider: CalibrationProvider) {
        read = provider
        return runtime.calibration?.register(provider) ?? (() => {})
      },
    },
  }
  const router = new HouseholdRouter(host as RuntimeLike, '家庭协作规则')
  const stop = router.install(ctx as never)
  onTestFinished(async () => { stop(); await h.stop() })
  const agent = agents.get(sessionId)!
  const guard = vi.mocked(master.ctx.tools.guard).mock.calls.at(-1)![0]
  const invoke = tools.get(sessionId)!.get('kairos_home')!.execute
  const run = (args: unknown, extra: object = {}) => invoke(args, {
    signal: AbortSignal.timeout(10000), agent, ...extra,
  } as never) as Promise<{ ok: boolean }>
  const section = () => read({ role, sessionId })
  const end = () => ctx.emit('session/event', master.session as never, { type: 'turn/end' } as never)
  const other = async () => {
    await runtime.sessions.prompt(sessionId, randomUUID(), 'other', 'steer')
    h.step(sessionId)
  }
  const check = (name: string) => guard({ name, agent } as never)
  const enabled = (name = 'kairos_home') => register.mock.calls.find(([tool]) => tool.name === name)![1].when({ agent })
  return { h, router, master, sessionId, read, check, run, end, other, section, stop, enabled }
}

it('follows the native turn sequence without mistaking system reminders for another sender', async () => {
  const { h, router, master, enabled, section, run, check, end } = await fixture()
  master.status = 'running'
  const job = request()
  await router.submit(job)
  const message = master.inbox.nextTurn.at(-1)!
  const emit = (type: string, data: unknown) => h.ctx.emit('session/event', master.session as never, { type, data } as never)
  emit('turn/start', { turn: 1 })
  expect(enabled()).toBe(false)
  h.ctx.emit('agent/inbox/claimed', { agent: master, message, turn: 1 } as never)
  expect(enabled()).toBe(true)
  expect(enabled('kairos_study_style')).toBe(false)
  expect(enabled('kairos_run')).toBe(false)
  expect(section()!.text).toContain(job.id)
  expect(check('kairos_home')).toBeTruthy()
  emit('user/message', message)
  for (const [kind, form] of [['runtime-context', 'snapshot'], ['time-context', 'snapshot'],
    ['agent-instructions', 'instructions'], ['skill-catalog', 'catalog'], ['model-selection', 'notice']]) {
    emit('user/message', { id: randomUUID(), source: { kind, form } })
  }
  expect(check('kairos_home')).toBeUndefined()
  expect((await run({ id: job.id, action: 'reply', text: '好的' })).ok).toBe(true)
  end()
  expect(job.finish).toHaveBeenCalledExactlyOnceWith('done')
  expect(enabled()).toBe(false)
})

it('scopes the native master calibration and callback to this envelope only and consumes its decision once', async () => {
  const { h, router, master, sessionId, read, check, section, run, end } = await fixture()
  const job = request()
  const { id } = job
  expect(section()).toBeUndefined()
  expect(check('pwsh')).toBeUndefined()
  expect(check('kairos_home')).toBeTruthy()
  await router.submit(job)
  expect(router.active).toBe(true)
  expect(h.relays(sessionId)).toContainEqual(expect.objectContaining({ id, kind: 'kairos_home' }))
  expect(JSON.stringify(h.relays(sessionId))).not.toContain('家庭聚会需要准备饮用水')
  expect(read({ sessionId, role: 'worker' })).toBeUndefined()
  expect(read({ sessionId: 'other', role: 'orchestrator' })).toBeUndefined()
  expect(section()).toMatchObject({ id: 'kairos-home', text: expect.stringContaining('家庭聚会需要准备饮用水') })
  if (h.systemPrompts) {
    const routerPolicy = h.systemPrompts.get(sessionId)!.find(s => s.name === 'dsh-superagent-policy')!
    expect(routerPolicy.text({})).toContain('家庭协作规则')
  }
  for (const name of ['orchestrator_route', 'orchestrator_reply', 'kairos_device_say', 'read', 'pwsh'])
    expect(check(name)).toBeTruthy()
  expect(check('kairos_home')).toBeUndefined()
  const input = { id, action: 'revise', target: 'A1', definition: { durationSeconds: 1800 }, references: ['P1'] }
  for (const args of [{ ...input, id: randomUUID() }, { ...input, admin: true }, { ...input, definition: { feedback: 'local' } }])
    expect((await run(args)).ok).toBe(false)
  expect((await run(input, { agent: { ...master } })).ok).toBe(false)
  expect((await run(input, { signal: AbortSignal.abort() })).ok).toBe(false)
  expect(job.handle).not.toHaveBeenCalled()
  const concludeTurn = vi.fn()
  expect(await run(input, { concludeTurn })).toEqual({ ok: true })
  expect(concludeTurn).toHaveBeenCalledOnce()
  expect(job.handle).toHaveBeenCalledWith(input)
  expect((await run(input)).ok).toBe(false)
  expect(check('orchestrator_route')).toBeTruthy()
  expect(job.finish).not.toHaveBeenCalled()
  end()
  expect(router.active).toBe(false)
  expect(job.handle).toHaveBeenCalledOnce()
  expect(job.finish).toHaveBeenCalledExactlyOnceWith('done')
  expect(check('pwsh')).toBeUndefined()
  expect(section()).toBeUndefined()
  expect((await run(input)).ok).toBe(false)
})

it('limits search to two reads, refreshes the next packet and rechecks the grant before the final operation', async () => {
  const { router, run, section, end } = await fixture()
  const job = request()
  await router.submit(job)
  const search = { id: job.id, action: 'search', text: '上次练习' }
  section()
  for (const ok of [true, true, false]) expect((await run(search)).ok).toBe(ok)
  expect(job.handle).toHaveBeenCalledTimes(2)
  job.packet = () => ({ updated: '检索到的片段' })
  expect(section()!.text).toContain('检索到的片段')
  job.valid = () => false
  expect(section()).toBeUndefined()
  expect((await run({ id: job.id, action: 'delegate' })).ok).toBe(false)
  end()
  expect(job.finish).toHaveBeenCalledExactlyOnceWith('failed')
})

it('drops the request when another source steers into its turn and holds the egress guard until the boundary', async () => {
  const { router, check, run, end, section, other } = await fixture()
  const job = request()
  await router.submit(job)
  section()
  await other()
  expect(section()).toBeUndefined()
  expect((await run({ id: job.id, action: 'quiet' })).ok).toBe(false)
  expect(check('orchestrator_reply')).toBeTruthy()
  expect(job.handle).not.toHaveBeenCalled()
  expect(job.finish).toHaveBeenCalledExactlyOnceWith('mixed')
  end()
  expect(check('orchestrator_route')).toBeUndefined()
})

it('holds public voice dispatch through a pending and then cancelled private ASR turn until the real boundary', async () => {
  const { router, check, section, end } = await fixture()
  const intent = new AbortController()
  const voice = new AbortController()
  await router.whenUnrestricted(voice.signal)
  await router.submit({ ...request(), instructions: '判断活动意图', signal: intent.signal, handle: vi.fn() })
  const dispatch = vi.fn()
  const ready = router.whenUnrestricted(voice.signal).then(dispatch)
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(dispatch).not.toHaveBeenCalled()
  expect(section()!.text).toContain('kairos_run')
  intent.abort()
  expect(router.active).toBe(false)
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(check('orchestrator_route')).toBeTruthy()
  expect(dispatch).not.toHaveBeenCalled()
  end()
  await ready
  expect(dispatch).toHaveBeenCalledOnce()
  expect(check('orchestrator_route')).toBeUndefined()
})

it('cancels public waiters on abort or disposal without changing the private guard', async () => {
  const { router, section, check, stop } = await fixture()
  await router.submit(request())
  section()
  const first = new AbortController()
  const second = new AbortController()
  const aborted = router.whenUnrestricted(first.signal)
  const disposed = router.whenUnrestricted(second.signal)
  first.abort(new Error('voice timeout'))
  expect(check('orchestrator_route')).toBeTruthy()
  stop()
  await Promise.all([
    expect(aborted).rejects.toThrow('voice timeout'),
    expect(disposed).rejects.toThrow(),
    expect(router.whenUnrestricted(second.signal)).resolves.toBeUndefined(),
  ])
})

it('does not attach a queued Home packet to the active master turn or to a spoofed message', async () => {
  const { h, router, master, section, check, end, run } = await fixture()
  await h.runtime.sessions.prompt(h.runtime.masterId, 'original', 'busy', 'queue')
  const job = request()
  await router.submit(job)
  expect(section()).toBeUndefined()
  const others = request()
  await expect(router.submit(others)).rejects.toThrow()
  expect(others.finish).toHaveBeenCalledExactlyOnceWith('failed')
  expect(router.active).toBe(true)
  end()
  const queued = master.inbox.nextTurn.at(-1)!
  const emit = (message: unknown) => h.ctx.emit('agent/inbox/claimed', { agent: master, message, turn: 2 } as never)
  emit({ ...queued, source: { kind: 'user' } })
  expect(section()).toBeUndefined()
  expect(check('read')).toBeUndefined()
  emit(queued)
  expect(job.finish).toHaveBeenCalledExactlyOnceWith('mixed')
  expect((await run({ id: job.id, action: 'quiet' })).ok).toBe(false)
  expect(job.handle).not.toHaveBeenCalled()
})

it('does not accept tool execution before the master acknowledges the exact relay, or after disposal', async () => {
  const { h, router, master, run, section, stop } = await fixture()
  master.status = 'running'
  const job = request()
  await router.submit(job)
  const message = master.inbox.nextTurn.at(-1)!
  h.ctx.emit('agent/inbox/claimed', { agent: master, message, turn: 1 } as never)
  expect(section()!.text).toContain(job.id)
  const input = { id: job.id, action: 'quiet' }
  expect((await run(input)).ok).toBe(false)
  h.ctx.emit('session/event', { id: master.id } as never, { type: 'user/message', data: message } as never)
  expect((await run(input)).ok).toBe(false)
  h.ctx.emit('agent/disposed', { agent: master } as never)
  stop()
  expect(job.finish).toHaveBeenCalledExactlyOnceWith('failed')
  expect(job.handle).not.toHaveBeenCalled()
  expect(h.tools.get(master.id)!.has('kairos_home')).toBe(false)
  expect(router.active).toBe(false)
})

it('times out even when the native send never acknowledges; a delayed enqueue cannot revive the job', async () => {
  const { h, router } = await fixture()
  vi.useFakeTimers()
  let authorize!: () => void
  vi.spyOn(h.runtime.sessions, 'prompt').mockImplementation(async (_s, _i, _t, _m, check) => {
    authorize = check!
    await new Promise(() => {})
  })
  const job = request()
  const sent = expect(router.submit(job)).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(100_000)
  await sent
  expect(router.active).toBe(false)
  expect(job.finish).toHaveBeenCalledExactlyOnceWith('timeout')
  expect(authorize).toThrow()
  vi.useRealTimers()
})

it('ignores replay of the exact committed id outside a live inbox claim', async () => {
  const { h, router, master, section, run } = await fixture()
  master.status = 'running'
  const job = request()
  await router.submit(job)
  const message = master.inbox.nextTurn.at(-1)!
  h.ctx.emit('session/event', master.session as never, { type: 'user/message', data: message } as never)
  expect(section()).toBeUndefined()
  expect((await run({ id: job.id, action: 'quiet' })).ok).toBe(false)
  h.ctx.emit('agent/inbox/discarded', { agent: master, message } as never)
  expect(job.finish).toHaveBeenCalledExactlyOnceWith('failed')
  expect(router.active).toBe(false)
})

it('never echoes an executor failure into shared history or reopens a failed tool', async () => {
  const { router, section, run, check, end } = await fixture()
  const job = request()
  job.handle = vi.fn(() => { throw new Error('private details') })
  await router.submit(job)
  section()
  const decision = { id: job.id, action: 'preference', text: '练习时提问尽量简短' }
  const answer = await run(decision)
  expect(answer.ok).toBe(false)
  expect(JSON.stringify(answer)).not.toContain('private details')
  expect((await run(decision)).ok).toBe(false)
  expect(check('pwsh')).toBeTruthy()
  end()
  expect(job.handle).toHaveBeenCalledOnce()
  expect(job.finish).toHaveBeenCalledExactlyOnceWith('failed')
})
