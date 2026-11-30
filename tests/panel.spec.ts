import { describe, expect, it, vi } from 'vitest'
import { reviewedKey } from '../src/agenda.ts'
import type { Availability, AvailabilityStore } from '../src/availability.ts'
import type { SourceContextLike } from '../src/contracts.ts'
import type { Fact } from '../src/facts.ts'
import { buildOverview, registerPanelApi, type PanelApiHost } from '../src/panel.ts'
import { factThreadKey } from '../src/source.ts'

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
    const item = fact({ id: 'one', status: 'stored' })
    const source = sourceWith({})

    registerPanelApi(webServer, source, { list: () => [item] })

    expect(registered).toHaveLength(1)
    expect(registered[0]).toMatchObject({ kind: 'exact', path: '/kairos/api/overview' })
    const response = await registered[0]!.resource(new Request('http://127.0.0.1:3083/kairos/api/overview'))
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json() as { counts: { total: number }; facts: { id: string }[] }
    expect(body.counts.total).toBe(1)
    expect(body.facts[0]?.id).toBe('one')
  })
})
