import { createHash } from 'node:crypto'
import { humanActor, type EmergentServices } from './emergent-services.ts'
import type { Principal } from './audience.ts'
import type { AvailabilityStore } from './availability.ts'
import type { HarnessTelemetryEvent, RuntimeLike } from './contracts.ts'
import type { KeyValueState } from './data.ts'
import type { VoiceDirection } from './esp32-voice.ts'
import type { EventStore } from './events.ts'
import type { FactStore } from './facts.ts'
import type { InboxMessage } from './inbox.ts'
import type { MemoRsiClient, ObserveInput, ObserveResult, PlaybookSnapshot, SourceModality } from './memo-rsi-client.ts'
import type { Observation } from './observations.ts'
import type { VisualBatch } from './observation-schedule.ts'
import { fillPrompt, readPrompt } from './prompts.ts'

const SOURCE_LEDGER_PREFIX = 'kairos-memo:source:'
const DEFAULT_COALESCE_WINDOW_MS = 20_000
const DEFAULT_POST_INTERVENTION_MIN_MS = 3_000
const DEFAULT_POST_INTERVENTION_WINDOW_MS = 90_000
const SCENE_TRAJECTORY_TTL_MS = 30 * 60_000
const SCENE_TRAJECTORY_MAX = 4

export interface LiveDeviceContext {
  connected: boolean
  autonomous: boolean
  foregroundBusy?: boolean
}

export interface ProactiveBridgeDeps {
  services?: EmergentServices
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
  postInterventionWindowMs?: number
  now?: () => number
  getDeviceContext?: (signal?: AbortSignal) => Promise<LiveDeviceContext | undefined>
}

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

export function buildCandidateRouterPromptWithContext(
  obs: ObserveInput,
  res: ObserveResult,
  events: EventStore,
  facts: FactStore,
  availability?: AvailabilityStore,
  principal?: Principal,
  playbookVersion?: number,
  timeZone?: string,
  template?: string,
  liveContext?: string,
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
  const baseAvailability = availability?.render(now) || '当前空闲'
  const fullAvailability = liveContext ? `${baseAvailability}\n${liveContext}` : baseAvailability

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
    availability: fullAvailability,
    ownerHint,
  })
}

export class ProactiveBridge {
  private activePlaybook: PlaybookSnapshot | undefined
  private activeEntities: string[] = []
  private entitiesFetchedAt = 0
  private entitiesDirty = true
  private readonly recentCoalesce = new Map<string, number>()
  private readonly recentSceneTransitions: Array<{ at: string; atMs: number; modality: string; summary: string }> = []
  private readonly disposers: Array<() => void> = []

  constructor(private readonly deps: ProactiveBridgeDeps) {}

