import { createHash } from 'node:crypto'
import type { Principal } from './audience.ts'
import type { AvailabilityStore } from './availability.ts'
import type { HarnessTelemetryEvent, RuntimeLike } from './contracts.ts'
import type { KeyValueState } from './data.ts'
import type { EventStore } from './events.ts'
import type { FactStore } from './facts.ts'
import type { InboxMessage } from './inbox.ts'
import type { MemoRsiClient, ObserveInput, ObserveResult, PlaybookSnapshot, SourceModality } from './memo-rsi-client.ts'
import type { Observation } from './observations.ts'
import { fillPrompt, readPrompt } from './prompts.ts'

const SOURCE_LEDGER_PREFIX = 'kairos-memo:source:'
const DEFAULT_COALESCE_WINDOW_MS = 20_000

export interface SourceLedgerEntry {
  sourceId: string
  revision: string
  modality: SourceModality
  occurredAt: string
  actor?: string
  conversationId?: string
  text: string
  revoked?: boolean
  revokedAt?: string
  syncedToSidecar?: boolean
}

export interface ProactiveBridgeDeps {
  host: RuntimeLike
  client: MemoRsiClient
  state: KeyValueState
  events: EventStore
  facts: FactStore
  availability?: AvailabilityStore
  principal?: Principal
  timeZone?: string
  configDir?: string
  coalesceWindowMs?: number
}

function summarizeActiveCommitments(events: EventStore, facts: FactStore): string {
  const activeFacts = facts.list()
    .filter(f => f.status === 'waiting' || f.status === 'due')
    .slice(-10)
  const activeEvents = events.list()
    .filter(e => e.status === 'active')
    .slice(-8)
  if (activeEvents.length === 0 && activeFacts.length === 0) return '当前无待办事件或已排程提醒。'
  const lines: string[] = []
  for (const e of activeEvents) {
    lines.push(`- Event[${e.id}] (${e.eventKey}): ${e.title}${e.time ? ` @ ${e.time}` : ''}`)
  }
  for (const f of activeFacts) {
    lines.push(`- Fact[${f.id}] (${f.delivery ?? 'notify'}/${f.status}): ${f.subject}${f.dueAt ? ` due=${f.dueAt}` : ''}`)
  }
  return lines.join('\n')
}

function formatLocalTime(iso: string, timeZone = 'Asia/Hong_Kong'): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date) + ` (${timeZone})`
  } catch {
    return iso
  }
}

export const DEFAULT_PROACTIVE_ROUTER_TEMPLATE = [
  '【Kairos × MemoProAgent 主动服务候选（由常驻感知与记忆门控提出，需 Router 最终仲裁）】',
  'traceId={{traceId}} | playbookVersion=v{{playbookVersion}} | memoryIndexVersion={{memoryIndexVersion}}',
  '当前观察: modality={{modality}} | localTime={{localTime}} | id={{observationId}}',
  '{{observationText}}',
  '',
  '## Gate 提出的介入建议',
  '- 意图: {{intent}}',
  '- 建议动作: {{suggestedAction}} | 紧急度: {{urgency}}',
  '- 摘要: {{summary}}',
  '- 依据: {{rationale}}',
  '- 引用证据:',
  '{{evidenceText}}',
  '',
  '## 已有显式承诺与日程（避免重复建单）',
  '{{commitments}}',
  '',
  '## 用户可用性',
  '{{availability}}',
  '',
  '## 仲裁与执行指引（请严格遵循系统提示中的 Personal Calibration Playbook）',
  '1. 先对照【Personal Calibration】中的 agenda / arbitration / action 规则。若规则要求保持静默或等待条件未满足，直接静默结束。',
  '2. 不要为同一件事重复创建重复的 Event/Fact；但如果已有 Fact 处于 stored（未定具体日期）或尚未到达定时、而本次现场观察恰好命中了需要提醒的情境窗口，应立即主动提醒一次！',
  '3. 若决定现在提醒且建议为 notify：除非 Playbook【action】规则明确禁止音箱播报，否则直接调用 kairos_device_say（不填 replyTo）用 1~2 句简短中文口语播报提醒；若【action】规则限定只发飞书私聊（owner_private），则不要调用 kairos_device_say，改为只发飞书私聊（{{ownerHint}}）。',
  '4. 若需要准备材料/报告（suggestedAction=prepare_material），调用 kairos_memory_apply 或 kairos_work_request (delivery="ticket", audience="owner_private") 派 Worker 处理。{{ownerHint}}。',
  '5. 如果发现用户刚才的表述其实是在抱怨或纠正主动服务的时机/渠道偏好，请调用 kairos_feedback_record 记录反馈并更新 Playbook。',
].join('\n')

