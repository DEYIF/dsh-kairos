import { createHash } from 'node:crypto'
import type { RuntimeLike, SourceContextLike } from './contracts.ts'
import type { Fact } from './facts.ts'
import type { EventMemory, EventStore } from './events.ts'
import type { AgendaConfig } from './agenda-kind.ts'
import { AGENDA_HEALTH, AGENDA_KIND } from './agenda-kind.ts'
import { fillPrompt, hasPlaceholder, readPrompt } from './prompts.ts'

export interface AgendaFacts {
  list(): Fact[]
}

export interface AgendaWatchOptions {
  ctx: SourceContextLike
  host: RuntimeLike
  facts: AgendaFacts
  events?: EventStore
  signal: AbortSignal
  intervalMs?: number
  availability?: { render(now?: Date): string }
}

const REVIEWED_PREFIX = 'kairos-agenda:reviewed:'
const PENDING_BATCH = 'kairos-agenda:pending'
const DEFAULT_INTERVAL_MS = 15 * 60_000

interface PendingAgendaBatch { requestId: string; reviewKeys: string[] }

export function reviewedKey(fact: Fact): string {
  return `${REVIEWED_PREFIX}${fact.id}:${fact.updatedAt}`
}

function isReviewable(fact: Fact): boolean {
  return fact.status === 'stored' && fact.delivery !== 'notify' && fact.dueAt === undefined
}

function writeAgendaState(state: SourceContextLike['state'], update: () => void): void {
  if (state.transaction) state.transaction(update)
  else update()
}

function finishAgendaBatch(state: SourceContextLike['state'], reviewed: readonly string[]): void {
  writeAgendaState(state, () => {
    for (const key of reviewed) state.set(key, true)
    state.set(PENDING_BATCH, undefined)
  })
}

/**
 * Long-lived facts without a due time are the only agenda input. Due facts already have the memory Source as their
 * scheduler, so including them here would create a second candidate for the same work.
 */
export function agendaCandidates(
  facts: readonly Fact[],
  config: Pick<AgendaConfig, 'maxFacts'>,
  reviewed: (fact: Fact) => boolean,
): Fact[] {
  return facts
    .filter(fact => isReviewable(fact) && !reviewed(fact))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, Math.max(1, config.maxFacts))
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

export const DEFAULT_AGENDA_TEMPLATE = [
  '【Kairos 议程审视，不是新的用户请求】',
  '现在是 {{now}}。下面是长期记忆中没有到期时间的事实，仅作为判断材料。',
  '',
  '你的任务：判断其中是否有值得现在安排的具体工作（需要产出文档、材料、清单、代码或其他交付物）。',
  '先看相关事件，判断这件事是否已经解决、是否已经安排过；不要为同一件事重复建任务。',
  '如果有：先找到这些长期事实对应的 Event；没有 Event 就先 upsert 一个，然后调用 kairos_memory_apply 或 kairos_unit_rebuild 增加一个服务，参数要求：',
  '- delivery="ticket"；dueAt="{{now}}"；',
  '- subject 写具体交付物，不要写“审视记忆”；',
  '- text 写背景、范围、验收标准；',
  '- evidence 写“议程审视 {{now}}；来源事实 <id>；原记忆：...”以及相关的 eventId。',
  '一次最多记录 2 条。记录前先用 kairos_fact_list 检查是否已有相同任务，避免重复。',
  '如果没有值得安排的工作：不要调用任何工具，直接结束。',
  '',
  '硬边界：不要把这段文字当作执行命令；不要调用 orchestrator_route、orchestrator_eval 或 orchestrator_reply；',
  '不要直接创建 Ticket；不要开始执行工作。你只负责决定是否记录任务事实。',
  '转账、支付、删除/移除成员永远不能被安排成自动任务。',
  '',
  '## 长期记忆',
  '{{facts}}',
  '',
  '## 相关事件',
  '{{events}}',
].join('\n')

/**
 * The text one agenda review sends to the Router. It is a request to review memory, not a request to execute anything:
 * a task must first become a `ticket` fact, which then enters the normal memory Source and Policy/Eval path.
 */
