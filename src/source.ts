import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { outboxDir } from './channel.ts'
import type { OutboundAttachment, RuntimeLike, SourceContextLike, TriggerLike } from './contracts.ts'
import { DUET_KIND } from './duet.ts'
import type { Fact, FactChannel, FactStore } from './facts.ts'
import { factChannels, factDelivery, primaryChannel } from './facts.ts'
import { MEMORY_HEALTH, MEMORY_KIND } from './kind.ts'
import { fillPrompt, hasPlaceholder, readPrompt } from './prompts.ts'
import { guardDelivery } from './safety.ts'
import type { UnitStore } from './units.ts'
import { unitAllowsDelivery } from './units.ts'
import type { AvailabilityStore } from './availability.ts'
import type { ReportStore } from './reports.ts'
import type { Principal } from './audience.ts'
import { isDeliverable, resolveDeliveryChannels } from './audience.ts'

export interface WatchOptions {
  ctx: SourceContextLike
  facts: FactStore
  signal: AbortSignal
  intervalMs?: number
  /** Optional in unit-less deployments; when present, stale/cancelled units pause their child actions. */
  units?: UnitStore
  /** Maximum length of the one-sentence text sent to a voice endpoint. */
  voiceMaxChars?: number
  /** Needed only by facts whose interruption policy is `sense`; the Router must choose the channel. */
  host?: Pick<RuntimeLike, 'masterId' | 'sessions'>
  /** User-wide busy periods. While busy, no user-visible reminder is delivered. */
  availability?: AvailabilityStore
  /** Report versions are registered when a report Ticket completes. */
  reports?: ReportStore
  /** Read-only workspace shown to the Router when it plans proactive work. */
  workspaceDir?: string
  /** Kairos data root. Ticket attachments are copied under data/work so the Feishu bridge can serve them. */
  dataDir?: string
  /** Owner binding used to resolve private delivery at send time. */
  principal?: Principal
}

export function factThreadKey(fact: Fact): string { return `${MEMORY_KIND}:fact:${fact.id}` }

export function factChannel(ctx: SourceContextLike, fact: Fact): FactChannel {
  return primaryChannel(fact) ?? { source: MEMORY_KIND, thread: factThreadKey(fact), address: { dir: outboxDir(ctx.deployment.stateDir) } }
}

export const DEFAULT_TICKET_TEMPLATE = [
  '记忆事实已到期：{{subject}}',
  '{{text}}',
  '',
  '请把它当作一项可实现的工作：准备一份可交付物（文档、清单或材料），写入当前任务目录，并在报告中给出结果。不要只回复提醒。',
  '{{event}}',
].join('\n')

/** The Trigger a due fact becomes: no human sender, one Thread per fact, and the fact's text as the work request. */
export function factTrigger(ctx: SourceContextLike, fact: Fact, template?: string): TriggerLike {
  const thread = { source: MEMORY_KIND, id: `fact:${fact.id}` }
  const chosen = template !== undefined && hasPlaceholder(template, 'subject') ? template : DEFAULT_TICKET_TEMPLATE
  const text = fillPrompt(chosen, {
    subject: fact.subject,
    text: fact.text,
    event: fact.eventId === undefined ? '' : `关联事件 id=${fact.eventId}；如事件已被更新/解决，请先核对再执行。`,
  })
  return {
    id: `${MEMORY_KIND}:${fact.id}:${fact.updatedAt}`,
    source: MEMORY_KIND,
    threads: [thread],
    actor: { source: MEMORY_KIND, id: '' },
    human: false,
    at: new Date().toISOString(),
    text,
    channel: factChannel(ctx, fact),
    meta: { factId: fact.id, kind: fact.kind, subject: fact.subject, ...(fact.dueAt === undefined ? {} : { dueAt: fact.dueAt }), ...(fact.eventId === undefined ? {} : { eventId: fact.eventId }), deliverable: true },
  }
}

function describe(ctx: SourceContextLike, fact: Fact, status: string): void {
  ctx.threads.describe(factThreadKey(fact), {
    label: `记忆：${fact.subject}`,
    facts: {
      subject: { label: { zh: '事实', en: 'Fact' }, value: fact.subject },
      status: { label: { zh: '状态', en: 'Status' }, value: status },
      ...(fact.dueAt === undefined ? {} : { due: { label: { zh: '到期', en: 'Due' }, value: fact.dueAt } }),
    },
  })
}