export function buildCandidateRouterPrompt(
  obs: ObserveInput,
  res: ObserveResult,
  events: EventStore,
  facts: FactStore,
  availability?: AvailabilityStore,
  principal?: Principal,
  playbookVersion?: number,
  timeZone?: string,
  template?: string,
): string {
  const candidate = res.candidate!
  const now = new Date()
  const ownerHint = principal?.feishuUserId
    ? `owner_feishu_user_id=${principal.feishuUserId}${principal.feishuChatId ? ` (private_chat=${principal.feishuChatId})` : ''}`
    : 'owner 私聊优先使用已配置飞书账号'
  const evidenceText = res.retrievedEvidence
    .filter(e => candidate.evidenceIds.includes(e.sourceId))
    .map(e => `- [${e.sourceId}] (${e.occurredAt ? formatLocalTime(e.occurredAt, timeZone) : '未知时间'}, ${e.actor ?? '未知'}): ${e.text}`)
    .join('\n')

  return fillPrompt(template?.trim() || DEFAULT_PROACTIVE_ROUTER_TEMPLATE, {
    traceId: res.traceId,
    playbookVersion: String(playbookVersion ?? res.playbookVersion),
    memoryIndexVersion: String(res.memoryIndexVersion),
    modality: obs.modality,
    localTime: formatLocalTime(obs.occurredAt, timeZone),
    observationId: obs.observationId,
    observationText: obs.text,
    intent: candidate.intent,
    suggestedAction: candidate.suggestedAction,
    urgency: candidate.urgency,
    summary: candidate.summary,
    rationale: candidate.rationale,
    evidenceText: evidenceText || '(无)',
    commitments: summarizeActiveCommitments(events, facts),
    availability: availability?.render(now) || '当前空闲',
    ownerHint,
  })
}

export class ProactiveBridge {
  private activePlaybook: PlaybookSnapshot | undefined
  private activeEntities: string[] = []
  private entitiesFetchedAt = 0
  private entitiesDirty = true
  private readonly recentCoalesce = new Map<string, number>()
  private readonly recentProactiveTraces: Array<{ traceId: string; modality: string; at: number; outboxIds: string[] }> = []
  private readonly disposers: Array<() => void> = []

  constructor(private readonly deps: ProactiveBridgeDeps) {}

  install(): () => void {
    const { host } = this.deps
    if (host.calibration !== undefined) {
      const disposeCal = host.calibration.register(({ role }) => {
        if (role !== 'orchestrator' || this.activePlaybook === undefined) return undefined
        const routerText = this.activePlaybook.rendered.router.trim()
        if (!routerText) return undefined
        return {
          id: 'kairos-playbook',
          version: `v${this.activePlaybook.version}`,
          roles: ['orchestrator'],
          text: [
            routerText,
            '',
            '注：上述个人偏好仅校准系统主动发现（proactive）的时机、渠道与风格；用户明确委托的日程提醒（Event/Fact）始终按其明确约定执行。',
          ].join('\n'),
        }
      })
      this.disposers.push(disposeCal)
    }

    if (host.telemetry !== undefined) {
      const disposeTel = host.telemetry.subscribe(event => {
        void this.handleTelemetry(event)
      })
      this.disposers.push(disposeTel)
    }

    if (this.deps.client.enabled) {
      void this.syncPlaybook().catch(() => undefined)
      void this.syncPendingSources().catch(() => undefined)
      void this.refreshVisualFocus().catch(() => undefined)
    }

    return () => {
      for (const dispose of this.disposers.splice(0).reverse()) dispose()
    }
  }

  currentPlaybook(): PlaybookSnapshot | undefined {
    return this.activePlaybook
  }

  visualFocusHint(): string {
    const sections: string[] = []
    const gateRules = this.activePlaybook?.rendered.gate?.trim()
    if (gateRules) {
      sections.push(`个人感知与门控策略（RSI Playbook[gate]）：\n${gateRules}`)
    }
    if (this.activeEntities.length > 0) {
      sections.push(`近期活跃记忆实体（MemoProAgent）：${this.activeEntities.join('、')}`)
    }
    return sections.join('\n')
  }

  async refreshVisualFocus(signal?: AbortSignal): Promise<string> {
    if (this.deps.client.enabled && (this.entitiesDirty || Date.now() - this.entitiesFetchedAt > 30_000)) {
      try {
        const ov = await this.deps.client.overview(signal)
        if (Array.isArray(ov.activeEntities)) {
          this.activeEntities = ov.activeEntities.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
        }
        if (ov.playbook && (this.activePlaybook === undefined || ov.playbook.version !== this.activePlaybook.version)) {
          this.updatePlaybook(ov.playbook, false)
        }
        this.entitiesDirty = false
        this.entitiesFetchedAt = Date.now()
      } catch {
        // Ignore transient or minimal test mock failures when /overview is unavailable
      }
    }
    return this.visualFocusHint()
  }

