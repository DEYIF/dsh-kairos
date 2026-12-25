import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { outboxDir } from './channel.ts'
import type { OutboundAttachment, RuntimeLike, SourceContextLike, TriggerLike } from './contracts.ts'
import { DUET_KIND } from './duet.ts'
import type { Fact, FactChannel, FactStore } from './facts.ts'
import { factChannels, factDelivery, primaryChannel } from './facts.ts'
import { bindOutbox } from './service-delivery.ts'
import { reportStep, serviceForFact } from './report-workflow.ts'
import { reportWorker, type WorkerTicket } from './workers.ts'
import { MEMORY_HEALTH, MEMORY_KIND } from './kind.ts'
import { fillPrompt, hasPlaceholder, readPrompt } from './prompts.ts'
import { guardDelivery } from './safety.ts'
import type { UnitStore } from './units.ts'
import { unitAllowsDelivery } from './units.ts'
import type { AvailabilityStore } from './availability.ts'
import type { ReportStore } from './reports.ts'
import type { Principal } from './audience.ts'
import { isDeliverable, resolveDeliveryChannels } from './audience.ts'
import { DEFAULT_TIME_ZONE } from './time.ts'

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

export function factThreadKey(fact: Pick<Fact, 'id'>): string { return `${MEMORY_KIND}:fact:${fact.id}` }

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
    text: fact.reportId && fact.evidence && serviceForFact(ctx.state, fact.id)?.report
      ? [fact.text, fact.evidence].join('\n') : fact.text,
    event: fact.eventId === undefined ? '' : `关联事件 id=${fact.eventId}；如事件已被更新/解决，请先核对再执行。`,
  })
  return {
    id: `${MEMORY_KIND}:${fact.id}:${fact.deliveryVersion ?? fact.updatedAt}`,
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

function describe(ctx: SourceContextLike, fact: Pick<Fact, 'id' | 'subject' | 'dueAt'>, status: string): void {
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
  if (!facts.get(fact.id)) return 'filtered'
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
  const trigger = factTrigger(ctx, fact, template)
  const result = await ctx.receive(trigger)
  const current = facts.get(fact.id)
  if (current === undefined || current.status === 'cancelled' || current.deliveryVersion !== fact.deliveryVersion) return result
  if (result === 'stored' || result === 'duplicate') {
    reportStep(ctx.state, fact.id, 'request', 'ticket_pending', { triggerId: trigger.id })
    facts.markEmitted(fact.id)
    describe(ctx, fact, result === 'duplicate' ? '已交给 Router（重复投递）' : '已交给 Router 评估')
  } else {
    reportStep(ctx.state, fact.id, undefined, 'ticket_filtered')
    facts.attempt(fact.id)
    ctx.report(MEMORY_HEALTH, { state: 'paused', detail: `记忆事实“${fact.subject}”未进入 Eval（Source 未监听或被准入规则忽略）；检查 Source 开关与 Policy 的“记忆事实”行。` })
  }
  return result
}

const NOTIFIED_PREFIX = 'kairos-memory:notified:'

function withoutRelativeLead(text: string): string {
  return text.trim().replace(/^(?:再)?(?:[0-9一二两三四五六七八九十半百]+\s*(?:个)?(?:秒(?:钟)?|分(?:钟)?|小?时|天|周|个月)(?:以|之)?后|稍后|待会儿?|今天|明天|后天|下周)\s*[，,、：:]?\s*/, '')
}

function scheduledReminderText(fact: Fact, maxChars?: number): string | undefined {
  const time = fact.eventTime ?? fact.dueDetails?.at
  if (time === undefined || (fact.attachments?.length ?? 0) > 0) return undefined
  const eventAt = new Date(time)
  if (!Number.isFinite(eventAt.getTime())) return undefined
  const when = new Intl.DateTimeFormat('zh-HK', {
    timeZone: fact.dueDetails?.timeZone ?? DEFAULT_TIME_ZONE,
    year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
    ...(eventAt.getUTCSeconds() === 0 ? {} : { second: '2-digit' }), hourCycle: 'h23',
  }).format(eventAt)
  const suffix = `，时间 ${when}。`
  const subject = withoutRelativeLead(fact.subject) || '日程'
  const boundedSubject = maxChars === undefined ? subject : shortenSpeech(subject, Math.max(1, maxChars - 3 - Array.from(suffix).length))
  return `提醒，${boundedSubject}${suffix}`
}

export function reminderText(fact: Fact): string {
  const timed = scheduledReminderText(fact)
  if (timed !== undefined) {
    const details = withoutRelativeLead(fact.text)
    return details === '' || details === withoutRelativeLead(fact.subject) ? timed : timed + '\n' + details
  }
  const head = `提醒：${fact.subject}`
  return fact.text === fact.subject ? head : `${head}\n${fact.text}`
}

const VOICE_CHANNEL = 'kairos-esp32'
const ESP32_NOTICE_TTL_MS = 5 * 60_000
const DEFAULT_VOICE_MAX_CHARS = 60

/** Voice gets one short sentence; text channels keep the full reminder. */
export function speechText(fact: Fact, maxChars = DEFAULT_VOICE_MAX_CHARS): string {
  if (fact.speechMode === 'verbatim' && fact.speech !== undefined) return fact.speech
  const timed = scheduledReminderText(fact, maxChars)
  return timed ?? shortenSpeech((fact.speech?.trim() || fact.subject.trim()).replace(/\s+/g, ' '), maxChars)
}

function shortenSpeech(text: string, maxChars: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return chars.slice(0, Math.max(0, maxChars - 1)).join('') + '…'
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
function reminderKey(fact: Fact, channelIndex: number): string {
  const version = fact.deliveryVersion === undefined ? '' : `:v${fact.deliveryVersion}`
  return `${fact.id}${version}${channelIndex === 0 ? '' : `:${channelIndex}`}`
}

export function withdrawFactReminders(fact: Fact, outbox: NonNullable<RuntimeLike['outbox']>): void {
  if (factDelivery(fact) !== 'notify') return
  // Owner-private delivery can add one destination before the configured non-IM channels.
  for (let index = 0; index <= factChannels(fact).length; index += 1) {
    outbox.withdraw(`kairos-reminder:${reminderKey(fact, index)}`)
  }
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
  const service = serviceForFact(ctx.state, current.id)
  if (service?.report) {
    reportStep(ctx.state, current.id, undefined, 'report_blocked')
    facts.cancel(current.id)
    return 'skipped'
  }
  if (service?.action === 'message' && (!principal || service.actor !== (principal.feishuUserId || principal.name || 'owner') ||
    !channels.some(c => principal.feishuUserId ? c.address.userId === principal.feishuUserId :
      Boolean(principal.feishuChatId) && c.address.chatId === principal.feishuChatId))) {
    facts.attempt(current.id)
    return 'failed'
  }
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
    const key = reminderKey(current, index)
    if (ctx.state.get<boolean>(NOTIFIED_PREFIX + key)) continue
    pending += 1
    try {
      const attachments = (current.attachments ?? [])
        .filter(path => { try { return statSync(path).isFile() } catch { return false } })
        .slice(0, MAX_ATTACHMENTS)
        .map(path => ({ path, name: basename(path) }))
      const expiresAt = channel.source === VOICE_CHANNEL && current.dueAt !== undefined
        ? new Date(Date.now() + ESP32_NOTICE_TTL_MS).toISOString()
        : undefined
      const outboxId = `kairos-reminder:${key}`
      if (!bindOutbox(ctx.state, current.id, outboxId)) return 'skipped'
      ctx.notify({
        id: outboxId,
        channel: expiresAt === undefined ? channel : { ...channel, address: { ...channel.address, expiresAt } },
        text: textForChannel(current, channel, voiceMaxChars),
        kind: 'notice',
        ...(attachments.length === 0 ? {} : { attachments }),
      })
      ctx.state.set(NOTIFIED_PREFIX + key, true)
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
const PENDING_COMPLETION_PREFIX = 'kairos-memory:pending-completion:'

type CompletionFact = Pick<Fact, 'id' | 'subject' | 'delivery' | 'audience' | 'reportId' | 'attachments' | 'dueAt'>

interface PendingCompletion extends Pick<CompletionFact, 'id' | 'subject' | 'delivery' | 'audience' | 'reportId'> {
  ticketIds: string[]
  channel?: FactChannel
}

interface CompletionThread {
  subscriptions?: string[]
  pending?: string[]
  evaluating?: unknown
}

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

function deliverTicketResults(ctx: SourceContextLike, fact: CompletionFact, ticketIds: readonly string[], origin: FactChannel | undefined,
  reports?: ReportStore, dataDir?: string, principal?: Principal): void {
  const service = serviceForFact(ctx.state, fact.id)
  if (service?.cancelled || service?.deliveredAt) return
  if (service?.report) {
    if (service.report.sources.some(id => ctx.state.get('kairos-service:revoked:' + id))) {
      reportStep(ctx.state, fact.id, undefined, 'source_revoked')
      return
    }
    if (fact.audience !== 'owner_private' || service.actor !== (principal?.feishuUserId || principal?.name || 'owner')
      || (!principal?.feishuUserId && !principal?.feishuChatId) || !origin ||
      !(principal.feishuUserId ? origin.address.userId === principal.feishuUserId : origin.address.chatId === principal.feishuChatId)) {
      reportStep(ctx.state, fact.id, undefined, 'recipient_unbound')
      return
    }
    const { triggerId, requestedAt } = service.report
    if (!triggerId || !requestedAt || !reports || fact.reportId !== service.actionId) {
      reportStep(ctx.state, fact.id, undefined, 'report_unbound')
      return
    }
    const tickets = ticketIds.map(id => ctx.tickets.get(id) as WorkerTicket | undefined)
      .filter((ticket): ticket is WorkerTicket => !!ticket && (!service.ticketId || ticket.id === service.ticketId))
    const worker = reportWorker(tickets, triggerId, Date.now(), requestedAt)
    if (!worker.ticketId) {
      reportStep(ctx.state, fact.id, undefined, worker.status)
      return
    }
    if (ctx.state.get<boolean>(DELIVERED_PREFIX + worker.ticketId)) return
    reportStep(ctx.state, fact.id, 'ticket', worker.status, { ticketId: worker.ticketId })
    ticketIds = [worker.ticketId]
    if (worker.status === 'worker_timeout') reportStep(ctx.state, fact.id, undefined, worker.status)
  }
  if (ticketIds.length === 0 || origin === undefined) return
  let destination: FactChannel
  try {
    // A completed ticket is a deliverable. Even if the ticket inherited the origin group as its
    // fallback channel, never publish the result back to that group unless the user explicitly
    // approved a group audience. The private DM path is the safe default and fails closed when
    // no owner binding exists.
    const resultAudience = principal !== undefined && isDeliverable(fact) && fact.audience !== 'owner_approved_group'
      ? { ...fact, audience: 'owner_private' as const }
      : fact
    destination = resolveDeliveryChannels(resultAudience, principal, [origin])[0] as FactChannel
  } catch (error) {
    ctx.report(MEMORY_HEALTH, { state: 'error', detail: `完成结果“${fact.subject}”未投递：${String(error)}` })
    return
  }
  for (const id of ticketIds) {
    if (ctx.state.get<boolean>(`${DELIVERED_PREFIX}${id}`)) continue
    const ticket = ctx.tickets.get(id) as CompletedTicket | undefined
    const summary = ticket?.assignments?.at(-1)?.report?.summary
    if (ticket?.ended?.outcome !== 'completed' || !summary) {
      if (ticket?.ended) reportStep(ctx.state, fact.id, undefined, 'worker_incomplete')
      continue
    }
    const attachments = stageAttachments(collectAttachments(ticket?.execution?.directory), ticket.id, dataDir)
    if (service?.report) {
      if (!attachments.length) {
        reportStep(ctx.state, fact.id, undefined, 'artifact_missing')
        continue
      }
      reportStep(ctx.state, fact.id, 'artifact', 'worker_ready')
    }
    if (reports !== undefined && fact.reportId !== undefined && attachments[0] !== undefined
      && !reports.get(fact.reportId)?.versions.some(version => version.workerId === ticket.id)) {
      reports.record({
        id: fact.reportId,
        title: fact.subject,
        path: attachments[0].path,
        summary,
        ...(origin.thread === undefined ? {} : { thread: origin.thread }),
        workerId: ticket.id,
      })
    }
    reportStep(ctx.state, fact.id, 'register', 'report_registered')
    const outboxId = `kairos-result:${ticket.id}`
    if (!bindOutbox(ctx.state, fact.id, outboxId, ticket.id)) continue
    ctx.notify({
      id: outboxId,
      channel: destination,
      text: summary,
      kind: 'reply',
      ticketId: ticket.id,
      ...(attachments.length === 0 ? {} : { attachments }),
    })
    reportStep(ctx.state, fact.id, 'outbox', 'outbox_queued')
    ctx.state.set(`${DELIVERED_PREFIX}${id}`, true)
    describe(ctx, fact, '结果已入队，等待通道回执')
  }
}

export function deliverCompleted(ctx: SourceContextLike, fact: Fact, reports?: ReportStore, dataDir?: string, principal?: Principal): void {
  const threadKey = factThreadKey(fact)
  const thread = ctx.threads.get(threadKey) as CompletionThread | undefined
  const ticketIds = thread?.subscriptions ?? []
  if (ticketIds.length === 0 && !serviceForFact(ctx.state, fact.id)?.report) return
  deliverTicketResults(ctx, fact, ticketIds, completionChannel(ctx, threadKey), reports, dataDir, principal)
}

function completionChannel(ctx: SourceContextLike, threadKey: string): FactChannel | undefined {
  return (ctx.triggers.latest(threadKey) as TriggerLike | undefined)?.channel
}

function canAddTickets(thread: CompletionThread | undefined): boolean {
  return Boolean(thread?.pending?.length || thread?.evaluating)
}

function outstandingTickets(ctx: SourceContextLike, ids: readonly string[]): string[] {
  return ids.filter(id => {
    if (ctx.state.get<boolean>(`${DELIVERED_PREFIX}${id}`)) return false
    const ticket = ctx.tickets.get(id) as CompletedTicket | undefined
    return ticket?.ended === undefined || ticket.ended.outcome === 'completed'
  })
}

/** Preserve only result delivery for work already accepted on this thread. Called in the Event deletion transaction. */
export function retainPendingCompletion(ctx: SourceContextLike, fact: Fact): void {
  const threadKey = factThreadKey(fact)
  const thread = ctx.threads.get(threadKey) as CompletionThread | undefined
  const ticketIds = outstandingTickets(ctx, thread?.subscriptions ?? [])
  if (ticketIds.length === 0 && !canAddTickets(thread)) return

  const channel = completionChannel(ctx, threadKey)
  const pending: PendingCompletion = {
    id: fact.id,
    subject: fact.subject,
    ticketIds,
    // The privacy rule only needs the classification. The original Fact text and attachment paths can be removed.
    ...(isDeliverable(fact) ? { delivery: 'ticket' } : {}),
    ...(fact.audience === undefined ? {} : { audience: fact.audience }),
    ...(fact.reportId === undefined ? {} : { reportId: fact.reportId }),
    ...(channel === undefined ? {} : { channel }),
  }
  ctx.state.set(`${PENDING_COMPLETION_PREFIX}${fact.id}`, pending)
}

function deliverDeletedEventResults(ctx: SourceContextLike, reports?: ReportStore, dataDir?: string, principal?: Principal): void {
  for (const key of ctx.state.keys(PENDING_COMPLETION_PREFIX)) {
    const pending = ctx.state.get<PendingCompletion>(key)
    if (pending === undefined) continue
    try {
      const threadKey = factThreadKey(pending)
      const thread = ctx.threads.get(threadKey) as CompletionThread | undefined
      const ticketIds = outstandingTickets(ctx, [...new Set([...pending.ticketIds, ...(thread?.subscriptions ?? [])])])
      const channel = pending.channel ?? completionChannel(ctx, threadKey)
      // Persist newly assigned Tickets before attempting delivery so failed sends can still find them on the next poll.
      if (pending.ticketIds.join() !== ticketIds.join() || channel !== pending.channel) {
        ctx.state.set(key, { ...pending, ticketIds, ...(channel === undefined ? {} : { channel }) })
      }
      deliverTicketResults(ctx, pending, ticketIds, channel, reports, dataDir, principal)
      if (thread !== undefined && !canAddTickets(thread) && outstandingTickets(ctx, ticketIds).length === 0) {
        ctx.state.set(key, undefined)
      }
    } catch (error) {
      ctx.report(MEMORY_HEALTH, { state: 'error', detail: `完成结果“${pending.subject}”未投递：${String(error)}` })
    }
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
    `调用 kairos_fact_deliver、kairos_work_request 或 kairos_fact_cancel 时，传入 deliveryVersion=${fact.deliveryVersion ?? 0}`,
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
    `调用 kairos_fact_deliver 时，传入 deliveryVersion=${fact.deliveryVersion ?? 0}`,
    `标题：${fact.subject}`,
    `完整内容：${fact.text}`,
    `语音候选：${speechText(fact)}`,
    ...(availability === undefined || availability === '' ? [] : ['', '## 用户可用性', availability]),
    '',
    '请调用 kairos_device_sense 做一次有边界的多模态观察，然后调用 kairos_fact_deliver 完成投递决策。',
    '快速策略：画面是会议室/多人或有人说话时，mode="text"；摄像头被遮挡、黑图、unknown 或明显独处且安静时，mode="voice"。',
    '如果 Sense 返回 offline、disabled 或 interrupted，使用已有的已授权文字渠道；有语音和文字需求时，请按实际可用性选择。',
    'no_content 表示这次采集没有语义内容。failed 表示采集失败，优先使用已有文字渠道。用本次观察判断环境，不要编造内容或引用旧观察冒充现场。',
    '不要直接回复用户；先完成投递决策。',
  ].join('\n')
}

function decisionKey(fact: Fact): string {
  return DELIVERY_DECISION_PREFIX + factDecisionKey(fact)
}

function planKey(fact: Fact): string {
  return DELIVERY_PLAN_PREFIX + factDecisionKey(fact)
}

function factDecisionKey(fact: Fact): string {
  const time = fact.dueAt ?? fact.updatedAt
  return fact.deliveryVersion === undefined ? `${fact.id}:${time}` : `${fact.id}:${time}:v${fact.deliveryVersion}`
}

async function promptPlanDecision(
  ctx: SourceContextLike,
  host: Pick<RuntimeLike, 'masterId' | 'sessions'>,
  facts: FactStore,
  fact: Fact,
  availability?: string,
  workspaceDir?: string,
  reports?: ReportStore,
): Promise<boolean> {
  const key = planKey(fact)
  const promptedAt = ctx.state.get<number>(key)
  if (promptedAt !== undefined && Date.now() - promptedAt < DELIVERY_DECISION_RETRY_MS) return false
  try {
    await host.sessions.prompt(host.masterId, 'kairos-plan:' + factDecisionKey(fact), planDecisionPrompt(fact, availability, workspaceDir, reports), 'queue', () => {
      if (facts.get(fact.id) === undefined) throw new Error('Fact was deleted')
    })
    if (facts.get(fact.id) === undefined) return false
    ctx.state.set(key, Date.now())
    describe(ctx, fact, '等待 Router 选择提醒、建单或跳过')
    return true
  } catch (error) {
    if (facts.get(fact.id) === undefined) return false
    ctx.report(MEMORY_HEALTH, { state: 'error', detail: `主动服务“${fact.subject}”的计划决策未能唤起 Router：${String(error)}` })
    return false
  }
}

async function promptDeliveryDecision(
  ctx: SourceContextLike,
  host: Pick<RuntimeLike, 'masterId' | 'sessions'>,
  facts: FactStore,
  fact: Fact,
  availability?: string,
): Promise<boolean> {
  const key = decisionKey(fact)
  const promptedAt = ctx.state.get<number>(key)
  if (promptedAt !== undefined && Date.now() - promptedAt < DELIVERY_DECISION_RETRY_MS) return false
  try {
    await host.sessions.prompt(host.masterId, 'kairos-delivery:' + factDecisionKey(fact), deliveryDecisionPrompt(fact, availability), 'queue', () => {
      if (facts.get(fact.id) === undefined) throw new Error('Fact was deleted')
    })
    if (facts.get(fact.id) === undefined) return false
    ctx.state.set(key, Date.now())
    describe(ctx, fact, '等待 Router 感知并选择投递渠道')
    return true
  } catch (error) {
    if (facts.get(fact.id) === undefined) return false
    ctx.report(MEMORY_HEALTH, { state: 'error', detail: `提醒“${fact.subject}”的投递决策未能唤起 Router：${String(error)}` })
    return false
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

export async function watchMemory({ ctx, facts, units, signal, intervalMs = 2_000, voiceMaxChars = DEFAULT_VOICE_MAX_CHARS, host, availability, reports, workspaceDir, dataDir, principal }: WatchOptions): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    try {
      if (!ctx.configured()) {
        ctx.report(MEMORY_HEALTH, { state: 'starting', detail: '等待部署配置（dataDir）' })
      } else if (ctx.config<Record<string, never>>(MEMORY_KIND) === undefined) {
        ctx.report(MEMORY_HEALTH, { state: 'starting', detail: '记忆 Source 未启用' })
      } else {
        const ticketTemplate = await readPrompt(ctx.deployment.configDir ?? ctx.deployment.stateDir, 'ticket')
        const now = new Date()
        const busy = (availability?.busy(now).length ?? 0) > 0
        const all = facts.list()
        const due = facts.due(now.getTime(), availability === undefined)
        for (const candidate of due) {
          if (signal.aborted) break
          const fact = facts.get(candidate.id)
          if (fact === undefined || fact.updatedAt !== candidate.updatedAt
            || fact.deliveryVersion !== candidate.deliveryVersion || fact.status !== candidate.status) continue
          const unit = fact.unitId === undefined ? undefined : units?.get(fact.unitId)
          if (unit !== undefined && !unitAllowsDelivery(unit)) continue
          if (fact.timing !== 'hard' && availability !== undefined && fact.dueAt !== undefined) {
            const fromDue = availability.nextAvailableAt(fact.dueAt)
            const previous = fact.deferredFrom === undefined ? fromDue : availability.nextAvailableAt(fact.deferredFrom)
            const fromNow = busy ? availability.nextAvailableAt(now) : undefined
            const planned = previous > fromDue ? previous : fromDue
            const defersAgain = fromNow !== undefined && fromNow > planned
            const availableAt = defersAgain ? fromNow : planned
            if (Date.parse(availableAt) > now.getTime()) {
              if (availableAt !== fact.availableAt) {
                facts.update(fact.id, { availableAt, ...(defersAgain ? { deferredFrom: now.toISOString() } : {}) }, now)
              }
              continue
            }
            if (fact.availableAt !== undefined && fact.availableAt !== availableAt) facts.update(fact.id, { availableAt: null }, now)
          }
          if (factDelivery(fact) === 'notify') {
            if (fact.interruptionPolicy === 'sense' && host !== undefined) {
              await promptDeliveryDecision(ctx, host, facts, fact, availability?.render())
            } else if (fact.interruptionPolicy === 'plan' && host !== undefined) {
              await promptPlanDecision(ctx, host, facts, fact, availability?.render(), workspaceDir, reports)
            } else {
              notifyFact(ctx, facts, fact, voiceMaxChars, principal)
            }
          } else await emitFact(ctx, facts, fact, ticketTemplate)
        }
        for (const fact of facts.list().filter(item => item.status === 'done')) {
          if (signal.aborted || busy) break
          const unit = fact.unitId === undefined ? undefined : units?.get(fact.unitId)
          if (unit !== undefined && !unitAllowsDelivery(unit)) continue
          deliverCompleted(ctx, fact, reports, dataDir, principal)
        }
        if (!signal.aborted && !busy) deliverDeletedEventResults(ctx, reports, dataDir, principal)
        const waiting = facts.list().filter(fact => fact.status === 'waiting').length
        ctx.report(MEMORY_HEALTH, { state: 'ready', detail: `${all.length} 条事实，${waiting} 条在等条件` })
      }
    } catch (error) {
      ctx.report(MEMORY_HEALTH, { state: 'error', detail: String(error) })
    }
    await delay(intervalMs, signal)
  }
}
