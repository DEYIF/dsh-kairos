import { randomUUID } from 'node:crypto'
import { sourceTimestamp } from './source-time.ts'

/**
 * One model-readable observation derived from a camera frame or a short audio clip.
 *
 * The binary evidence stays in data/observations or data/voice. This record is deliberately text-only so it can live in
 * state.json, be retrieved by the Router, and be referenced by facts without copying media into every prompt.
 */
export type ObservationModality = 'image' | 'audio'

export interface ObservationFrame {
  path: string
  bytes: number
  contentType: string
  capturedAt?: string
  likelyBlank?: boolean
}

export interface Observation {
  id: string
  modality: ObservationModality
  capturedAt?: string
  /** The caller supplied an explicit capture time rather than a storage time. */
  captureTimeKnown?: true
  createdAt: string
  device: string
  trigger?: string
  sessionId?: string
  summary: string
  transcript?: string
  tags?: string[]
  confidence?: number
  model?: string
  changes?: string[]
  entities?: string[]
  uncertain?: string[]
  frames?: ObservationFrame[]
  audioPath?: string
  audioBytes?: number
  durationMs?: number
  artifactPath: string
  artifactBytes: number
  contentType: string
}

export interface ObservationInput {
  modality: ObservationModality
  capturedAt?: string
  device?: string
  trigger?: string
  sessionId?: string
  summary: string
  transcript?: string
  tags?: string[]
  confidence?: number
  model?: string
  changes?: string[]
  entities?: string[]
  uncertain?: string[]
  frames?: ObservationFrame[]
  audioPath?: string
  audioBytes?: number
  durationMs?: number
  artifactPath: string
  artifactBytes: number
  contentType: string
}

interface StateLike {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V | undefined): void
  keys(prefix: string): string[]
}

const PREFIX = 'kairos-memory:observation:'
const MAX_SUMMARY = 2_000
const MAX_TRANSCRIPT = 12_000

