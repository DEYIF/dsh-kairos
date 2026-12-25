import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { JsonState } from '../src/data.ts'
import { EmergentServices } from '../src/emergent-services.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { UnitStore } from '../src/units.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'
import { AmbientObserver } from '../src/ambient-observer.ts'
import { ObservationStore } from '../src/observations.ts'

const dirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const base = Date.parse('2026-12-17T00:01:00Z')
const at = (s: number) => new Date(base + 1000 * s).toISOString()
const target = (n: number, source: string) => ({
  kind: 'create', value: 'unknown', reason: '约定',
  definition: {
    actor: '甲', subject: '部件' + n, condition: '状态' + n, visualWatch: '观察部件' + n,
    goal: '维护' + n, origin: 'agreement', evidenceIds: [source], recurring: true, action: 'voice',
    success: '已确认', content: '核查', spec: { mode: 'continuous', threshold: 20, maxGapSeconds: 10, windowSeconds: 0 },
    sampling: { intervalSeconds: n === 0 ? 4 : 2, priority: n === 0 ? 6 : 4 },
  },
})

async function setup(indices = [0, 1]) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(base)
  const dir = mkdtempSync(join(tmpdir(), 'kairos-focus-'))
  dirs.push(dir)
  const state = new JsonState(join(dir, 'state.json'))
  const client = new MemoRsiClient('http://unused.invalid')
  const decision = vi.spyOn(client, 'recordAgentDecision')
  vi.spyOn(client, 'overview').mockResolvedValue({} as never)
  vi.spyOn(client, 'recordTraceDecision').mockResolvedValue({ ok: true })
  const deps = { client, state, events: new EventStore(state), facts: new FactStore(state),
    host: {} as never, principal: {}, units: new UnitStore(state), enabled: true }
  const services = new EmergentServices(deps)
  const bridge = new ProactiveBridge({ ...deps, services })
  for (const i of indices) {
    decision.mockResolvedValueOnce({ traceId: 'init' + i, changes: [target(i, 'src' + i)] })
    await services.observe({ modality: 'voice', observationId: 'src' + i, text: '约定' + i, occurredAt: at(0) }, '')
  }
  const answer = services.services().map(({ serviceId, revision, run }) =>
    ({ serviceId, revision, run, kind: 'sample', value: 'yes', reason: '可见' }))
  const see = async (s: number, changes?: object[]) => {
    vi.setSystemTime(at(s))
    if (changes) decision.mockResolvedValueOnce({ traceId: 'tr', changes })
    await bridge.observeAndRoute({ modality: 'vision', observationId: 'img' + s, text: '变化', occurredAt: at(s), frameTimes: [at(s)] })
  }
  const health = { connected: true, autonomous: true, foregroundBusy: false, observationEpoch: 'e' }
  const describeImages = vi.fn(async () => ({ summary: '无变化' }))
  const captureFrame = vi.fn(async () => ({ contentType: 'image/jpeg', bytes: Buffer.alloc(2600, 11), capturedAt: new Date().toISOString() }))
  const observer = new AmbientObserver({ bridge, observations: new ObservationStore(state), dataDir: dir,
    intervalMs: 1000, signal: new AbortController().signal, readHealth: async () => ({ ...health }),
    captureFrame, perception: { describeImages } })
  return { services, decision, bridge, answer, see, observer, health, captureFrame, describeImages, deps }
}

it('does not credit an unanswered target or postpone its retry', async () => {
  const { services, see, answer, observer, decision } = await setup()
  await see(1, [answer[0]!])
  expect(services.overview().coverage?.map(c => c.value)).toEqual(['yes', 'missing'])
  decision.mockResolvedValueOnce({ traceId: 'retry', changes: [answer[1]] })
  vi.setSystemTime(at(2))
  await observer.tick()
  expect(decision.mock.calls.at(-1)![0].due?.map(s => s.serviceId)).toEqual([answer[1]!.serviceId])
})

