import { describe, expect, it, vi } from 'vitest'
import { AGENDA_HEALTH, AGENDA_KIND, type AgendaConfig } from '../src/agenda-kind.ts'
import {
  agendaCandidates,
  agendaPrompt,
  reviewedKey,
  watchAgenda,
  type AgendaFacts,
} from '../src/agenda.ts'
import type { Fact } from '../src/facts.ts'

const CONFIG: AgendaConfig = { intervalSeconds: 900, maxFacts: 8 }

function fact(overrides: Partial<Fact> = {}): Fact {
  return {
    id: 'f1',
    kind: 'note',
    subject: '周末想去看展',
    text: '用户提到周末想去看一个当代艺术展，但还没有确定时间。',
    status: 'stored',
    delivery: 'ticket',
    createdAt: '2026-11-26T01:00:00.000Z',
    updatedAt: '2026-11-26T01:00:00.000Z',
    attempts: 0,
    emissions: 0,
    evidence: 'wechat/周末计划/张三/m1',
    ...overrides,
  }
}

function fakeContext(config: AgendaConfig | undefined) {
  const values = new Map<string, unknown>()
  const reports: { entry: string; health: unknown }[] = []
  return {
    values,
    reports,
    ready: Promise.resolve(),
    configured: () => true,
    config: vi.fn(() => config),
    state: {
      get: vi.fn((key: string) => values.get(key)),
      set: vi.fn((key: string, value: unknown) => { values.set(key, value) }),
    },
    report: vi.fn((entry: string, health: unknown) => { reports.push({ entry, health }) }),
  }
}

function fakeFacts(items: Fact[]): AgendaFacts {
  return { list: () => items }
}

