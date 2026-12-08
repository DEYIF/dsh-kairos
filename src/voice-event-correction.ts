import { Temporal } from '@js-temporal/polyfill'
import { z } from 'zod'
import type { Esp32EventCorrectionTurn } from './esp32-voice.ts'
import type { EventStore } from './events.ts'
import type { MemoryApplyInput, MemoryApplyResult } from './memory.ts'
import { DEFAULT_TIME_ZONE, localDate, resolveTime, type TimeContext, type TimeIntent } from './time.ts'

export const voiceEventCorrectionSchema = z.strictObject({
  query: z.string().trim().min(2).max(100).describe('用户原话中对应已有事件名称的连续片段'),
  date: z.union([
    z.strictObject({ days: z.number().int().min(0).max(2), quote: z.enum(['今天', '明天', '后天']) }),
    z.strictObject({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), quote: z.string().min(1).max(35) }),
  ]).optional().describe('改期时提供日期与原话，例如后天用 days=2 和 quote=后天。查询更正结果时省略。'),
})

const normalize = (value: string) => value.normalize('NFKC').toLowerCase()

export async function handleVoiceEventCorrection(
  input: z.infer<typeof voiceEventCorrectionSchema>,
  turn: Esp32EventCorrectionTurn | undefined,
  events: EventStore,
  apply: (input: MemoryApplyInput) => MemoryApplyResult,
  context: TimeContext,
) {
  if (turn === undefined || turn.mode === 'clarify') {
    return { ok: false, status: 'clarify', error: '请先确认这是面向 ESP32 的事件更正请求' }
  }
  const conversation = await turn.authorizedConversation()
  if (conversation === undefined) {
    return { ok: false, status: 'denied', error: '当前设备未获准更正该群的事件，请在授权飞书群中操作' }
  }
  const transcript = normalize(turn.transcript)
  const query = normalize(input.query)
  if (!transcript.includes(query)) return { ok: false, status: 'clarify', error: '请确认用户原话中的事件名称' }
  const candidates = events.list().filter(event => event.source?.chatId === conversation
    && event.status === 'active' && normalize(event.title).includes(query))
  const [event] = candidates
  if (event?.source === undefined || candidates.length !== 1) {
    return { ok: false, status: 'clarify', error: '请确认具体哪一件事，可以提供完整事件名称' }
  }
  const eventView = { id: event.id, title: event.title, time: event.time, revision: event.revision }
  if (turn.mode === 'status') {
    return input.date === undefined
      ? { ok: true, event: eventView }
      : { ok: false, status: 'clarify', error: '当前是在查询结果，请先报告保存的时间' }
  }
  const date = input.date
  if (event.time === undefined || date === undefined || !transcript.includes(normalize(date.quote))) {
    return { ok: false, status: 'clarify', error: '请确认新的日期和原事件时间' }
  }
  const timeZone = event.timeDetails?.timeZone ?? context.timeZone ?? DEFAULT_TIME_ZONE
  const origin = { kind: 'observation' as const, id: turn.observationId }
  const clock = Temporal.Instant.from(event.time).toZonedDateTimeISO(timeZone).toPlainTime().toString()
  const relativeDays = { 今天: 0, 明天: 1, 后天: 2 } as const
  let intent: TimeIntent
  if ('days' in date) {
    if (relativeDays[date.quote] !== date.days) return { ok: false, status: 'clarify', error: '日期与原话不一致' }
    intent = { kind: 'source_calendar', days: date.days, localTime: clock, timeZone, origin }
  } else {
    const [year, month, day] = date.date.split('-')
    const labels = [date.date, `${year}年${Number(month)}月${Number(day)}日`]
    if (!labels.some(label => normalize(date.quote) === normalize(label))) {
      return { ok: false, status: 'clarify', error: '请确认包含年份的新日期' }
    }
    intent = { kind: 'calendar', date: date.date, localTime: clock, timeZone, origin }
  }
  try {
    const next = resolveTime(intent, context)
    if (next.at === event.time) return { ok: true, event: eventView, changed: false }
    const oldDate = localDate(event.time, timeZone)
    const newDate = localDate(next.at, timeZone)
    const title = oldDate === undefined || newDate === undefined ? event.title : event.title.replaceAll(oldDate, newDate)
    const updated = apply({
      event: { eventKey: event.eventKey, title, source: event.source, timeIntent: intent },
      serviceUpdate: 'reschedule',
      services: [],
    })
    return { ok: true, changed: true, event: { id: updated.event.id, title: updated.event.title,
      time: updated.event.time, revision: updated.event.revision } }
  } catch {
    return { ok: false, status: 'failed', error: '改期未完成，请先确认原事件和新日期' }
  }
}
