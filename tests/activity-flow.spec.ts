import { describe, expect, it, vi } from 'vitest'
import { planSchema, type Vote } from '../src/agreements.ts'
import type { ActivityDecision, ActivityEvent } from '../src/activity-worker.ts'
import { RunCompanion } from '../src/run-companion.ts'
import { RunDelivery } from '../src/run-delivery.ts'
import type { RuntimeLike } from '../src/contracts.ts'
import { definition, setup } from './run-fixture.ts'

const speak: ActivityDecision = { action: 'speak', text: '咱们把机位往右转一点吧。' }
function flow(notify = true) {
  const h = setup({ shareTopics: false })
  const runId = h.start(definition({ goals: [{ ...definition().goals[0]!, notify }] }))
  const health = { connected: true, autonomous: true, deviceId: h.grant.device, foregroundBusy: false }
  const result = Promise.withResolvers<ActivityDecision>()
  const decide = vi.fn(async (_event: ActivityEvent) => result.promise)
  const companion = new RunCompanion(h.control, { decide }, undefined, undefined, () => health)
  function observe(value: Vote) {
    h.advance(1000)
    return h.control.observe(runId, h.now, 'frame-' + h.now, [{ id: '1.0', value, reason: '左侧白板可见' }])
  }
  h.store.save('origin', h.source('voice', '我在调整机位', { run: runId }))
  h.store.save('origin', h.source('feishu', '不能复制这条群消息'))
  expect(observe('yes')).toEqual([])
  const hit = observe('yes')[0]!
  const frames = [{ bytes: Buffer.from('synthetic'), contentType: 'image/jpeg', capturedAt: new Date(h.now).toISOString() }]
  const done = companion.observation({ ...hit, runId, frames })
  return { h, runId, decide, companion, result, observe, health, done, actions: () => h.actions(runId) }
}

describe('event → activity Worker → authorized voice delivery', () => {
  it('only a confirmed scene reaches the Worker, awaits its choice and requires a played receipt', async () => {
    const { h, decide, result, done, observe, actions } = flow()
    expect(decide).toHaveBeenCalledTimes(1)
    const event = decide.mock.calls[0]![0]
    expect(event.kind).toBe('observation')
    expect(event.packet).toMatchObject({ canSpeak: true, recentVoice: expect.arrayContaining([expect.objectContaining({ text: '我在调整机位' })]), reason: '左侧白板可见' })
    expect(JSON.stringify(event.packet)).not.toMatch(/synthetic|bytes|不能复制这条群消息/)
    expect(actions()).toEqual([])
    expect(observe('yes')).toEqual([])
    result.resolve(speak)
    await done
    expect(actions()).toMatchObject([{ purpose: 'reminder', content: speak.text, phase: 'queued' }])
    const post = vi.fn()
    const host = { outbox: { status: () => undefined, withdraw: vi.fn() } } as unknown as RuntimeLike
    const delivery = new RunDelivery(h.control, host, post)
    delivery.tick(true)
    expect(post).toHaveBeenCalledTimes(1)
    const id = actions()[0]!.id
    expect(delivery.permit(id, 'other')).toBe(false)
    expect(delivery.permit(id, h.grant.device)).toBe(true)
    delivery.receipt(id, 'sent')
    expect(actions()[0]!.phase).toBe('submitted')
    delivery.receipt(id, 'played')
    expect(actions()[0]!.phase).toBe('confirmed')
    expect(observe('yes')).toEqual([])
    expect(actions()).toHaveLength(1)
  })

  it.each(['silent', 'record-only', 'paused', 'muted', 'revoked', 'old', 'busy', 'unknown', 'invalid', 'error'] as const)(
    'keeps the count and suppresses stale or forbidden speech (%s)', async reason => {
      const { h, runId, result, observe, done, actions, health } = flow(reason !== 'record-only')
      if (reason === 'paused') h.command('pause')
      if (reason === 'muted') h.command('mute')
      if (reason === 'revoked') h.control.setGrant({ ...h.grant, active: false })
      if (reason === 'old') h.advance(5000)
      if (reason === 'busy') health.foregroundBusy = true
      if (reason === 'unknown') observe('unknown')
      if (reason === 'error') result.reject(new Error('unavailable'))
      else result.resolve(reason === 'silent' ? { action: 'quiet' } : reason === 'invalid' ? { ...speak, text: '<tts>改写</tts>' } : speak)
      await done
      expect(actions()).toHaveLength(0)
      expect(h.run(runId).tracks[0]!.episodes).toHaveLength(1)
      expect(observe('yes')).toEqual([])
    })

  it('does not replace the ledger or expand the private report with the local narrative', async () => {
    const { h, runId, result, done } = flow()
    result.resolve({ action: 'quiet' })
    await done
    h.command('finish')
    h.advance(2000)
    const reports = h.control.clock()
    expect(h.control.clock()).toEqual([])
    const original = h.run(runId).report!
    const companion = new RunCompanion(h.control, { decide: async event => {
      expect(event.kind).toBe('report')
      expect(event.packet).toMatchObject({ facts: original })
      return { action: 'report', text: '下次可以先检查一下机位。' }
    } })
    await companion.report(reports[0]!)
    expect(h.run(runId).report).toBe(original + '\nKairos 回顾 · 下次可以先检查一下机位。')
    const messages = h.actions(runId).filter(a => a.channel === 'private')
    expect(messages).toHaveLength(1)
    expect(messages[0]?.recipient).toBe(h.grant.owner)
    expect(messages[0]?.content).not.toContain('Kairos 回顾')
  })

  it('rejects a late cheer after a foreground turn starts, without a fixed fallback', async () => {
    const h = setup()
    const id = h.start(definition({ goals: [] }))
    const health = { connected: true, autonomous: true, foregroundBusy: false }
    h.advance(300_000)
    const companion = new RunCompanion(h.control, { decide: async () => {
      health.foregroundBusy = true
      return speak
    } }, undefined, undefined, () => health)
    await companion.tick(health)
    expect(h.actions(id)).toEqual([])
  })
})

