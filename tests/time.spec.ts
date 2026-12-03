import { describe, expect, it } from 'vitest'
import { resolveTime, type TimeOrigin } from '../src/time.ts'

const origin = { kind: 'message', id: 'captured-request' } satisfies TimeOrigin

describe('resolving the time of a captured request', () => {
  it.each([
    ['2026-03-07T12:00:00-05:00', '02:30'],
    ['2026-10-31T12:00:00-04:00', '01:30'],
  ])('rejects an ambiguous source-calendar time after %s', (capturedAt, localTime) => {
    expect(() => resolveTime({ kind: 'source_calendar', days: 1, localTime, origin }, {
      timeZone: 'America/New_York', findOrigin: () => capturedAt,
    })).toThrow('歧义')
  })

  it.each([
    ['2026-03-08T01:45:00-05:00', '2026-03-08T06:45:00.000Z', '2026-03-08T07:15:00.000Z'],
    ['2026-11-01T01:45:00-04:00', '2026-11-01T05:45:00.000Z', '2026-11-01T06:15:00.000Z'],
  ])('adds elapsed minutes from %s across a DST transition', (capturedAt, anchorAt, dueAt) => {
    const result = resolveTime({ kind: 'after_source', minutes: 30, origin }, {
      timeZone: 'America/New_York', findOrigin: () => capturedAt,
    })
    expect(result).toMatchObject({ at: dueAt, anchorAt, timeZone: 'America/New_York' })
  })

  it('sets tomorrow from the capture day in the explicitly requested calendar zone', () => {
    const capturedAt = '2026-12-02T00:05:00+08:00'
    const time = { kind: 'source_calendar', days: 1, localTime: '09:00', origin } as const
    const context = { timeZone: 'Asia/Hong_Kong', findOrigin: () => capturedAt }
    expect(resolveTime(time, context)).toMatchObject({ at: '2026-12-03T01:00:00.000Z', timeZone: 'Asia/Hong_Kong' })
    expect(resolveTime({ ...time, timeZone: 'America/Los_Angeles' }, context)).toMatchObject({
      at: '2026-12-02T17:00:00.000Z', timeZone: 'America/Los_Angeles',
    })
  })
})
