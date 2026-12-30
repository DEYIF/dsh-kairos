import { randomUUID } from 'node:crypto'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startRuntime } from '@upstream-fixtures/host.ts'
import { evidenceFingerprint, type Source } from '../src/agreements.ts'
import { HouseholdRouter } from '../src/household-router.ts'
import { RunIntent } from '../src/run-intent.ts'
import type { IntentContext } from '../src/run-plan.ts'
import { setup } from './run-fixture.ts'

// The upstream fixture drives native Session admission and tool registration.
// Only the actual model choice is supplied here, without any inference traffic.
async function fixture() {
  const state = setup()
  const host = await startRuntime()
  const { runtime, agents, ctx, tools, systemPrompts } = host
  const masterId = runtime.masterId
  const master = agents.get(masterId)!
  const router = new HouseholdRouter(runtime, '家庭私聊专用规则')
  const stop = router.install(ctx as never)
  onTestFinished(async () => { stop(); await host.stop() })
  const planner = new RunIntent(router, '按来源理解当前委托')
  const plan = (source: Source, options: Partial<IntentContext> = {}, signal = AbortSignal.timeout(10_000)) =>
    planner.plan(source, { grant: state.grant, agreements: state.control.waiting(), runs: state.control.open(),
      recent: [], ...options }, signal)
  const relays = () => host.relays(masterId)
  const policy = () => systemPrompts.get(masterId)!.find(s => s.name === 'dsh-superagent-policy')!.text({})
  const read = async (index = 0) => {
    await vi.waitFor(() => expect(relays()[index]?.kind).toBe('kairos_run'))
    const prompt = policy()
    expect(prompt).toContain('按来源理解当前委托')
    expect(prompt).not.toContain('家庭私聊专用规则')
    const envelope = JSON.parse(prompt.split('\n').at(-1)!)
    expect(envelope.id).toBe(relays().at(-1)?.id)
    return envelope
  }
  const guard = vi.mocked(master.ctx.tools.guard).mock.calls.at(-1)![0]
  const blocked = (name: string) => guard({ name, agent: master } as never)
  const invoke = (args: unknown, name = 'kairos_run', extra = {}) => tools.get(masterId)!.get(name)!.execute(
    args, { agent: master, signal: AbortSignal.timeout(10_000), ...extra } as never)
  const end = (kind = 'completed') => {
    if (kind === 'idle') ctx.emit('agent/status', { agent: master, status: 'idle' } as never)
    else if (kind === 'start') ctx.emit('session/event', master.session as never, { type: 'turn/start' } as never)
    else ctx.emit('session/event', master.session as never, { type: 'turn/end',
      data: kind === 'missing' ? undefined : { turn: 1, reason: { kind } } } as never)
    master.status = 'idle'
  }
  const mix = async () => {
    await runtime.sessions.prompt(masterId, randomUUID(), 'other', 'steer')
    host.step(masterId)
  }
  return { state, router, plan, read, relays, blocked, invoke, end, mix, policy }
}

