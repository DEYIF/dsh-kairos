import { randomUUID } from 'node:crypto'

export type SourceModality = 'feishu' | 'voice' | 'vision' | 'audio_cue'
export type PlaybookSlot = 'gate' | 'agenda' | 'arbitration' | 'action'

export interface SourceUpsertInput {
  sourceId: string
  revision: string
  modality: SourceModality
  conversationId?: string
  actor?: string
  occurredAt: string
  receivedAt?: string
  text: string
  metadata?: Record<string, unknown>
}

export interface SourceUpsertResult {
  ok: boolean
  sourceId: string
  revision: string
  cached: boolean
  hotCount: number
  indexVersion: number
}

export interface SourceRevokeResult {
  ok: boolean
  sourceId: string
  tombstoned: boolean
  indexVersion: number
}

export interface TargetRef {
  serviceId: string
  revision: number
  run: number
}

export interface PendingNeed {
  sourceId: string
  sourceAt: string
  sourceRevision?: string
  visualWatch: string
  missing: string
  expiresAt: string
}

export interface ObserveInput {
  observationId: string
  deviceId?: string
  directed?: boolean
  replyTo?: string
  modality: SourceModality
  occurredAt: string
  actor?: string
  conversationId?: string
  text: string
  visualSummary?: string
  visualSamples?: Array<{ serviceId: string; value: 'yes' | 'no' | 'unknown'; reason: string; frameValues?: Array<'yes' | 'no' | 'unknown'> }>
  frameTimes?: string[]
  frameSummaries?: string[]
  sceneChanged?: boolean
  sourceRevision?: string
  audioCue?: string
  recentContext?: readonly string[]
  activeSessionHint?: string
}

export interface RetrievedEvidence {
  sourceId: string
  score: number
  occurredAt?: string
  actor?: string
  modality?: string
  text: string
  kind?: string
}

export interface ObserveCandidate {
  intent: string
  summary: string
  urgency: 'low' | 'medium' | 'high'
  suggestedAction: 'notify' | 'prepare_material' | 'clarify'
  evidenceIds: string[]
  rationale: string
}

export interface ObserveResult {
  traceId: string
  decision: 'SILENT' | 'CANDIDATE'
  memoryIndexVersion: number
  playbookVersion: number
  retrievedEvidence: RetrievedEvidence[]
  candidate?: ObserveCandidate
  gateReason?: string
}

export interface PlaybookRule {
  id: string
  slot: PlaybookSlot
  scope: string
  kind: 'tactical' | 'strategic'
  text: string
  source: 'explicit_feedback' | 'implicit_reflection'
  confidence: number
  helpfulCount: number
  harmfulCount: number
  status: 'active' | 'superseded' | 'rolled_back'
  createdAt: string
  updatedAt: string
}

export interface PlaybookSnapshot {
  version: number
  parentVersion: number | null
  triggerType: string
  changeSummary: string
  createdAt: string
  rules: PlaybookRule[]
  rendered: {
    gate: string
    agenda: string
    arbitration: string
    action: string
    router: string
  }
}

export interface FeedbackInput {
  feedbackId: string
  actor: string
  text: string
  linkedTraceId?: string
  modality?: SourceModality
  occurredAt: string
}

export interface FeedbackResult {
  ok: boolean
  duplicate?: boolean
  playbookVersion: number
  changedSlots: PlaybookSlot[]
  diffSummary: string
  rendered: PlaybookSnapshot['rendered']
}

export interface TraceDecisionInput {
  outcome: 'queued' | 'silenced' | 'deferred' | 'notified' | 'worker_dispatched'
  requestId?: string
  actor?: string
  serviceId?: string
  action?: string
  actionId?: string
  runId?: string
  channels?: string[]
  sessionId?: string
  playbookVersionAtRouter?: number
  outboxIds?: string[]
  ticketId?: string
  rationale?: string
}

export interface TraceReactionInput {
  eventId?: string
  actor?: string
  serviceId?: string
  action?: string
  actionId?: string
  playbackId?: string
  messageId?: string
  kind: 'explicit_feedback' | 'barge_in' | 'ignored' | 'acknowledged' | 'material_used' | 'post_intervention_observation'
  polarity: 'positive' | 'negative' | 'neutral'
  text?: string
  at?: string
  outboxId?: string
  ticketId?: string
}

export interface ReflectionReport {
  promoted: boolean
  fromVersion: number
  toVersion: number
  diagnosedPatterns: string[]
  candidateScores: Array<{
    summary: string
    regressions: number
    targetImprovement: number
    accepted: boolean
    reason: string
  }>
  reason: string
}

export interface ActiveMemoryItem {
  sourceId: string
  modality: string
  actor?: string
  occurredAt: string
  text: string
  rewrite: string
  entities: string[]
  indexed: boolean
}

export interface MemoRsiOverview {
  healthy: boolean
  memoryIndexVersion: number
  activeSourceCount: number
  revokedCount: number
  activeEntities?: string[]
  activeMemories?: ActiveMemoryItem[]
  playbook: PlaybookSnapshot
  recentTraces: Array<{
    traceId: string
    modality: string
    occurredAt: string
    decision: string
    routerOutcome?: string
    reactions: Array<{ kind: string; polarity: string; text?: string; at: string }>
  }>
}

