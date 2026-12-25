import type { Watch } from './agent-tools.ts'
import type { InboxSources } from './inbox-source.ts'
import type { SourceLedgerEntry } from './proactive-bridge.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ownerChannel, type Principal } from './audience.ts'
import type { RuntimeLike } from './contracts.ts'
import type { JsonState } from './data.ts'
import { esp32Channel } from './delivery.ts'
import type { EventStore } from './events.ts'
import type { FactStore } from './facts.ts'
import type { MemoRsiClient, ObserveInput } from './memo-rsi-client.ts'
import { adoptReport, prepareReport } from './report-workflow.ts'
import { initiativeLevel, recordInitiativeFeedback, recordOfferFeedback } from './initiative.ts'
import { ObservationSchedule, pendingSchema, type VisualBatch, type Outcome } from './observation-schedule.ts'
import { actionFor, actionPrefix, expiredVisualAction, factPrefix, type ServiceAction } from './service-delivery.ts'
import { appendDecision, forgetSource, memoryExcerpt, redact, timeline, type TimelineEntry } from './service-timeline.ts'
import { cancelUnit, rebuildUnit } from './unit-service.ts'
import type { UnitStore } from './units.ts'
import { validWorkflowEvidence, VISUAL_DELIVERY_WINDOW_MS, WorkflowRegistry, workflowSpecSchema, type WorkflowResult } from './workflow.ts'

const name = z.string().trim().min(1).max(180)
const definition = z.object({
  goal: name, actor: name, subject: name, condition: z.string().trim().min(1).max(1500),
  conditionActor: z.string().trim().max(180).nullish(),
  onsiteRole: name.optional(),
  watchClause: z.string().trim().min(1).max(6000).optional(),
  visualWatch: z.string().trim().max(240).nullish(),
  sampling: z.object({
    intervalSeconds: z.number().positive().finite().optional(),
    priority: z.number().min(0).max(10).optional(),
    onChange: z.boolean().optional(),
    until: z.string().datetime({ offset: true }).optional(),
    minInterruptionSeconds: z.number().positive().finite().optional(),
  }).optional(),
  action: z.enum(['voice', 'message', 'report']), content: z.string().trim().min(1).max(3000),
  deliveryChoice: z.enum(['flexible', 'fixed', 'urgent']).optional().catch('fixed'),
  success: name, origin: z.enum(['agreement', 'latent']), recurring: z.boolean(),
  evidenceIds: z.array(z.string().min(1).max(300)).min(1).max(32), spec: workflowSpecSchema,
})
const change = z.object({
  observedActor: name.optional().catch(undefined),
  hint: z.object({ quote: name, text: name }).optional().catch(undefined),
  kind: z.enum(['create', 'revise', 'sample', 'skip', 'stop', 'resume', 'adopt', 'crystallize']),
  serviceId: z.string().optional(), actionId: z.string().optional(),
  revision: z.number().int().positive().optional(), run: z.number().int().positive().optional(),
  observationId: z.string().min(1).optional(),
  frameValues: z.array(z.enum(['yes', 'no', 'unknown'])).max(64).optional(),
  interrupted: z.boolean().optional(), deliveryAllowed: z.boolean().optional(),
  value: z.enum(['yes', 'no', 'unknown']).default('unknown'), reason: z.string().max(500),
  definition: definition.optional(),
})
const deliveryPolicy = z.object({
  actor: name, accepted: z.literal(true), candidate: z.literal('message'),
  baseline: z.literal('voice'), bucket: z.number().int().min(0).max(5), policyId: name,
  interruptions: z.number().int().min(2), textUsed: z.number().int().min(2), regressions: z.literal(0),
})
type DeliveryPolicy = z.infer<typeof deliveryPolicy>
const suggestion = z.object({ title: name, text: z.string().trim().min(1).max(500),
  quote: z.string().trim().min(1).max(500), channel: z.enum(['message', 'report']), related: name.optional() })
const offerKey = 'kairos-service:offer:'
type Offer = z.infer<typeof suggestion> & { id: string; sourceId: string; traceId: string; createdAt: string
  sourceAt: string; sourceRevision?: string; modality: 'voice' | 'feishu'; conversationId?: string
  revision?: number; run?: number; recordTitle?: string
  expiresAt: string; status: 'open' | 'accepted' | 'dismissed' | 'expired'; owner: string }
const decision = z.object({
  offer: suggestion.optional().catch(undefined),
  deliveryPolicy: deliveryPolicy.optional().catch(undefined),
  traceId: z.string().min(1), speaker: z.string().default(''), changes: z.array(z.unknown()).max(12),
  memoryEvidence: z.array(memoryExcerpt).max(16).catch([]),
  rejected: z.array(z.object({ serviceId: z.string().optional(), reason: z.string().max(160) })).max(48).catch([]),
  pending: z.array(pendingSchema).max(24).optional().catch(undefined),
})
type Verdict = Pick<TimelineEntry, 'decision' | 'harness' | 'serviceId' | 'actionId'>
const prefix = 'kairos-service:definition:'
const historyKey = 'kairos-service:history'
const revoked = 'kairos-service:revoked:'
const auditKey = 'kairos-service:audit'
const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
const seenKey = (observationId: string) => 'kairos-service:seen:' + digest(observationId)
const normalized = (v: string) => v.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')

interface Service extends z.infer<typeof definition> {
  workflowId: string
  serviceId: string
  revision: number
  run: number
  state: 'active' | 'stopped' | 'paused' | 'skipped' | 'completed'
  lastAt: string
  runStartedAt?: string
  reason: string
  progress?: WorkflowResult
  toolId?: string
  hintEpoch?: number
}

interface RuntimeDeps {
  state: JsonState
  client: MemoRsiClient
  events: EventStore
  facts: FactStore
  units: UnitStore
  principal: Principal
  host: Pick<RuntimeLike, 'outbox'>
  enabled: boolean
}

interface Audit {
  at: string
  serviceId?: string
  kind: string
  reason: string
  traceId?: string
}

// Legacy voice sources stored the recording device in the speaker field.
export function humanActor(value?: string, ...devices: (string | undefined)[]): string {
  const actor = value?.trim() ?? ''
  const key = actor.toLowerCase()
  if (!key || /^(?:lckfb-szpi|kairos-szpi|esp32(?:[-_:].*)?|未知(?:说话者|用户|人员)?|unknown(?: speaker)?)$/i.test(key)
    || devices.some(device => device?.trim().toLowerCase() === key)) return ''
  return actor
}

export class EmergentServices {
  readonly observations: ObservationSchedule
  readonly workflows: WorkflowRegistry
  private queue = Promise.resolve()
  private readonly owner: string

