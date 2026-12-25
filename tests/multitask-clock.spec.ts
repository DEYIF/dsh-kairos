import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { JsonState } from '../src/data.ts'
import { EmergentServices } from '../src/emergent-services.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { MemoRsiClient, type ObserveInput } from '../src/memo-rsi-client.ts'
import { bindOutbox } from '../src/service-delivery.ts'
import { UnitStore } from '../src/units.ts'
import { WorkflowRegistry, type WorkflowSample } from '../src/workflow.ts'

const time = (n: number) => new Date(Date.UTC(2026, 11, 16, 3, 0, 0, n * 1_000)).toISOString()
const clock = { mode: 'continuous', threshold: 45, windowSeconds: 0, maxGapSeconds: 10 } as const
const once = { mode: 'once', threshold: 1, windowSeconds: 0, maxGapSeconds: 0 } as const
const rule = '小明，连续学习满 45 分钟就休息，写作业时不能玩手机游戏，查词可以'
const timer = {
  actor: '小明', subject: '小明', goal: '中途休息', action: 'voice', condition: '连续学习',
  content: '休息一下', visualWatch: '是否仍在学习', success: '起身休息', origin: 'agreement',
  evidenceIds: ['rule'], recurring: true, spec: { ...clock, threshold: 2700 },
}
const alert = { ...timer, goal: '遵守约定', condition: '做作业时玩手机游戏', visualWatch: '游戏或查词',
  success: '停止游戏', content: '请先放下手机', spec: once }
const lamp = { ...timer, goal: '提示达标', condition: '绿灯持续亮', visualWatch: '指示灯颜色', spec: clock }
const create = (definition: object) => ({ kind: 'create', reason: '约定', definition })
const dirs: string[] = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }) })
afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'multitask-clock-'))
  dirs.push(dir)
  const host = { outbox: { withdraw: vi.fn() } }
  const client = new MemoRsiClient('http://unused.invalid')
  const decision = vi.spyOn(client, 'recordAgentDecision')
  vi.spyOn(client, 'recordTraceDecision').mockResolvedValue({ ok: true })
  let seq = 0
  function start() {
    const state = new JsonState(join(dir, 'state.json'))
    const services = new EmergentServices({ state, client, host: host as never, enabled: true, principal: {},
      events: new EventStore(state), facts: new FactStore(state), units: new UnitStore(state) })
    const registry = new WorkflowRegistry(state)
    async function send(n: number, changes: object[], extra: Partial<ObserveInput> = {}, arrival = n) {
      vi.setSystemTime(time(arrival))
      const obs = { observationId: 'o' + seq++, occurredAt: time(n), modality: 'vision' as const, text: '状态',
        frameTimes: [time(n)], ...extra }
      decision.mockResolvedValueOnce({ traceId: obs.observationId, speaker: '小明', changes })
      await services.observe(obs, '')
    }
    async function init(defs: object[] = [lamp]) {
      await send(-1, defs.map(create), { modality: 'voice', text: defs.includes(lamp) ? '绿灯连续亮 45 秒时提醒' : rule,
        observationId: 'rule', frameTimes: undefined })
    }
    return { services, registry, host, state, init, send, restart: start }
  }
  return start()
}

it('P0-1 stable A/B/AB/BA identity and independent recurring, stop and restart', async () => {
  const ids = new Map<string, string>()
  for (const defs of [[timer], [alert], [timer, alert], [alert, timer]]) {
    const h = harness()
    await h.init(defs)
    await h.send(0, [...defs, { ...defs[0], goal: '同义改写' }].map(create), { modality: 'voice', text: rule })
    const list = h.services.services()
    expect(list).toHaveLength(defs.length)
    for (const def of defs) {
      const service = list.find(s => s.goal === def.goal)!
      expect(service.spec).toEqual(def.spec)
      if (!ids.has(def.goal)) ids.set(def.goal, service.serviceId)
      expect(service.serviceId).toBe(ids.get(def.goal))
    }
    if (defs.length < 2) continue
    const a = ids.get(timer.goal)!
    const b = ids.get(alert.goal)!
    const sample = (serviceId: string, value = 'yes') => ({ serviceId, value, kind: 'sample', reason: '观测' })
    for (const [i, value] of ['yes', 'yes', 'no', 'yes'].entries()) {
      await h.send(i + 1, [sample(a), sample(b, value)])
    }
    expect(h.services.actions().map(x => x.serviceId)).toEqual([b, b])
    h.services.command(b, 'stop')
    const next = h.restart()
    await next.send(5, [sample(a), sample(b)])
    expect(next.services.services().find(s => s.serviceId === b)?.state).toBe('stopped')
    expect(next.services.services().find(s => s.serviceId === a)?.progress?.progress).toBe(4)
  }
})