it('isolates group agreements and their live runs under an all-groups grant, even after a Home edit', () => {
  const h = setup({ chat: '*' })
  const first = h.create(definition())
  const id = first.agreementId!
  const home = h.source('home', '改到半小时', { actor: h.grant.device })
  const plan = planSchema.parse({ kind: 'revise', target: id, apply: 'future',
    definition: definition({ durationSeconds: 1800, quote: home.text }) })
  expect(h.control.apply(home, plan, false, { id, revision: 1 }).ok).toBe(true)
  expect(h.command('start', 'voice', id).status).toBe('started')
  const fromOther = h.source('feishu', '结束', { chat: 'another-group' })
  const same = h.source('feishu', '查询')
  expect(h.control.candidates(same).runs).toHaveLength(1)
  expect(h.control.candidates(fromOther)).toEqual({ agreements: [], runs: [] })
  const stop = planSchema.parse({ kind: 'control', target: id, operation: 'stop' })
  expect(h.control.apply(fromOther, stop, false).ok).toBe(false)
  expect(h.control.open()).toHaveLength(1)
  expect(h.control.waiting()[0]?.creator).toBe(h.grant.owner)
})

describe('reminder decisions across a sustained episode', () => {
  it('retains verification through a missing frame but cannot speak on that frame', async () => {
    const { decide, result, done, observe, actions } = flow()
    observe('unknown')
    expect(decide.mock.calls[0]![0].valid()).toBe(true)
    result.resolve(speak)
    await done
    expect(actions()).toEqual([])
  })

  it('accepts a Worker decision after a brief dropout followed by renewed evidence', async () => {
    const { decide, result, done, observe, actions } = flow()
    observe('unknown')
    expect(decide.mock.calls[0]![0].valid()).toBe(true)
    observe('yes')
    result.resolve(speak)
    await done
    expect(actions()).toMatchObject([{ purpose: 'reminder', content: speak.text }])
  })

  it('uses only new stable samples after a failed handoff and does not wait on a second failed model turn', async () => {
    const { h, runId, decide, companion, result, done, observe, actions } = flow()
    for (const v of ['yes', 'unknown', 'unknown', 'yes', 'yes', 'unknown'] as const) observe(v)
    result.resolve({ action: 'unavailable' })
    await done
    for (const v of ['yes', 'yes', 'unknown', 'unknown', 'yes', 'yes'] as const) expect(observe(v)).toEqual([])
    expect(actions()).toEqual([])
    const hit = observe('yes')[0]!
    await companion.observation({ ...hit, runId, frames: [] })
    expect(actions()).toMatchObject([{ purpose: 'reminder', content: '请调整机位' }])
    expect(decide).toHaveBeenCalledOnce()
    const delivery = new RunDelivery(h.control, {} as RuntimeLike, vi.fn())
    delivery.tick(true)
    expect(delivery.permit(actions()[0]!.id, h.grant.device)).toBe(true)
    observe('yes')
    expect(actions()).toHaveLength(1)
  })

  it('bounds slow observation calls and falls back only to a configured line on sustained fresh evidence', async () => {
    const timer = new AbortController()
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timer.signal)
    try {
      const { h, result, done, observe, actions } = flow()
      expect(spy).toHaveBeenCalledWith(6000)
      for (let i = 0; i < 6; i++) observe('yes')
      timer.abort()
      result.resolve({ action: 'unavailable' })
      await done
      expect(actions()).toMatchObject([{ purpose: 'reminder', content: '请调整机位', phase: 'queued' }])
      expect(h.store.events(h.grant.epoch).map(e => e.event)).toEqual(expect.arrayContaining(['observation_timeout', 'observation_preset']))
    } finally { spy.mockRestore() }
  })

  it.each(['quiet', 'wait', 'expired', 'revoked', 'paused', 'muted', 'busy', 'record-only', 'unsafe', 'recent'] as const)(
    'never substitutes the preset for %s even with a fresh triple hit', async reason => {
      const { h, runId, health, result, done, observe, actions } = flow(reason !== 'record-only')
      observe('yes')
      if (reason === 'expired') h.advance(4600)
      if (reason === 'revoked') h.control.setGrant({ ...h.grant, active: false })
      if (reason === 'paused') h.command('pause')
      if (reason === 'muted') h.command('mute')
      if (reason === 'busy') health.foregroundBusy = true
      if (reason === 'unsafe') {
        const run = h.run(runId)
        run.tracks[0]!.goal.reminder = '<tts>不允许标签</tts>'
        h.store.save('run', run)
      }
      if (reason === 'recent') {
        const id = h.control.queue({ run: runId, track: '1.0', purpose: 'reminder', content: '刚刚提醒过' })
        h.store.save('action', { ...h.store.get('action', id)!, phase: 'confirmed', result: 'played' })
      }
      result.resolve({ action: reason === 'quiet' || reason === 'wait' ? reason : 'unavailable' })
      await done
      expect(actions().filter(a => a.phase === 'queued')).toEqual([])
    })

  it.each(['unavailable', 'wait', 'quiet', 'expired'] as const)(
    'replays intermittent readings through a second %s decision with at most one authorized recovery', async reason => {
      const { h, runId, decide, companion, result, done, observe, actions } = flow()
      // Positive streak, wait, confirmed review, four missing ticks, then fresh positives.
      observe('yes')
      observe('yes')
      result.resolve({ action: 'wait' })
      await done
      const second = Promise.withResolvers<ActivityDecision>()
      decide.mockReturnValueOnce(second.promise)
      observe('yes')
      const hit = observe('yes')[0]!
      const pending = companion.observation({ ...hit, runId, frames: [] })
      for (const value of ['yes','unknown','unknown','yes','unknown','unknown'] as const) observe(value)
      second.resolve({ action: reason === 'expired' ? 'unavailable' : reason })
      await pending
      expect(actions()).toHaveLength(0)
      if (reason === 'expired') h.advance(13_000)
      for (let i = 0; i < 18; i++) {
        for (const event of observe('yes')) await companion.observation({ ...event, runId, frames: [] })
      }
      expect(decide).toHaveBeenCalledTimes(2)
      if (reason !== 'unavailable') return expect(actions()).toEqual([])
      expect(actions()).toMatchObject([{ purpose: 'reminder', content: '请调整机位' }])
      expect(h.store.events(h.grant.epoch)).toContainEqual(expect.objectContaining({
        event: 'observation_preset', detail: '1.0 recovered',
      }))
    })

  it('distinguishes a start acknowledgment from a played reminder and supplies corroborating evidence', async () => {
    const h = setup()
    const id = h.start()
    const actionId = h.control.queue({ run: id, purpose: 'response', content: '排练已开始，我会留意白板。' })
    h.store.save('action', { ...h.store.get('action', actionId)!, phase: 'confirmed', result: 'played' })
    const decide = vi.fn(async (_event: ActivityEvent) => speak)
    const companion = new RunCompanion(h.control, { decide })
    for (const seq of [1, 2]) {
      h.advance(1000)
      const hits = h.control.observe(id, h.now, String(seq), [{ id: '1.0', value: 'yes', reason: '看见白板' }])
      for (const hit of hits) await companion.observation({ ...hit, runId: id, frames: [] })
    }
    expect(decide.mock.calls[0]![0].packet).toMatchObject({
      confirmed: true, canSpeak: true, repeated: false, recentHits: 2, played: [],
    })
    expect(h.actions(id).filter(a => a.purpose === 'reminder')).toHaveLength(1)
  })

  it.each(['wait', 'unavailable', 'stale', 'busy'] as const)('rechecks once after %s with new stable evidence and delivers once', async reason => {
    const { h, decide, result, done, observe, health, companion, runId, actions } = flow()
    if (reason === 'stale') observe('unknown')
    if (reason === 'busy') health.foregroundBusy = true
    result.resolve(reason === 'wait' || reason === 'unavailable' ? { action: reason } : speak)
    await done
    expect(actions()).toHaveLength(0)
    health.foregroundBusy = false
    decide.mockResolvedValue(speak)
    // Reproduce an occlusion, one negative, two isolated hits, then stable evidence.
    for (const v of [...Array<Vote>(21).fill('unknown'), 'no', 'yes', 'yes', 'unknown', 'yes', 'yes'] as Vote[])
      expect(observe(v)).toEqual([])
    for (let i = 0; i < 15; i++) {
      for (const hit of observe('yes')) await companion.observation({ ...hit, runId, frames: [] })
    }
    expect(decide).toHaveBeenCalledTimes(2)
    expect(decide.mock.calls[1]![0].packet).toMatchObject({ confirmed: true, repeated: true, recentHits: 3 })
    expect(actions()).toMatchObject([{ purpose: 'reminder', content: speak.text }])
    expect(h.run(runId).tracks[0]!.episodes).toHaveLength(1)
  })

  it.each(['quiet', 'wait', 'muted', 'record-only', 'ended', 'revoked', 'paused'] as const)(
    'respects %s without an unbounded retry', async scenario => {
      const { h, decide, result, done, observe, companion, runId, actions } = flow(scenario !== 'record-only')
      result.resolve({ action: scenario === 'quiet' ? 'quiet' : 'wait' })
      await done
      if (scenario === 'muted') h.command('mute')
      if (scenario === 'paused') h.command('pause')
      if (scenario === 'ended') h.command('finish')
      if (scenario === 'revoked') h.control.setGrant({ ...h.grant, active: false })
      for (let i = 0; i < 30; i++) {
        for (const hit of observe('yes')) await companion.observation({ ...hit, runId, frames: [] })
      }
      expect(decide).toHaveBeenCalledTimes(scenario === 'wait' ? 2 : 1)
      expect(actions().filter(a => a.purpose === 'reminder')).toEqual([])
    })
})
