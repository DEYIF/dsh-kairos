import type { KeyValueState } from './data.ts'
import type { Observation, ObservationStore } from './observations.ts'
import { absoluteTime, DEFAULT_TIME_ZONE, type TimeOrigin } from './time.ts'
const messagePrefix = 'kairos-inbox:source-time:'

export function sourceTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try { return absoluteTime(value) } catch { return undefined }
}

export function observationSourceTime(observation: Observation | undefined): string | undefined {
  return observation?.captureTimeKnown ? sourceTimestamp(observation.capturedAt) : undefined
}

export function rememberMessageSourceTime(state: Pick<KeyValueState, 'get' | 'set'>, id: string, at?: string): string | undefined {
  const key = `${messagePrefix}${id}`
  const previous = state.get<string | null>(key)
  if (previous !== undefined) return previous ?? undefined
  const capturedAt = sourceTimestamp(at)
  state.set(key, capturedAt ?? null)
  return capturedAt
}

export function findSourceTime(state: Pick<KeyValueState, 'get'>, observations: Pick<ObservationStore, 'get'> | undefined, origin: TimeOrigin): string | undefined {
  return origin.kind === 'observation'
    ? observationSourceTime(observations?.get(origin.id))
    : sourceTimestamp(state.get(`${messagePrefix}${origin.id}`))
}

export function sourceTimeInstruction(timeZone = DEFAULT_TIME_ZONE): string {
  return [
    `排程上下文 userTimeZone=${JSON.stringify(timeZone)}（IANA 用户时区）。事件用 timeIntent，服务用 dueIntent。`,
    '“5 分钟后”填 kind=after_source、minutes=5 和该条 origin 的 {kind,id}。“明天 09:00”填 kind=source_calendar、days=1、localTime="09:00" 和该条 origin 的 {kind,id}。',
    '服务需在事件前执行时，dueIntent 填 kind=before_event 和 minutes。忙碌起止也可用 after_source 或 source_calendar。',
    'capturedAt 为 null 时，有赖于来源时刻的排程需要先确认。转写、排队和处理时刻不能代替原始时间。',
  ].join('\n')
}