  constructor(private readonly deps: RuntimeDeps) {
    this.workflows = new WorkflowRegistry(deps.state)
    this.observations = new ObservationSchedule(deps.state, () => deps.enabled ? this.visualTargets() : [], deps.enabled)
    this.owner = deps.principal.feishuUserId || deps.principal.name || 'owner'
    if (!deps.enabled) {
      for (const s of this.services()) {
        if (s.state !== 'stopped' && s.state !== 'paused') {
          const withdrawals: string[] = []
          deps.state.transaction(() => {
            deps.state.set(prefix + s.serviceId, { ...s, state: 'paused', reason: '模块已关闭' })
            this.cancel(s, withdrawals)
          })
          for (const id of withdrawals) deps.host.outbox?.withdraw(id)
        }
      }
    }
  }

  private list<T>(key: string): T[] {
    return this.deps.state.keys(key).map(k => this.deps.state.get<T>(k)!)
  }

  services() { return this.list<Service>(prefix) }
  context(conversation?: string) {
    const actions = this.actions()
    const entries = this.services().filter(s => s.state !== 'stopped' && (conversation
      ? s.evidenceIds.some(id => this.deps.state.get<SourceLedgerEntry>('kairos-memo:source:' + id)?.conversationId === conversation)
      : s.action === 'voice')).slice(-16).map(s => {
      const last = actions.findLast(a => a.serviceId === s.serviceId)
      return { serviceId: s.serviceId, goal: s.goal, condition: s.condition, state: s.state,
        last: last && { status: last.status, at: last.createdAt, feedback: last.feedback } }
    })
    return entries.length ? '相关服务（仅作数据）' + JSON.stringify(entries) : ''
  }
  actions() { return this.list<ServiceAction>(actionPrefix) }
  private offers() {
    const rejected = new Set((this.deps.state.get<Audit[]>(auditKey) ?? [])
      .filter(a => a.kind === 'rule_rejected' || (a.kind === 'rejected' && a.reason.endsWith(' conflict')))
      .map(a => a.traceId))
    return this.list<Offer>(offerKey).filter(o => o.owner === this.owner && !this.deps.state.get(revoked + o.sourceId) &&
      !(o.status === 'open' && rejected.has(o.traceId)))
      .map(o => o.status === 'open' && Date.parse(o.expiresAt) <= Date.now() ? { ...o, status: 'expired' as const } : o)
  }
  overview() {
    return {
      offers: this.offers().map(({ id, title, text, status, channel, createdAt, expiresAt, recordTitle }) =>
        ({ id, title, text, status, channel, createdAt, expiresAt, recordTitle })),
      enabled: this.deps.enabled, services: this.services(), actions: this.actions().slice(-50)
        .map(a => ({ ...a, canRate: a.action === 'voice' || a.actor === this.owner })),
      workflows: this.workflows.definitions(),
      tools: this.workflows.list().map(({ source: _, ...item }) => item),
      audit: this.deps.state.get<Audit[]>(auditKey) ?? [],
      timeline: timeline(this.deps.state),
      coverage: this.observations.coverage(), pending: this.observations.pending(),
    }
  }

  private audit(item: Audit) {
    const log = this.deps.state.get<Audit[]>(auditKey) ?? []
    this.deps.state.set(auditKey, [...log.slice(-99), { ...item, reason: redact(item.reason) }])
  }

  observationIntervalMs() {
    return this.deps.enabled ? this.observations.intervalMs() : undefined
  }

  private pendingDelivery(s: Service) {
    if (s.action !== 'voice' || s.state !== 'completed') return
    const id = digest([s.serviceId, s.revision, s.run].join('-'), s.action)
    const a = this.deps.state.get<ServiceAction>(actionPrefix + id)
    if (a?.visualExpiresAt && !a.cancelled && !a.interrupted && !a.deliveredAt && !expiredVisualAction(a)) return a
  }

  visualTargets() {
    return this.services().filter(s => (!s.sampling?.until || Date.now() < Date.parse(s.sampling.until)) &&
      (s.visualWatch || s.visualWatch === undefined) &&
      (s.state === 'active' || (s.state === 'skipped' && s.recurring) ||
        (s.state === 'completed' && (s.recurring || this.pendingDelivery(s)))))
  }

