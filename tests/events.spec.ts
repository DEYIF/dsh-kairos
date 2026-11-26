import { describe, expect, it } from 'vitest'
import { EventStore, relatedEvents } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { blockedReason, guardDelivery } from '../src/safety.ts'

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

describe('event memory', () => {
  it('merges messages about the same event instead of creating duplicates', () => {
    const store = new EventStore(state())
    const first = store.upsert({
      eventKey: 'meeting:2026-11-26T15:00+08:00',
      title: '下午三点开会',
      time: '2026-11-26T07:00:00.000Z',
      facts: [{ text: '下午三点开会', kind: 'schedule' }],
    })
    const second = store.upsert({
      eventKey: 'meeting:2026-11-26T15:00+08:00',
      title: 'Proactive Agent 讨论会',
      facts: [{ text: '会议主题是 Proactive Agent', kind: 'topic' }],
      cues: [{ type: 'time', at: '2026-11-26T06:30:00.000Z', reason: '提前准备大纲' }],
    })

    expect(second.id).toBe(first.id)
    expect(second.title).toBe('Proactive Agent 讨论会')
    expect(second.facts.map(fact => fact.text)).toEqual(['下午三点开会', '会议主题是 Proactive Agent'])
    expect(second.cues).toHaveLength(1)
  })

  it('links events forward and retrieves a one-hop related event', () => {
    const store = new EventStore(state())
    const meeting = store.upsert({
      eventKey: 'meeting:proactive',
      title: 'Proactive Agent 讨论会',
      context: '需要准备三点会的大纲',
      facts: [{ text: '我还没准备大纲', kind: 'need' }],
    })
    const prep = store.upsert({
      eventKey: 'work:outline',
      title: '准备 Proactive Agent 大纲',
      links: [{ toEventId: meeting.id, relation: 'followup', evidence: '用户说我要准备一个三点会的大纲出来' }],
    })

    const found = relatedEvents(store, [{ text: '大纲' }], 8)
    expect(found.map(event => event.id)).toContain(prep.id)
    expect(found.map(event => event.id)).toContain(meeting.id)
  })

  it('updates an event and rejects an invalid time cleanly', () => {
    const store = new EventStore(state())
    const created = store.upsert({ eventKey: 'note:1', title: '一个事件' })
    const updated = store.update(created.id, { title: '已更新', status: 'resolved' })
    expect(updated?.title).toBe('已更新')
    expect(updated?.status).toBe('resolved')
    expect(() => store.upsert({ eventKey: 'bad', title: '坏时间', time: 'not-a-date' })).toThrow('event time must be an ISO-8601 time')
  })
})

describe('fact update and safety', () => {
  it('updates due time, event id, and evidence without creating a second fact', () => {
    const store = new FactStore(state())
    const fact = store.record({ kind: 'note', subject: '旧标题', text: '旧内容' })
    const updated = store.update(fact.id, {
      subject: '新标题',
      dueAt: '2027-01-01T00:00:00.000Z',
      eventId: 'event-1',
      evidence: '后续消息补充',
    })
    expect(store.list()).toHaveLength(1)
    expect(updated).toMatchObject({ subject: '新标题', status: 'waiting', eventId: 'event-1', evidence: '后续消息补充' })
  })

  it('blocks money movement and member removal at code level', () => {
    expect(blockedReason('帮我给张三转账 100 元')).toBe('转账/支付')
    expect(blockedReason('把李四移出群成员')).toBe('删除/移除成员')
    expect(blockedReason('整理一下会议纪要')).toBeUndefined()
    expect(guardDelivery('ticket', '给张三打款')).toMatchObject({ delivery: 'notify', blocked: true })
    expect(guardDelivery('notify', '给我转账')).toMatchObject({ delivery: 'notify', blocked: false })
  })
})
