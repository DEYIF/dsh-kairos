import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { CalendarFeedSource } from '../src/memory-v2/calendar-source.ts'
import { NativeIngress } from '../src/memory-v2/native.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { SourceAccess } from '../src/memory-v2/source-access.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'

const start = Date.UTC(2026, 10, 17, 8)
const initial = start + 1_000
const predicate = { key: 'calendar.window_active', value: true }
const owner = { source: 'connector' as const, endpointId: 'calendar' }
const camera = { source: 'esp32-sense' as const, endpointId: 'camera' }
const scope = { scopeId: 'house', timeZone: 'Asia/Hong_Kong', purpose: 'focus' }
const uid = 'approved@fixture.test'
let store: MemoryStore | undefined
let directory: string | undefined

afterEach(() => {
  store?.close()
  store = undefined
  if (directory) rmSync(directory, { recursive: true })
  directory = undefined
})

function setup() {
  directory = mkdtempSync(join(tmpdir(), 'kairos-calendar-source-'))
  const database = join(directory, 'test.sqlite')
  const calendarPath = join(directory, 'member.ics')
  const configurationPath = join(directory, 'feeds.json')
  const connect = () => {
    store?.close()
    const db = store = new MemoryStore(database)
    const native = new NativeIngress(new MemoryRuntime(db, 'active'), async () => ({ intents: [], facts: [] }))
    const access = new SourceAccess(db, (source, endpoint) => native.credentialBinding(source, endpoint),
      input => native.resolveConnectorActivityPlan(input))
    return { db, native, access, calendar: new CalendarFeedSource(db, native, access, configurationPath) }
  }
  const { db, native, access, calendar } = connect()
  db.putScope({ id: scope.scopeId, kind: 'household', timeZone: scope.timeZone })
  for (const id of ['member', 'visitor']) db.putPerson({ scopeId: scope.scopeId, id })
  db.appendEvidence({ id: 'permission', externalId: 'permission', sourceKey: 'setup', scopeId: scope.scopeId,
    kind: 'confirmation', receivedAt: start - 1_000 })
  db.putGrant({ scopeId: scope.scopeId, id: 'calendar-read', grantedByPersonId: 'member', subjectPersonId: 'member',
    granteeRef: 'kairos', purpose: scope.purpose, operation: 'remember', confirmationEvidenceId: 'permission',
    validFrom: start - 1_000, restrictions: { sourceKeys: ['calendar-file'], kinds: ['connector'] } })
  native.bind({ ...scope, ...owner, sourceKey: 'calendar-file', devicePersonId: 'member', providerActivityWindow: true })
  native.bind({ ...scope, ...camera, sourceKey: 'desk-camera', devicePersonId: 'member' })
  const credential = access.issue({ ...owner, evidence: [{ key: predicate.key, values: [true] }],
    activity: { actorId: 'member', endpoints: [camera], maxDurationMs: 60_000, observed: predicate } }, start - 1_000)
  const configure = (actorId = 'member') => writeFileSync(configurationPath, JSON.stringify([{
    filePath: calendarPath, uid, endpointId: owner.endpointId, scopeId: scope.scopeId, actorId, purpose: scope.purpose,
    token: credential.token,
  }]))
  const icalTime = (epoch: number) => new Date(epoch).toISOString().replace(/[-:]|\.\d{3}/gu, '')
  const writeCalendar = (sequence: number, startsAt: number, endsAt = startsAt + 30_000, cancelled = false) => {
    const event = cancelled ? ['STATUS:CANCELLED'] : [`DTSTART:${icalTime(startsAt)}`, `DTEND:${icalTime(endsAt)}`]
    writeFileSync(calendarPath, ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Kairos//Calendar Test//EN',
      'BEGIN:VEVENT', `UID:${uid}`, `SEQUENCE:${sequence}`, ...event, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'))
  }
  const getWindow = (ingress: NativeIngress, now: number) => ingress.captureTarget(scope.scopeId, camera.endpointId, now)
  const count = (memory: MemoryStore) => memory.db.prepare("SELECT COUNT(*) AS n FROM memory_evidence WHERE kind='connector'").get()?.n
  configure()
  return { db, native, calendar, credential, calendarPath, configure, writeCalendar, connect, getWindow, count }
}

it('opens an exact calendar window once, remembers a newer future reschedule and rejects stale snapshots', async () => {
  const { db, native, calendar, writeCalendar, connect, getWindow, count } = setup()
  writeCalendar(0, start)
  await calendar.tick(undefined, () => initial)
  expect(getWindow(native, initial)).toMatchObject({ endsAt: start + 30_000, actorId: 'member' })
  expect(db.db.prepare('SELECT starts_at FROM v2_connector_activity').get()?.starts_at).toBe(start)
  expect(count(db)).toBe(1)

  const again = connect()
  await again.calendar.tick(undefined, () => initial + 500)
  expect(count(again.db)).toBe(1)
  const episodeId = getWindow(again.native, initial + 500)?.episodeId
  writeCalendar(1, start)
  await again.calendar.tick(undefined, () => initial + 750)
  expect(getWindow(again.native, initial + 750)?.episodeId).toBe(episodeId)
  expect(count(again.db)).toBe(1)
  writeCalendar(3, start + 10_000)
  await again.calendar.tick(undefined, () => initial + 1_000)
  expect(getWindow(again.native, initial + 1_000)).toBeUndefined()
  writeCalendar(2, start)
  await again.calendar.tick(undefined, () => initial + 2_000)
  expect(getWindow(again.native, initial + 2_000)).toBeUndefined()
  writeCalendar(3, start + 10_000)
  await again.calendar.tick(undefined, () => start + 10_001)
  expect(getWindow(again.native, start + 10_001)).toMatchObject({ endsAt: start + 40_000 })
  expect(again.db.db.prepare('SELECT starts_at FROM v2_connector_activity WHERE closed_at IS NULL').get()?.starts_at).toBe(start + 10_000)
  expect(count(again.db)).toBe(2)
  expect(getWindow(again.native, start + 40_000)).toBeUndefined()
})

it('scopes the calendar to the credential member and retires a persisted window after cancellation or source loss', async () => {
  const { native, calendar, calendarPath, configure, writeCalendar, connect, getWindow, count } = setup()
  writeCalendar(0, start)
  configure('visitor')
  await calendar.tick(undefined, () => initial)
  expect(getWindow(native, initial)).toBeUndefined()
  configure()
  await calendar.tick(undefined, () => initial + 500)
  expect(getWindow(native, initial + 500)).toBeDefined()
  const again = connect()
  writeCalendar(1, start, start + 30_000, true)
  await again.calendar.tick(undefined, () => initial + 1_000)
  expect(getWindow(again.native, initial + 1_000)).toBeUndefined()
  writeCalendar(0, start)
  await again.calendar.tick(undefined, () => initial + 2_000)
  expect(getWindow(again.native, initial + 2_000)).toBeUndefined()

  writeCalendar(2, start + 2_000)
  await again.calendar.tick(undefined, () => initial + 3_000)
  expect(getWindow(again.native, initial + 3_000)).toBeDefined()
  rmSync(calendarPath)
  await again.calendar.tick(undefined, () => initial + 4_000)
  expect(getWindow(again.native, initial + 4_000)).toBeUndefined()
  writeCalendar(2, start + 2_000)
  await again.calendar.tick(undefined, () => initial + 5_000)
  expect(getWindow(again.native, initial + 5_000)).toBeUndefined()
  expect(count(again.db)).toBe(2)
})