describe('memory agenda', () => {
  it('only reviews unreviewed, undated ticket facts', () => {
    const items = [
      fact({ id: 'stored', createdAt: '2026-11-26T01:00:00.000Z' }),
      fact({ id: 'notify', delivery: 'notify' }),
      fact({ id: 'waiting', status: 'waiting', dueAt: '2026-11-27T01:00:00.000Z' }),
      fact({ id: 'due', status: 'due', dueAt: '2026-11-26T00:00:00.000Z' }),
      fact({ id: 'stored-with-due-time', dueAt: '2026-11-27T01:00:00.000Z' }),
      fact({ id: 'done', status: 'done' }),
      fact({ id: 'cancelled', status: 'cancelled' }),
      fact({ id: 'reviewed' }),
    ]
    const result = agendaCandidates(items, { maxFacts: 8 }, item => item.id === 'reviewed')
    expect(result.map(item => item.id)).toEqual(['stored'])
  })

  it('caps the batch and keeps the oldest facts first', () => {
    const items = [
      fact({ id: 'new', createdAt: '2026-11-26T03:00:00.000Z' }),
      fact({ id: 'old', createdAt: '2026-11-26T00:00:00.000Z' }),
      fact({ id: 'middle', createdAt: '2026-11-26T02:00:00.000Z' }),
    ]
    expect(agendaCandidates(items, { maxFacts: 2 }, () => false).map(item => item.id)).toEqual(['old', 'middle'])
  })

  it('asks the Router to record a task fact, not to execute anything', () => {
    const prompt = agendaPrompt([fact()], new Date('2026-11-26T04:00:00.000Z'))
    expect(prompt).toContain('不是新的用户请求')
    expect(prompt).toContain('kairos_memory_apply')
    expect(prompt).toContain('delivery="ticket"')
    expect(prompt).toContain('dueAt="2026-11-26T04:00:00.000Z"')
    expect(prompt).toContain('不要调用 orchestrator_route')
    expect(prompt).toContain('不要直接创建 Ticket')
    expect(prompt).toContain('周末想去看展')
    expect(prompt).toContain('id=f1')
    expect(prompt).toContain('wechat/周末计划/张三/m1')
  })

  it('prompts the master once, then marks the reviewed fact', async () => {
    const items = [fact()]
    const ctx = fakeContext(CONFIG)
    const prompt = vi.fn(async () => {})
    const host = { masterId: 'master-1', sessions: { prompt } }
    const controller = new AbortController()
    const watching = watchAgenda({
      ctx: ctx as never,
      host: host as never,
      facts: fakeFacts(items),
      signal: controller.signal,
      intervalMs: 20,
    })

    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt.mock.calls[0]?.[0]).toBe('master-1')
    expect(prompt.mock.calls[0]?.[1]).toMatch(/^kairos-agenda:[0-9a-f]{16}$/)
    expect(prompt.mock.calls[0]?.[2]).toContain('Kairos 议程审视')
    expect(prompt.mock.calls[0]?.[3]).toBe('queue')
    expect(ctx.values.get(reviewedKey(items[0] as Fact))).toBe(true)
    expect(ctx.reports.some(item => item.entry === AGENDA_HEALTH)).toBe(true)

    await new Promise(resolve => setTimeout(resolve, 80))
    expect(prompt).toHaveBeenCalledTimes(1)
    controller.abort()
    await watching
  })

  it('does not mark a fact reviewed when the prompt fails', async () => {
    const items = [fact()]
    const ctx = fakeContext(CONFIG)
    const prompt = vi.fn(async () => { throw new Error('master unavailable') })
    const host = { masterId: 'master-1', sessions: { prompt } }
    const controller = new AbortController()
    const watching = watchAgenda({
      ctx: ctx as never,
      host: host as never,
      facts: fakeFacts(items),
      signal: controller.signal,
      intervalMs: 10,
    })

    await vi.waitFor(() => expect(ctx.reports.some(item => item.health && (item.health as { state?: string }).state === 'error')).toBe(true))
    expect(ctx.values.has(reviewedKey(items[0] as Fact))).toBe(false)
    expect(prompt.mock.calls.length).toBeGreaterThan(1)
    controller.abort()
    await watching
  })

  it('recovers the same agenda request before reviewing a fact that arrived while stopped', async () => {
    const first = fact({ subject: 'first review marker' })
    const late = fact({ id: 'late', subject: 'late review marker' })
    const items = [first]
    const ctx = fakeContext(CONFIG)
    const shutdown = new AbortController()
    let pendingId = ''
    const interrupt = vi.fn(async (_session: string, requestId: string) => {
      pendingId = requestId
      expect(ctx.values.get('kairos-agenda:pending')).toEqual({ requestId, reviewKeys: [reviewedKey(first)] })
      shutdown.abort()
      throw new Error('Fixture stopped before reviewed commit')
    })
    await watchAgenda({ ctx: ctx as never, host: { masterId: 'master-1', sessions: { prompt: interrupt } } as never,
      facts: fakeFacts(items), signal: shutdown.signal, intervalMs: 5 })
    expect(ctx.values.get(reviewedKey(first))).toBeUndefined()
    items.push(late)
    const resume = new AbortController()
    const prompt = vi.fn(async (_session: string, _requestId: string, _text: string) => {})
    const watching = watchAgenda({ ctx: ctx as never, host: { masterId: 'master-1', sessions: { prompt } } as never,
      facts: fakeFacts(items), signal: resume.signal, intervalMs: 5 })
    try {
      await vi.waitFor(() => expect(ctx.values.get(reviewedKey(late))).toBe(true))
      expect(prompt).toHaveBeenCalledTimes(2)
      expect(prompt.mock.calls[0]?.[1]).toBe(pendingId)
      expect(prompt.mock.calls[0]?.[2]).toContain(first.subject)
      expect(prompt.mock.calls[0]?.[2]).not.toContain(late.subject)
      expect(prompt.mock.calls[1]?.[2]).toContain(late.subject)
      expect(ctx.values.get('kairos-agenda:pending')).toBeUndefined()
    } finally {
      resume.abort()
      await watching
    }
  })

  it('checks DSH for the old request if a fact changed and reviews only its current revision', async () => {
    const surviving = fact({ subject: 'already reviewed surviving fact' })
    const old = fact({ id: 'edited', subject: 'stale agenda marker' })
    const changed = { ...old, subject: 'current agenda marker', updatedAt: '2026-11-26T02:00:00.000Z' }
    const ctx = fakeContext(CONFIG)
    ctx.values.set('kairos-agenda:pending', { requestId: 'old-request', reviewKeys: [reviewedKey(surviving), reviewedKey(old)] })
    const holds = vi.fn(async () => true)
    const prompt = vi.fn(async (_session: string, _requestId: string, _text: string) => {})
    const controller = new AbortController()
    const watching = watchAgenda({ ctx: ctx as never, host: { masterId: 'master-1', sessions: { prompt, holds } } as never,
      facts: fakeFacts([surviving, changed]), signal: controller.signal, intervalMs: 5 })
    try {
      await vi.waitFor(() => expect(ctx.values.get(reviewedKey(changed))).toBe(true))
      expect(holds).toHaveBeenCalledWith('master-1', 'old-request')
      expect(prompt).toHaveBeenCalledOnce()
      expect(prompt.mock.calls[0]?.[2]).toContain(changed.subject)
      expect(prompt.mock.calls[0]?.[2]).not.toContain(surviving.subject)
      expect(prompt.mock.calls[0]?.[2]).not.toContain(old.subject)
      expect(ctx.values.get('kairos-agenda:pending')).toBeUndefined()
    } finally {
      controller.abort()
      await watching
    }
  })

  it('stays idle while the agenda Source is not enabled', async () => {
    const ctx = fakeContext(undefined)
    const prompt = vi.fn(async () => {})
    const host = { masterId: 'master-1', sessions: { prompt } }
    const controller = new AbortController()
    const watching = watchAgenda({
      ctx: ctx as never,
      host: host as never,
      facts: fakeFacts([fact()]),
      signal: controller.signal,
      intervalMs: 5,
    })

    await vi.waitFor(() => expect(ctx.reports.length).toBeGreaterThan(0))
    expect(prompt).not.toHaveBeenCalled()
    expect(ctx.reports[0]?.entry).toBe(AGENDA_HEALTH)
    expect(ctx.reports[0]?.health).toMatchObject({ state: 'starting' })
    controller.abort()
    await watching
  })

  it('exposes a stable Source kind', () => {
    expect(AGENDA_KIND).toBe('kairos-agenda')
    expect(AGENDA_HEALTH).toBe('kairos-agenda')
  })
})
