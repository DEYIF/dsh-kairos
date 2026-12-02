import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readCalendarFeed, selectCalendarWindow, type CalendarFeedSelector } from '../src/memory-v2/calendar-feed.ts'

const selector: CalendarFeedSelector = {
  scopeId: 'household', actorId: 'member-a', purpose: 'study', endpointId: 'approved-calendar', uid: 'learn-42@example.test',
}
const startsAt = Date.parse('2026-12-03T10:00:00Z')
const endsAt = Date.parse('2026-12-03T11:00:00Z')
const times = ['DTSTART:20261203T100000Z', 'DTEND:20261203T110000Z']

function event(fields: readonly string[] = times, uid = selector.uid): string[] {
  return ['BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:20261201T100000Z', ...fields, 'END:VEVENT']
}

function calendar(entries: readonly string[] = event(), properties: readonly string[] = []): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Kairos test//Calendar//EN', ...properties,
    ...entries, 'END:VCALENDAR', ''].join('\r\n')
}

describe('local member calendar feed', () => {
  it('selects by exact unfolded UID and uses an inclusive start and exclusive end', () => {
    const snapshot = calendar([
      ...event(['SUMMARY:Same title', ...times], 'LEARN-42@example.test'),
      ...event(['SUMMARY:Same title', ...times, 'BEGIN:VALARM', 'DESCRIPTION:DTEND:ignored', 'END:VALARM'],
        'learn-42@\r\n example.test'),
    ])
    const open = selectCalendarWindow(snapshot, selector, startsAt)
    expect(open).toMatchObject({ status: 'active', window: { sequence: 0, startsAt, endsAt } })
    if (open.status !== 'active') throw new Error('Expected live window')
    expect(selectCalendarWindow(snapshot, selector, startsAt - 1)).toEqual({
      status: 'inactive', reason: 'outside-window', window: open.window,
    })
    expect(selectCalendarWindow(snapshot, selector, endsAt)).toEqual({
      status: 'inactive', reason: 'outside-window', window: open.window,
    })
  })

  it('decodes escaped UID text without matching event titles or ignoring UID case', () => {
    const snapshot = calendar(event(['SUMMARY:learn-42@example.test', ...times], 'Learn\,42@example.test'))
    expect(selectCalendarWindow(snapshot, selector, startsAt)).toEqual({ status: 'inactive', reason: 'missing' })
    expect(selectCalendarWindow(snapshot, { ...selector, uid: 'Learn,42@example.test' }, startsAt).status).toBe('active')
    expect(selectCalendarWindow(snapshot, { ...selector, uid: 'learn,42@example.test' }, startsAt))
      .toEqual({ status: 'inactive', reason: 'missing' })
  })

  it('pins occurrence identity to the enrolled scope and member and revises only schedule fields', () => {
    function selected(fields: readonly string[], changed: Partial<CalendarFeedSelector> = {}) {
      const result = selectCalendarWindow(calendar(event(fields)), { ...selector, ...changed }, startsAt)
      if (result.status !== 'active') throw new Error('Expected live window')
      return result.window
    }
    const baseline = selected(times)
    expect(selected([...times, 'SUMMARY:Edited title', 'DESCRIPTION:Private context'])).toEqual(baseline)
    const newer = selected([...times, 'SEQUENCE:2'])
    expect(newer).toMatchObject({ occurrenceId: baseline.occurrenceId, sequence: 2 })
    expect(newer.revision).not.toEqual(baseline.revision)
    const rescheduled = selected([times[0]!, 'DTEND:20261203T113000Z'])
    expect(rescheduled.occurrenceId).toBe(baseline.occurrenceId)
    expect(rescheduled.revision).not.toBe(baseline.revision)
    for (const changed of [{ scopeId: 'other' }, { actorId: 'member-b' }, { purpose: 'other' }, { endpointId: 'other' }]) {
      expect(selected(times, changed).occurrenceId).not.toBe(baseline.occurrenceId)
    }
  })

  it('accepts an explicitly zoned interval and rejects ambiguous or nonexistent DST wall time', () => {
    expect(selectCalendarWindow(calendar(event([
      'DTSTART;VALUE=DATE-TIME;TZID="Asia/Hong_Kong":20261203T180000',
      'DTEND;TZID=Asia/Hong_Kong:20261203T190000',
    ])), selector, startsAt)).toMatchObject({ status: 'active', window: { startsAt, endsAt } })

    for (const time of ['20261101T013000', '20260308T023000']) {
      expect(selectCalendarWindow(calendar(event([
        'DTSTART;TZID=America/New_York:' + time, 'DTEND;TZID=America/New_York:' + time.slice(0, 9) + '040000',
      ])), selector, startsAt)).toEqual({ status: 'invalid' })
    }
    const customZone = ['BEGIN:VTIMEZONE', 'TZID:Asia/Hong_Kong', 'END:VTIMEZONE']
    expect(selectCalendarWindow(calendar([...event([
      'DTSTART;TZID=Asia/Hong_Kong:20261203T180000', 'DTEND;TZID=Asia/Hong_Kong:20261203T190000',
    ]), ...customZone]), selector, startsAt)).toEqual({ status: 'invalid' })
  })

  it('recognizes removal and cancellation only from a complete authoritative snapshot', () => {
    expect(selectCalendarWindow(calendar([]), selector, startsAt)).toEqual({ status: 'inactive', reason: 'missing' })
    expect(selectCalendarWindow(calendar(event(['STATUS:CANCELLED', 'SEQUENCE:4'])), selector, startsAt))
      .toEqual({ status: 'inactive', reason: 'cancelled', sequence: 4 })
    expect(selectCalendarWindow(calendar(event(['STATUS:CANCELLED', 'SEQUENCE:-1'])), selector, startsAt))
      .toEqual({ status: 'invalid' })
    expect(selectCalendarWindow(calendar(event(['STATUS:CANCELLED']), ['METHOD:CANCEL']), selector, startsAt))
      .toEqual({ status: 'invalid' })
    expect(selectCalendarWindow(calendar().replace('END:VCALENDAR', ''), selector, startsAt)).toEqual({ status: 'invalid' })
    expect(selectCalendarWindow(calendar([...event(), ...event()]), selector, startsAt)).toEqual({ status: 'invalid' })
  })

  it.each([
    [...times, 'RRULE:FREQ=DAILY'],
    [...times, 'RDATE:20261204T100000Z'],
    [...times, 'EXDATE:20261203T100000Z'],
    [...times, 'RECURRENCE-ID:20261203T093000Z'],
    ['DTSTART;VALUE=DATE:20261203', 'DTEND;VALUE=DATE:20261204'],
    ['DTSTART:20261203T100000', 'DTEND:20261203T110000'],
    ['DTSTART:20261203T100000Z', 'DURATION:PT1H'],
    ['DTSTART:20261203T110000Z', 'DTEND:20261203T100000Z'],
    [...times, 'SEQUENCE:-1'],
    [...times, 'STATUS:TENTATIVE'],
    [...times, 'DTEND:20261203T120000Z'],
  ].map(fields => [fields] as const))('rejects unsupported or ambiguous target data %j', fields => {
    expect(selectCalendarWindow(calendar(event(fields)), selector, startsAt)).toEqual({ status: 'invalid' })
  })

  it('keeps unreadable files and invalid snapshots distinct, and rereads a replaced snapshot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kairos-calendar-feed-'))
    const filePath = join(dir, 'synthetic.ics')
    const binding = { ...selector, filePath }
    try {
      expect(await readCalendarFeed(binding, startsAt)).toEqual({ status: 'unavailable' })
      expect(await readCalendarFeed({ ...binding, filePath: 'relative.ics' }, startsAt)).toEqual({ status: 'invalid' })
      await writeFile(filePath, Buffer.from([0xff, 0xc0]))
      expect(await readCalendarFeed(binding, startsAt)).toEqual({ status: 'invalid' })
      await writeFile(filePath, '\uFEFF' + calendar().replaceAll('\r\n', '\n'))
      expect(await readCalendarFeed(binding, startsAt)).toMatchObject({ status: 'active', window: { startsAt, endsAt } })
      await writeFile(filePath, calendar(event(['STATUS:CANCELLED'])))
      expect(await readCalendarFeed(binding, startsAt)).toEqual({ status: 'inactive', reason: 'cancelled' })
    } finally {
      await unlink(filePath).catch(error => { if (error.code !== 'ENOENT') throw error })
      await rmdir(dir)
    }
  })
})