describe.each(['Host', 'Registry', 'Generated'] as const)('P0-2 %s', layer => {
  async function setup() {
    let h = harness()
    if (layer === 'Host') await h.init()
    if (layer === 'Generated') h.registry.crystallize(clock)
    let fired = 0
    let seq = 0
    const serviceId = h.services.services()[0]?.serviceId
    async function step(n: number, value: WorkflowSample['value'] = 'yes', arrival = n,
      extra: Partial<WorkflowSample> = {}) {
      vi.setSystemTime(time(arrival))
      const sample = { id: 's' + seq++, at: time(n), value, frameTimes: [time(n)], ...extra }
      if (layer === 'Host') {
        await h.send(n, [{ ...sample, serviceId, kind: 'sample', reason: '观测' }],
          { frameTimes: sample.frameTimes }, arrival)
        return h.services.services()[0]!.progress!
      }
      const result = h.registry.step('standalone', clock, sample)
      if (result.fire) fired++
      return result
    }
    const actions = () => layer === 'Host' ? h.services.actions().length : fired
    async function initial() {
      for (let i = 0; i <= 40; i += 5) {
        expect((await step(i)).progress).toBe(i)
        expect(actions()).toBe(0)
      }
    }
    return { step, actions, initial, restart() { h = h.restart() } }
  }

  it('T1 fires only once at 45s', async () => {
    const h = await setup()
    await h.initial()
    expect((await h.step(45)).progress).toBe(45)
    await h.step(50)
    expect(h.actions()).toBe(1)
  })

  it('T2 25–45 interruption resets continuous time and preserves confirmed total', async () => {
    const h = await setup()
    for (let i = 0; i <= 85; i += 5) {
      const result = await h.step(i, i >= 25 && i < 45 ? 'no' : 'yes')
      if (i === 65) {
        expect(result.progress).toBe(20)
        expect(result.coverage).toMatchObject({ confirmedSeconds: 40, continuousSeconds: 20, maxIntervalSeconds: 5 })
      }
      expect(h.actions()).toBe(0)
    }
    await h.step(90)
    expect(h.actions()).toBe(1)
  })

  it.each([true, false])('T3 red at 42, delayed=%s, only 1s confirmed', async delayed => {
    const h = await setup()
    await h.initial()
    if (!delayed) await h.step(42, 'no')
    await h.step(44)
    if (delayed) await h.step(42, 'no', 44.5)
    const before = (await h.step(45)).progress
    console.log(layer, { delayed, before, actions: h.actions() })
    expect(before).toBe(1)
    expect(h.actions()).toBe(0)
    expect((await h.step(43, 'yes', 46)).progress).toBe(1)
    expect(h.actions()).toBe(0)
  })

  it.each([true, false])('T4 middle interruption located=%s, no retroactive alert', async located => {
    const h = await setup()
    await h.initial()
    const result = await h.step(45, 'yes', 45, { frameTimes: [41, 42, 45].map(time),
      ...(located ? { frameValues: ['yes', 'no', 'yes'] as const } : { interrupted: true }) })
    console.log(layer, { located, progress: result.progress, actions: h.actions() })
    expect(result.progress).toBe(0)
    expect(h.actions()).toBe(0)
    expect((await h.step(50)).progress).toBe(5)
  })

  it('T4 delivery veto preserves measured time and can be reviewed again', async () => {
    const h = await setup()
    await h.initial()
    expect((await h.step(45, 'yes', 45, { deliveryAllowed: false })).progress).toBe(45)
    expect(h.actions()).toBe(0)
    await h.step(50)
    expect(h.actions()).toBe(1)
  })

  it('T6 busy and disconnect gap after restart does not count', async () => {
    const h = await setup()
    await h.initial()
    h.restart()
    const result = await h.step(55)
    expect(result.progress).toBe(0)
    expect(h.actions()).toBe(0)
    expect(result.coverage).toMatchObject({ confirmedSeconds: 40, continuousSeconds: 0,
      uncovered: expect.arrayContaining([{ from: time(40), to: time(55) }]) })
  })
})