it('confines group evidence to eligible inputs and binds the result to one master tool call', async () => {
  const { state, plan, read, relays, invoke, blocked, end, policy } = await fixture()
  const prior = state.source('feishu', '排练记得调整机位', { actor: 'group-speaker' })
  const other = state.source('feishu', '别的群', { chat: 'elsewhere' })
  const foreign = state.source('feishu', '另一租户', { tenantKey: 'elsewhere' })
  const current = state.source('feishu', '以后每次排练都注意一下')
  const pending = plan(current, { recent: [prior, other, foreign, state.source('voice', '现场问答'), current] })
  const { id, packet } = await read()
  expect(packet.current).toMatchObject({ text: current.text, channel: 'feishu' })
  expect(packet.recent).toEqual([expect.objectContaining({ text: prior.text, ref: 'M1' })])
  for (const value of [prior.actor, current.actor, current.chat, prior.id]) expect(JSON.stringify(packet)).not.toContain('"' + value + '"')
  expect(JSON.stringify(relays())).not.toContain(current.text)
  expect(blocked('kairos_run')).toBeUndefined()
  for (const name of ['kairos_home', 'pwsh', 'kairos_device_say', 'orchestrator_route']) expect(blocked(name)).toBeTruthy()
  const action = { id, plan: { kind: 'create', definition: {
    title: '排练', subject: '现场本人', startWhen: '宣布开始排练', durationSeconds: 60,
    goals: [{ label: '白板', trigger: '可见白板', reminder: '调整一下机位。' }],
  }, evidence: [{ ref: 'M1', quote: '调整机位' }, { ref: 'M2', quote: other.text }] } }
  expect(await invoke({ id, action: 'quiet' }, 'kairos_home')).toMatchObject({ ok: false })
  for (const spoof of [{ ...action, id: randomUUID() }, { id, plan: { kind: 'create', evidence: [{ sourceId: prior.id }] } },
    { id, plan: { kind: 'create', definition: { recipient: 'someone' } } }]) {
    expect(await invoke(spoof)).toMatchObject({ ok: false })
  }
  const concludeTurn = vi.fn()
  expect(await invoke(action, 'kairos_run', { concludeTurn })).toEqual({ ok: true })
  expect(concludeTurn).toHaveBeenCalledOnce()
  expect(await invoke(action)).toMatchObject({ ok: false })
  end()
  expect(policy()).not.toContain(current.text)
  const result = await pending
  expect(result).toMatchObject({ kind: 'create', definition: { quote: current.text, feedback: 'requester',
    goals: [{ condition: '可见白板' }] } })
  expect(result.evidence).toEqual([{ sourceId: prior.id, start: 4, end: 8, fingerprint: evidenceFingerprint(prior) }])
  expect(state.control.waiting()).toHaveLength(0)
})

it('installs a group concern as one quiet future agreement and keeps a follow-up off the live run', async () => {
  const { state, plan, read, invoke, end, policy } = await fixture()
  const prior = state.source('feishu', '这次练琴的录像又没录好')
  const current = state.source('feishu', '会不会是排练时老有人挡住镜头？')
  state.store.save('origin', prior)
  const pending = plan(current, { recent: [prior] })
  const { id } = await read()
  expect(policy()).toContain('inferred')
  const goal = { label: '挡镜头', trigger: '有人挡住镜头', reminder: '请让开镜头。' }
  // Even contradictory model defaults must not turn a concern into immediate action or a private report.
  expect(await invoke({ id, plan: { kind: 'create', inferred: true, startNow: true, definition: {
    title: '排练录像', subject: '现场本人', startWhen: '现在', startNow: true, feedback: 'requester',
    goals: [goal],
  }, evidence: [{ ref: 'M1', quote: '练琴的录像' }] } })).toEqual({ ok: true })
  end()
  const installed = state.control.apply(current, await pending)
  expect(installed.status).toBe('installed')
  expect(state.control.open()).toHaveLength(0)
  expect(state.control.waiting()[0]?.definition).toMatchObject({
    feedback: 'local', recurring: true, goals: [{ notify: false }], startWhen: expect.not.stringMatching(/^现在/),
  })
  expect(state.store.get('origin', current.id)?.formation?.evidence).toHaveLength(1)
  expect(state.store.pending(state.grant.epoch)).toHaveLength(0)
  const run = state.command('start', 'voice', installed.agreementId).runId!
  expect(state.run(run).share).toBe(false)
  const follow = state.source('feishu', '还有人走到镜头外了')
  const next = plan(follow)
  const envelope = await read(1)
  expect(envelope.packet.agreements[0].canSupplement).toBe(true)
  expect(await invoke({ id: envelope.id, plan: { kind: 'revise', target: 'A1', inferred: true, apply: 'both',
    definition: { recurring: false, durationSeconds: 300, startWhen: '现在',
      goals: [{ label: '出画', trigger: '表演者走出画面', reminder: '请回到画面里。', notify: true }] },
  } })).toEqual({ ok: true })
  end()
  expect(state.control.apply(follow, await next).status).toBe('updated')
  expect(state.control.waiting()).toHaveLength(1)
  expect(state.control.waiting()[0]?.definition).toMatchObject({ recurring: true, durationSeconds: 0, quote: follow.text })
  expect(state.control.waiting()[0]?.definition.goals.map(g => g.notify)).toEqual([false, false])
  expect(state.run(run).definition.goals).toHaveLength(1)
})

