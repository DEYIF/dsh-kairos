import { Temporal } from '@js-temporal/polyfill'
import { z } from 'zod'

export const DEFAULT_TIME_ZONE = 'Asia/Hong_Kong'
export const timeOriginSchema = z.object({
  kind: z.enum(['observation', 'message']),
  id: z.string().min(1).max(400),
}).strict()
export type TimeOrigin = z.infer<typeof timeOriginSchema>

export function isTimeZone(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}

const timeZoneSchema = z.string().refine(isTimeZone, '需要有效的 IANA 时区')
const localTime = /^\d{2}:\d{2}(?::\d{2})?$/
const minutes = z.number().int().min(0).max(525_600)
export const timeIntentSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('absolute'), at: z.string().min(1), origin: timeOriginSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('calendar'), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), localTime: z.string().regex(localTime),
    timeZone: timeZoneSchema.optional(), origin: timeOriginSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('source_calendar'), days: z.number().int().min(-366).max(366), localTime: z.string().regex(localTime),
    timeZone: timeZoneSchema.optional(), origin: timeOriginSchema,
  }).strict(),
  z.object({ kind: z.literal('after_source'), minutes, origin: timeOriginSchema }).strict(),
  z.object({ kind: z.literal('before_event'), minutes }).strict(),
]).describe('absolute=带偏移的时刻，calendar=本地日期和钟点，source_calendar=按原消息本地日期加 days 并指定钟点，after_source=从原话时刻起算分钟，before_event=会前分钟（仅服务）。origin 使用输入给出的 kind/id。')

export type TimeIntent = z.infer<typeof timeIntentSchema>
export type TimeInput = string | TimeIntent
export interface ResolvedTime {
  at: string
  timeZone: string
  intent: TimeIntent
  anchorAt?: string
}

export interface TimeContext {
  timeZone?: string
  findOrigin?: (origin: TimeOrigin) => string | undefined
}

const instantPattern = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i

export function absoluteTime(at: string): string {
  try {
    if (!instantPattern.test(at)) throw new RangeError()
    return new Date(Temporal.Instant.from(at).epochMilliseconds).toISOString()
  } catch {
    throw new Error('时间须为有效的 ISO-8601 时刻，包含 Z 或 UTC 偏移')
  }
}

function localInstant(date: string, clock: string, zone: string): Temporal.Instant {
  try {
    const local = Temporal.PlainDateTime.from(date + 'T' + clock, { overflow: 'reject' })
    return local.toZonedDateTime(zone, { disambiguation: 'reject' }).toInstant()
  } catch {
    throw new Error('本地日期或钟点无效，或因时区切换存在歧义；请确认带偏移的时刻')
  }
}

export function resolveTime(input: TimeInput, context: TimeContext = {}, eventAt?: string): ResolvedTime {
  const intent: TimeIntent = typeof input === 'string' ? { kind: 'absolute', at: input } : timeIntentSchema.parse(input)
  const zone = ('timeZone' in intent ? intent.timeZone : undefined) ?? context.timeZone ?? DEFAULT_TIME_ZONE
  if (!isTimeZone(zone)) throw new Error('需要有效的 IANA 时区')
  const origin = 'origin' in intent ? intent.origin : undefined
  const source = origin === undefined ? undefined : context.findOrigin?.(origin)
  const anchorAt = source === undefined ? undefined : absoluteTime(source)
  switch (intent.kind) {
    case 'absolute': return { at: absoluteTime(intent.at), timeZone: zone, intent, ...(anchorAt === undefined ? {} : { anchorAt }) }
    case 'calendar': {
      const at = localInstant(intent.date, intent.localTime, zone)
      return { at: new Date(at.epochMilliseconds).toISOString(), timeZone: zone, intent, ...(anchorAt === undefined ? {} : { anchorAt }) }
    }
    case 'before_event': {
      if (eventAt === undefined) throw new Error('缺少事件时间，请先确认事件时间')
      const anchorAt = absoluteTime(eventAt)
      const at = Temporal.Instant.from(anchorAt).subtract({ minutes: intent.minutes })
      return { at: new Date(at.epochMilliseconds).toISOString(), timeZone: zone, intent, anchorAt }
    }
    default: {
      if (anchorAt === undefined) throw new Error('缺少可核验的原消息或录音采集时间，请先确认时间')
      const anchor = Temporal.Instant.from(anchorAt)
      const at = intent.kind === 'after_source'
        ? anchor.add({ minutes: intent.minutes })
        : localInstant(anchor.toZonedDateTimeISO(zone).toPlainDate().add({ days: intent.days }).toString(), intent.localTime, zone)
      return { at: new Date(at.epochMilliseconds).toISOString(), timeZone: zone, intent, anchorAt }
    }
  }
}

export function timeInput(absolute: string | undefined, intent: TimeIntent | undefined): TimeInput | undefined {
  if (absolute !== undefined && intent !== undefined) throw new Error('绝对时间和结构化时间意图只能填写一个')
  return intent ?? absolute
}

export function localDate(at: string, timeZone: string): string | undefined {
  try {
    return Temporal.Instant.from(at).toZonedDateTimeISO(timeZone).toPlainDate().toString()
  } catch {
    return undefined
  }
}
