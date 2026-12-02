import { describe, expect, it, vi } from 'vitest'
import { reviewedKey } from '../src/agenda.ts'
import type { Availability, AvailabilityStore } from '../src/availability.ts'
import type { SourceContextLike } from '../src/contracts.ts'
import { EventStore } from '../src/events.ts'
import type { Fact } from '../src/facts.ts'
import { buildOverview, registerPanelApi, type PanelApiHost, type PanelOverview } from '../src/panel.ts'
import { factThreadKey } from '../src/source.ts'
import { UnitStore } from '../src/units.ts'

function memoryStores() {
  const values = new Map<string, unknown>()
  const state = {
    get: <T>(key: string): T | undefined => values.get(key) as T | undefined,
    set: vi.fn((key: string, value: unknown) => { values.set(key, value) }),
    keys: (prefix: string) => Array.from(values.keys()).filter(key => key.startsWith(prefix)),
  }
  return { events: new EventStore(state), units: new UnitStore(state), state }
}

function fact(overrides: Partial<Fact> & Pick<Fact, 'id' | 'status'>): Fact {
  const now = '2026-11-26T00:00:00.000Z'
  return {
    kind: 'need',
    subject: 'subject ' + overrides.id,
    text: 'text ' + overrides.id,
    createdAt: now,
    updatedAt: now,
    attempts: 0,
    emissions: 0,
    ...overrides,
  }
}

function sourceWith(overrides: {
  reviewed?: Fact[]
  threads?: Record<string, unknown>
  tickets?: Record<string, unknown>
  agenda?: Record<string, unknown>
}): SourceContextLike {
  const reviewed = new Set((overrides.reviewed ?? []).map(item => reviewedKey(item)))
  return {
    deployment: { stateDir: 'E:/dsh-kairos-state' },
    ready: Promise.resolve(),
    configured: () => true,
    config: () => overrides.agenda ?? { intervalSeconds: 60, maxFacts: 3 },
    receive: () => 'stored',
    state: {
      get: key => (reviewed.has(key) ? true : undefined),
      set: () => undefined,
      keys: () => [],
    },
    threads: {
      get: key => overrides.threads?.[key],
      describe: () => undefined,
    },
    tickets: {
      get: id => overrides.tickets?.[id],
    },
    triggers: {
      get: () => undefined,
      latest: () => undefined,
    },
    notify: () => undefined,
    report: () => undefined,
  } as unknown as SourceContextLike
}