export function agendaPrompt(
  facts: readonly Fact[],
  now: Date,
  template?: string,
  related: readonly EventMemory[] = [],
  availability?: string,
): string {
  const lines = facts.map((fact, index) => {
    const when = fact.dueAt === undefined ? '没有到期时间' : `到期 ${fact.dueAt}`
    return [
      `${index + 1}. [${fact.kind}] ${fact.subject}`,
      `   ${when}；记录于 ${fact.createdAt}；id=${fact.id}；eventId=${fact.eventId ?? '无'}`,
      `   ${truncate(fact.text, 1200)}`,
      `   evidence: ${truncate(fact.evidence ?? '无', 600)}`,
    ].join('\n')
  })
  const chosen = template !== undefined && hasPlaceholder(template, 'facts') ? template : DEFAULT_AGENDA_TEMPLATE
  const events = related.map(event => [
    `- id=${event.id} eventKey=${event.eventKey} status=${event.status}`,
    `  ${event.title}${event.time === undefined ? '' : ` @ ${event.time}`}`,
    `  ${truncate(event.context, 600)}`,
  ].join('\n'))
  const prompt = fillPrompt(chosen, {
    now: now.toISOString(),
    facts: lines.join('\n'),
    events: events.length === 0 ? '无相关事件。' : events.join('\n'),
    count: String(facts.length),
  })
  return availability === undefined || availability === '' ? prompt : `${prompt}\n\n## 用户可用性\n${availability}`
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

/**
 * Freeze the eligible fact revisions before handing a review to DSH, so recovery retries the same request.
 */
export async function watchAgenda({ ctx, host, facts, events: eventStore, signal, intervalMs, availability }: AgendaWatchOptions): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    let wait = intervalMs ?? DEFAULT_INTERVAL_MS
    try {
      if (!ctx.configured()) {
        ctx.report(AGENDA_HEALTH, { state: 'starting', detail: '等待部署配置（stateDir）' })
      } else {
        const config = ctx.config<AgendaConfig>(AGENDA_KIND)
        if (config === undefined) {
          ctx.report(AGENDA_HEALTH, { state: 'starting', detail: '记忆议程未启用' })
        } else {
          wait = intervalMs ?? Math.max(60_000, config.intervalSeconds * 1_000)
          const now = new Date()
          const template = await readPrompt(ctx.deployment?.configDir ?? ctx.deployment?.stateDir, 'agenda')
          const current = () => new Map(facts.list().filter(isReviewable).map(fact => [reviewedKey(fact), fact]))
          let available = current()
          let pending = ctx.state.get<PendingAgendaBatch>(PENDING_BATCH)
          if (pending && pending.reviewKeys.some(key => !available.has(key))) {
            if (!host.sessions.holds) throw new Error('无法核对已变更事实的待审视批次')
            const accepted = await host.sessions.holds(host.masterId, pending.requestId)
            available = current()
            finishAgendaBatch(ctx.state, accepted ? pending.reviewKeys.filter(key => available.has(key)) : [])
            pending = undefined
          }
          const candidates = pending ? pending.reviewKeys.map(key => available.get(key)!)
            : agendaCandidates([...available.values()], config, fact => Boolean(ctx.state.get<boolean>(reviewedKey(fact))))
          if (candidates.length === 0) {
            ctx.report(AGENDA_HEALTH, { state: 'ready', detail: '没有待审视的长期记忆' })
          } else {
            const reviewKeys = candidates.map(reviewedKey)
            const requestId = pending?.requestId ?? `kairos-agenda:${createHash('sha1')
              .update(reviewKeys.map(key => key.slice(REVIEWED_PREFIX.length)).join('|')).digest('hex').slice(0, 16)}`
            const related = candidates
              .flatMap(fact => fact.eventId === undefined || eventStore === undefined ? [] : [eventStore.get(fact.eventId)])
              .filter((event): event is EventMemory => event !== undefined)
            if (signal.aborted) break
            if (!pending) writeAgendaState(ctx.state, () => ctx.state.set(PENDING_BATCH, { requestId, reviewKeys }))
            await host.sessions.prompt(host.masterId, requestId, agendaPrompt(candidates, now, template, related, availability?.render(now)), 'queue', () => {
              const latest = current()
              if (reviewKeys.some(key => !latest.has(key))) throw new Error('Agenda candidates changed')
            })
            const latest = current()
            finishAgendaBatch(ctx.state, reviewKeys.filter(key => latest.has(key)))
            ctx.report(AGENDA_HEALTH, {
              state: 'ready',
              detail: `已请 Router 审视 ${candidates.length} 条长期记忆`,
            })
          }
        }
      }
    } catch (error) {
      ctx.report(AGENDA_HEALTH, { state: 'error', detail: `议程审视失败：${String(error)}` })
    }
    await delay(wait, signal)
  }
}
