import { promptText } from './prompt-text.ts'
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
  return promptText('classic-voice#source-time', { timeZone: JSON.stringify(timeZone) })
}