/**
 * Typed HTTP client for the MemoProAgent + RSI Python sidecar.
 * All calls degrade gracefully when the sidecar is unavailable unless explicitly required by a user tool call.
 */
export class MemoRsiClient {
  private readonly baseUrl: string

  constructor(baseUrl: string, private readonly fetchImpl: typeof fetch = fetch) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, '')
  }

  get enabled(): boolean {
    return this.baseUrl.length > 0
  }

  private async request<T>(path: string, init?: RequestInit, timeoutMs = 20_000, signal?: AbortSignal): Promise<T> {
    if (!this.enabled) throw new Error('Memo-RSI sidecar URL is not configured')
    const timeout = AbortSignal.timeout(timeoutMs)
    const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(init?.headers ?? {}),
      },
      signal: requestSignal,
    })
    const text = await response.text()
    let body: unknown
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      body = { error: text }
    }
    if (!response.ok) {
      const detail = typeof (body as { detail?: unknown })?.detail === 'string'
        ? (body as { detail: string }).detail
        : text || `HTTP ${response.status}`
      throw new Error(`Memo-RSI ${path} failed (${response.status}): ${detail}`)
    }
    return body as T
  }

  health(signal?: AbortSignal): Promise<{ ok: boolean; backend: string; indexVersion: number; playbookVersion: number }> {
    return this.request('/health', { method: 'GET' }, 3_000, signal)
  }

  upsertSource(input: SourceUpsertInput, signal?: AbortSignal): Promise<SourceUpsertResult> {
    return this.request('/sources/upsert', { method: 'POST', body: JSON.stringify(input) }, 30_000, signal)
  }

  revokeSource(sourceId: string, reason: string, signal?: AbortSignal): Promise<SourceRevokeResult> {
    return this.request('/sources/revoke', { method: 'POST', body: JSON.stringify({ sourceId, reason }) }, 15_000, signal)
  }

  observe(input: ObserveInput, signal?: AbortSignal): Promise<ObserveResult> {
    return this.request('/observe', { method: 'POST', body: JSON.stringify(input) }, 30_000, signal)
  }

  async recordAgentDecision(input: { observation: ObserveInput; owner: string; due?: TargetRef[]; pending?: PendingNeed[]
    history?: ObserveInput[]; decision: unknown }, signal?: AbortSignal): Promise<unknown> {
    const { observationId, modality, occurredAt, text } = input.observation
    const entry = await this.request<{ traceId: string; deliveryPolicy?: unknown }>('/traces/agent',
      { method: 'POST', body: JSON.stringify({ observationId, modality, occurredAt, text, owner: input.owner }) },
      1200, signal).catch(() => undefined)
    // Tracing cannot block a verified sample or create a new action.
    return { ...input.decision as object, traceId: entry?.traceId || 'local-' + randomUUID(), deliveryPolicy: entry?.deliveryPolicy }
  }

  delivery(input: Omit<TraceReactionInput, 'kind' | 'polarity'> & { traceId?: string; outboxId: string; status: string; messageIds?: string[]; runId?: string }) {
    return this.request('/traces/delivery', { method: 'POST', body: JSON.stringify(input) }, 5_000)
  }

  activePlaybook(signal?: AbortSignal): Promise<PlaybookSnapshot> {
    return this.request('/playbook/active', { method: 'GET' }, 5_000, signal)
  }

  rollbackPlaybook(targetVersion: number, reason: string, signal?: AbortSignal): Promise<PlaybookSnapshot> {
    return this.request('/playbook/rollback', { method: 'POST', body: JSON.stringify({ targetVersion, reason }) }, 10_000, signal)
  }

  recordFeedback(input: FeedbackInput, signal?: AbortSignal): Promise<FeedbackResult> {
    return this.request('/rsi/feedback', { method: 'POST', body: JSON.stringify(input) }, 30_000, signal)
  }

  reflect(signal?: AbortSignal): Promise<ReflectionReport> {
    return this.request('/rsi/reflect', { method: 'POST', body: '{}' }, 45_000, signal)
  }

  recordTraceDecision(traceId: string, input: TraceDecisionInput, signal?: AbortSignal): Promise<{ ok: boolean }> {
    return this.request(`/traces/${encodeURIComponent(traceId)}/decision`, { method: 'POST', body: JSON.stringify(input) }, 5_000, signal)
  }

  recordTraceReaction(traceId: string, input: TraceReactionInput, signal?: AbortSignal): Promise<{ ok: boolean }> {
    return this.request(`/traces/${encodeURIComponent(traceId)}/reaction`, { method: 'POST', body: JSON.stringify(input) }, 5_000, signal)
  }

  recordReactionByDelivery(input: TraceReactionInput, signal?: AbortSignal): Promise<{ ok: boolean; matchedTraceId?: string }> {
    return this.request('/traces/reaction-by-delivery', { method: 'POST', body: JSON.stringify(input) }, 5_000, signal)
  }

  overview(signal?: AbortSignal): Promise<MemoRsiOverview> {
    return this.request('/overview', { method: 'GET' }, 5_000, signal)
  }
}