it('does not use inferred concerns to control a run or change a reporting agreement', async () => {
  const { state, plan, read, invoke, end } = await fixture()
  state.create()
  const current = state.source('feishu', '以后拍摄别再漏掉人了')
  const pending = plan(current)
  const { id, packet } = await read()
  expect(packet.agreements[0].canSupplement).toBe(false)
  expect(await invoke({ id, plan: { kind: 'revise', inferred: true, target: 'A1',
    definition: { feedback: 'local' } } })).toEqual({ ok: true })
  end()
  expect(await pending).toMatchObject({ kind: 'clarify' })
  const next = plan(state.source('feishu', '现在是不是又挡住了？'))
  const envelope = await read(1)
  expect(await invoke({ id: envelope.id, plan: { kind: 'control', inferred: true, operation: 'start', target: 'A1' } }))
    .toEqual({ ok: true })
  end()
  expect(await next).toMatchObject({ kind: 'clarify' })
})

it('keeps a spoken question silent and admits one queued request only after the turn boundary', async () => {
  const { state, plan, read, relays, invoke, end } = await fixture()
  const run = state.start()
  const pending = plan(state.source('voice', '这一小节为什么不对？'))
  const second = plan(state.source('feishu', '暂停排练'))
  await expect(plan(state.source('voice', '第三条'))).rejects.toThrow()
  const { id, packet } = await read()
  expect(relays()).toHaveLength(1)
  expect(packet.running[0]).toMatchObject({ id: 'R1', agreement: 'A1' })
  const question = { kind: 'question', detail: '提问节拍', target: 'R1' }
  expect(await invoke({ id, plan: { ...question, offer: '让我来回答' } })).toMatchObject({ ok: false })
  expect(await invoke({ id, plan: { ...question, target: run } })).toMatchObject({ ok: false })
  expect(await invoke({ id, plan: question })).toEqual({ ok: true })
  end()
  const result = await pending
  expect(result).toMatchObject({ kind: 'question', target: run, detail: '提问节拍' })
  expect(result.offer).toBeUndefined()
  const next = await read(1)
  expect(next.id).not.toBe(id)
  expect(next.packet.current.channel).toBe('feishu')
  const pause = { kind: 'control', target: 'R1', operation: 'pause' }
  expect(await invoke({ id, plan: pause })).toMatchObject({ ok: false })
  expect(await invoke({ id: next.id, plan: pause })).toEqual({ ok: true })
  end()
  expect(await second).toMatchObject({ ...pause, target: run })
})