describe('panel overview', () => {
  it('projects status counts, review state and attached tickets', () => {
    const stored = fact({ id: 'stored-1', status: 'stored', delivery: 'ticket', createdAt: '2026-11-20T00:00:00.000Z' })
    const notify = fact({ id: 'notify-1', status: 'stored', delivery: 'notify', createdAt: '2026-11-21T00:00:00.000Z' })
    const waiting = fact({ id: 'waiting-1', status: 'waiting', delivery: 'notify', dueAt: '2026-11-27T00:00:00.000Z', createdAt: '2026-11-22T00:00:00.000Z' })
    const due = fact({ id: 'due-1', status: 'due', delivery: 'ticket', dueAt: '2026-11-25T00:00:00.000Z', createdAt: '2026-11-23T00:00:00.000Z' })
    const done = fact({ id: 'done-1', status: 'done', createdAt: '2026-11-24T00:00:00.000Z' })
    const cancelled = fact({ id: 'cancelled-1', status: 'cancelled', createdAt: '2026-11-25T00:00:00.000Z' })

    const source = sourceWith({
      threads: {
        [factThreadKey(stored)]: { subscriptions: ['ticket-1'] },
      },
      tickets: {
        'ticket-1': { id: 'ticket-1', title: '整理清单', state: 'open', stage: 'working' },
      },
    })

    const overview = buildOverview(
      source,
      [done, stored, cancelled, notify, waiting, due],
      new Date('2026-11-26T01:00:00.000Z'),
    )

    expect(overview.stateDir).toBe('E:/dsh-kairos-state')
    expect(overview.counts).toEqual({
      total: 6,
      stored: 2,
      waiting: 1,
      due: 1,
      done: 1,
      cancelled: 1,
      reviewed: 0,
      pendingReview: 1,
    })
    expect(overview.facts.map(item => item.id)).toEqual([
      'stored-1', 'notify-1', 'waiting-1', 'due-1', 'done-1', 'cancelled-1',
    ])
    expect(overview.facts[0]).toMatchObject({
      delivery: 'ticket',
      reviewed: false,
      tickets: [{ id: 'ticket-1', title: '整理清单', state: 'open', stage: 'working' }],
    })
    expect(overview.agenda).toEqual({ intervalSeconds: 60, maxFacts: 3, reviewed: 0, pendingReview: 1 })
  })

  it('counts reviewed stored facts and excludes them from the pending agenda', () => {
    const reviewed = fact({ id: 'reviewed-1', status: 'stored', delivery: 'ticket' })
    const pending = fact({ id: 'pending-1', status: 'stored', delivery: 'ticket' })
    const source = sourceWith({ reviewed: [reviewed] })

    const overview = buildOverview(source, [reviewed, pending])
    expect(overview.counts.reviewed).toBe(1)
    expect(overview.counts.pendingReview).toBe(1)
    expect(overview.agenda.reviewed).toBe(1)
    expect(overview.agenda.pendingReview).toBe(1)
  })

  it('lists each event once and associates live services with their event or legacy unit', () => {
    const { events, units, state } = memoryStores()
    const meeting = events.upsert({
      eventKey: 'meeting:review', title: '项目评审', facts: [{ text: '确认议程', kind: 'topic' }],
    }, new Date('2026-11-26T00:00:00Z'))
    const memory = events.upsert({ eventKey: 'preference:format', title: '格式偏好' }, new Date('2026-11-26T01:00:00Z'))
    const unit = units.ensure(meeting)
    units.activate(unit.id, {
      eventRevision: meeting.revision,
      title: meeting.title,
      importance: 'normal',
      services: [{ serviceKey: 'brief', kind: 'need', factId: 'brief', status: 'waiting', generation: 1 }],
    })
    const emptyUnit = units.ensure(memory)
    units.activate(emptyUnit.id, {
      eventRevision: memory.revision,
      title: memory.title,
      importance: 'normal',
      services: [],
    })
    state.set.mockClear()

    const completed = fact({ id: 'brief', status: 'done', eventId: meeting.id, unitId: unit.id, serviceKey: 'brief' })
    const reminder = fact({ id: 'reminder', status: 'waiting', unitId: unit.id, serviceKey: 'reminder' })
    const staleReference = fact({ id: 'legacy', status: 'cancelled', eventId: 'missing-event', unitId: unit.id })
    const orphan = fact({ id: 'orphan', status: 'stored', unitId: 'missing-unit' })
    const rows = [completed, reminder, staleReference, orphan]
    const overview = buildOverview(sourceWith({}), rows, new Date(), undefined, { events, units })

    expect(overview.events.map(item => item.id)).toEqual([memory.id, meeting.id])
    expect(overview.events[0]).toMatchObject({ status: 'active', displayStatus: 'remembered', unit: { id: emptyUnit.id }, services: [] })
    expect(overview.events[1]).toMatchObject({
      facts: [{ text: '确认议程' }],
      unit: { id: unit.id },
      services: [
        { id: 'brief', status: 'done' },
        { id: 'reminder', status: 'waiting' },
        { id: 'legacy', status: 'cancelled' },
      ],
    })
    expect(overview.unlinkedFacts.map(item => item.id)).toEqual(['orphan'])
    expect(overview.facts.map(item => item.id)).toEqual(rows.map(item => item.id))
    expect(state.set).not.toHaveBeenCalled()
  })

  it('distinguishes calendar time, scheduled services and work waiting to be processed', () => {
    const memory = memoryStores()
    const now = new Date('2026-12-02T03:00:00Z')
    const past = '2026-12-01T07:00:00Z'
    const future = '2026-12-02T15:00:00+08:00'
    const upcoming = memory.events.upsert({ eventKey: 'upcoming', title: '下午会议', time: future })
    const ended = memory.events.upsert({ eventKey: 'past', title: '昨天的事情', time: past })
    const scheduled = memory.events.upsert({ eventKey: 'scheduled', title: '昨天会后的材料', time: past })
    const pending = memory.events.upsert({ eventKey: 'pending', title: '已经到期的提醒' })
    const stored = memory.events.upsert({ eventKey: 'stored', title: '用户偏好' })
    const resolved = memory.events.upsert({ eventKey: 'resolved', title: '已撤回的活动', time: future, status: 'resolved' })
    const expired = memory.events.upsert({ eventKey: 'expired', title: '已经失效的信息', status: 'expired' })
    const stale = memory.events.upsert({ eventKey: 'stale', title: '改时间的预约', time: future })
    const staleUnit = memory.units.ensure(stale)
    memory.units.markStale(staleUnit.id)
    const cancelledUnit = memory.units.ensure(ended)
    memory.units.cancel(cancelledUnit.id)

    const rows = [
      fact({ id: 'completed-reminder', eventId: ended.id, status: 'done', delivery: 'notify', dueAt: past }),
      fact({ id: 'paused-reminder', eventId: ended.id, unitId: cancelledUnit.id, status: 'waiting', dueAt: future }),
      fact({ id: 'new-reminder', eventId: scheduled.id, status: 'waiting', dueAt: future }),
      fact({ id: 'overdue-reminder', eventId: pending.id, status: 'waiting', dueAt: past }),
      fact({ id: 'stored-context', eventId: stored.id, status: 'stored' }),
      fact({ id: 'legacy-no-date', eventId: stored.id, status: 'waiting' }),
      fact({ id: 'resolved-reminder', eventId: resolved.id, status: 'due', dueAt: past }),
      fact({ id: 'stale-reminder', eventId: stale.id, unitId: staleUnit.id, status: 'due', dueAt: past }),
    ]
    memory.state.set.mockClear()
    const overview = buildOverview(sourceWith({}), rows, now, undefined, memory)

    expect(Object.fromEntries(overview.events.map(event => [event.eventKey, event.displayStatus]))).toEqual({
      upcoming: 'upcoming', past: 'ended', scheduled: 'scheduled', pending: 'pending', stored: 'remembered',
      resolved: 'resolved', expired: 'expired', stale: 'pending_review',
    })
    expect(overview.events.find(event => event.id === ended.id)?.status).toBe('active')
    expect(memory.state.set).not.toHaveBeenCalled()
  })

  it.each([
    ['running', { assignments: [{ state: 'running', report: { state: 'progress' } }] }, 'in_progress'],
    ['queued', { assignments: [{ state: 'pending' }] }, 'pending'],
    ['awaiting a person', { assignments: [{ state: 'running' }], attention: { question: '确认范围' } }, 'pending'],
    ['idle', { assignments: [{ state: 'running', report: { state: 'waiting' } }] }, 'pending'],
    ['completed', { ended: { outcome: 'completed' }, assignments: [{ state: 'ended', report: { state: 'ready' } }] }, 'ended'],
    ['missing', undefined, 'ended'],
  ])('reads a %s upstream Ticket even after the service Fact is marked done', (_label, ticket, expected) => {
    const memory = memoryStores()
    const now = new Date('2026-12-02T03:00:00Z')
    const event = memory.events.upsert({ eventKey: 'ticket-event', title: '昨天的项目评审', time: '2026-12-01T07:00:00Z' })
    const item = fact({ id: 'report', eventId: event.id, status: 'done', delivery: 'ticket' })
    const source = sourceWith({
      threads: { [factThreadKey(item)]: { subscriptions: ['ticket'] } },
      tickets: { ticket },
    })

    const overview = buildOverview(source, [item], now, undefined, memory)

    expect(overview.events[0]).toMatchObject({ status: 'active', displayStatus: expected, services: [{ status: 'done' }] })
  })

  it('exposes ticket outcomes and latest assignment state separately from the fact status', () => {
    const item = fact({ id: 'service', status: 'done', delivery: 'ticket' })
    const source = sourceWith({
      threads: { [factThreadKey(item)]: { subscriptions: ['active', 'finished', 'new'] } },
      tickets: {
        active: {
          title: '报告',
          attention: { id: 'attention', question: '请确认范围' },
          assignments: [
            { state: 'ended', report: { state: 'failed' } },
            { state: 'running', report: { state: 'blocked' } },
          ],
        },
        finished: { title: '清单', ended: { outcome: 'completed' }, assignments: [{ state: 'ended', report: { state: 'ready' } }] },
        new: { title: '新任务', assignments: [] },
      },
    })

    expect(buildOverview(source, [item]).facts[0]).toMatchObject({
      status: 'done',
      tickets: [
        { id: 'active', title: '报告', assignmentState: 'running', reportState: 'blocked', needsAttention: true },
        { id: 'finished', title: '清单', outcome: 'completed', assignmentState: 'ended', reportState: 'ready' },
        { id: 'new', title: '新任务' },
      ],
    })
  })

  it('projects the active busy window and next available time', () => {
    const busy: Availability = {
      id: 'busy-1',
      title: '部门会议',
      startAt: '2026-11-26T02:00:00.000Z',
      endAt: '2026-11-26T04:00:00.000Z',
      status: 'active',
      source: 'manual',
      createdAt: '2026-11-26T01:00:00.000Z',
      updatedAt: '2026-11-26T01:00:00.000Z',
    }
    const past: Availability = {
      ...busy,
      id: 'past-1',
      startAt: '2026-11-25T02:00:00.000Z',
      endAt: '2026-11-25T04:00:00.000Z',
    }
    const availability = {
      list: () => [past, busy],
      busy: () => [busy],
      nextAvailableAt: () => '2026-11-26T04:10:00.000Z',
    } as unknown as AvailabilityStore

    const overview = buildOverview(
      sourceWith({}),
      [],
      new Date('2026-11-26T03:00:00.000Z'),
      availability,
    )

    expect(overview.availability).toEqual({
      busy: true,
      nextAvailableAt: '2026-11-26T04:10:00.000Z',
      items: [busy],
    })
  })

  it('registers one exact read-only route and returns JSON', async () => {
    const registered: { kind: string; path: string; resource: (request: Request) => Response | Promise<Response> }[] = []
    const webServer: PanelApiHost = {
      register: route => {
        registered.push(route)
        return () => undefined
      },
    }
    const memory = memoryStores()
    const event = memory.events.upsert({ eventKey: 'one', title: '单条事件' })
    const item = fact({ id: 'one', status: 'stored', eventId: event.id })
    const source = sourceWith({})

    registerPanelApi(webServer, source, { list: () => [item] }, undefined, memory)

    expect(registered).toHaveLength(1)
    expect(registered[0]).toMatchObject({ kind: 'exact', path: '/kairos/api/overview' })
    const response = await registered[0]!.resource(new Request('http://127.0.0.1:3083/kairos/api/overview'))
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json() as PanelOverview
    expect(body.counts.total).toBe(1)
    expect(body.facts[0]?.id).toBe('one')
    expect(body.events).toMatchObject([{ id: event.id, displayStatus: 'remembered', unit: null, services: [{ id: 'one' }] }])
    expect(body.unlinkedFacts).toEqual([])
  })
})
