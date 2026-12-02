import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { absoluteTime, resolveTime } from '../time.ts'

export interface CalendarFeedSelector {
  scopeId: string
  actorId: string
  purpose: string
  endpointId: string
  uid: string
}

export interface CalendarFeedBinding extends CalendarFeedSelector {
  filePath: string
}

export interface CalendarWindow {
  occurrenceId: string
  revision: string
  sequence: number
  startsAt: number
  endsAt: number
}

export type CalendarFeedSelection =
  | { status: 'active'; window: CalendarWindow }
  | { status: 'inactive'; reason: 'outside-window'; window: CalendarWindow }
  | { status: 'inactive'; reason: 'missing' }
  | { status: 'inactive'; reason: 'cancelled'; sequence?: number }
  | { status: 'invalid' }

export type CalendarFeedResult = CalendarFeedSelection | { status: 'unavailable' }

type Property = { params: string; value: string }
type Component = { name: string; properties: Map<string, Property[]> }
const maxFeedBytes = 1024 * 1024
const token = /^[A-Z0-9-]+$/iu
const control = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const dateTime = /^(\d{4})(\d{2})(\d{2})T((?:[01]\d|2[0-3])[0-5]\d[0-5]\d)(Z)?$/iu
const recurrenceProperties = ['RRULE', 'RDATE', 'EXDATE', 'EXRULE', 'RECURRENCE-ID']

function invalid(): never { throw new Error('Unsupported or malformed calendar snapshot') }

function identity(value: string): boolean {
  return value.length > 0 && value.trim() === value && Buffer.byteLength(value) <= 1024 && !control.test(value)
}

function property(line: string): { name: string } & Property {
  let quoted = false
  let colon = 0
  for (; colon < line.length; colon++) {
    if (line[colon] === '"') quoted = !quoted
    if (line[colon] === ':' && !quoted) break
  }
  if (colon === line.length) invalid()
  const semicolon = line.indexOf(';')
  const suffix = semicolon >= 0 && semicolon < colon ? semicolon : colon
  const name = line.slice(0, suffix)
  if (!token.test(name)) invalid()
  return { name: name.toUpperCase(), params: line.slice(suffix, colon), value: line.slice(colon + 1) }
}

function plain(component: Component, key: string): string | undefined {
  const values = component.properties.get(key)
  if (!values) return
  if (values.length !== 1 || values[0]!.params) invalid()
  return values[0]!.value
}

function textValue(value: string): string {
  const decoded = value.replace(/\\(.)/gu, (_escape, character: string) => {
    if (!['\\', ',', ';'].includes(character)) invalid()
    return character
  })
  if (/(?:^|[^\\])(?:\\\\)*\\$/u.test(value) || !identity(decoded)) invalid()
  return decoded
}

function calendarComponents(snapshot: string): { events: Component[]; embeddedTimeZones: Set<string> } {
  const stack: Component[] = []
  const events: Component[] = []
  const embeddedTimeZones = new Set<string>()
  let root: Component | undefined
  const unfolded = snapshot.replace(/^\uFEFF/u, '').replace(/\r?\n[ \t]/gu, '')
  const lines = unfolded.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  for (const line of lines) {
    if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(line.replace(/\t/gu, ''))) invalid()
    const item = property(line)
    if (item.name === 'BEGIN') {
      if (item.params || !token.test(item.value)) invalid()
      const name = item.value.toUpperCase()
      const component: Component = { name, properties: new Map() }
      if (stack.length === 0) {
        if (root || name !== 'VCALENDAR') invalid()
        root = component
      } else if (name === 'VCALENDAR' || (name === 'VEVENT' || name === 'VTIMEZONE') && stack.length !== 1) {
        invalid()
      }
      if (stack.length >= 12) invalid()
      stack.push(component)
    } else if (item.name === 'END') {
      const component = stack.pop()
      if (!component || item.params || item.value.toUpperCase() !== component.name) invalid()
      if (component.name === 'VEVENT') events.push(component)
      if (component.name === 'VTIMEZONE') {
        const zone = plain(component, 'TZID')
        if (!zone) invalid()
        embeddedTimeZones.add(zone.toLowerCase())
      }
    } else {
      const component = stack.at(-1)
      if (!component) invalid()
      const values = component.properties.get(item.name)
      if (values) values.push(item)
      else component.properties.set(item.name, [item])
    }
  }
  if (stack.length || !root || plain(root, 'VERSION') !== '2.0' || !plain(root, 'PRODID')) invalid()
  const method = plain(root, 'METHOD')?.toUpperCase()
  if (method !== undefined && method !== 'PUBLISH') invalid()
  return { events, embeddedTimeZones }
}