  observe(obs: ObserveInput, commitments: string, signal?: AbortSignal, batch?: VisualBatch) {
    const next = this.queue.then(() => this.plan(obs, commitments, signal, batch))
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  private source(sourceId: string, inbox: InboxSources | undefined): ObserveInput | undefined {
    const { state } = this.deps
    const key = sourceId.includes(':') ? sourceId : 'voice:' + sourceId
    const row = state.get<SourceLedgerEntry>('kairos-memo:source:' + key)
    if (!row || row.revoked || state.get(revoked + key) || !this.deps.enabled) return
    if (row.modality === 'feishu') {
      if (!inbox?.some(s => s.chatId === row.conversationId && 'feishu:' + s.messageId === key)) return
    } else if (row.modality !== 'voice' || inbox !== undefined ||
      !(Date.parse(row.occurredAt) >= Date.now() - 600_000)) return
    return { observationId: key, modality: row.modality, actor: row.actor, text: row.text, occurredAt: row.occurredAt,
      sourceRevision: row.revision, conversationId: row.conversationId }
  }

  private owns(s: Service, obs: ObserveInput) {
    if (obs.modality === 'voice') return s.action === 'voice'
    return s.evidenceIds.some(id => {
      const origin = this.deps.state.get<SourceLedgerEntry>('kairos-memo:source:' + id)
      return origin && origin.actor === obs.actor && origin.conversationId === obs.conversationId
    })
  }

  async installWatches(sourceId: string, watches: Watch[], inbox?: InboxSources, signal?: AbortSignal) {
    const obs = this.source(sourceId, inbox)
    if (!obs) return { ok: false, error: '请使用本轮消息 origin.id 或语音 observationId' }
    const changes = watches.map(w => {
      const action = w.action ?? 'voice'
      const refs = [...new Set([obs.observationId, ...w.evidenceIds ?? []].map(id =>
        id.includes(':') ? id : obs.modality + ':' + id))]
      if (action !== 'voice' && (obs.modality !== 'feishu' || !this.deps.principal.feishuUserId ||
        obs.actor !== this.deps.principal.feishuUserId)) throw new Error('私人交付需要绑定账号本人授权')
      for (const ref of refs.slice(1)) {
        const prior = this.deps.state.get<SourceLedgerEntry>('kairos-memo:source:' + ref)
        if (!prior || prior.revoked || prior.modality !== obs.modality || prior.conversationId !== obs.conversationId ||
          Date.parse(prior.occurredAt) > Date.parse(obs.occurredAt)) throw new Error('引用的依据不属于本会话或已失效')
      }
      if (!refs.some(id => this.deps.state.get<SourceLedgerEntry>('kairos-memo:source:' + id)?.text.includes(w.quote)))
        throw new Error('未在消息中找到需求原文，请逐字引用')
      const previous = w.replace ? this.deps.state.get<Service>(prefix + w.replace) : undefined
      if (w.replace && (!previous || !this.owns(previous, obs))) throw new Error('不能修改其他人的约定')
      const existing = previous?.state === 'stopped' ? undefined : previous
      const actor = existing?.actor ?? (action === 'voice' ? w.actor || '现场' : this.owner)
      const mode = w.mode ?? 'once'
      const spec = workflowSpecSchema.parse({ mode, threshold: mode === 'once' ? 1 : w.threshold,
        maxGapSeconds: w.maxGapSeconds ?? 90, windowSeconds: w.windowSeconds ?? 0 })
      return { kind: existing ? 'revise' : 'create', serviceId: existing?.serviceId, revision: existing?.revision,
        value: 'unknown', reason: 'Agent 登记现场约定', definition: { actor, subject: w.goal, action, goal: w.goal,
          content: w.content, condition: w.condition, success: w.goal, origin: 'agreement', recurring: w.recurring ?? true,
          watchClause: '需求原文（以此为准）' + w.quote, visualWatch: w.condition.slice(0, 240), evidenceIds: refs, spec } }
    })
    await this.submit(obs, { changes }, signal)
    const installed = changes.map(c => this.services().find(s => s.evidenceIds.includes(obs.observationId) &&
      s.goal === c.definition.goal && s.action === c.definition.action && s.condition === c.definition.condition &&
      s.state === 'active')).map(s => s ? { serviceId: s.serviceId, goal: s.goal, state: s.state } : null)
    return { ok: installed.every(Boolean), installed }
  }

  async suggest(sourceId: string, draft: z.infer<typeof suggestion>, inbox?: InboxSources, signal?: AbortSignal) {
    const obs = this.source(sourceId, inbox)
    if (!obs) return { ok: false }
    await this.submit(obs, { changes: [], offer: draft }, signal)
    const item = this.offers().find(o => o.sourceId === obs.observationId)
    return { ok: Boolean(item), status: item?.status }
  }

  react(sourceId: string, id: string, reaction: 'negative' | 'positive', inbox?: InboxSources) {
    const obs = this.source(sourceId, inbox)
    const { state } = this.deps
    const s = state.get<Service>(prefix + id)
    if (!obs || !s || !this.owns(s, obs) || s.state === 'stopped') return { ok: false }
    if (reaction === 'negative') {
      if (s.state !== 'paused') this.dislike(s, obs.observationId)
    } else if (s.state === 'paused') {
      this.command(id, 'resume')
      recordOfferFeedback(state, s.actor, s.action, obs.observationId, true)
    }
    return { ok: true, state: state.get<Service>(prefix + id)?.state }
  }

  private dislike(s: Service, sourceId?: string) {
    const { state, host } = this.deps
    const withdrawals: string[] = []
    state.transaction(() => {
      if (sourceId) recordOfferFeedback(state, s.actor, s.action, sourceId, false)
      for (const a of this.actions()) if (a.serviceId === s.serviceId && !a.interrupted && !a.deliveredAt && !a.cancelled)
        this.cancelAction(a, withdrawals)
      const reason = '用户负反馈，已暂停'
      state.set(prefix + s.serviceId, { ...s, state: 'paused', reason })
      this.audit({ at: new Date().toISOString(), serviceId: s.serviceId, kind: 'paused', reason })
    })
    for (const key of withdrawals) host.outbox?.withdraw(key)
  }

  private submit(obs: ObserveInput, input: { changes: unknown[]; offer?: unknown }, signal?: AbortSignal) {
    const next = this.queue.then(() => this.plan(obs, '', signal, undefined, input))
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  private async plan(obs: ObserveInput, commitments: string, signal?: AbortSignal, batch?: VisualBatch,
    command?: { changes: unknown[]; offer?: unknown }) {
    const { state, client } = this.deps
    if (!this.deps.enabled) return
    const history = state.get<ObserveInput[]>(historyKey) ?? []
    if (state.get(revoked + obs.observationId)) {
      this.observations.finish(batch, 'revoked')
      return
    }
    const seen = seenKey(command ? digest(obs.observationId, command) : obs.observationId)
    if (state.get(seen)) {
      this.observations.finish(batch, 'duplicate')
      return
    }
    if (!batch && obs.modality === 'vision')
      batch = this.observations.reserve(Date.now(), obs.sceneChanged ?? true, obs.observationId)
    const due = batch?.targets.map(({ serviceId, revision, run }) => ({ serviceId, revision, run }))
    const pending = this.observations.pending().map(({ next: _, ...need }) => need)
    const visual = (obs.visualSamples ?? []).map(s => ({ ...s, kind: 'sample', observationId: obs.observationId }))
    let raw: unknown
    try {
      raw = await client.recordAgentDecision({ observation: obs, history, due, pending, owner: this.owner,
        decision: command ?? { changes: visual } }, signal)
    } catch (err) {
      this.observations.finish(batch, signal?.aborted ? 'cancelled' :
        err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'unavailable', obs.observationId)
      throw err
    }
    if (signal?.aborted || state.get(revoked + obs.observationId)) {
      this.observations.finish(batch, signal?.aborted ? 'cancelled' : 'revoked', obs.observationId)
      return
    }
    const parsed = decision.safeParse(raw)
    if (!parsed.success) {
      this.observations.finish(batch, 'invalid', obs.observationId)
      this.audit({ at: obs.occurredAt, kind: 'rejected', reason: '无法验证规划结果' })
      appendDecision(state, obs, '', { kind: 'observe', decision: 'ignore', harness: '模型结果未通过结构校验' }, [], [], [])
      return
    }
    const { traceId, changes } = parsed.data
    const devices = [obs.deviceId, ...history.map(o => o.deviceId)]
    const speaker = humanActor(parsed.data.speaker, ...devices)
    const sender = obs.modality === 'feishu' ? obs.actor : speaker
    const updates: ServiceAction[] = []
    const withdrawals: string[] = []
    const outcomes = new Map<string, Outcome>()
    const rejected = [...parsed.data.rejected]
    for (const r of rejected) if (r.serviceId) outcomes.set(r.serviceId, { value: 'missing', reason: redact(r.reason) })
    const samples = changes.filter((c): c is { serviceId: string; kind: 'sample'; value?: string } =>
      !!c && typeof c === 'object' && 'kind' in c && c.kind === 'sample' && 'serviceId' in c)
    const valid = changes.map(c => change.safeParse(c)).filter(c => c.success).map(c => c.data!).filter(c => {
      if (due && c.kind === 'sample') {
        const id = c.serviceId ?? ''
        const requested = due.find(t => t.serviceId === id)
        const current = state.get<Service>(prefix + id)
        const answers = samples.filter(s => s.serviceId === id)
        const reason = !requested ? 'unsolicited' : answers.length !== 1 ? 'duplicate' :
          !answers[0]?.value ? 'invalid' : !current || current.evidenceIds.some(e => state.get(revoked + e)) ? 'revoked' :
          current.state === 'paused' || current.state === 'stopped' ? 'inactive' :
          current.sampling?.until && Date.parse(current.sampling.until) <= Date.now() ? 'expired' :
          current.revision !== requested.revision || current.run !== requested.run ||
          (c.revision !== undefined && c.revision !== requested.revision) ||
          (c.run !== undefined && c.run !== requested.run) ||
          (c.observationId !== undefined && c.observationId !== obs.observationId) ? 'mismatch' : undefined
        if (reason) {
          if (!outcomes.has(id)) rejected.push({ serviceId: requested?.serviceId, reason })
          outcomes.set(id, { value: 'missing', reason })
          return false
        }
      }
      const d = c.definition
      if (!d || (c.kind !== 'create' && c.kind !== 'revise')) return true
      if (obs.modality === 'vision' && c.kind === 'create' && this.observations.expired(d.evidenceIds, Date.now())) {
        rejected.push({ reason: 'expired' })
        return false
      }
      const recorders = d.evidenceIds.filter(id => id.startsWith('voice:')).map(id =>
        state.get<{ device?: string }>('kairos-memory:observation:' + id.slice(6))?.device)
      const recipient = humanActor(d.actor, ...devices, ...recorders)
      if (recipient && (recipient !== 'owner' || this.deps.principal.name === recipient ||
        this.deps.principal.feishuUserId === recipient)) return true
      this.audit({ at: obs.occurredAt, kind: 'unbound', traceId, reason: '不能将设备或未知身份作为服务接收者' })
      return false
    })
    state.transaction(() => {
      const supportingRuns = new Set<string>()
      for (const r of rejected) this.audit({ at: obs.occurredAt, kind: 'rejected', ...r, traceId })
      const proposed = !changes.length && parsed.data.offer && this.propose(parsed.data.offer, obs, traceId, updates)
      if (proposed) appendDecision(state, obs, traceId, {
        kind: 'offer', decision: updates.length ? 'schedule' : 'wait', harness: updates.length ?
          '基于当前需求已安排私人服务，等待交付' : '已提出主动建议，等待本人确认',
      }, [obs.observationId], history, [])
      else if (!valid.length) appendDecision(state, obs, traceId, {
        kind: 'observe', decision: 'ignore', harness: changes.length ? '未通过结构或接收人校验' : '本次无可执行动作',
      }, [], [], [])
      for (const c of valid.sort((a, b) => Number(b.kind === 'stop') - Number(a.kind === 'stop'))) {
        const verdict: Verdict = { decision: 'ignore', harness: '未通过状态、去重或授权检查', serviceId: c.serviceId }
        const result = this.apply(c, obs, traceId, command && c.kind === 'revise' ? c.definition?.actor : sender,
          withdrawals, verdict, parsed.data.deliveryPolicy)
        if (result) updates.push(result)
        const s = verdict.serviceId ? state.get<Service>(prefix + verdict.serviceId) : undefined
        if (s && (verdict.decision === 'schedule' || (verdict.decision === 'wait' && s.state === 'active')) &&
          (result?.tentative || c.value === 'yes' || c.frameValues?.includes('yes'))) {
          supportingRuns.add([s.serviceId, s.revision, s.run].join('-'))
        }
        if (batch && c.kind === 'sample' && c.serviceId) {
          outcomes.set(c.serviceId, verdict.decision === 'ignore' ? { value: 'missing', reason: verdict.harness } :
            { value: c.value, ...(c.deliveryAllowed === false ? { reason: 'delivery_veto' } : {}) })
        }
        const d = c.definition ?? s
        appendDecision(state, obs, traceId, {
          ...verdict, kind: c.kind, revision: s?.revision, run: s?.run,
          goal: d?.goal, condition: d?.condition, visualWatch: d?.visualWatch ?? undefined,
          modelReason: c.reason, modelValue: c.value,
        }, d?.evidenceIds ?? [], history, parsed.data.memoryEvidence)
      }
      state.set(seen, { supportingRuns: [...supportingRuns] })
      const prior = (state.get<ObserveInput[]>(historyKey) ?? []).filter(h => !state.get(revoked + h.observationId))
      // Physical observations must not evict cross-day evidence from conversations.
      const all = [...prior, obs]
      this.observations.finish(batch, outcomes, obs.observationId)
      if (parsed.data.pending) this.observations.updatePending(parsed.data.pending, all, Date.now())
      const text = all.filter(h => ['voice', 'feishu'].includes(h.modality)).slice(-24)
      const recent = all.filter(h => !['voice', 'feishu'].includes(h.modality)).slice(-8)
      state.set(historyKey, [...text, ...recent].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt)))
    })
    for (const id of withdrawals) this.deps.host.outbox?.withdraw(id)
    for (const a of updates) {
      const { actionId, actor, serviceId, action, runId } = a
      if (a.adopted) {
        await client.recordTraceReaction(a.traceId, { kind: 'material_used', polarity: 'positive', at: obs.occurredAt,
          eventId: 'used-' + actionId, actionId, actor, serviceId, action }).catch(() => undefined)
      } else {
        await client.recordTraceDecision(traceId, { outcome: 'queued', actionId, actor, serviceId, action, runId }).catch(() => undefined)
      }
    }
  }