function clean(text: string, limit: number): string {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`
}

function finiteConfidence(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(1, value))
}

function cleanList(values: string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined
  const result = values.map(value => clean(value, 200)).filter(Boolean).slice(0, 20)
  return result.length === 0 ? undefined : result
}

function cleanFrames(frames: ObservationFrame[] | undefined): ObservationFrame[] | undefined {
  if (frames === undefined) return undefined
  const result = frames
    .filter(frame => typeof frame.path === 'string' && frame.path.trim().length > 0)
    .slice(0, 8)
    .map(frame => ({
      path: frame.path,
      bytes: Math.max(0, Math.round(frame.bytes)),
      contentType: clean(frame.contentType || 'image/jpeg', 80),
      ...(frame.capturedAt === undefined ? {} : { capturedAt: frame.capturedAt }),
      ...(frame.likelyBlank === undefined ? {} : { likelyBlank: frame.likelyBlank }),
    }))
  return result.length === 0 ? undefined : result
}

/** Structured observations are evidence for Router-written memory, not memory themselves. */
export class ObservationStore {
  constructor(private readonly state: StateLike) {}

  private key(id: string): string { return `${PREFIX}${id}` }

  get(id: string): Observation | undefined { return this.state.get<Observation>(this.key(id)) }

  list(limit = 20): Observation[] {
    return this.state.keys(PREFIX)
      .map(key => this.state.get<Observation>(key))
      .filter((observation): observation is Observation => observation !== undefined)
      .sort((a, b) => (b.capturedAt ?? b.createdAt).localeCompare(a.capturedAt ?? a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, Math.max(1, limit))
  }

  recent(limit = 5): Observation[] { return this.list(limit) }

  bySession(sessionId: string): Observation[] {
    return this.state.keys(PREFIX)
      .map(key => this.state.get<Observation>(key))
      .filter((observation): observation is Observation => observation !== undefined && observation.sessionId === sessionId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  record(input: ObservationInput, now = new Date()): Observation {
    if (input.artifactPath.trim().length === 0) throw new Error('artifactPath is required')
    if (input.artifactBytes < 0 || !Number.isFinite(input.artifactBytes)) throw new Error('artifactBytes must be non-negative')
    if (input.summary.trim().length === 0) throw new Error('summary is required')
    const capturedAt = sourceTimestamp(input.capturedAt)
    if (input.capturedAt !== undefined && capturedAt === undefined) throw new Error('capturedAt must be an ISO-8601 time with an explicit offset')
    const observation: Observation = {
      id: randomUUID(),
      modality: input.modality,
      ...(capturedAt === undefined ? {} : { capturedAt, captureTimeKnown: true }),
      createdAt: now.toISOString(),
      device: clean(input.device ?? 'kairos-szpi', 80),
      ...(input.trigger === undefined ? {} : { trigger: clean(input.trigger, 300) }),
      ...(input.sessionId === undefined ? {} : { sessionId: clean(input.sessionId, 160) }),
      summary: clean(input.summary, MAX_SUMMARY),
      ...(input.transcript === undefined ? {} : { transcript: clean(input.transcript, MAX_TRANSCRIPT) }),
      ...(input.tags === undefined ? {} : { tags: input.tags.map(tag => clean(tag, 80)).filter(Boolean).slice(0, 12) }),
      ...(finiteConfidence(input.confidence) === undefined ? {} : { confidence: finiteConfidence(input.confidence) }),
      ...(input.model === undefined ? {} : { model: clean(input.model, 160) }),
      ...(cleanList(input.changes) === undefined ? {} : { changes: cleanList(input.changes) }),
      ...(cleanList(input.entities) === undefined ? {} : { entities: cleanList(input.entities) }),
      ...(cleanList(input.uncertain) === undefined ? {} : { uncertain: cleanList(input.uncertain) }),
      ...(cleanFrames(input.frames) === undefined ? {} : { frames: cleanFrames(input.frames) }),
      ...(input.audioPath === undefined ? {} : { audioPath: input.audioPath }),
      ...(input.audioBytes === undefined ? {} : { audioBytes: Math.max(0, Math.round(input.audioBytes)) }),
      ...(input.durationMs === undefined ? {} : { durationMs: Math.max(0, Math.round(input.durationMs)) }),
      artifactPath: input.artifactPath,
      artifactBytes: input.artifactBytes,
      contentType: input.contentType,
    }
    this.state.set(this.key(observation.id), observation)
    return observation
  }

  remove(id: string): boolean {
    if (this.get(id) === undefined) return false
    this.state.set(this.key(id), undefined)
    return true
  }
}

/** Compact representation used in inbox context. Never include base64 or raw media bytes. */
export function renderObservation(observation: Observation): string {
  const parts = [
    `- id=${observation.id} modality=${observation.modality} capturedAt=${observation.captureTimeKnown ? observation.capturedAt : 'unknown'} device=${observation.device}`,
    `  summary: ${observation.summary}`,
  ]
  if (observation.sessionId !== undefined) parts.push(`  session: ${observation.sessionId}`)
  if (observation.transcript !== undefined) parts.push(`  transcript: ${observation.transcript}`)
  if (observation.tags !== undefined && observation.tags.length > 0) parts.push(`  tags: ${observation.tags.join('、')}`)
  if (observation.changes !== undefined && observation.changes.length > 0) parts.push(`  changes: ${observation.changes.join('；')}`)
  if (observation.entities !== undefined && observation.entities.length > 0) parts.push(`  entities: ${observation.entities.join('、')}`)
  if (observation.uncertain !== undefined && observation.uncertain.length > 0) parts.push(`  uncertain: ${observation.uncertain.join('；')}`)
  if (observation.confidence !== undefined) parts.push(`  confidence: ${observation.confidence.toFixed(2)}`)
  if (observation.frames !== undefined && observation.frames.length > 0) {
    parts.push(`  frames: ${observation.frames.map(frame => `${frame.path} (${frame.bytes} bytes)`).join(', ')}`)
  }
  if (observation.audioPath !== undefined) {
    parts.push(`  audio: ${observation.audioPath} (${observation.audioBytes ?? 0} bytes, ${observation.durationMs ?? 0} ms)`)
  } else {
    parts.push(`  artifact: ${observation.artifactPath} (${observation.artifactBytes} bytes, ${observation.contentType})`)
  }
  return parts.join('\n')
}