function eventTime(event: Component, key: string, embeddedTimeZones: ReadonlySet<string>): number {
  const values = event.properties.get(key)
  if (!values || values.length !== 1) invalid()
  const { value, params } = values[0]!
  const match = dateTime.exec(value)
  if (!match) invalid()
  const [, year, month, day, clock, utc] = match
  const date = [year, month, day].join('-')
  const localTime = clock!.replace(/^(..)(..)(..)$/u, '$1:$2:$3')
  let timeZone: string | undefined
  let valueType = false
  for (const parameter of params ? params.slice(1).split(';') : []) {
    const option = /^([A-Z-]+)=(?:"([^"]+)"|([^"]+))$/iu.exec(parameter)
    if (!option) invalid()
    const name = option[1]!.toUpperCase()
    const argument = (option[2] ?? option[3])!
    if (name === 'TZID' && timeZone === undefined) timeZone = argument
    else if (name === 'VALUE' && !valueType && argument.toUpperCase() === 'DATE-TIME') valueType = true
    else invalid()
  }
  if (utc && timeZone === undefined) return Date.parse(absoluteTime(date + 'T' + localTime + 'Z'))
  // A feed-defined VTIMEZONE may differ from the host's IANA data.
  if (utc || !timeZone || embeddedTimeZones.has(timeZone.toLowerCase())) invalid()
  return Date.parse(resolveTime({ kind: 'calendar', date, localTime, timeZone }).at)
}

function digest(value: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Selects the enrolled UID from one complete, provider-owned iCalendar snapshot. */
export function selectCalendarWindow(snapshot: string, selector: CalendarFeedSelector, now = Date.now()): CalendarFeedSelection {
  const { scopeId, actorId, purpose, endpointId, uid } = selector
  if (![scopeId, actorId, purpose, endpointId, uid].every(identity) || !Number.isSafeInteger(now) || now < 0
    || Buffer.byteLength(snapshot) > maxFeedBytes) return { status: 'invalid' }
  try {
    const { events, embeddedTimeZones } = calendarComponents(snapshot)
    const matches = events.filter(event => {
      const id = plain(event, 'UID')
      if (id === undefined) invalid()
      return textValue(id) === uid
    })
    if (matches.length === 0) return { status: 'inactive', reason: 'missing' }
    if (matches.length !== 1) return { status: 'invalid' }
    const event = matches[0]!
    if (recurrenceProperties.some(key => event.properties.has(key))) return { status: 'invalid' }
    const sequenceText = plain(event, 'SEQUENCE')
    const sequence = sequenceText === undefined ? 0 : Number(sequenceText)
    if (sequenceText !== undefined && (!/^\+?\d{1,10}$/u.test(sequenceText) || sequence > 2_147_483_647)) {
      return { status: 'invalid' }
    }
    const status = plain(event, 'STATUS')?.toUpperCase()
    if (status === 'CANCELLED') {
      return { status: 'inactive', reason: 'cancelled', ...(sequenceText === undefined ? {} : { sequence }) }
    }
    if ((status !== undefined && status !== 'CONFIRMED') || event.properties.has('DURATION')) return { status: 'invalid' }
    const startsAt = eventTime(event, 'DTSTART', embeddedTimeZones)
    const endsAt = eventTime(event, 'DTEND', embeddedTimeZones)
    if (startsAt < 0 || endsAt <= startsAt) return { status: 'invalid' }
    const window: CalendarWindow = {
      occurrenceId: 'calendar:' + digest([scopeId, actorId, purpose, endpointId, uid]),
      revision: digest([sequence, startsAt, endsAt]), sequence, startsAt, endsAt,
    }
    return startsAt <= now && now < endsAt
      ? { status: 'active', window }
      : { status: 'inactive', reason: 'outside-window', window }
  } catch { return { status: 'invalid' } }
}

/** Reads a local, bounded snapshot afresh so atomically replaced calendar exports are observed. */
export async function readCalendarFeed(binding: CalendarFeedBinding, now = Date.now()): Promise<CalendarFeedResult> {
  if (!isAbsolute(binding.filePath) || /^[\\/]{2}/u.test(binding.filePath) || control.test(binding.filePath)) {
    return { status: 'invalid' }
  }
  try {
    if (!(await stat(binding.filePath)).isFile()) return { status: 'unavailable' }
    const file = await open(binding.filePath, 'r')
    try {
      const before = await file.stat()
      if (!before.isFile()) return { status: 'unavailable' }
      if (before.size > maxFeedBytes) return { status: 'invalid' }
      const bytes = Buffer.alloc(before.size + 1)
      let total = 0
      while (total < bytes.length) {
        const { bytesRead } = await file.read(bytes, total, bytes.length - total, total)
        if (!bytesRead) break
        total += bytesRead
      }
      const after = await file.stat()
      if (total !== before.size || before.size !== after.size || after.mtimeMs !== before.mtimeMs
        || after.ctimeMs !== before.ctimeMs) return { status: 'unavailable' }
      try {
        return selectCalendarWindow(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)), binding, now)
      } catch { return { status: 'invalid' } }
    } finally { await file.close() }
  } catch { return { status: 'unavailable' } }
}
