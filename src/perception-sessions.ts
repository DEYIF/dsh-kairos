import type { ObservationFrame } from './observations.ts'
import type { Esp32SenseStatus } from './esp32-kind.ts'

export type PerceptionStatus = Esp32SenseStatus
export type PerceptionTrigger = 'user' | 'router' | 'schedule'

export interface PerceptionAudio {
  path: string
  bytes: number
  durationMs: number
  sampleRate: number
}

/**
 * One bounded sensing window: five camera frames and one short audio clip.
 * Raw media lives under data/observations/<id>; this record is the text-only index.
 */
export interface PerceptionSession {
  id: string
  trigger: PerceptionTrigger
  startedAt: string
  endedAt: string
  device: string
  status: PerceptionStatus
  frames: ObservationFrame[]
  audio?: PerceptionAudio
  observationIds: string[]
  error?: string
}

export interface PerceptionSessionInput {
  id: string
  trigger: PerceptionTrigger
  startedAt: string
  endedAt: string
  device?: string
  status: PerceptionStatus
  frames?: ObservationFrame[]
  audio?: PerceptionAudio
  observationIds?: string[]
  error?: string
}

interface StateLike {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V | undefined): void
  keys(prefix: string): string[]
}

const PREFIX = 'kairos-memory:perception-session:'

function iso(value: string, field: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error(`${field} must be an ISO-8601 time`)
  return date.toISOString()
}

function cleanFrames(frames: ObservationFrame[] | undefined): ObservationFrame[] {
  return (frames ?? [])
    .filter(frame => typeof frame.path === 'string' && frame.path.trim().length > 0)
    .slice(0, 8)
    .map(frame => ({
      path: frame.path,
      bytes: Math.max(0, Math.round(frame.bytes)),
      contentType: frame.contentType || 'image/jpeg',
      ...(frame.capturedAt === undefined ? {} : { capturedAt: frame.capturedAt }),
      ...(frame.likelyBlank === undefined ? {} : { likelyBlank: frame.likelyBlank }),
    }))
}

export class PerceptionSessionStore {
  constructor(private readonly state: StateLike) {}

  private key(id: string): string { return `${PREFIX}${id}` }

  get(id: string): PerceptionSession | undefined { return this.state.get<PerceptionSession>(this.key(id)) }

  list(limit = 20): PerceptionSession[] {
    return this.state.keys(PREFIX)
      .map(key => this.state.get<PerceptionSession>(key))
      .filter((session): session is PerceptionSession => session !== undefined)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))
      .slice(0, Math.max(1, limit))
  }

  record(input: PerceptionSessionInput): PerceptionSession {
    const id = input.id.trim()
    if (id === '') throw new Error('session id is required')
    const session: PerceptionSession = {
      id,
      trigger: input.trigger,
      startedAt: iso(input.startedAt, 'startedAt'),
      endedAt: iso(input.endedAt, 'endedAt'),
      device: (input.device ?? 'kairos-szpi').slice(0, 80),
      status: input.status,
      frames: cleanFrames(input.frames),
      ...(input.audio === undefined ? {} : { audio: input.audio }),
      observationIds: [...new Set(input.observationIds ?? [])].slice(0, 8),
      ...(input.error === undefined ? {} : { error: input.error.slice(0, 1000) }),
    }
    this.state.set(this.key(id), session)
    return session
  }
}

export function renderPerceptionSession(session: PerceptionSession): string {
  const parts = [
    `- session=${session.id} trigger=${session.trigger} status=${session.status} startedAt=${session.startedAt} frames=${session.frames.length}`,
  ]
  if (session.audio !== undefined) parts.push(`  audio: ${session.audio.path} (${session.audio.durationMs} ms)`)
  if (session.observationIds.length > 0) parts.push(`  observations: ${session.observationIds.join(', ')}`)
  if (session.error !== undefined) parts.push(`  error: ${session.error}`)
  return parts.join('\n')
}
