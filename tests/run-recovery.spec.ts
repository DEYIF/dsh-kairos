import { describe, expect, it } from 'vitest'
import { elapsedMs, planSchema } from '../src/agreements.ts'
import { coverage } from '../src/episodes.ts'
import { definition, setup } from './run-fixture.ts'

describe('run recovery on SQLite with an explicit clock', () => {
  it('does not put observations from the grace period in the final report', () => {
    const h = setup()
    const id = h.start(definition({ durationSeconds: 5 }))
    h.advance(5000)
    h.control.clock()
    for (let i = 0; i < 2; i++) {
      h.advance(1000)
      h.observe(id, { '1.0': 'yes' })
    }
    h.advance(28_000)
    h.control.clock()
    expect(h.run(id).tracks[0]!.episodes).toEqual([])
    expect(h.store.measurements(id, '1.0')).toEqual([])
    expect(h.actions(id).filter(a => a.purpose === 'reminder')).toEqual([])
  })

  it('excludes pauses from a 45-minute interval, persists due and creates one report after the grace period', () => {
    const h = setup({}, true)
    const id = h.start()
    const start = h.now
    h.advance(120_000)
    expect(h.command('pause').status).toBe('updated')
    h.advance(60_000)
    h.restart()
    h.observe(id, { '1.0': 'yes' })
    expect(h.store.measurements(id, '1.0')).toEqual([])
    h.advance(60_000)
    expect(h.command('resume').status).toBe('updated')
    const deadline = start + (2700 + 120) * 1000
    h.at(deadline - 1)
    h.control.clock()
    expect(h.run(id).state).toBe('running')
    h.at(deadline)
    h.control.clock()
    h.restart()
    h.control.clock()
    expect(h.run(id)).toMatchObject({ state: 'due', due: deadline })
    expect(h.actions(id).filter(a => a.purpose === 'due')).toHaveLength(1)
    h.advance(30_000)
    h.control.clock()
    h.restart()
    expect(h.run(id)).toMatchObject({ state: 'closed', end: deadline })
    expect(elapsedMs(h.run(id), h.now)).toBe(2700_000)
    h.advance(2000)
    h.control.clock()
    h.restart()
    h.control.clock()
    expect(h.actions(id).filter(a => a.purpose === 'report')).toHaveLength(1)
    expect(h.run(id).report).toContain('45分钟')
    expect(h.run(id).report).toContain('暂停2分钟')
  })

  it('recovers elapsed time but leaves observation gaps and avoids replaying expired reminders after a restart', () => {
    const h = setup({}, true)
    const id = h.start(definition({ durationSeconds: 60 }))
    const start = h.now
    h.observe(id, { '1.0': 'yes' })
    h.advance(1000)
    h.observe(id, { '1.0': 'yes' })
    const reminder = h.actions(id)[0]!
    expect(h.control.valid(reminder, 'board')).toBe(true)
    h.restart()
    h.advance(120_000)
    expect(h.control.valid(reminder, 'board')).toBe(false)
    h.control.clock()
    expect(h.run(id)).toMatchObject({ end: start + 60_000, state: 'closed' })
    expect(h.actions(id).some(a => a.purpose === 'due')).toBe(false)
    const r = h.run(id)
    expect(coverage(r, r.tracks[0]!, h.store.measurements(id, '1.0'), h.now)).toMatchObject({
      visible: 2, elapsed: 60, unknown: 58, longest: 58,
    })
  })

  it('extends an active session once, deduplicates the original start signal after restart and never closes early', () => {
    const h = setup({}, true)
    h.create(definition({ durationSeconds: 10 }))
    const s = h.source('voice', '开始')
    const p = planSchema.parse({ kind: 'control', operation: 'start' })
    const id = h.control.apply(s, p).runId!
    h.advance(10_000)
    h.control.clock()
    h.command('continue')
    h.restart()
    h.advance(35_000)
    h.control.clock()
    expect(h.control.apply(s, p).runId).toBe(id)
    expect(h.control.open()).toHaveLength(1)
    expect(h.run(id).state).toBe('extended')
    expect(h.actions(id).filter(a => a.purpose === 'due')).toMatchObject([{ phase: 'cancelled' }])
  })

  it('rolls back samples and pending actions together and cancels queued work on revoked authorization', () => {
    const h = setup({}, true)
    const id = h.start()
    expect(() => h.store.atomic(() => {
      h.observe(id, { '1.0': 'yes' })
      h.control.queue({ purpose: 'response', content: 'not committed', run: id })
      throw new Error('rollback')
    })).toThrow('rollback')
    h.restart()
    expect(h.actions(id)).toHaveLength(0)
    expect(h.store.measurements(id, '1.0')).toHaveLength(0)
    h.control.queue({ purpose: 'response', content: 'new', run: id })
    h.control.setGrant({ ...h.grant, active: false })
    h.restart()
    expect(h.run(id).state).toBe('revoked')
    expect(h.store.pending(h.grant.epoch)).toEqual([])
    expect(h.control.valid(h.actions(id)[0]!, 'board')).toBe(false)
    expect(h.control.open()).toHaveLength(0)
  })
})