  updatePlaybook(snapshot: PlaybookSnapshot, notify = true): void {
    const changed = this.activePlaybook?.version !== snapshot.version
    this.activePlaybook = snapshot
    if (changed && notify) {
      this.deps.host.calibration?.notifyChanged(`v${snapshot.version}`, snapshot.changeSummary)
    }
  }

  markSourceRevoked(sourceId: string): void {
    const key = `${SOURCE_LEDGER_PREFIX}${sourceId}`
    const existing = this.deps.state.get<SourceLedgerEntry>(key)
    if (existing !== undefined) {
      this.deps.state.set(key, { ...existing, revoked: true, revokedAt: new Date().toISOString() })
    }
    this.entitiesDirty = true
  }

  async syncPlaybook(signal?: AbortSignal): Promise<PlaybookSnapshot | undefined> {
    if (!this.deps.client.enabled) return undefined
    const snap = await this.deps.client.activePlaybook(signal)
    this.updatePlaybook(snap, false)
    return snap
  }

  async syncPendingSources(signal?: AbortSignal): Promise<void> {
    if (!this.deps.client.enabled) return
    const keys = this.deps.state.keys(SOURCE_LEDGER_PREFIX)
    for (const key of keys) {
      const entry = this.deps.state.get<SourceLedgerEntry>(key)
      if (!entry || entry.revoked || entry.syncedToSidecar === true) continue
      try {
        await this.deps.client.upsertSource({
          sourceId: entry.sourceId,
          revision: entry.revision,
          modality: entry.modality,
          ...(entry.conversationId === undefined ? {} : { conversationId: entry.conversationId }),
          ...(entry.actor === undefined ? {} : { actor: entry.actor }),
          occurredAt: entry.occurredAt,
          text: entry.text,
        }, signal)
        this.deps.state.set(key, { ...entry, syncedToSidecar: true })
        this.entitiesDirty = true
      } catch {
        // Sidecar still offline; retry on next trigger or startup.
      }
    }
  }

  async ingestInboxBatch(batch: readonly InboxMessage[], signal?: AbortSignal): Promise<ObserveResult[]> {
    if (!this.deps.client.enabled || batch.length === 0) return []
    const results: ObserveResult[] = []
    for (const msg of batch) {
      const sourceId = `${msg.source}:${msg.id}`
      const occurredAt = msg.capturedAt ?? msg.at ?? new Date().toISOString()
      const revision = createHash('sha1').update(`${msg.text}|${occurredAt}`).digest('hex').slice(0, 10)
      const ledgerKey = `${SOURCE_LEDGER_PREFIX}${sourceId}`
      const entry: SourceLedgerEntry = {
        sourceId,
        revision,
        modality: 'feishu',
        occurredAt,
        actor: msg.sender,
        conversationId: msg.conversation,
        text: msg.text,
        syncedToSidecar: false,
      }
      this.deps.state.set(ledgerKey, entry)
      try {
        await this.deps.client.upsertSource({
          sourceId,
          revision,
          modality: 'feishu',
          conversationId: msg.conversation,
          actor: msg.sender,
          occurredAt,
          receivedAt: new Date().toISOString(),
          text: msg.text,
        }, signal)
        this.deps.state.set(ledgerKey, { ...entry, syncedToSidecar: true })
        this.entitiesDirty = true
      } catch {
        // Graceful degradation when sidecar is offline
      }
    }
    const latest = batch.at(-1)!
    const res = await this.observeAndRoute({
      observationId: `obs_feishu_${latest.id}`,
      modality: 'feishu',
      occurredAt: latest.capturedAt ?? latest.at ?? new Date().toISOString(),
      actor: latest.sender,
      conversationId: latest.conversation,
      text: latest.text,
    }, signal)
    if (res !== undefined) results.push(res)
    return results
  }

  async ingestUtterance(obs: Observation, triggerObserve = false, signal?: AbortSignal): Promise<ObserveResult | undefined> {
    if (!this.deps.client.enabled) return undefined
    const text = (obs.transcript ?? obs.summary).trim()
    if (!text) return undefined
    const sourceId = `voice:${obs.id}`
    const occurredAt = obs.capturedAt ?? obs.createdAt
    const revision = '1'
    const ledgerKey = `${SOURCE_LEDGER_PREFIX}${sourceId}`
    const entry: SourceLedgerEntry = {
      sourceId,
      revision,
      modality: 'voice',
      occurredAt,
      actor: obs.device,
      text,
      syncedToSidecar: false,
    }
    this.deps.state.set(ledgerKey, entry)
    try {
      await this.deps.client.upsertSource({
        sourceId,
        revision,
        modality: 'voice',
        actor: obs.device,
        occurredAt,
        text,
      }, signal)
      this.deps.state.set(ledgerKey, { ...entry, syncedToSidecar: true })
      this.entitiesDirty = true
    } catch {
      return undefined
    }
    if (!triggerObserve) return undefined
    return this.observeAndRoute({
      observationId: obs.id,
      modality: 'voice',
      occurredAt,
      actor: obs.device,
      text,
    }, signal)
  }