it.each([9, 15])('rotates all %i tasks, including those beyond the model limit', async n => {
  const { services, observer, answer, decision, describeImages } = await setup(Array.from({ length: n }, (_, i) => i))
  decision.mockImplementation(async input => ({ traceId: 'match', changes: answer.filter(a => input.due?.some(d => d.serviceId === a.serviceId)) }))
  vi.setSystemTime(at(1))
  await observer.tick()
  vi.setSystemTime(at(1.5))
  await observer.tick()
  expect(describeImages).toHaveBeenCalledTimes(2)
  const rows = services.overview().coverage
  expect(new Set(rows.filter(r => r.value === 'yes').map(r => r.serviceId)).size).toBe(n)
  expect(rows.filter(r => r.reason === 'capacity' && r.nextAt)).toHaveLength(n - 8)
})

it('records device unavailability even before an image exists', async () => {
  const { services, observer, health } = await setup()
  vi.setSystemTime(at(1))
  health.foregroundBusy = true
  expect(await observer.tick()).toBe('skipped_offline')
  expect(services.overview().coverage?.map(r => r.reason)).toEqual(['busy', 'busy'])
})

it('keeps a bounded unsatisfied request without a formal timer', async () => {
  const { services, decision, bridge, deps } = await setup([])
  const pending = { sourceId: 'term', sourceAt: at(0), visualWatch: '装置状态', missing: '位置', expiresAt: at(60) }
  decision.mockResolvedValueOnce({ traceId: 'pending', pending: [pending], changes: [] })
  await services.observe({ modality: 'voice', observationId: 'term', text: '约定', occurredAt: at(0) }, '')
  expect(bridge.visualFocusHint()).toContain(pending.visualWatch)
  expect(new EmergentServices(deps).observationIntervalMs()).toBeGreaterThan(0)
  vi.setSystemTime(at(61))
  expect(bridge.observationIntervalMs()).toBeUndefined()
  expect(bridge.visualWatchActive()).toBe(false)
})

