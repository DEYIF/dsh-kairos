import { randomUUID } from 'node:crypto'

/**
 * One model-readable observation derived from a camera frame or a short audio clip.
 *
 * The binary evidence stays in data/observations or data/voice. This record is deliberately text-only so it can live in
 * state.json, be retrieved by the Router, and be referenced by facts without copying media into every prompt.
 */
export type ObservationModality = 'image' | 'audio'

export interface Observation {
  id: string
  modality: ObservationModality
  capturedAt: string
  createdAt: string
  device: string
  trigger?: string
  summary: string
  transcript?: string
  tags?: string[]
  confidence?: number
  model?: string
  artifactPath: string
  artifactBytes: number
  contentType: string
}

export interface ObservationInput {
  modality: ObservationModality
  capturedAt?: string
  device?: string
  trigger?: string
  summary: string
  transcript?: string
  tags?: string[]
  confidence?: number
  model?: string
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

/** Structured observations are evidence for Router-written memory, not memory themselves. */
export class ObservationStore {
  constructor(private readonly state: StateLike) {}

  private key(id: string): string { return `${PREFIX}${id}` }

  get(id: string): Observation | undefined { return this.state.get<Observation>(this.key(id)) }

  list(limit = 20): Observation[] {
    return this.state.keys(PREFIX)
      .map(key => this.state.get<Observation>(key))
      .filter((observation): observation is Observation => observation !== undefined)
      .sort((a, b) => b.capturedAt.localeCompare(a.capturedAt) || b.id.localeCompare(a.id))
      .slice(0, Math.max(1, limit))
  }

  recent(limit = 5): Observation[] { return this.list(limit) }

  record(input: ObservationInput, now = new Date()): Observation {
    if (input.artifactPath.trim().length === 0) throw new Error('artifactPath is required')
    if (input.artifactBytes < 0 || !Number.isFinite(input.artifactBytes)) throw new Error('artifactBytes must be non-negative')
    if (input.summary.trim().length === 0) throw new Error('summary is required')
    const capturedAtDate = input.capturedAt === undefined ? now : new Date(input.capturedAt)
    if (Number.isNaN(capturedAtDate.getTime())) throw new Error('capturedAt must be an ISO-8601 time')
    const capturedAt = capturedAtDate.toISOString()
    const observation: Observation = {
      id: randomUUID(),
      modality: input.modality,
      capturedAt,
      createdAt: now.toISOString(),
      device: clean(input.device ?? 'kairos-szpi', 80),
      ...(input.trigger === undefined ? {} : { trigger: clean(input.trigger, 300) }),
      summary: clean(input.summary, MAX_SUMMARY),
      ...(input.transcript === undefined ? {} : { transcript: clean(input.transcript, MAX_TRANSCRIPT) }),
      ...(input.tags === undefined ? {} : { tags: input.tags.map(tag => clean(tag, 80)).filter(Boolean).slice(0, 12) }),
      ...(finiteConfidence(input.confidence) === undefined ? {} : { confidence: finiteConfidence(input.confidence) }),
      ...(input.model === undefined ? {} : { model: clean(input.model, 160) }),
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
    `- id=${observation.id} modality=${observation.modality} capturedAt=${observation.capturedAt} device=${observation.device}`,
    `  summary: ${observation.summary}`,
  ]
  if (observation.transcript !== undefined) parts.push(`  transcript: ${observation.transcript}`)
  if (observation.tags !== undefined && observation.tags.length > 0) parts.push(`  tags: ${observation.tags.join('、')}`)
  if (observation.confidence !== undefined) parts.push(`  confidence: ${observation.confidence.toFixed(2)}`)
  parts.push(`  artifact: ${observation.artifactPath} (${observation.artifactBytes} bytes, ${observation.contentType})`)
  return parts.join('\n')
}