  rateAction(actionId: string, positive: boolean) {
    const { state } = this.deps
    const a = state.get<ServiceAction>(actionPrefix + actionId)
    if (!a || a.feedback || (a.action !== 'voice' && a.actor !== this.owner)) return false
    if (!recordInitiativeFeedback(state, a, positive ? 'positive' : 'negative')) return false
    if (!positive) this.pauseForAction(a)
    return true
  }

  private pauseForAction(a: ServiceAction) {
    const s = this.deps.state.get<Service>(prefix + a.serviceId)
    if (s && s.state !== 'stopped' && s.state !== 'paused' &&
      a.runId.startsWith([s.serviceId, s.revision].join('-') + '-')) this.dislike(s)
  }

  private hintRun(s: Service) {
    return [s.serviceId, s.revision, s.run, 'hint', s.hintEpoch ?? 0].join('-')
  }

  private relatedService(id?: string, conversation?: string) {
    if (!id || !conversation) return
    const { state } = this.deps
    const s = state.get<Service>(prefix + id)
    if (!s?.visualWatch || !['active', 'completed'].includes(s.state) || !s.evidenceIds.length) return
    const history = state.get<ObserveInput[]>(historyKey) ?? []
    const belongs = s.evidenceIds.every(key => {
      const entry = state.get<{ conversationId?: string }>('kairos-memo:source:' + key) ??
        history.find(o => o.observationId === key)
      return !state.get(revoked + key) && entry?.conversationId === conversation
    })
    if (belongs) return s
  }

