import { describe, expect, it, vi } from 'vitest'
import type { RuntimeLike, SourceContextLike } from '../src/contracts.ts'
import { resolveChannelPlan, esp32Channel } from '../src/delivery.ts'
import { EventStore } from '../src/events.ts'
import { FactStore, type FactChannel } from '../src/facts.ts'
import { cancelUnit, rebuildUnit } from '../src/unit-service.ts'
import { UnitStore, unitAllowsDelivery } from '../src/units.ts'
import { watchUnits } from '../src/unit-watch.ts'
import { notifyFact } from '../src/source.ts'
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

const feishu: FactChannel = {
  source: 'kairos-inbox',
  thread: 'oc_test',
  address: { chatId: 'oc_test', bridgeUrl: 'http://127.0.0.1:8788/send' },
}

const other: FactChannel = {
  source: 'kairos-inbox',
  thread: 'oc_other',
  address: { chatId: 'oc_other' },
}

describe('fact channel metadata', () => {
  it('deduplicates channels, keeps the primary one, and can clear a due time', () => {
    const facts = new FactStore(state())
    const fact = facts.record({
      subject: '带两个渠道的提醒',
      text: '两个渠道都应收到',
      delivery: 'notify',
      channel: feishu,
      channels: [feishu, other],
      dueAt: '2027-01-01T00:00:00.000Z',
    })
    expect(fact.channels?.map(channel => channel.thread)).toEqual(['oc_test', 'oc_other'])
    expect(fact.channel?.thread).toBe('oc_test')

    const cleared = facts.update(fact.id, { channels: [other], channel: undefined, dueAt: null })
    expect(cleared).toMatchObject({ status: 'stored', channel: { thread: 'oc_other' } })
    expect(cleared?.dueAt).toBeUndefined()
  })
})

describe('reminder fanout', () => {
  it('sends one reminder to every channel exactly once', () => {
    const values = state()
    const facts = new FactStore(values)
    const fact = facts.record({
      subject: '多通道提醒',
      text: '飞书和语音都要收到',
      speech: '一句话语音提醒',
      delivery: 'notify',
      channels: [feishu, esp32Channel()],
      dueAt: new Date(Date.now() - 1_000).toISOString(),
    })
    const sent: { id: string; source: string; text: string }[] = []
    const ctx = {
      deployment: { stateDir: '/nonexistent' },
      ready: Promise.resolve(),
      configured: () => true,
      config: () => ({}),
      receive: vi.fn(),
      state: values,
      threads: { get: () => undefined, describe: () => {} },
      tickets: { get: () => undefined, open: () => [] },
      triggers: { get: () => undefined, latest: () => undefined },
      notify: (message: { id: string; channel: FactChannel; text: string }) => { sent.push({ id: message.id, source: message.channel.source, text: message.text }) },
      report: () => {},
    } as unknown as SourceContextLike

    expect(notifyFact(ctx, facts, fact)).toBe('sent')
    expect(sent).toEqual([
      { id: `kairos-reminder:${fact.id}`, source: 'kairos-inbox', text: '提醒：多通道提醒\n飞书和语音都要收到' },
      { id: `kairos-reminder:${fact.id}:1`, source: 'kairos-esp32', text: '一句话语音提醒' },
    ])
    expect(facts.get(fact.id)?.status).toBe('done')
    expect(notifyFact(ctx, facts, fact)).toBe('sent')
    expect(sent).toHaveLength(2)
  })
})