  private shouldCoalesce(key: string, nowMs: number): boolean {
    const windowMs = this.deps.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS
    for (const [k, ts] of this.recentCoalesce) {
      if (nowMs - ts > windowMs) this.recentCoalesce.delete(k)
    }
    const prev = this.recentCoalesce.get(key)
    if (prev !== undefined && nowMs - prev < windowMs) return true
    this.recentCoalesce.set(key, nowMs)
    return false
  }

  async observeAndRoute(obs: ObserveInput, signal?: AbortSignal): Promise<ObserveResult | undefined> {
    if (!this.deps.client.enabled) return undefined
    await this.syncPendingSources(signal).catch(() => undefined)
    let result: ObserveResult
    try {
      result = await this.deps.client.observe(obs, signal)
    } catch {
      return undefined
    }
    if (result.decision !== 'CANDIDATE' || result.candidate === undefined) {
      return result
    }

    const coalesceKey = `${result.candidate.suggestedAction}:${result.candidate.evidenceIds.slice().sort().join(',')}`
    if (this.shouldCoalesce(coalesceKey, Date.now())) {
      await this.deps.client.recordTraceDecision(result.traceId, {
        outcome: 'silenced',
        playbookVersionAtRouter: this.activePlaybook?.version ?? result.playbookVersion,
        rationale: 'Cross-modal coalescing merged duplicate opportunity within window',
      }, signal).catch(() => undefined)
      return result
    }

    const routerTemplate = await readPrompt(this.deps.configDir, 'proactive-router')
    const prompt = buildCandidateRouterPrompt(
      obs,
      result,
      this.deps.events,
      this.deps.facts,
      this.deps.availability,
      this.deps.principal,
      this.activePlaybook?.version ?? result.playbookVersion,
      this.deps.timeZone,
      routerTemplate,
    )
    const requestId = `kairos-proactive:${result.traceId}`
    await this.deps.host.sessions.prompt(this.deps.host.masterId, requestId, prompt, 'queue')

    const outboxId = `kairos-proactive:${result.traceId}`
    this.recentProactiveTraces.push({
      traceId: result.traceId,
      modality: obs.modality,
      at: Date.now(),
      outboxIds: [outboxId],
    })
    if (this.recentProactiveTraces.length > 50) this.recentProactiveTraces.shift()

    await this.deps.client.recordTraceDecision(result.traceId, {
      outcome: result.candidate.suggestedAction === 'prepare_material' ? 'worker_dispatched' : 'notified',
      sessionId: this.deps.host.masterId,
      playbookVersionAtRouter: this.activePlaybook?.version ?? result.playbookVersion,
      outboxIds: [outboxId],
    }, signal).catch(() => undefined)

    return result
  }

  async recordBargeIn(input: { deviceId: string; playbackId?: string; reason?: string; at?: string }): Promise<void> {
    if (!this.deps.client.enabled) return
    const payload = {
      kind: 'barge_in' as const,
      polarity: 'negative' as const,
      ...(input.playbackId !== undefined ? { outboxId: input.playbackId } : {}),
      text: input.reason ?? `ESP32 barge-in on ${input.deviceId}`,
      at: input.at ?? new Date().toISOString(),
    }
    const latest = this.recentProactiveTraces.at(-1)
    if (input.playbackId === undefined && latest !== undefined) {
      await this.deps.client.recordTraceReaction(latest.traceId, payload).catch(() => undefined)
      return
    }
    await this.deps.client.recordReactionByDelivery(payload).catch(() => undefined)
  }

  private async handleTelemetry(event: HarnessTelemetryEvent): Promise<void> {
    if (!this.deps.client.enabled) return
    if (event.type === 'outbox.settled') {
      if (event.status === 'channelGone' || event.status === 'channelIgnored') {
        await this.deps.client.recordReactionByDelivery({
          kind: 'ignored',
          polarity: 'negative',
          outboxId: event.messageId,
          ...(event.ticketId === undefined ? {} : { ticketId: event.ticketId }),
          text: `Outbox settled as ${event.status}`,
          at: event.at,
        }).catch(() => undefined)
      }
    }
  }
}