it('T4 corrected end frame never fires an instant reminder', async () => {
  const h = harness()
  await h.init([alert])
  const serviceId = h.services.services()[0]!.serviceId
  await h.send(3, [{ kind: 'sample', serviceId, value: 'no', frameValues: ['no', 'yes', 'no'], reason: '已纠正' }],
    { frameTimes: [1, 2, 3].map(time) })
  expect(h.services.actions()).toHaveLength(0)
})

it('T4 a subsequent veto withdraws an unplayed reminder without erasing the observation', async () => {
  const h = harness()
  await h.init([alert])
  const serviceId = h.services.services()[0]!.serviceId
  const sample = { kind: 'sample', serviceId, value: 'yes', reason: '观察' }
  await h.send(1, [sample])
  bindOutbox(h.state, h.services.actions()[0]!.factId, 'unplayed')
  await h.send(2, [{ ...sample, deliveryAllowed: false }])
  expect(h.services.actions()[0]?.cancelled).toBe(true)
  expect(h.host.outbox.withdraw).toHaveBeenCalledWith('unplayed')
  expect(h.services.services()[0]?.progress?.progress).toBe(1)
})

it('T4 no interior overshoot triggers a notification before the end-frame break', async () => {
  const h = harness()
  await h.init([{ ...lamp, spec: { ...clock, threshold: 5 } }])
  const serviceId = h.services.services()[0]!.serviceId
  const sample = { kind: 'sample', serviceId, value: 'yes', reason: '观察' }
  await h.send(0, [sample])
  await h.send(6, [{ ...sample, value: 'no', frameValues: ['yes', 'no'] }], { frameTimes: [5, 6].map(time) })
  expect(h.services.actions()).toHaveLength(0)
  expect(h.services.services()[0]?.progress?.coverage).toMatchObject({ continuousSeconds: 0, confirmedSeconds: 5 })
})

it('T5 a direct attempt to switch a live clock without a new run cannot mutate progress', () => {
  const { registry } = harness()
  for (const t of [0, 5]) registry.step('clock', clock, { id: String(t), at: time(t), value: 'yes' })
  expect(() => registry.step('clock', once, { id: 'changed', at: time(6), value: 'yes' })).toThrow(/reset/)
  expect(registry.step('clock', clock, { id: 'next', at: time(10), value: 'yes' }))
    .toMatchObject({ progress: 10, fire: false })
})

it.each(['expired', 'reordered', 'unauthorized', 'version', 'run', 'source', 'old-time'])('T5 %s revision leaves state and queued action intact', async kind => {
  const h = harness()
  await h.init([lamp, alert])
  const [a, b] = h.services.services()
  for (const n of [0, 5]) await h.send(n, [a, b].map(s => ({
    kind: 'sample', serviceId: s!.serviceId, value: 'yes', reason: '观察',
  })))
  bindOutbox(h.state, h.services.actions()[0]!.factId, 'outbox1')
  const snapshot = () => [h.services.services(), h.services.actions(), h.state.keys('kairos-workflow:run:').map(k => h.state.get(k))]
  const before = structuredClone(snapshot())
  const n = kind === 'old-time' ? 4 : 10
  const changes = [a, b].map(s => ({
    serviceId: s!.serviceId, kind: 'revise', value: 'unknown', reason: '修改',
    revision: kind === 'version' ? 9 : 1, run: kind === 'run' ? 8 : 1,
    definition: { ...s, content: '更新', evidenceIds: kind === 'source' ? ['other'] : ['update'] },
  }))
  await h.send(n, changes, { observationId: 'update', ...(kind === 'reordered' || kind === 'expired'
    ? { frameTimes: (kind === 'expired' ? [n] : [n + 1, n]).map(time) }
    : { modality: 'feishu', frameTimes: undefined, actor: kind === 'unauthorized' ? '旁人' : '小明' }) },
  kind === 'expired' ? 41 : 10)
  expect(h.host.outbox.withdraw).not.toHaveBeenCalled()
  expect(snapshot()).toEqual(before)
})