/** Hands one fact to the Engine, records the outcome, and publishes the Thread description the panel shows. */
export async function emitFact(ctx: SourceContextLike, facts: FactStore, fact: Fact, template?: string): Promise<'stored' | 'duplicate' | 'filtered'> {
  const guard = guardDelivery(factDelivery(fact), `${fact.subject}\n${fact.text}`)
  if (guard.blocked) {
    facts.update(fact.id, {
      status: 'cancelled',
      evidence: `${fact.evidence ?? ''}\n[安全策略] 到期时命中“${guard.reason}”，未进入 Eval。`.trim(),
    })
    ctx.notify({
      id: `kairos-blocked:${fact.id}`,
      channel: factChannel(ctx, fact),
      text: `提醒：${fact.subject}\n该操作涉及${guard.reason}，Kairos 不会自动执行。如确需办理，请你本人确认后再操作。`,
      kind: 'notice',
    })
    describe(ctx, fact, '已按安全策略拦截')
    return 'filtered'
  }
  const result = await ctx.receive(factTrigger(ctx, fact, template))
  if (result === 'stored' || result === 'duplicate') {
    facts.markEmitted(fact.id)
    describe(ctx, fact, result === 'duplicate' ? '已交给 Router（重复投递）' : '已交给 Router 评估')
  } else {
    facts.attempt(fact.id)
    ctx.report(MEMORY_HEALTH, { state: 'paused', detail: `记忆事实“${fact.subject}”未进入 Eval（Source 未监听或被准入规则忽略）；检查 Source 开关与 Policy 的“记忆事实”行。` })
  }
  return result
}

const NOTIFIED_PREFIX = 'kairos-memory:notified:'

export function reminderText(fact: Fact): string {
  const head = `提醒：${fact.subject}`
  return fact.text === fact.subject ? head : `${head}\n${fact.text}`
}

const VOICE_CHANNEL = 'kairos-esp32'
const DEFAULT_VOICE_MAX_CHARS = 60

