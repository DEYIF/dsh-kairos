import { randomUUID } from 'node:crypto'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startRuntime } from '@upstream-fixtures/host.ts'
import { HouseholdRouter } from '../src/household-router.ts'
import { requestStudyStyle } from '../src/study/style-agent.ts'

const tool = 'kairos_study_style'
const input = { current: '称呼“小苗”，先让孩子自己试。', request: '说话再严厉一点。' }
const patch = {
  tone: '把要求说清楚，语气坚定，留时间给孩子动笔。',
  welcome: ['先定个目标，准备好就开始。', '今天从哪儿开始？', '准备好了吗？我们开始吧。'],
  summary: '开场就说清下一步，仍然会等孩子自己试。',
}

// Exercise the native DSH inbox and calibration lifecycle. Only the model's choice is supplied here.
async function fixture() {
  const host = await startRuntime()
  const { runtime, agents, ctx, tools, systemPrompts } = host
  const masterId = runtime.masterId
  const master = agents.get(masterId)!
  const router = new HouseholdRouter(runtime, '家庭对话专用策略')
  const stop = router.install(ctx as never)
  onTestFinished(async () => { stop(); await host.stop() })
  const policy = () => systemPrompts.get(masterId)!.find(s => s.name === 'dsh-superagent-policy')!.text({})
  const relays = () => host.relays(masterId)
  const read = async () => {
    await vi.waitFor(() => expect(relays().at(-1)?.kind).toBe(tool))
    const text = policy()
    expect(text).not.toContain('家庭对话专用策略')
    expect(text).toContain(tool)
    expect(text).toContain('不得把它写成邀问或开场白')
    const envelope = JSON.parse(text.split('\n').at(-1)!)
    expect(envelope.id).toBe(relays().at(-1)?.id)
    expect(envelope.packet).toEqual(input)
    return envelope.id
  }
  const guard = vi.mocked(master.ctx.tools.guard).mock.calls.at(-1)![0]
  const blocked = (name: string) => guard({ name, agent: master } as never)
  const invoke = (args: unknown, name = tool, extra = {}) => tools.get(masterId)!.get(name)!.execute(
    args, { agent: master, signal: AbortSignal.timeout(10_000), ...extra } as never)
  const end = (kind = 'completed') => {
    ctx.emit('session/event', master.session as never, { type: 'turn/end', data: { reason: { kind } } } as never)
    master.status = 'idle'
  }
  const mix = async () => {
    await runtime.sessions.prompt(masterId, randomUUID(), '无关消息', 'steer')
    host.step(masterId)
  }
  return { router, policy, relays, read, blocked, invoke, end, mix }
}

it('isolates a sparse style draft and returns it only after one completed master turn', async () => {
  const { router, policy, relays, read, blocked, invoke, end } = await fixture()
  expect(blocked(tool)).toBeTruthy()
  const extra = { ...input, history: ['家庭私聊内容'] }
  const pending = requestStudyStyle(router, extra, AbortSignal.timeout(10_000), () => true)
  const id = await read()
  for (const value of Object.values(input)) expect(JSON.stringify(relays())).not.toContain(value)
  expect(policy()).not.toContain(extra.history[0])
  expect(blocked(tool)).toBeUndefined()
  for (const name of ['kairos_home', 'kairos_run', 'pwsh', 'orchestrator_route', 'kairos_device_say'])
    expect(blocked(name)).toBeTruthy()
  expect(await invoke({ id, action: 'quiet' }, 'kairos_home')).toMatchObject({ ok: false })
  expect(await invoke({ id, plan: { kind: 'ignore' } }, 'kairos_run')).toMatchObject({ ok: false })
  expect(await invoke({ id: randomUUID(), patch })).toMatchObject({ ok: false })
  expect(await invoke({ id, patch }, tool, { agent: {} })).toMatchObject({ ok: false })
  for (const invalid of [
    { phoneSeconds: 5 }, { name: '苗'.repeat(11) }, { tone: '稳'.repeat(101) }, { order: '  ' },
    { welcome: ['甲', '乙'] }, { welcome: ['甲', ' 甲', '丙'] }, { welcome: ['甲', '乙', '丙'.repeat(46)] },
    { welcome: ['这一步算错了，别急。','读一下第一题。','你在玩手机。'], summary:'开场会更自然。' },
  ]) expect(await invoke({ id, patch: invalid })).toMatchObject({ ok: false })
  const concludeTurn = vi.fn()
  expect(await invoke({ id, patch }, tool, { concludeTurn })).toEqual({ ok: true })
  expect(concludeTurn).toHaveBeenCalledOnce()
  expect(await invoke({ id, patch })).toMatchObject({ ok: false })
  expect(router.active).toBe(true)
  end()
  await expect(pending).resolves.toEqual(patch)
  expect(policy()).not.toContain(input.request)
  expect(blocked(tool)).toBeTruthy()
  expect(blocked('pwsh')).toBeUndefined()
})

it.each(['revoked', 'aborted', 'mixed', 'error', 'no-tool'])('rejects a draft when the turn is %s', async reason => {
  const { router, read, invoke, end, mix } = await fixture()
  const controller = new AbortController()
  let valid = true
  const rejected = expect(requestStudyStyle(router, input, controller.signal, () => valid)).rejects.toThrow()
  const id = await read()
  if (reason !== 'no-tool') expect(await invoke({ id, patch })).toEqual({ ok: true })
  if (reason === 'revoked') valid = false
  if (reason === 'aborted') controller.abort()
  if (reason === 'mixed') await mix()
  end(reason === 'error' ? 'error' : 'completed')
  await rejected
  expect(router.active).toBe(false)
})

it('waits for a private Home turn without sharing either packet or its tool', async () => {
  const { router, policy, relays, read, blocked, invoke, end } = await fixture()
  const home = { id: randomUUID(), valid: () => true, packet: () => ({ text: '家庭会话' }), handle: vi.fn(), finish: vi.fn() }
  await router.submit(home)
  const pending = requestStudyStyle(router, input, AbortSignal.timeout(10_000), () => true)
  expect(relays()).toHaveLength(1)
  expect(policy()).not.toContain(input.request)
  expect(blocked(tool)).toBeTruthy()
  expect(await invoke({ id: home.id, patch })).toMatchObject({ ok: false })
  expect(await invoke({ id: home.id, action: 'quiet' }, 'kairos_home')).toEqual({ ok: true })
  end()
  const id = await read()
  expect(policy()).not.toContain('家庭会话')
  expect(await invoke({ id, patch })).toEqual({ ok: true })
  end()
  await expect(pending).resolves.toEqual(patch)
})