it.each(['accepted', 'revoked', 'aborted', 'timeout'])('waits behind Home without mixing its data or keeping a stale intent (%s)', async reason => {
  const { state, router, plan, relays, read, end, invoke, policy } = await fixture()
  const home = { id: randomUUID(), valid: () => true, packet: () => ({ text: '家庭私聊' }), handle: vi.fn(), finish: vi.fn() }
  await router.submit(home)
  const abort = new AbortController()
  let valid = true
  if (reason === 'timeout') vi.useFakeTimers()
  const pending = plan(state.source('voice', '先不操作'), { valid: () => valid }, abort.signal)
  expect(relays()).toHaveLength(1)
  expect(policy()).toContain('家庭私聊专用规则')
  expect(policy()).not.toContain('先不操作')
  if (reason !== 'accepted') {
    const rejected = expect(pending).rejects.toThrow()
    if (reason === 'revoked') valid = false
    if (reason === 'aborted') abort.abort()
    if (reason === 'timeout') {
      try { await vi.advanceTimersByTimeAsync(15_000) } finally { vi.useRealTimers() }
    }
    if (reason === 'revoked') end()
    await rejected
    if (reason !== 'revoked') end()
    expect(relays()).toHaveLength(1)
    expect(router.active).toBe(false)
    return
  }
  expect(await invoke({ id: home.id, plan: { kind: 'ignore' } })).toMatchObject({ ok: false })
  expect(await invoke({ id: home.id, action: 'quiet' }, 'kairos_home')).toEqual({ ok: true })
  end()
  const { id } = await read(1)
  expect(home.finish).toHaveBeenCalledExactlyOnceWith('done')
  expect(await invoke({ id, plan: { kind: 'ignore' } })).toEqual({ ok: true })
  end()
  expect(await pending).toMatchObject({ kind: 'ignore' })
})

it('preserves a selected Home preset on preview and does not apply it to the runtime', async () => {
  const { state, plan, read, invoke, end, policy } = await fixture()
  const agreement = state.create()
  const pending = plan(state.source('home', '改成一分钟', { actor: state.grant.device }), { homeEdit: true })
  const { id, packet } = await read()
  expect(policy()).toContain('本次已选定 A1')
  expect(packet.current.channel).toBe('home')
  expect(packet.agreements[0].id).toBe('A1')
  expect(await invoke({ id, plan: { kind: 'revise', target: 'A1', definition: { durationSeconds: 60 } } })).toEqual({ ok: true })
  end()
  expect(await pending).toMatchObject({ kind: 'revise', target: agreement.agreementId, apply: 'future', startNow: false,
    definition: { durationSeconds: 60, title: '排练', feedback: 'requester' } })
  expect(state.control.waiting()[0]!.definition.durationSeconds).toBe(2700)
})

it.each(['mixed', 'abort', 'expired', 'aborted', 'error', 'blocked', 'max-tokens', 'idle', 'start', 'missing'])(
  'discards even a submitted candidate if the turn becomes %s', async reason => {
  const { state, plan, read, invoke, blocked, end, mix, router } = await fixture()
  const abort = new AbortController()
  const run = state.start()
  let valid = true
  const pending = expect(plan(state.source('voice', '暂停'), { valid: () => valid }, abort.signal)).rejects.toThrow()
  const { id } = await read()
  const action = { id, plan: { kind: 'control', target: 'R1', operation: 'pause' } }
  expect(await invoke(action)).toEqual({ ok: true })
  if (reason === 'mixed') await mix()
  else if (reason === 'abort') abort.abort()
  else if (reason === 'expired') valid = false
  expect(await invoke(action)).toMatchObject({ ok: false })
  expect(blocked('pwsh')).toBeTruthy()
  end(['mixed', 'abort', 'expired'].includes(reason) ? 'completed' : reason)
  await pending
  expect(router.active).toBe(false)
  expect(state.run(run).state).toBe('running')
})

it('checks the grant and signal before admitting a relay and again before taking a tool result', async () => {
  const { state, plan, read, relays, invoke, policy, end } = await fixture()
  const current = state.source('voice', '开始了吗')
  expect(await plan({ ...current, actor: 'unknown-device' })).toMatchObject({ kind: 'ignore' })
  await expect(plan(current, {}, AbortSignal.abort())).rejects.toThrow()
  await expect(plan(current, { valid: () => false })).rejects.toThrow()
  expect(relays()).toHaveLength(0)
  let valid = true
  const pending = expect(plan(current, { valid: () => valid })).rejects.toThrow()
  const { id } = await read()
  valid = false
  expect(policy()).not.toContain(current.text)
  expect(await invoke({ id, plan: { kind: 'ignore' } })).toMatchObject({ ok: false })
  end()
  await pending
})
