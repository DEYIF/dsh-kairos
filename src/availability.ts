import { randomUUID } from 'node:crypto'
import { absoluteTime } from './time.ts'
import type { ResolvedTime } from './time.ts'

export type AvailabilityStatus = 'active' | 'cancelled'
export type AvailabilitySource = 'manual' | 'calendar'

export interface Availability {
  id: string
  title: string
  startAt: string
  endAt: string
  startDetails?: ResolvedTime
  endDetails?: ResolvedTime
  status: AvailabilityStatus
  source: AvailabilitySource
  createdAt: string
  updatedAt: string
}

export interface AvailabilityInput {
  title: string
  startAt: string
  endAt: string
  startDetails?: ResolvedTime
  endDetails?: ResolvedTime
  source?: AvailabilitySource
}

interface AvailabilityState {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V | undefined): void
  keys(prefix: string): string[]
}

const PREFIX = 'kairos-memory:availability:'
export const BUSY_BUFFER_MS = 10 * 60_000

function timestamp(value: string, name: string): number {
  try {
    return Date.parse(absoluteTime(value))
  } catch (error) {
    throw new Error(name + ' 须为有效的带时区时间', { cause: error })
  }
}

export function isBusy(ranges: readonly Availability[], at: Date | string = new Date()): boolean {
  const now = typeof at === 'string' ? timestamp(at, 'at') : at.getTime()
  return ranges.some(range => range.status === 'active' && Date.parse(range.startAt) <= now && now < Date.parse(range.endAt))
}

/**
 * Returns the first available instant at or after `from`. Busy intervals are merged, then `bufferMs` is added after
 * the end of the merged busy block. If `from` is already free, it is returned unchanged.
 */
export function nextAvailableAt(
  ranges: readonly Availability[],
  from: Date | string = new Date(),
  bufferMs = BUSY_BUFFER_MS,
): string {
  const cursor = typeof from === 'string' ? timestamp(from, 'from') : from.getTime()
  let busyEnd: number | undefined
  const active = ranges
    .filter(range => range.status === 'active')
    .map(range => ({ start: Date.parse(range.startAt), end: Date.parse(range.endAt) }))
    .filter(range => Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > cursor)
    .sort((a, b) => a.start - b.start)
  for (const range of active) {
    if (range.start > (busyEnd === undefined ? cursor : busyEnd + bufferMs)) break
    busyEnd = Math.max(busyEnd ?? cursor, range.end)
  }
  return new Date(busyEnd === undefined ? cursor : busyEnd + bufferMs).toISOString()
}

/** Busy periods are user-wide state; they deliberately do not belong to an Event or Unit. */
export class AvailabilityStore {
  constructor(private readonly state: AvailabilityState) {}

  get(id: string): Availability | undefined { return this.state.get<Availability>(`${PREFIX}${id}`) }

  list(includeCancelled = false): Availability[] {
    return this.state.keys(PREFIX)
      .map(key => this.state.get<Availability>(key))
      .filter((item): item is Availability => item !== undefined && (includeCancelled || item.status === 'active'))
      .sort((a, b) => a.startAt.localeCompare(b.startAt))
  }

  record(input: AvailabilityInput, now = new Date()): Availability {
    const start = timestamp(input.startAt, 'startAt')
    const end = timestamp(input.endAt, 'endAt')
    if (end <= start) throw new Error('endAt 必须晚于 startAt')
    const stamp = now.toISOString()
    const item: Availability = {
      id: randomUUID(),
      title: input.title.trim(),
      startAt: new Date(start).toISOString(),
      endAt: new Date(end).toISOString(),
      startDetails: input.startDetails,
      endDetails: input.endDetails,
      status: 'active',
      source: input.source ?? 'manual',
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.state.set(`${PREFIX}${item.id}`, item)
    return item
  }

  cancel(id: string, now = new Date()): Availability | undefined {
    const current = this.get(id)
    if (current === undefined) return undefined
    const updated: Availability = { ...current, status: 'cancelled', updatedAt: now.toISOString() }
    this.state.set(`${PREFIX}${id}`, updated)
    return updated
  }

  busy(at: Date | string = new Date()): Availability[] {
    const stamp = typeof at === 'string' ? timestamp(at, 'at') : at.getTime()
    return this.list().filter(range => Date.parse(range.startAt) <= stamp && stamp < Date.parse(range.endAt))
  }

  nextAvailableAt(from: Date | string = new Date(), bufferMs = BUSY_BUFFER_MS): string {
    return nextAvailableAt(this.list(), from, bufferMs)
  }

  render(now = new Date()): string {
    const at = now.toISOString()
    const active = this.list().filter(range => Date.parse(range.endAt) > now.getTime())
    if (active.length === 0) return `当前时间：${at}\n忙碌：无\n下一个可用时间：${at}`
    const lines = active.slice(0, 8).map(range => `- ${range.startAt} → ${range.endAt}${range.title === '' ? '' : `（${range.title}）`}`)
    return [`当前时间：${at}`, '忙碌：', ...lines, `下一个可用时间：${this.nextAvailableAt(now)}`].join('\n')
  }
}