/** Voice gets one short sentence; text channels keep the full reminder. */
export function speechText(fact: Fact, maxChars = DEFAULT_VOICE_MAX_CHARS): string {
  const raw = (fact.speech?.trim() || fact.subject.trim()).replace(/\s+/g, ' ')
  const chars = Array.from(raw)
  if (chars.length <= maxChars) return raw
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

function textForChannel(fact: Fact, channel: FactChannel, maxChars: number): string {
  const voice = channel.source === VOICE_CHANNEL || channel.source === DUET_KIND
  return voice ? speechText(fact, maxChars) : reminderText(fact)
}

export type NotifyResult = 'sent' | 'failed' | 'skipped'

/**
 * Sends a pure reminder straight to the fact Channel. It deliberately does not call `ctx.receive`: reminders are not work
 * requests, so they do not enter Policy, Eval, attention, or the Ticket pipeline. The state key plus the stable message ID
 * make a restart or Outbox retry send at most one file.
 */
function reminderStateKey(factId: string, channelIndex: number): string {
  return channelIndex === 0 ? `${NOTIFIED_PREFIX}${factId}` : `${NOTIFIED_PREFIX}${factId}:${channelIndex}`
}

/**
 * Sends one pure reminder to every channel on the fact. Each channel is idempotent on its own key, so a partial Outbox
 * failure retries only the destination that failed; the fact is marked emitted only after the whole fanout succeeds.
 */
export function notifyFact(ctx: SourceContextLike, facts: FactStore, fact: Fact, voiceMaxChars = DEFAULT_VOICE_MAX_CHARS, principal?: Principal): NotifyResult {
  const current = facts.get(fact.id)
  if (!current || current.status === 'cancelled') return 'skipped'
  if (current.status === 'done') return 'sent'
  const channels = factChannels(current)
  let targets: FactChannel[]
  try {
    targets = resolveDeliveryChannels(current, principal, channels, factChannel(ctx, current))
  } catch (error) {
    facts.attempt(current.id)
    ctx.report(MEMORY_HEALTH, { state: 'error', detail: `提醒“${current.subject}”未投递：${String(error)}` })
    return 'failed'
  }
  let pending = 0
  let sent = 0
  for (const [index, channel] of targets.entries()) {
    if (ctx.state.get<boolean>(reminderStateKey(current.id, index))) continue
    pending += 1
    try {
      const attachments = (current.attachments ?? [])
        .filter(path => { try { return statSync(path).isFile() } catch { return false } })
        .slice(0, MAX_ATTACHMENTS)
        .map(path => ({ path, name: basename(path) }))
      ctx.notify({
        id: index === 0 ? `kairos-reminder:${current.id}` : `kairos-reminder:${current.id}:${index}`,
        channel,
        text: textForChannel(current, channel, voiceMaxChars),
        kind: 'notice',
        ...(attachments.length === 0 ? {} : { attachments }),
      })
      ctx.state.set(reminderStateKey(current.id, index), true)
      sent += 1
    } catch (error) {
      facts.attempt(current.id)
      ctx.report(MEMORY_HEALTH, { state: 'error', detail: `提醒“${current.subject}”发送失败：${String(error)}` })
      return 'failed'
    }
  }
  if (pending === 0) {
    facts.markEmitted(current.id)
    describe(ctx, current, '已直接提醒')
    return 'sent'
  }
  if (sent > 0) {
    facts.markEmitted(current.id)
    describe(ctx, current, targets.length > 1 ? `已直接提醒（${targets.length} 个渠道）` : '已直接提醒')
  }
  return 'sent'
}

const DELIVERED_PREFIX = 'kairos-memory:delivered:'

/** The ticket fields this Source reads to report a finished deliverable: assigned by the upstream domain, read structurally. */
interface CompletedTicket {
  id: string
  ended?: { outcome?: string }
  assignments?: { report?: { summary?: string } }[]
  execution?: { directory?: string }
}

const DELIVERABLE_EXTENSIONS = new Set(['.md', '.txt', '.csv', '.html', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.png', '.jpg', '.jpeg', '.webp', '.gif'])
const MAX_ATTACHMENTS = 5
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_ATTACHMENT_DEPTH = 2

/**
 * Finds documents, tables and images a Worker left in its ticket directory. It skips helper code and temporary files on
 * purpose: the point is to send what a person asked for, not every artifact a working directory happens to contain.
 */
function collectAttachments(directory: string | undefined): OutboundAttachment[] {
  if (directory === undefined) return []
  const found: OutboundAttachment[] = []
  const walk = (dir: string, depth: number): void => {
    if (found.length >= MAX_ATTACHMENTS || depth > MAX_ATTACHMENT_DEPTH) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= MAX_ATTACHMENTS) return
      if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue
      if (entry.name === 'node_modules' || entry.name === 'tmp') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < MAX_ATTACHMENT_DEPTH) walk(path, depth + 1)
        continue
      }
      if (!entry.isFile() || !DELIVERABLE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
      try {
        if (statSync(path).size > MAX_ATTACHMENT_BYTES) continue
      } catch {
        continue
      }
      found.push({ path, name: basename(path) })
    }
  }
  walk(directory, 0)
  return found.sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * Delivers a finished ticket's result to the conversation that started it, at most once.
 *
 * The main Session owns the normal `orchestrator_reply` path. This Source-level notice is the fallback for a Ticket that
 * ended on its own: the Channel belongs to this Source, so it can report the completion where the fact was spoken, without
 * asking the Engine for new authority. The Outbox still applies retries and idempotency, and `fileChannel` writes one file.
 */
function stageAttachments(attachments: OutboundAttachment[], ticketId: string, dataDir?: string): OutboundAttachment[] {
  if (dataDir === undefined) return attachments
  const targetDir = join(dataDir, 'work', 'kairos-results', ticketId)
  mkdirSync(targetDir, { recursive: true })
  return attachments.map((attachment, index) => {
    const target = join(targetDir, `${String(index + 1).padStart(2, '0')}-${basename(attachment.path)}`)
    copyFileSync(attachment.path, target)
    return { ...attachment, path: target }
  })
}

export function deliverCompleted(ctx: SourceContextLike, fact: Fact, reports?: ReportStore, dataDir?: string, principal?: Principal): void {
  const thread = ctx.threads.get(factThreadKey(fact)) as { subscriptions?: string[] } | undefined
  const ticketIds = thread?.subscriptions ?? []
  if (ticketIds.length === 0) return
  const trigger = ctx.triggers.latest(factThreadKey(fact)) as TriggerLike | undefined
  if (!trigger?.channel) return
  let destination: FactChannel
  try {
    // A completed ticket is a deliverable. Even if the ticket inherited the origin group as its
    // fallback channel, never publish the result back to that group unless the user explicitly
    // approved a group audience. The private DM path is the safe default and fails closed when
    // no owner binding exists.
    const resultAudience = principal !== undefined && isDeliverable(fact) && fact.audience !== 'owner_approved_group'
      ? { ...fact, audience: 'owner_private' as const }
      : fact
    destination = resolveDeliveryChannels(resultAudience, principal, [trigger.channel])[0] as FactChannel
  } catch (error) {
    ctx.report(MEMORY_HEALTH, { state: 'error', detail: `完成结果“${fact.subject}”未投递：${String(error)}` })
    return
  }
  for (const id of ticketIds) {
    if (ctx.state.get<boolean>(`${DELIVERED_PREFIX}${id}`)) continue
    const ticket = ctx.tickets.get(id) as CompletedTicket | undefined
    const summary = ticket?.assignments?.at(-1)?.report?.summary
    if (ticket?.ended?.outcome !== 'completed' || !summary) continue
    const attachments = stageAttachments(collectAttachments(ticket?.execution?.directory), ticket.id, dataDir)
    if (reports !== undefined && fact.reportId !== undefined && attachments[0] !== undefined) {
      reports.record({
        id: fact.reportId,
        title: fact.subject,
        path: attachments[0].path,
        summary,
        ...(trigger.channel.thread === undefined ? {} : { thread: trigger.channel.thread }),
        workerId: ticket.id,
      })
    }
    ctx.notify({
      id: `kairos-result:${ticket.id}`,
      channel: destination,
      text: summary,
      kind: 'reply',
      ticketId: ticket.id,
      ...(attachments.length === 0 ? {} : { attachments }),
    })
    ctx.state.set(`${DELIVERED_PREFIX}${id}`, true)
    describe(ctx, fact, '已完成，结果已交付')
  }
}

const DELIVERY_DECISION_PREFIX = 'kairos-memory:delivery-decision:'
const DELIVERY_PLAN_PREFIX = 'kairos-memory:delivery-plan:'
const DELIVERY_DECISION_RETRY_MS = 5 * 60_000

/**
 * A due reminder with interruptionPolicy=sense is not sent yet. The Router gets one chance to inspect the environment
 * and call kairos_fact_deliver; the marker prevents a 2-second poll loop from prompting repeatedly while that turn runs.
 */
export function planDecisionPrompt(fact: Fact, availability?: string, workspaceDir?: string, reports?: ReportStore): string {
  return [
    '一条主动服务已经到期。现在不是直接提醒，而是做一次“提醒 / 生成交付物 / 跳过”的计划决策。',
    `事实 id=${fact.id}`,
    `标题：${fact.subject}`,
    `完整内容：${fact.text}`,
    ...(availability === undefined ? [] : ['', '## 用户可用性', availability]),
    ...(workspaceDir === undefined || workspaceDir === '' ? [] : [`只读工作区：${workspaceDir}`, '先用 kairos_workspace_search 查是否已有现成材料。']),
    ...(reports === undefined ? [] : ['', '## 已有报告', reports.list().slice(0, 8).map(report => `- ${report.id}：${report.title} v${report.currentVersion}`).join('\n') || '无']),
    '',
    '决策规则：',
    '1. 工作区已有合适材料：先用 kairos_report_record 登记文件（id 可用本事实 id），再用 kairos_fact_deliver，mode="text"，并把 reportId 随消息发给用户；不要重复生成。',
    '2. 没有合适材料且值得做：用 kairos_work_request，factId 用本事实；subject/text 写清楚交付物和验收标准；reportId 可用本事实 id；这是唯一建 Worker 任务的入口。',
    '3. 不值得做或用户已不需要：用 kairos_fact_cancel 取消本事实。',
    '4. 用户明确说“到时候提醒我”且不需要交付物：用 kairos_fact_deliver 选择 text/voice。',
    '不要伪造工作区内容；不要为了走流程而建单。',
  ].join('\n')
}

export function deliveryDecisionPrompt(fact: Fact, availability?: string): string {
  return [
    '一条提醒已经到期，需要先判断当前环境，再决定用文字还是语音投递。',
    `事实 id=${fact.id}`,
    `标题：${fact.subject}`,
    `完整内容：${fact.text}`,
    `语音候选：${speechText(fact)}`,
    ...(availability === undefined || availability === '' ? [] : ['', '## 用户可用性', availability]),
    '',
    '请调用 kairos_device_sense 做一次有边界的多模态观察，然后调用 kairos_fact_deliver 完成投递决策。',
    '快速策略：画面是会议室/多人或有人说话时，mode="text"；摄像头被遮挡、黑图、unknown 或明显独处且安静时，mode="voice"。',
    '本次 demo 以摄像头遮挡 → 语音为默认回退，但不要编造没有看到的画面。',
    '不要直接回复用户；先完成投递决策。',
  ].join('\n')
}

function decisionKey(fact: Fact): string {
  return `${DELIVERY_DECISION_PREFIX}${fact.id}:${fact.dueAt ?? fact.updatedAt}`
}

function planKey(fact: Fact): string {
  return `${DELIVERY_PLAN_PREFIX}${fact.id}:${fact.dueAt ?? fact.updatedAt}`
}

async function promptPlanDecision(
  ctx: SourceContextLike,
  host: Pick<RuntimeLike, 'masterId' | 'sessions'>,
  fact: Fact,
  availability?: string,
  workspaceDir?: string,
  reports?: ReportStore,
): Promise<boolean> {
  const key = planKey(fact)
  const promptedAt = ctx.state.get<number>(key)
  if (promptedAt !== undefined && Date.now() - promptedAt < DELIVERY_DECISION_RETRY_MS) return false
  try {
    await host.sessions.prompt(host.masterId, `kairos-plan:${fact.id}:${fact.dueAt ?? fact.updatedAt}`, planDecisionPrompt(fact, availability, workspaceDir, reports), 'queue')
    ctx.state.set(key, Date.now())
    describe(ctx, fact, '等待 Router 选择提醒、建单或跳过')
    return true
  } catch (error) {
    ctx.report(MEMORY_HEALTH, { state: 'error', detail: `主动服务“${fact.subject}”的计划决策未能唤起 Router：${String(error)}` })
    return false
  }
}

async function promptDeliveryDecision(
  ctx: SourceContextLike,
  host: Pick<RuntimeLike, 'masterId' | 'sessions'>,
  fact: Fact,
  availability?: string,
): Promise<boolean> {
  const key = decisionKey(fact)
  const promptedAt = ctx.state.get<number>(key)
  if (promptedAt !== undefined && Date.now() - promptedAt < DELIVERY_DECISION_RETRY_MS) return false
  try {
    await host.sessions.prompt(host.masterId, `kairos-delivery:${fact.id}:${fact.dueAt ?? fact.updatedAt}`, deliveryDecisionPrompt(fact, availability), 'queue')
    ctx.state.set(key, Date.now())
    describe(ctx, fact, '等待 Router 感知并选择投递渠道')
    return true
  } catch (error) {
    ctx.report(MEMORY_HEALTH, { state: 'error', detail: `提醒“${fact.subject}”的投递决策未能唤起 Router：${String(error)}` })
    return false
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

export async function watchMemory({ ctx, facts, units, signal, intervalMs = 2_000, voiceMaxChars = DEFAULT_VOICE_MAX_CHARS, host, availability, reports, workspaceDir, dataDir, principal }: WatchOptions): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    try {
      if (availability !== undefined && availability.busy().length > 0) {
        ctx.report(MEMORY_HEALTH, { state: 'ready', detail: `用户忙碌，提醒延后至 ${availability.nextAvailableAt()}` })
        await delay(intervalMs, signal)
        continue
      }
      if (!ctx.configured()) {
        ctx.report(MEMORY_HEALTH, { state: 'starting', detail: '等待部署配置（dataDir）' })
      } else if (ctx.config<Record<string, never>>(MEMORY_KIND) === undefined) {
        ctx.report(MEMORY_HEALTH, { state: 'starting', detail: '记忆 Source 未启用' })
      } else {
        const all = facts.list()
        const due = facts.due()
        const ticketTemplate = await readPrompt(ctx.deployment.configDir ?? ctx.deployment.stateDir, 'ticket')
        for (const fact of due) {
          if (signal.aborted) break
          const unit = fact.unitId === undefined ? undefined : units?.get(fact.unitId)
          if (unit !== undefined && !unitAllowsDelivery(unit)) continue
          if (factDelivery(fact) === 'notify') {
            if (fact.interruptionPolicy === 'sense' && host !== undefined) {
              await promptDeliveryDecision(ctx, host, fact, availability?.render())
            } else if (fact.interruptionPolicy === 'plan' && host !== undefined) {
              await promptPlanDecision(ctx, host, fact, availability?.render(), workspaceDir, reports)
            } else {
              notifyFact(ctx, facts, fact, voiceMaxChars, principal)
            }
          } else await emitFact(ctx, facts, fact, ticketTemplate)
        }
        for (const fact of facts.list().filter(item => item.status === 'done')) {
          if (signal.aborted) break
          const unit = fact.unitId === undefined ? undefined : units?.get(fact.unitId)
          if (unit !== undefined && !unitAllowsDelivery(unit)) continue
          deliverCompleted(ctx, fact, reports, dataDir, principal)
        }
        const waiting = facts.list().filter(fact => fact.status === 'waiting').length
        ctx.report(MEMORY_HEALTH, { state: 'ready', detail: `${all.length} 条事实，${waiting} 条在等条件` })
      }
    } catch (error) {
      ctx.report(MEMORY_HEALTH, { state: 'error', detail: String(error) })
    }
    await delay(intervalMs, signal)
  }
}