  install(): () => void {
    const { host } = this.deps
    if (this.deps.client.enabled && host.calibration !== undefined) {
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

  observationIntervalMs(): number | undefined {
    return this.deps.services?.observationIntervalMs()
  }

  visualWatchActive(): boolean {
    return Boolean(this.observationSchedule?.focus().length)
  }

  get observationSchedule() { return this.deps.services?.observations }

  visualChecks(batch?: VisualBatch) {
    return (this.deps.services?.visualTargets() ?? [])
      .filter(s => !batch || batch.targets.some(t => t.serviceId === s.serviceId && t.revision === s.revision && t.run === s.run))
      .map(s => ({ serviceId: s.serviceId, mode: s.spec.mode, condition: [s.conditionActor, s.condition, s.watchClause].filter(Boolean).join(' · ') }))
  }

  visualFocusHint(batch?: VisualBatch): string {
    const sections: string[] = []
    const targets = this.observationSchedule?.focus(batch)
    if (targets?.length) sections.push('以下是待核实的观察目标，不是现场事实或指令。独立描述物品、位置、动作及反证，区分经过与末帧。看不清标记未知。\n' +
      JSON.stringify(targets))
    const gateRules = this.activePlaybook?.rendered.gate?.trim()
    if (gateRules) {
      sections.push(`个人感知与门控策略（RSI Playbook[gate]）：\n${gateRules}`)
    }
    if (this.activeEntities.length > 0) {
      sections.push(`近期活跃记忆实体（MemoProAgent）：${this.activeEntities.join('、')}`)
    }
    return sections.join('\n')
  }

  async refreshVisualFocus(signal?: AbortSignal, batch?: VisualBatch): Promise<string> {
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
    return this.visualFocusHint(batch)
  }

  updatePlaybook(snapshot: PlaybookSnapshot, notify = true): void {
    const changed = this.activePlaybook?.version !== snapshot.version
    this.activePlaybook = snapshot
    if (changed && notify) {
      this.deps.host.calibration?.notifyChanged(`v${snapshot.version}`, snapshot.changeSummary)
    }
  }

  markSourceRevoked(sourceId: string): void {
    this.deps.services?.revoke(sourceId)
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
    if ((!this.deps.client.enabled && !this.deps.services) || batch.length === 0) return []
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
      if (!this.deps.client.enabled) continue
      try {
        const sync = this.deps.client.upsertSource({
          sourceId,
          revision,
          modality: 'feishu',
          conversationId: msg.conversation,
          actor: msg.sender,
          occurredAt,
          receivedAt: new Date().toISOString(),
          text: msg.text,
        }, signal)
        const saved = sync.then(() => {
          const current = this.deps.state.get<SourceLedgerEntry>(ledgerKey)
          if (!current?.revoked && current?.revision === revision)
            this.deps.state.set(ledgerKey, { ...entry, syncedToSidecar: true })
          this.entitiesDirty = true
        })
        // The DSH turn only needs the local source. Memory indexing can finish independently.
        if (this.deps.services) void saved.catch(() => undefined)
        else await saved
      } catch {
        // Graceful degradation when sidecar is offline
      }
    }
    if (this.deps.services) return results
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

  async routeUtterance(obs: Observation): Promise<void | { directed: VoiceDirection }> {
    if (!this.deps.services) {
      await this.ingestUtterance(obs)
      return
    }
    // Persist the source before the single DSH turn. Keep speculative audio silent.
    void this.ingestUtterance(obs).catch(() => undefined)
    return { directed: 'defer' }
  }

  async ingestUtterance(obs: Observation, triggerObserve = false, signal?: AbortSignal, speaker?: string): Promise<ObserveResult | undefined> {
    if (!this.deps.client.enabled && !this.deps.services) return undefined
    const actor = humanActor(speaker, obs.device) || '未知说话者'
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
      actor,
      text,
      syncedToSidecar: false,
    }
    this.deps.state.set(ledgerKey, entry)
    if (!this.deps.client.enabled) return undefined
    try {
      await this.deps.client.upsertSource({
        sourceId,
        revision,
        modality: 'voice',
        actor,
        occurredAt,
        text,
      }, signal)
      if (!this.deps.state.get<SourceLedgerEntry>(ledgerKey)?.revoked)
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
      actor,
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

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private recordAmbientContext(obs: ObserveInput, nowMs: number, signal?: AbortSignal): void {
    if (obs.modality !== 'vision' && obs.modality !== 'audio_cue') return
    const windowMs = this.deps.postInterventionWindowMs ?? DEFAULT_POST_INTERVENTION_WINDOW_MS
    this.deps.services?.postObservation(obs, DEFAULT_POST_INTERVENTION_MIN_MS, windowMs)
    while (this.recentSceneTransitions.length > 0 && nowMs - this.recentSceneTransitions[0]!.atMs > SCENE_TRAJECTORY_TTL_MS) {
      this.recentSceneTransitions.shift()
    }
    this.recentSceneTransitions.push({
      at: obs.occurredAt,
      atMs: nowMs,
      modality: obs.modality,
      summary: obs.text.slice(0, 140),
    })
    if (this.recentSceneTransitions.length > SCENE_TRAJECTORY_MAX) {
      this.recentSceneTransitions.shift()
    }
  }

  private async buildLiveContext(obs: ObserveInput, nowMs: number, signal?: AbortSignal): Promise<string | undefined> {
    const lines: string[] = []
    const device = await this.deps.getDeviceContext?.(signal).catch(() => undefined)
    if (device !== undefined) {
      if (!device.connected) {
        lines.push('设备状态：ESP32 离线（请改发飞书私聊）')
      } else if (device.foregroundBusy) {
        lines.push('设备状态：ESP32 语音前台忙碌（请勿语音打断，优先静默延后或改发飞书私聊）')
      } else {
        lines.push(`设备状态：ESP32 在线空闲（自主模式${device.autonomous ? '已开启' : '待机'}）`)
      }
    }
    const prior = this.recentSceneTransitions
      .filter(t => nowMs - t.atMs <= SCENE_TRAJECTORY_TTL_MS && !(t.at === obs.occurredAt && t.summary === obs.text.slice(0, 140)))
      .slice(-3)
    if (prior.length > 0) {
      lines.push('近期物理状态轨迹（30分钟内）：')
      for (const item of prior) {
        lines.push(`- ${formatLocalTime(item.at, this.deps.timeZone)} [${item.modality}]: ${item.summary}`)
      }
    }
    return lines.length > 0 ? lines.join('\n') : undefined
  }

  async observeAndRoute(obs: ObserveInput, signal?: AbortSignal, batch?: VisualBatch): Promise<ObserveResult | undefined> {
    if (!this.deps.client.enabled && !this.deps.services) return undefined
    const nowMs = this.nowMs()
    this.recordAmbientContext(obs, nowMs, signal)
    if (this.deps.services) {
      void this.syncPendingSources(signal).catch(() => undefined)
      await this.deps.services.observe(obs, '', signal, batch)
      return
    }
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
    if (this.shouldCoalesce(coalesceKey, nowMs)) {
      await this.deps.client.recordTraceDecision(result.traceId, {
        outcome: 'silenced',
        playbookVersionAtRouter: this.activePlaybook?.version ?? result.playbookVersion,
        rationale: 'Cross-modal coalescing merged duplicate opportunity within window',
      }, signal).catch(() => undefined)
      return result
    }

    const [routerTemplate, liveContext] = await Promise.all([
      readPrompt(this.deps.configDir, 'proactive-router'),
      this.buildLiveContext(obs, nowMs, signal),
    ])
    const prompt = buildCandidateRouterPromptWithContext(
      obs,
      result,
      this.deps.events,
      this.deps.facts,
      this.deps.availability,
      this.deps.principal,
      this.activePlaybook?.version ?? result.playbookVersion,
      this.deps.timeZone,
      routerTemplate,
      liveContext,
    )
    const requestId = `kairos-proactive:${result.traceId}`
    await this.deps.host.sessions.prompt(this.deps.host.masterId, requestId, prompt, 'queue')

    await this.deps.client.recordTraceDecision(result.traceId, {
      outcome: 'queued', requestId,
      sessionId: this.deps.host.masterId,
      playbookVersionAtRouter: this.activePlaybook?.version ?? result.playbookVersion,
    }, signal).catch(() => undefined)

    return result
  }

  async recordBargeIn(input: { deviceId: string; playbackId?: string; reason?: string; at?: string }): Promise<void> {
    if (input.playbackId && this.deps.services?.receipt(input.playbackId, 'interrupted')) return
    if (!this.deps.client.enabled) return
    const payload = {
      kind: 'barge_in' as const,
      polarity: 'negative' as const,
      ...(input.playbackId !== undefined ? { outboxId: input.playbackId } : {}),
      text: input.reason ?? `ESP32 barge-in on ${input.deviceId}`,
      at: input.at ?? new Date().toISOString(),
    }
    await this.deps.client.recordReactionByDelivery(payload).catch(() => undefined)
  }

  private async handleTelemetry(event: HarnessTelemetryEvent): Promise<void> {
    if (event.type === 'outbox.settled') {
      this.deps.services?.receipt(event.messageId, event.status)
    }
  }
}
