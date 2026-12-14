import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_NUDGE_AFTER_MS,
  NUDGED_PREFIX,
  TIMEBOX_TEXT,
  nudgeWorkers,
  runningAssignment,
  workerCandidates,
  type WorkerTicket,
} from '../src/workers.ts'

const start = Date.parse('2026-11-26T09:50:00.000Z')

function ticket(overrides: Partial<WorkerTicket> = {}): WorkerTicket {
  return {
    id: 'ticket-1',
    mandates: undefined,
    assignments: [{ id: 'assignment-1', state: 'running', startedAt: new Date(start).toISOString() }],
    ...overrides,
  } as WorkerTicket
}

function fakeState(initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    get: <V>(key: string) => values.get(key) as V | undefined,
    set: <V>(key: string, value: V | undefined) => { values.set(key, value) },
  }
}

describe('worker timebox', () => {
  it('selects only running assignments older than the limit', () => {
    const old = ticket()
    const young = ticket({
      id: 'ticket-2',
      assignments: [{ id: 'a-2', state: 'running', startedAt: new Date(start + 4 * 60_000).toISOString() }],
    })
    const ended = ticket({ id: 'ticket-3', ended: { outcome: 'completed' } })
    const waiting = ticket({
      id: 'ticket-4',
      assignments: [{ id: 'a-4', state: 'waiting', startedAt: new Date(start).toISOString() }],
    })

    const found = workerCandidates([old, young, ended, waiting], start + 6 * 60_000, DEFAULT_NUDGE_AFTER_MS, () => false)

    expect(found.map(item => item.ticket.id)).toEqual(['ticket-1'])
  })

  it('uses the latest assignment and skips an already nudged one', () => {
    const value = ticket({
      assignments: [
        { id: 'old', state: 'ended', startedAt: new Date(start).toISOString() },
        { id: 'current', state: 'running', startedAt: new Date(start).toISOString() },
      ],
    })

    expect(runningAssignment(value)?.id).toBe('current')
    expect(workerCandidates([value], start + 6 * 60_000, DEFAULT_NUDGE_AFTER_MS, (_, id) => id === 'current')).toEqual([])
  })

  it('steers once and records the assignment without ending the ticket', async () => {
    const state = fakeState()
    const prompt = vi.fn(async () => {})
    const ctx = { state, tickets: { open: () => [ticket()] } }

    await expect(nudgeWorkers(ctx, { sessions: { prompt } }, start + 6 * 60_000)).resolves.toBe(1)
    expect(prompt).toHaveBeenCalledWith(
      'worker-ticket-1',
      'kairos-timebox:ticket-1:assignment-1',
      TIMEBOX_TEXT,
      'steer',
    )
    expect(state.get(`${NUDGED_PREFIX}ticket-1:assignment-1`)).toBe(true)

    await expect(nudgeWorkers(ctx, { sessions: { prompt } }, start + 7 * 60_000)).resolves.toBe(0)
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('does not mark an assignment when the steer fails', async () => {
    const state = fakeState()
    const prompt = vi.fn(async () => { throw new Error('worker gone') })
    const ctx = { state, tickets: { open: () => [ticket()] } }

    await expect(nudgeWorkers(ctx, { sessions: { prompt } }, start + 6 * 60_000)).resolves.toBe(0)
    expect(state.get(`${NUDGED_PREFIX}ticket-1:assignment-1`)).toBeUndefined()
  })
})