describe('proactive units', () => {
  it('pauses all delivery outside the active state and resumes after activation', () => {
    const values = state()
    const units = new UnitStore(values)
    const event = new EventStore(values).upsert({ eventKey: 'meeting:1', title: '评审会' })
    const unit = units.ensure(event, 'high')
    expect(unit.status).toBe('draft')
    expect(unitAllowsDelivery(unit)).toBe(false)

    const active = units.activate(unit.id, {
      eventRevision: event.revision,
      title: event.title,
      importance: 'high',
      services: [],
    })
    expect(active).toMatchObject({ status: 'active', revision: 1 })
    expect(unitAllowsDelivery(active)).toBe(true)

    const stale = units.markStaleByEvent(event.id, event.revision, event.title)
    expect(stale).toHaveLength(1)
    expect(unitAllowsDelivery(stale[0])).toBe(false)
    expect(units.cancel(unit.id)?.status).toBe('cancelled')
  })

  it('bumps the event revision and pauses the active unit when the event changes', () => {
    const values = state()
    const events = new EventStore(values)
    const units = new UnitStore(values)
    const event = events.upsert({ eventKey: 'meeting:revision', title: '改期的会' })
    const unit = units.ensure(event)
    units.activate(unit.id, { eventRevision: event.revision, title: event.title, importance: 'high', services: [] })
    const updated = events.update(event.id, { title: '改到明天的会' })
    expect(updated?.revision).toBe(2)
    const stale = units.markStaleByEvent(updated!.id, updated!.revision, updated!.title)
    expect(stale[0]).toMatchObject({ status: 'stale', eventRevision: 2, title: '改到明天的会' })
    expect(unitAllowsDelivery(units.byEvent(event.id))).toBe(false)
  })

  it('rebuilds the complete service set by serviceKey and cancels removed actions', () => {
    const values = state()
    const facts = new FactStore(values)
    const units = new UnitStore(values)
    const events = new EventStore(values)
    const event = events.upsert({ eventKey: 'meeting:rebuild', title: '主动 Agent 讨论会' })
    const dueAt = new Date(Date.now() + 60 * 60_000).toISOString()

    const first = rebuildUnit(facts, units, {
      event,
      fallbackChannel: feishu,
      importance: 'high',
      services: [
        { serviceKey: 'reminder', subject: '会前提醒', text: '提前十分钟提醒', delivery: 'notify', dueAt, targets: ['esp32'], observationIds: ['obs-1'] },
        { serviceKey: 'outline', subject: '准备大纲', text: '写一份会议大纲', delivery: 'ticket', dueAt },
      ],
    })
    expect(first.unit).toMatchObject({ status: 'active', revision: 1, serviceKeys: ['reminder', 'outline'] })
    expect(first.facts).toHaveLength(2)
    const reminder = first.facts.find(fact => fact.serviceKey === 'reminder')
    const outline = first.facts.find(fact => fact.serviceKey === 'outline')
    expect(reminder?.channels?.map(channel => channel.source)).toEqual(['kairos-esp32'])
    expect(reminder?.observationIds).toEqual(['obs-1'])
    expect(first.unit.services.find(service => service.serviceKey === 'reminder')?.observationIds).toEqual(['obs-1'])
    expect(outline?.channels?.map(channel => channel.source)).toEqual(['kairos-inbox'])

    const second = rebuildUnit(facts, units, {
      event,
      services: [{ serviceKey: 'reminder', subject: '会前提醒（更新）', text: '提前五分钟提醒', delivery: 'notify', dueAt }],
    })
    expect(second.unit.revision).toBe(2)
    expect(second.unit.serviceKeys).toEqual(['reminder'])
    expect(second.cancelled.map(fact => fact.id)).toContain(outline?.id)
    expect(facts.get(outline!.id)?.status).toBe('cancelled')
    expect(facts.get(reminder!.id)).toMatchObject({ subject: '会前提醒（更新）', status: 'waiting' })
    expect(facts.list().filter(fact => fact.unitId === second.unit.id)).toHaveLength(2)

    const cancelled = cancelUnit(facts, units, second.unit.id)
    expect(cancelled?.unit.status).toBe('cancelled')
    expect(cancelled?.cancelled).toHaveLength(1)
  })

  it('re-forms a completed service only when its definition changes', () => {
    const values = state()
    const facts = new FactStore(values)
    const units = new UnitStore(values)
    const event = new EventStore(values).upsert({ eventKey: 'meeting:done', title: '已完成的会' })
    const dueAt = new Date(Date.now() + 60 * 60_000).toISOString()
    const first = rebuildUnit(facts, units, {
      event,
      services: [{ serviceKey: 'outline', subject: '大纲', text: '旧大纲', delivery: 'ticket', dueAt }],
    })
    const outline = first.facts[0]!
    facts.update(outline.id, { status: 'done' })

    const same = rebuildUnit(facts, units, {
      event,
      services: [{ serviceKey: 'outline', subject: '大纲', text: '旧大纲', delivery: 'ticket', dueAt }],
    })
    expect(same.facts[0]?.status).toBe('done')

    const changed = rebuildUnit(facts, units, {
      event,
      services: [{ serviceKey: 'outline', subject: '大纲', text: '新大纲', delivery: 'ticket', dueAt }],
    })
    expect(changed.facts[0]).toMatchObject({ status: 'waiting', text: '新大纲' })
  })

  it('ignores the watcher prompt marker when rebuilding', () => {
    const values = state()
    values.set('kairos-memory:unit:prompted:older-unit:1', Date.now())
    const facts = new FactStore(values)
    const units = new UnitStore(values)
    const event = new EventStore(values).upsert({ eventKey: 'meeting:prompt-marker', title: '带提示标记的会' })
    const rebuilt = rebuildUnit(facts, units, {
      event,
      services: [{ serviceKey: 'reminder', subject: '提醒', text: '会前提醒', delivery: 'notify' }],
    })
    expect(rebuilt.unit).toMatchObject({ status: 'active', serviceKeys: ['reminder'] })
    expect(units.list()).toHaveLength(1)
  })

  it('carries a sense interruption policy through the unit and its child fact', () => {
    const values = state()
    const facts = new FactStore(values)
    const units = new UnitStore(values)
    const event = new EventStore(values).upsert({ eventKey: 'meeting:sense-policy', title: '需要现场感知的会' })
    const built = rebuildUnit(facts, units, {
      event,
      fallbackChannel: feishu,
      services: [{
        serviceKey: 'reminder',
        subject: '会前提醒',
        text: '到点先感知环境再提醒',
        delivery: 'notify',
        dueAt: new Date(Date.now() + 60_000).toISOString(),
        interruptionPolicy: 'sense',
      }],
    })
    expect(built.facts[0]).toMatchObject({ interruptionPolicy: 'sense' })
    expect(built.unit.services[0]).toMatchObject({ interruptionPolicy: 'sense' })
  })

  it('links an existing fact to an event and adopts it into the event unit', async () => {
    const values = state()
    const facts = new FactStore(values)
    const units = new UnitStore(values)
    const events = new EventStore(values)
    const event = events.upsert({ eventKey: 'meeting:adopt-fact', title: '需要关联已有调研的会' })
    const fact = facts.record({
      subject: 'DeepSeek Harness 调研',
      text: '已有调研报告',
      delivery: 'ticket',
    })
    const link = tools(facts, events, units).find(tool => tool.name === 'kairos_fact_link_event')
    expect(link).toBeDefined()
    await link!.execute({ factId: fact.id, eventId: event.id, serviceKey: 'research' }, undefined)
    const linked = facts.get(fact.id)
    expect(linked).toMatchObject({ eventId: event.id, serviceKey: 'research' })
    expect(linked?.unitId).toBeDefined()
    expect(units.byEvent(event.id)).toMatchObject({
      status: 'active',
      serviceKeys: ['research'],
    })
  })

  it('rejects an invalid complete set before creating a unit', () => {
    const values = state()
    const facts = new FactStore(values)
    const units = new UnitStore(values)
    const event = new EventStore(values).upsert({ eventKey: 'meeting:bad', title: '坏单元' })
    expect(() => rebuildUnit(facts, units, {
      event,
      services: [
        { serviceKey: 'same', subject: 'a', text: 'a', delivery: 'notify', dueAt: new Date(Date.now() + 60_000).toISOString() },
        { serviceKey: 'same', subject: 'b', text: 'b', delivery: 'notify' },
      ],
    })).toThrow('duplicate serviceKey')
    expect(units.byEvent(event.id)).toBeUndefined()
    expect(facts.list()).toHaveLength(0)
  })
})

