import { describe, expect, it } from 'vitest'
import { coverage, openEpisode } from '../src/episodes.ts'
import { definition, setup } from './run-fixture.ts'

describe('V8 frame coverage and episode boundaries', () => {
  it('preserves gaps, ignores duplicate frames and keeps missing goals unknown', () => {
    const h = setup()
    const first = definition().goals[0]!
    const id = h.start(definition({ goals: [first, { ...first, label: '过道有障碍物' }] }))
    h.observe(id, { '1.0': 'no', '1.1': 'yes' }, 'one')
    h.advance(900)
    h.observe(id, { '1.0': 'yes', '1.1': 'yes' }, 'two')
    h.advance(100)
    h.observe(id, { '1.0': 'no', '1.1': 'yes' }, 'one')
    h.advance(1000)
    h.observe(id, { '1.0': 'unknown', '1.1': 'no' })
    h.advance(6000)
    h.observe(id, { '1.0': 'no' })
    h.advance(2000)
    const r = h.run(id)
    const rows = r.tracks.map(t => coverage(r, t, h.store.measurements(id, t.id), h.now))
    expect(rows[0]).toMatchObject({ visible: 2, elapsed: 10, unknown: 8, longest: 7, rate: 0.2 })
    expect(rows[1]).toMatchObject({ visible: 2, elapsed: 10, unknown: 8, longest: 7, rate: 0.2 })
    expect(h.actions(id)).toHaveLength(0)
  })

  it('counts a sustained behavior once and waits for two clear observations before rearming', () => {
    const h = setup()
    const id = h.start()
    for (const val of ['yes', 'yes', 'yes', 'no', 'yes', 'unknown', 'no', 'no', 'yes', 'yes'] as const) {
      h.observe(id, { '1.0': val })
      h.advance(1000)
    }
    expect(h.run(id).tracks[0]!.episodes).toHaveLength(2)
    expect(h.actions(id)).toHaveLength(2)
    expect(h.actions(id)[0]!.phase).toBe('cancelled')
    expect(h.control.valid(h.actions(id)[1]!, 'another')).toBe(false)
    expect(h.control.valid(h.actions(id)[1]!, 'board')).toBe(true)
  })

  it('supports independently confirmed close frames and marks uncertainty across an outage', () => {
    const h = setup()
    const id = h.start()
    h.advance(400)
    const events = h.control.observe(id, h.now, 'confirm', [{ id: '1.0', value: 'yes', reason: 'visible',
      preceding: { at: h.now - 300, value: 'yes' } }])
    expect(h.actions(id)).toHaveLength(0)
    h.control.remind(id, '1.0', events[0]!.confirmedAt, '请调整机位')
    expect(h.actions(id)).toHaveLength(1)
    h.advance(6500)
    h.observe(id, { '1.0': 'unknown' })
    expect(openEpisode(h.run(id).tracks[0]!)).toMatchObject({ uncertain: true })
    expect(h.control.valid(h.actions(id)[0]!, 'board')).toBe(false)
    h.observe(id, { '1.0': 'yes' }, 'future', h.now + 2000)
    expect(h.store.measurements(id, '1.0')).toHaveLength(2)
  })

  it('uses separate minimum durations and cancels silent observations without discarding activity', () => {
    const h = setup()
    const goal = definition().goals[0]!
    const id = h.start(definition({ goals: [{ ...goal, thresholdSeconds: 3 }, { ...goal, notify: false }] }))
    for (let i = 0; i < 3; i++) {
      h.observe(id, { '1.0': 'yes', '1.1': 'yes' })
      h.advance(1000)
    }
    expect(h.actions(id)).toHaveLength(0)
    h.observe(id, { '1.0': 'yes', '1.1': 'yes' })
    expect(h.actions(id)).toMatchObject([{ purpose: 'reminder', track: '1.0' }])
    expect(h.run(id).tracks.map(t => t.episodes.length)).toEqual([1, 1])
    h.command('mute')
    h.advance(1000)
    h.observe(id, { '1.0': 'yes', '1.1': 'yes' })
    expect(h.actions(id)[0]!.phase).toBe('cancelled')
    expect(h.store.measurements(id, '1.0')).toHaveLength(5)
  })

  it('excludes unknown, negative and missing activity from an observed-duration target', () => {
    const h = setup()
    const id = h.start(definition({ durationSeconds: 2, clock: 'observed', activity: '手持画笔' }))
    for (const val of ['yes', 'no', 'unknown'] as const) {
      h.observe(id, { activity: val })
      h.advance(1000)
    }
    h.advance(10_000)
    h.control.clock()
    expect(h.run(id)).toMatchObject({ observedSeconds: 1, state: 'running' })
    h.observe(id, { activity: 'yes' })
    h.advance(1000)
    h.control.clock()
    expect(h.run(id)).toMatchObject({ observedSeconds: 2, state: 'due' })
  })
})