it('does not block capture behind inference, bounds the queue and explains overload', async () => {
  const { services, observer, describeImages, captureFrame, decision, answer } = await setup()
  const deferred = Promise.withResolvers<{ summary: string }>()
  describeImages.mockReturnValueOnce(deferred.promise)
  decision.mockResolvedValue({ traceId: 'match', changes: answer })
  vi.setSystemTime(at(1))
  const first = observer.tick(true)
  await vi.waitUntil(() => describeImages.mock.calls.length > 0)
  try {
    for (const s of [5, 9]) {
      vi.setSystemTime(at(s))
      await observer.tick(true)
    }
    expect(captureFrame.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(services.overview().coverage?.some(r => r.reason === 'backlog')).toBe(true)
  } finally {
    deferred.resolve({ summary: '完成' })
    await first
    await observer.drain?.()
  }
})

it.each(['all', 'none', 'duplicate', 'unknown-id', 'version', 'run', 'observation', 'unknown', 'timeout', 'stopped'])(
  'finishes each due target once on %s', async fault => {
    const { services, see, decision, answer } = await setup()
    const [a, b] = answer
    if (fault === 'timeout') {
      decision.mockRejectedValueOnce(new DOMException('redacted', 'TimeoutError'))
      await expect(see(1)).rejects.toThrow()
    } else if (fault === 'stopped') {
      decision.mockImplementationOnce(async () => {
        services.command(b!.serviceId, 'stop')
        return { traceId: 'stopped', changes: [a, b] }
      })
      await see(1)
    } else {
      const updated = fault === 'version' ? { revision: 7 } : fault === 'run' ? { run: 9 } :
        fault === 'observation' ? { observationId: 'other' } : fault === 'unknown' ? { value: 'unknown' } :
        fault === 'unknown-id' ? { serviceId: 'untrusted' } : { value: 'no' }
      await see(1, fault === 'none' ? [] : [a!, { ...b, ...updated }, ...(fault === 'duplicate' ? [b!] : [])])
    }
    const rows = services.overview().coverage
    expect(rows).toHaveLength(2)
    expect(rows.map(r => r.value)).toEqual([
      ['none', 'timeout'].includes(fault) ? 'missing' : 'yes',
      fault === 'all' ? 'no' : fault === 'unknown' ? 'unknown' : 'missing',
    ])
    expect(rows.filter(r => r.value === 'missing').every(r => !!r.reason)).toBe(true)
    expect(JSON.stringify(rows)).not.toContain('untrusted')
  })

it.each([false, true])('revisits evidence within the same quarter hour, existing service = %s', async existing => {
  const { services, see, answer, decision, bridge } = await setup(existing ? [0] : [])
  decision.mockResolvedValueOnce({ traceId: 'need', pending: [{
    sourceId: 'term', sourceAt: at(0), visualWatch: '指示器', missing: '识别现场对象', expiresAt: at(180),
  }], changes: [] })
  await services.observe({ modality: 'voice', observationId: 'term', text: '甲，灯亮够二十秒就检查。', occurredAt: at(0) }, '')
  await see(3, answer)
  const lamp = target(1, 'term')
  lamp.definition.visualWatch = '指示器'
  decision.mockResolvedValueOnce({ traceId: 'matched', changes: [...answer, lamp], pending: [] })
  await see(6)
  expect(decision.mock.calls.at(-1)![0].pending).toHaveLength(1)
  await see(9, services.services().map(s => ({ serviceId: s.serviceId, kind: 'sample', value: 'yes', reason: '可见' })))
  expect(services.visualTargets()).toHaveLength(existing ? 2 : 1)
  expect(services.overview().pending).toEqual([])
  bridge.markSourceRevoked('term')
  expect(services.visualTargets()).toHaveLength(existing ? 1 : 0)
})

it('does not renew an expired need by ceding its deadline to the agent', async () => {
  const { services, see, decision } = await setup([])
  const p = { sourceId: 's', sourceAt: at(0), expiresAt: at(10), visualWatch: '设备', missing: '目标' }
  decision.mockResolvedValueOnce({ traceId: 'need', pending: [p], changes: [] })
  await services.observe({ modality: 'voice', observationId: 's', text: '约定', occurredAt: at(0) }, '')
  decision.mockResolvedValueOnce({ traceId: 'late', pending: [{ ...p, expiresAt: at(500) }], changes: [target(1, 's')] })
  await see(20)
  expect(services.overview().pending).toEqual([])
  expect(services.services()).toHaveLength(0)
})

it('restores an unfinished reservation as missing and never commits an older run', async () => {
  const { services, deps, decision, answer } = await setup()
  services.observations.reserve(base + 1000, false)
  vi.setSystemTime(at(2))
  const fresh = new EmergentServices(deps)
  expect(fresh.overview().coverage.map(c => c.reason)).toEqual(['restart', 'restart'])
  const reservation = fresh.observations.reserve(Date.now(), false)
  const id = answer[0]!.serviceId
  fresh.command(id, 'stop')
  fresh.command(id, 'resume')
  vi.setSystemTime(at(4))
  decision.mockResolvedValueOnce({ traceId: 'old', changes: answer })
  await fresh.observe({ modality: 'vision', observationId: 'reused', text: '旧图', occurredAt: at(2) }, '', undefined, reservation)
  expect(fresh.overview().coverage.filter(c => c.serviceId === id).at(-1)?.reason).toBe('mismatch')
})

for (const scenario of ['normal', 'busy-reconnect', 'slow'] as const) {
  it.each([[0], [1], [0, 1]].map(ids => ({ ids })))('P1-1 ' + scenario + ' shared frame $ids', async ({ ids }) => {
    const { services, observer, answer, health, decision, describeImages, bridge } = await setup(ids)
    const deferred = Promise.withResolvers<{ summary: string }>()
    if (scenario === 'slow') describeImages.mockReturnValueOnce(deferred.promise)
    decision.mockImplementation(async input => ({ traceId: 'match', changes: answer.filter(a => input.due?.some(d => d.serviceId === a.serviceId)) }))
    for (let s = 1; s <= (scenario === 'normal' ? 21 : 37); s++) {
      vi.setSystemTime(at(s))
      if (scenario === 'busy-reconnect') {
        health.foregroundBusy = s >= 5 && s < 8
        health.connected = s < 8 || s >= 17
        if (s >= 17) health.observationEpoch = 'reconnected'
      }
      if (scenario === 'slow' && s === 16) {
        deferred.resolve({ summary: '完成' })
        await observer.drain()
      }
      await observer.tick(scenario === 'slow' && s <= 15)
    }
    await observer.drain()
    const stats = services.services().map(s => {
      const rows = services.overview().coverage.filter(r => r.serviceId === s.serviceId).sort((a,b) => a.at.localeCompare(b.at))
      const valid = rows.filter(r => r.value === 'yes').map(r => (Date.parse(r.at) - base) / 1000)
      const gaps = valid.slice(1).map((time, i) => time - valid[i]!)
      const scheduled = services.actions().filter(a => a.serviceId === s.serviceId)
      const missing = rows.filter(r => r.value === 'missing')
      const triggered = scheduled.map(a => (Date.parse(a.createdAt) - base) / 1000)
      const expected = scenario === 'busy-reconnect' ? 37 : 21
      return { task: s.goal, due: rows.length, valid: valid.length, maxGap: Math.max(0, ...gaps),
        missing: missing.map(r => r.reason), retries: rows.filter((_, i) => rows[i-1]?.value === 'missing').length,
        triggered, falsePositive: triggered.filter(t => t < expected).length, missed: Number(!triggered.length),
        delay: triggered.length ? triggered[0]! - expected : null }
    })
    console.log('P1-1', JSON.stringify({ scenario, ids, vlmCalls: describeImages.mock.calls.length, stats }))
    for (const row of stats) {
      expect(row.falsePositive).toBe(0)
      if (scenario !== 'slow') expect(row.delay).toBe(0)
      if (scenario === 'normal') expect(row.maxGap).toBeLessThanOrEqual(row.task === '维护0' ? 4 : 2)
      if (scenario === 'busy-reconnect') expect(row.missing).toContain('disconnected')
      if (scenario === 'slow') expect(row.missing).toContain('backlog')
    }
    for (const s of services.services()) services.command(s.serviceId, 'stop')
    expect(bridge.observationIntervalMs()).toBeUndefined()
  })
}

it('keeps unrelated speech and credential values out of diagnostics', async () => {
  const { services, decision } = await setup([])
  decision.mockResolvedValueOnce({ traceId: 'ignored', changes: [] })
  await services.observe({ modality: 'voice', observationId: 'speech', text: 'unrelated-private', occurredAt: at(0) }, '')
  const data = target(2, 'speech2')
  data.reason = 'Bearer fake-value-abcdef'
  decision.mockResolvedValueOnce({ traceId: 'ok', changes: [data] })
  await services.observe({ modality: 'voice', observationId: 'speech2', text: 'token=fake-value-abcdef', occurredAt: at(1) }, '')
  const { timeline, audit } = services.overview()
  expect(JSON.stringify({ timeline, audit })).not.toMatch(/unrelated-private|fake-value/)
})

it('does not treat the fallback owner role as a verified voice recipient', async () => {
  const { services, decision } = await setup([])
  const item = target(0, 'note')
  item.definition.actor = 'owner'
  decision.mockResolvedValueOnce({ traceId: 'ambiguous', changes: [item] })
  await services.observe({ modality: 'feishu', observationId: 'note', actor: '发言人', text: '约定', occurredAt: at(0) }, '')
  expect(services.services()).toHaveLength(0)
  expect(services.overview().audit.some(a => a.kind === 'unbound')).toBe(true)
})