it('T6 valid revision starts new run, old evidence and revoked sources cannot fire', async () => {
  const h = harness()
  await h.init()
  const serviceId = h.services.services()[0]!.serviceId
  const sample = { kind: 'sample', serviceId, reason: '现场', value: 'yes' }
  await h.send(0, [sample])
  await h.send(5, [sample])
  await h.send(6, [{ ...sample, kind: 'revise', definition: { ...lamp, spec: { ...clock, threshold: 5 },
    evidenceIds: ['update'] } }], { observationId: 'update', modality: 'feishu', actor: '小明', frameTimes: undefined })
  expect(h.services.services()[0]).toMatchObject({ revision: 2, progress: { progress: 0 } })
  await h.send(10, [{ ...sample, revision: 1, run: 1 }])
  await h.send(15, [{ ...sample, revision: 2, run: 1 }])
  expect(h.services.actions()).toHaveLength(0)
  await h.send(20, [{ ...sample, revision: 2, run: 1 }])
  expect(h.services.actions()).toHaveLength(1)
  h.services.revoke('update')
  expect(h.services.actions()[0]?.cancelled).toBe(true)
  expect(h.restart().services.services()[0]?.state).toBe('stopped')
})

it('T6 revoke a supporting observation before and after scheduling, even across restart', async () => {
  const h = harness()
  await h.init([{ ...lamp, spec: { ...clock, threshold: 5 } }])
  const serviceId = h.services.services()[0]!.serviceId
  const sample = { kind: 'sample', serviceId, reason: '现场', value: 'yes' }
  await h.send(0, [sample], { observationId: 'start' })
  h.services.revoke('start')
  await h.send(5, [sample], { observationId: 'second' })
  expect(h.services.actions()).toHaveLength(0)
  await h.send(10, [sample], { observationId: 'finish' })
  expect(h.services.actions()).toHaveLength(1)
  bindOutbox(h.state, h.services.actions()[0]!.factId, 'pending')
  const next = h.restart()
  next.services.revoke('second')
  expect(next.services.actions()[0]?.cancelled).toBe(true)
  expect(h.host.outbox.withdraw).toHaveBeenCalledWith('pending')
  expect(next.services.services()[0]).toMatchObject({ state: 'active', run: 3 })
})

it('T6 loads legacy timer and spec ID, compiles, restarts and rolls back with progress intact', async () => {
  let h = harness()
  await h.init()
  const service = h.services.services()[0]!
  const { serviceId } = service
  const sample = { kind: 'sample', serviceId, reason: '观察', value: 'yes' }
  for (const t of [0, 5, 10]) await h.send(t, [sample])
  const key = 'kairos-workflow:run:' + serviceId + '-1-1'
  const run = h.state.get<{ specId: string; points: { id: string; time: number; hit: boolean }[] }>(key)!
  h.state.set(key, { specId: run.specId, points: run.points.map(({ id, time, hit }) => ({ id, time, hit })),
    progress: 10, fired: false })
  const { runStartedAt: _, progress, ...oldService } = h.services.services()[0]!
  const { coverage: __, ...oldProgress } = progress!
  h.state.set('kairos-service:definition:' + serviceId, { ...oldService, progress: oldProgress })
  h = h.restart()
  h.registry.crystallize(clock, service)
  await h.send(15, [sample])
  expect(h.services.services()[0]?.progress).toMatchObject({ progress: 15, engine: 'generated' })
  h = h.restart()
  h.registry.rollback(clock, service)
  await h.send(20, [sample])
  expect(h.services.services()[0]?.progress).toMatchObject({ progress: 20, engine: 'interpreted' })
})

it('T4 unaccounted frames cannot imply continuous time', async () => {
  const h = harness()
  await h.init([{ ...lamp, spec: { ...clock, threshold: 5 } }])
  const serviceId = h.services.services()[0]!.serviceId
  const sample = { kind: 'sample', serviceId, reason: '只回答末帧', value: 'yes' }
  await h.send(0, [sample])
  await h.send(5, [sample], { frameTimes: [1, 3, 5].map(time) })
  expect(h.services.actions()).toHaveLength(0)
  expect(h.services.services()[0]?.progress?.coverage?.uncovered).toContainEqual({ from: time(-1), to: time(5) })
})