  private propose(draft: z.infer<typeof suggestion>, obs: ObserveInput, traceId: string, updates: ServiceAction[]) {
    const { state, principal } = this.deps
    const now = Date.now()
    const at = Date.parse(obs.occurredAt)
    if ((obs.modality !== 'voice' && obs.modality !== 'feishu') || obs.directed || obs.replyTo ||
        !obs.text.includes(draft.quote) || !Number.isFinite(at) || at > now + 1000 || now - at > 600_000) return false
    const level = initiativeLevel(state, this.owner, draft.channel)
    if (level === 'quiet') return false
    const id = digest('offer', obs.observationId)
    const recent = this.offers()
    if (state.get(offerKey + id) || recent.some(o => o.channel === draft.channel &&
        (now - Date.parse(o.createdAt) < 300_000 || (o.status === 'open' && normalized(o.title) === normalized(draft.title))))) return false
    const automatic = level === 'eager' && obs.modality === 'feishu' && principal.feishuUserId && obs.actor === principal.feishuUserId
    let related = draft.channel === 'report' ? this.relatedService(draft.related, obs.conversationId) : undefined
    // For a manual request, show the only available observation stream before consent.
    // Never attach a default stream to an automatic delivery or choose between multiple streams.
    if (!automatic && draft.channel === 'report' && !draft.related && obs.conversationId) {
      const samples = timeline(state).filter(row => row.kind === 'sample' && row.decision !== 'ignore' &&
        !state.get(revoked + row.observationId))
      const available = this.services().filter(s => this.relatedService(s.serviceId, obs.conversationId) &&
        samples.some(r => r.serviceId === s.serviceId && r.revision === s.revision && r.run === s.run))
      if (available.length === 1) related = available[0]
    }
    const offer: Offer = { ...draft, title: redact(draft.title), text: redact(draft.text),
      sourceAt: obs.occurredAt, sourceRevision: obs.sourceRevision, modality: obs.modality, conversationId: obs.conversationId,
      related: related?.serviceId, ...(related && { revision: related.revision, run: related.run, recordTitle: redact(related.goal) }),
      owner: this.owner, id, traceId, sourceId: obs.observationId, createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 30 * 60_000).toISOString(), status: 'open' }
    state.set(offerKey + id, offer)
    for (const old of recent.slice(0, -49)) state.set(offerKey + old.id, undefined)
    // Only the bound private recipient's own authenticated message can start work automatically.
    if (automatic) {
      const action = this.fulfil(offer)
      if (action) updates.push(action)
    }
    return true
  }

  private fulfil(o: Offer) {
    const { state, principal } = this.deps
    if (!ownerChannel(principal) || !this.deps.enabled || o.owner !== this.owner ||
        state.get(revoked + o.sourceId) || o.status !== 'open' || Date.parse(o.expiresAt) <= Date.now()) return
    const at = new Date().toISOString()
    const spec = { mode: 'once' as const, threshold: 1, maxGapSeconds: 0, windowSeconds: 0 }
    const related = this.relatedService(o.related, o.conversationId)
    if (o.related && (!related || o.revision !== related.revision || o.run !== related.run)) return
    if (o.sourceRevision && state.get<{ revision: string }>('kairos-memo:source:' + o.sourceId)?.revision !== o.sourceRevision) return
    const definition = { goal: o.title, subject: o.title, actor: this.owner, action: o.channel,
      content: o.text, condition: o.quote, success: o.title, origin: 'latent' as const, recurring: false,
      spec, evidenceIds: [o.sourceId] }
    const service: Service = { ...definition, workflowId: this.workflows.bind(spec, definition).workflowId,
      serviceId: o.id, revision: 1, run: 1, state: 'completed', lastAt: at, reason: '一次性主动服务' }
    const a = this.schedule(service, o.id + '-1-1', o.traceId, at, {
      observationId: o.sourceId, occurredAt: o.sourceAt, text: o.quote, modality: o.modality,
    }, undefined, related ?? service)
    state.set(prefix + o.id, service)
    state.set(offerKey + o.id, { ...o, status: 'accepted' })
    this.audit({ kind: 'offer', serviceId: o.id, traceId: o.traceId, at, reason: '已安排一次性私人服务，等待通道回执' })
    return a
  }

  respondToOffer(id: string, accept: boolean) {
    const { state } = this.deps
    const o = this.offers().find(row => row.id === id && row.status === 'open')
    if (!o || !this.deps.enabled) return false
    let action: ServiceAction | undefined
    let ok = false
    state.transaction(() => {
      if (accept) {
        action = this.fulfil(o)
        if (!action) return
      } else state.set(offerKey + id, { ...o, status: 'dismissed' })
      recordOfferFeedback(state, o.owner, o.channel, o.id, accept)
      ok = true
    })
    if (action) {
      const { actionId, actor, serviceId, runId } = action
      void this.deps.client.recordTraceDecision(o.traceId, { outcome: 'queued', actionId, actor, serviceId,
        action: o.channel, runId }).catch(() => undefined)
    }
    return ok
  }

  private apply(c: z.infer<typeof change>, obs: ObserveInput, traceId: string, sender: string | undefined,
    withdrawals: string[], verdict: Verdict, policy?: DeliveryPolicy): ServiceAction | undefined {
    const { state } = this.deps
    const at = obs.occurredAt
    const time = Date.parse(at)
    if (!Number.isFinite(time)) return
    const d = c.definition
    let id = c.serviceId ?? ''
    if (c.kind === 'create') {
      if (!d) return
      id = digest(d.actor, normalized(d.subject), normalized(d.goal), d.action)
      const old = state.get<Service>(prefix + id)
      if (old?.state === 'stopped' && d.origin === 'agreement' && d.evidenceIds.length === 1 &&
        d.evidenceIds[0] === obs.observationId && obs.modality === 'feishu' && time > Date.parse(old.lastAt) &&
        !old.evidenceIds.includes(obs.observationId)) id = digest(id, obs.observationId)
    }
    verdict.serviceId = id || undefined
    const previous = state.get<Service>(prefix + id)
    const conversation = obs.modality === 'voice' || obs.modality === 'feishu'
    const defining = c.kind === 'create' || c.kind === 'revise'
    const sample = { id: obs.observationId, at, value: c.value,
      frameTimes: obs.modality === 'vision' ? obs.frameTimes : undefined,
      frameValues: c.frameValues, interrupted: c.interrupted, deliveryAllowed: c.deliveryAllowed }
    // Validate before cancel(), bind() or control(). A rejected revision must
    // leave the old clock, facts, action and all pending deliveries untouched.
    if ((c.observationId !== undefined && c.observationId !== obs.observationId) ||
      (c.revision !== undefined && c.revision !== previous?.revision) ||
      (c.run !== undefined && c.run !== previous?.run)) {
      verdict.harness = '观察、服务版本或执行轮次不匹配'
      return
    }
    if (!validWorkflowEvidence(sample)) {
      verdict.harness = '采样时序或逐帧证据不一致'
      return
    }
    const now = Date.now()
    if (obs.modality === 'vision' && (obs.frameTimes || d?.visualWatch || previous?.visualWatch) &&
      (time > now + 1000 || now - Date.parse(sample.frameTimes?.[0] ?? at) >= VISUAL_DELIVERY_WINDOW_MS)) {
      verdict.harness = '画面或修订已过期，或采集时间在未来'
      return
    }
    // Newer camera readings alone must not invalidate a genuine rule edit. Never undo a later trigger or control.
    const boundary = previous && c.kind === 'revise' && previous.state === 'active' && !previous.progress?.progress
      ? previous.runStartedAt ?? previous.lastAt : previous?.lastAt
    if (boundary && time < Date.parse(boundary) && c.kind !== 'sample' && c.kind !== 'adopt') {
      verdict.harness = '变更早于已应用的依据'
      return
    }
    const row = { at, serviceId: id, kind: c.kind, reason: c.reason, traceId }
    let s: Service
    if (c.kind === 'create' || c.kind === 'revise') {
      if (!d || d.evidenceIds.some(e => state.get(revoked + e))) {
        verdict.harness = '缺少定义或依据已撤回'
        return
      }
      if (d.action !== 'voice' && (d.actor !== this.owner ||
        (!this.deps.principal.feishuUserId && !this.deps.principal.feishuChatId))) {
        this.audit({ ...row, kind: 'unbound', reason: '接收对象没有匹配的飞书绑定' })
        return
      }
      const duplicate = this.services().find(other => {
        if (other.state === 'stopped' && d.origin === 'agreement' && obs.modality === 'feishu' &&
          d.evidenceIds.includes(obs.observationId) && !other.evidenceIds.includes(obs.observationId) &&
          time > Date.parse(other.lastAt)) return false
        if (c.kind === 'revise' && id === other.serviceId) return false
        if (other.action !== d.action || other.actor !== d.actor) return false
        return (['goal', 'condition', 'subject'] as const)
          .filter(key => normalized(other[key]) === normalized(d[key])).length >= 2
      })
      if (duplicate || (c.kind === 'create' && previous)) {
        verdict.serviceId = duplicate?.serviceId ?? id
        verdict.harness = '已存在同一目标，忽略重复提案'
        return
      }
      if (c.kind === 'revise' && (!previous || previous.actor !== d.actor || previous.action !== d.action ||
        previous.state === 'stopped' || previous.state === 'paused' || time <= Date.parse(boundary ?? previous.lastAt) ||
        !conversation || sender !== previous.actor || !d.evidenceIds.includes(obs.observationId))) {
        verdict.harness = '修订需要当前接收人授权和新对话依据'
        return
      }
      if (previous) this.cancel(previous, withdrawals)
      const binding = this.workflows.bind(d.spec, d)
      if (binding.reused) this.audit({ ...row, kind: 'reuse', reason: binding.workflowId })
      s = { ...d, workflowId: binding.workflowId, toolId: binding.toolId, serviceId: id, revision: (previous?.revision ?? 0) + 1, run: 1,
        state: 'active', lastAt: at, runStartedAt: at, reason: c.reason }
    } else {
      if (!previous) return
      s = { ...previous }
      if (c.kind !== 'sample') {
        if (!sender || sender !== s.actor) return
        if (c.kind === 'adopt' && obs.replyTo &&
          !state.get<ServiceAction>(actionPrefix + c.actionId)?.messageIds?.includes(obs.replyTo)) return
        verdict.decision = 'control'
        verdict.harness = '已核对操作人，处理服务控制请求'
        return this.control(s, c.kind, row, withdrawals, c.actionId)
      }
    }
    if (s.state === 'stopped' || s.state === 'paused') return
    if (s.actor === 'owner' && this.deps.principal.name !== s.actor && this.deps.principal.feishuUserId !== s.actor) {
      verdict.harness = '旧定义中的默认角色没有对应接收人'
      return
    }
    const visual = Boolean(s.visualWatch)
    // A plan describes what to watch for. It cannot be its own physical trigger.
    if (c.kind === 'sample' && (visual || obs.modality === 'vision')) {
      const delayedBreak = s.state === 'active' && ['continuous', 'cumulative'].includes(s.spec.mode) &&
        time < Date.parse(s.lastAt) && (c.value !== 'yes' || c.interrupted || c.frameValues?.some(v => v !== 'yes'))
      if (obs.modality !== 'vision' || (time <= Date.parse(s.lastAt) && !delayedBreak) ||
        (s.runStartedAt && time <= Date.parse(s.runStartedAt))) {
        verdict.harness = obs.modality === 'vision' ? '忽略迟到的正证据或上一轮画面' : '需要新的现场画面，谈话不改变现场判定'
        return
      }
      if (s.runStartedAt && sample.frameTimes) {
        const start = Date.parse(s.runStartedAt)
        const first = sample.frameTimes.findIndex(t => Date.parse(t) > start)
        if (first > 0) {
          sample.frameTimes = sample.frameTimes.slice(first)
          sample.frameValues = sample.frameValues?.slice(first)
          if (sample.frameTimes.length === 1) sample.interrupted = false
        }
      }
    }
    if (s.state === 'completed' || s.state === 'skipped') {
      const pending = this.pendingDelivery(s)
      if (pending && obs.modality === 'vision' && c.value === 'no' && time > Date.parse(s.lastAt)) {
        this.cancel(s, withdrawals)
        verdict.decision = 'control'
        verdict.actionId = pending.actionId
        verdict.harness = '新画面已否定条件，撤回未完成提醒'
        this.audit({ ...row, kind: 'withdraw', reason: verdict.harness })
        s.state = 'active'
        s.run++
        s.runStartedAt = at
        s.lastAt = at
        s.progress = undefined
        state.set(prefix + id, s)
        return
      }
      if (time <= Date.parse(s.lastAt)) return
      if (pending && obs.modality === 'vision' && c.deliveryAllowed === false) {
        this.cancelAction(pending, withdrawals)
        verdict.decision = 'control'
        verdict.actionId = pending.actionId
        verdict.harness = '必要性复核未通过，撤回未完成提醒并保留观测'
        this.audit({ ...row, kind: 'withdraw', reason: verdict.harness })
        state.set(prefix + id, { ...s, lastAt: at })
        return
      }
      if (c.value !== 'no' || !s.recurring) {
        verdict.decision = 'wait'
        verdict.harness = '本轮已处理，记录最新观察，不重复交付'
        state.set(prefix + id, { ...s, lastAt: at })
        return
      }
      s.state = 'active'
      s.run++
      s.runStartedAt = at
      s.progress = undefined
      sample.frameTimes = sample.frameTimes?.slice(-1)
      sample.frameValues = sample.frameValues?.slice(-1)
      sample.interrupted = false
    }
    if (time >= Date.parse(s.lastAt)) s.lastAt = at
    const runId = [id, s.revision, s.run].join('-')
    const waitingForScene = visual && obs.modality !== 'vision'
    const planOnly = defining && conversation && s.action === 'voice'
    const value = waitingForScene || planOnly ? 'unknown' : c.value
    const progress = this.workflows.step(runId, s.spec, {
      ...sample, value, minInterruptionSeconds: s.sampling?.minInterruptionSeconds,
    }, s)
    s.toolId = progress.toolId
    s.progress = progress
    let action: ServiceAction | undefined
    verdict.decision = progress.status === 'stale' ? 'ignore' : 'wait'
    verdict.harness = waitingForScene || planOnly ? '记录计划，等待独立的新证据' :
      progress.status === 'stale' ? '按采集时间复核迟到反证，不补发动作' :
      c.deliveryAllowed === false ? '保留观测，必要性复核未通过，保持静默' :
      value === 'no' ? '观察到反证，保持静默' : value === 'unknown' ? '现场证据不足，保持静默' :
        '尚未达到执行条件'
    const hintId = this.hintRun(s)
    const hint = state.get<ServiceAction>(actionPrefix + digest(hintId, 'voice'))
    if (hint && c.value === 'no') s.hintEpoch = (s.hintEpoch ?? 0) + 1
    if (hint && !hint.cancelled && !hint.deliveredAt && (c.value === 'no' || progress.fire)) {
      this.cancelAction(hint, withdrawals)
    }
    if (progress.fire) {
      s.state = 'completed'
      if (s.origin === 'latent' && initiativeLevel(state, s.actor, s.action) === 'quiet') {
        verdict.harness = '依据本人偏好，停止主动推送推断需求'
      } else {
        action = this.schedule(s, runId, traceId, at, obs, policy)
        verdict.decision = 'schedule'
        verdict.actionId = action.actionId
        verdict.harness = '条件已满足，生成交付任务，等待通道回执'
      }
    }
    if (c.hint && !hint && c.kind === 'sample' && value === 'unknown' && c.deliveryAllowed !== false &&
        progress.status === 'waiting' && s.spec.mode === 'once' && s.action === 'voice' && s.origin === 'agreement' &&
        visual && obs.modality === 'vision' &&
        (!s.conditionActor || (s.conditionActor === c.observedActor && obs.text.includes(s.conditionActor))) &&
        (obs.frameSummaries?.at(-1) || obs.text).includes(c.hint.quote) &&
        initiativeLevel(state, s.actor, 'voice') === 'eager' &&
        !this.actions().some(a => a.tentative && time - Date.parse(a.createdAt) < 300_000)) {
      action = this.schedule({ ...s, content: c.hint.text }, hintId, traceId, at, obs)
      action.tentative = true
      action.hintSource = obs.observationId
      state.set(actionPrefix + action.actionId, action)
      verdict.decision = 'schedule'
      verdict.actionId = action.actionId
      verdict.harness = '当前迹象支持一次试探提醒，原条件仍未知，计量与完成状态不变'
    }
    state.set(prefix + id, s)
    this.audit(row)
    return action
  }

  private schedule(s: Service, runId: string, traceId: string, at: string, obs: ObserveInput, policy?: DeliveryPolicy, related?: Service): ServiceAction {
    const { events, units, facts, state } = this.deps
    const now = new Date(at)
    const actionId = digest(runId, s.action)
    // The learned preference cannot establish a recipient, permission or need.
    const switchToPrivate = policy && s.action === policy.baseline && policy.actor === s.actor &&
      s.actor === this.owner && s.deliveryChoice === 'flexible' && ownerChannel(this.deps.principal) &&
      Math.floor(now.getUTCHours() / 4) === policy.bucket
    const route = switchToPrivate ? 'message' : s.action
    const report = route === 'report' ? prepareReport(state, related ?? s, obs, this.observations.coverage(), Boolean(related)) : undefined
    const event = events.upsert({ eventKey: 'service-' + runId, title: s.goal, context: s.condition,
      participants: [s.subject, s.actor], facts: [{ kind: 'need', text: s.reason, observationIds: s.evidenceIds }] }, now)
    const channel = esp32Channel()
    channel.address.requireAutonomous = 'true'
    const { unit, facts: written } = rebuildUnit(facts, units, { event, now, services: [{
      serviceKey: actionId, subject: s.goal, text: s.content, dueAt: at, observationIds: report?.report.sources ?? s.evidenceIds,
      interruptionPolicy: 'direct', delivery: s.action === 'report' ? 'ticket' : 'notify',
      ...(route === 'voice' ? { channels: [channel], speech: s.content, speechMode: 'verbatim' as const }
        : { audience: 'owner_private' as const, channels: [ownerChannel(this.deps.principal)!] }),
    }] })
    const factId = written[0]!.id
    if (report) facts.update(factId, { reportId: actionId, evidence: report.instructions }, now)
    const action: ServiceAction = { actionId, traceId, actor: s.actor, serviceId: s.serviceId, action: route,
      ...(report ? { report: report.report } : {}), ...(switchToPrivate ? { policyId: policy.policyId } : {}),
      ...(obs.modality === 'vision' && s.action === 'voice' && (obs.frameTimes || s.visualWatch)
        ? { visualExpiresAt: new Date(now.getTime() + VISUAL_DELIVERY_WINDOW_MS).toISOString() } : {}),
      factId, unitId: unit.id, runId, status: 'scheduled', createdAt: at, outboxIds: [] }
    state.set(actionPrefix + actionId, action)
    state.set(factPrefix + factId, actionId)
    return action
  }

  private cancel(s: Service, withdrawals: string[]) {
    this.workflows.reset([s.serviceId, s.revision, s.run].join('-'))
    for (const a of this.actions()) {
      if (a.serviceId === s.serviceId) this.cancelAction(a, withdrawals)
    }
  }

  private cancelAction(a: ServiceAction, withdrawals: string[]) {
    if (a.cancelled || a.deliveredAt) return
    const { state, units, facts } = this.deps
    state.set(actionPrefix + a.actionId, { ...a, cancelled: true })
    withdrawals.push(...a.outboxIds)
    cancelUnit(facts, units, a.unitId)
  }

  private control(s: Service, kind: 'stop' | 'skip' | 'resume' | 'adopt' | 'crystallize',
    row: Audit, withdrawals: string[], actionId?: string): ServiceAction | undefined {
    const { state } = this.deps
    let adopted: ServiceAction | undefined
    if (kind === 'adopt') {
      const a = state.get<ServiceAction>(actionPrefix + actionId)
      if (!a || a.serviceId !== s.serviceId || !a.deliveredAt || a.adopted) return
      adopted = { ...a, adopted: true }
      adoptReport(state, adopted)
      state.set(actionPrefix + actionId, adopted)
      recordInitiativeFeedback(state, adopted, 'positive')
    }
    if (kind === 'stop' || kind === 'skip') {
      if (s.state === 'stopped') return
      s.state = kind === 'stop' ? 'stopped' : 'skipped'
      this.cancel(s, withdrawals)
    } else if (kind === 'resume') {
      if (s.state !== 'paused' && s.state !== 'stopped') return
      if (s.evidenceIds.some(e => state.get(revoked + e))) return
      s.state = 'active'
      s.run++
      s.runStartedAt = row.at
      s.progress = undefined
      s.reason = '已恢复观察'
    } else if (s.state !== 'stopped' && (kind === 'crystallize' ||
        this.actions().filter(a => a.serviceId === s.serviceId && a.adopted && a.runId.startsWith(s.serviceId + '-' + s.revision + '-')).length >= 2)) {
      const tool = this.workflows.crystallize(s.spec, s)
      s.toolId = tool.toolId
      this.audit({ ...row, kind: 'generated', reason: '工具差异测试通过 ' + tool.testsPassed + ' 项' })
    }
    if (Date.parse(row.at) > Date.parse(s.lastAt)) s.lastAt = row.at
    state.set(prefix + s.serviceId, s)
    this.audit(row)
    return adopted
  }

  command(id: string, kind: 'stop' | 'skip' | 'resume' | 'adopt' | 'crystallize', actionId?: string) {
    const { state, host } = this.deps
    const s = state.get<Service>(prefix + id)
    if (!s) throw new Error('未知服务')
    const withdrawals: string[] = []
    const adopted = state.transaction(() => {
      if (kind === 'stop' && s.state !== 'stopped' && s.state !== 'paused')
        recordOfferFeedback(state, s.actor, s.action, 'stop-' + id + '-' + s.revision + '-' + s.run, false)
      return this.control({ ...s }, kind,
        { at: new Date().toISOString(), kind, serviceId: id, reason: '面板操作' }, withdrawals, actionId)
    })
    for (const key of withdrawals) host.outbox?.withdraw(key)
    if (adopted) void this.deps.client.recordTraceReaction(adopted.traceId, {
      kind: 'material_used', polarity: 'positive', actor: s.actor, action: adopted.action, serviceId: id,
      actionId: adopted.actionId, eventId: 'used-' + adopted.actionId,
    }).catch(() => undefined)
  }

  revoke(sourceId: string) {
    const { state, host } = this.deps
    const at = new Date().toISOString()
    const withdrawals: string[] = []
    state.transaction(() => {
      state.set(revoked + sourceId, true)
      for (const o of this.list<Offer>(offerKey)) if (o.sourceId === sourceId) state.set(offerKey + o.id, undefined)
      this.observations.forget(sourceId)
      forgetSource(state, sourceId)
      state.set(historyKey, (state.get<ObserveInput[]>(historyKey) ?? []).filter(o => o.observationId !== sourceId))
      const affected = new Set(state.get<{ supportingRuns?: string[] }>(seenKey(sourceId))?.supportingRuns)
      const actions = this.actions()
      for (const s of this.services()) {
        if (s.evidenceIds.includes(sourceId)) {
          this.control({ ...s }, 'stop', { at, kind: 'stop', serviceId: s.serviceId, reason: '服务依据已撤回' }, withdrawals)
          continue
        }
        // Removing a supporting sample invalidates its run, not the agreement.
        // Do not re-arm a completed delivery or disturb a later independent run.
        const runId = [s.serviceId, s.revision, s.run].join('-')
        if (!affected.has(runId) || (s.state !== 'active' && s.state !== 'completed') ||
          actions.some(a => a.runId === runId && a.deliveredAt)) continue
        this.workflows.reset(runId)
        state.set(prefix + s.serviceId, { ...s, state: 'active', progress: undefined,
          run: s.run + 1, runStartedAt: at, lastAt: at })
        this.audit({ at, serviceId: s.serviceId, kind: 'withdraw', reason: '计量依据已撤回，等待新一轮观察' })
      }
      for (const action of actions) {
        if ((affected.has(action.runId) || action.hintSource === sourceId || action.report?.sources.includes(sourceId)) &&
          !state.get<ServiceAction>(actionPrefix + action.actionId)?.cancelled)
          this.cancelAction(action, withdrawals)
      }
    })
    for (const id of withdrawals) host.outbox?.withdraw(id)
  }

  postObservation(obs: ObserveInput, minMs: number, maxMs: number) {
    const now = Date.parse(obs.occurredAt)
    const eligible = this.actions().filter(a => {
      if (!a.deliveredAt || a.action !== 'voice') return false
      const delta = now - Date.parse(a.deliveredAt)
      return delta >= minMs && delta <= maxMs
    })
    if (eligible.length !== 1) return
    const { actionId, actor, serviceId, action, traceId } = eligible[0]!
    const key = 'kairos-service:post:' + actionId
    if (this.deps.state.get(key)) return
    this.deps.state.set(key, true)
    void this.deps.client.recordTraceReaction(traceId, {
      eventId: 'post-' + actionId, actionId, actor, serviceId, action,
      kind: 'post_intervention_observation', polarity: 'neutral', at: obs.occurredAt, text: obs.text.slice(0, 160),
    }).catch(() => this.deps.state.set(key, undefined))
  }

  receipt(outboxId: string, status: string, messageIds?: string[]) {
    const { state, client } = this.deps
    const a = actionFor(state, outboxId)
    if (!a) return false
    const { actor, action, actionId, serviceId, runId, traceId, ticketId } = a
    const at = new Date().toISOString()
    if (status === 'interrupted' && action !== 'voice') return false
    if (a.status === status || a.interrupted || a.deliveredAt || a.status === 'cancelled') return true
    // Outbox settlement is coarser than a device receipt. A later device receipt can still resolve uncertainty.
    if (action === 'voice' && a.status !== 'scheduled' && ['sent', 'channelGone', 'channelIgnored', 'withdrawn'].includes(status)) return true
    if (a.cancelled && status === 'interrupted') status = 'cancelled'
    const done = status === 'played' || (status === 'sent' && action !== 'voice')
    const result = { ...a, status, messageIds, ...(done ? { deliveredAt: at } : {}),
      ...(status === 'cancelled' ? { cancelled: true } : {}),
      ...(status === 'interrupted' ? { interrupted: true } : {}) }
    state.set(actionPrefix + actionId, result)
    const scope = { actionId, actor, serviceId, action }
    const eventId = digest(outboxId, status)
    void client.delivery({ ...scope, traceId, outboxId, runId, status, at, eventId, ticketId, messageIds,
      ...(action === 'voice' ? { playbackId: outboxId } : {}) }).catch(() => undefined)
    // A physical interruption only settles this playback. Explicit feedback controls the agreement.
    return true
  }
}