describe('channel policy', () => {
  it('lets explicit channels win and escalates only important reminders to voice', () => {
    const explicit = resolveChannelPlan({ fallback: feishu, importance: 'critical', explicitChannels: [other] })
    expect(explicit.channels).toEqual([other])
    expect(explicit.source).toBe('explicit')

    const high = resolveChannelPlan({ fallback: feishu, importance: 'high', allowVoice: true })
    expect(high.channels.map(channel => channel.source)).toEqual(['kairos-inbox', 'kairos-esp32'])
    expect(high.channels[1]?.thread).toBe(esp32Channel().thread)
    expect(high.reason).toContain('消息+语音')

    const normal = resolveChannelPlan({ fallback: feishu, importance: 'normal', allowVoice: true })
    expect(normal.channels).toEqual([feishu])
    expect(normal.reason).toContain('只发消息')

    const target = resolveChannelPlan({ fallback: feishu, targets: ['esp32'], importance: 'high' })
    expect(target.channels.map(channel => channel.source)).toEqual(['kairos-esp32'])
  })
})

describe('unit watcher', () => {
  it('asks the Router once to rebuild a stale unit, then pauses until retry', async () => {
    const values = state()
    const events = new EventStore(values)
    const units = new UnitStore(values)
    const event = events.upsert({ eventKey: 'meeting:watch', title: '需要重审的会' })
    const unit = units.ensure(event)
    units.activate(unit.id, { eventRevision: event.revision, title: event.title, importance: 'normal', services: [] })
    units.markStaleByEvent(event.id, event.revision + 1, '需要重审的会')

    const prompts: { requestId: string; text: string; mode: string }[] = []
    const controller = new AbortController()
    const host = {
      masterId: 'orchestrator',
      sessions: {
        prompt: async (sessionId: string, requestId: string, text: string, mode: string) => {
          prompts.push({ requestId, text, mode })
          expect(sessionId).toBe('orchestrator')
          controller.abort()
        },
      },
      sources: { register: () => () => {} },
    } as unknown as RuntimeLike
    const ctx = {
      deployment: { stateDir: '/nonexistent' },
      ready: Promise.resolve(),
      configured: () => true,
      config: () => ({}),
      state: values,
      threads: { get: () => undefined, describe: () => {} },
      tickets: { get: () => undefined, open: () => [] },
      triggers: { get: () => undefined, latest: () => undefined },
      notify: () => {},
      report: () => {},
    } as unknown as SourceContextLike

    await watchUnits({ ctx, host, units, events, signal: controller.signal, intervalMs: 5 })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.text).toContain('kairos_unit_rebuild')
    expect(prompts[0]?.text).toContain('需要重审的会')
    expect(prompts[0]?.mode).toBe('queue')
    expect(values.get<string>(`kairos-memory:unit:prompted:${unit.id}:${event.revision + 1}`)).toBeTypeOf('number')
  })
})
