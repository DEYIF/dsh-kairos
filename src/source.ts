import { outboxDir } from './channel.ts'
import type { SourceContextLike, TriggerLike } from './contracts.ts'
import type { Fact, FactStore } from './facts.ts'
import { MEMORY_HEALTH, MEMORY_KIND } from './kind.ts'

export interface WatchOptions {
  ctx: SourceContextLike
  facts: FactStore
  signal: AbortSignal
  intervalMs?: number
}

export function factThreadKey(fact: Fact): string { return `${MEMORY_KIND}:fact:${fact.id}` }

/** The Trigger a due fact becomes: no human sender, one Thread per fact, and the fact's text as the work request. */
export function factTrigger(ctx: SourceContextLike, fact: Fact): TriggerLike {
  const thread = { source: MEMORY_KIND, id: `fact:${fact.id}` }
  return {
    id: `${MEMORY_KIND}:${fact.id}:${fact.updatedAt}`,
    source: MEMORY_KIND,
    threads: [thread],
    actor: { source: MEMORY_KIND, id: '' },
    human: false,
    at: new Date().toISOString(),
    text: `记忆事实已到期：${fact.subject}\n${fact.text}\n\n请把它当作一项可实现的工作：准备一份可交付物（文档、清单或材料），写入当前任务目录，并在报告中给出结果。不要只回复提醒。`,
    channel: { source: MEMORY_KIND, thread: factThreadKey(fact), address: { dir: outboxDir(ctx.deployment.stateDir) } },
    meta: { factId: fact.id, kind: fact.kind, subject: fact.subject, ...(fact.dueAt === undefined ? {} : { dueAt: fact.dueAt }), deliverable: true },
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
export async function emitFact(ctx: SourceContextLike, facts: FactStore, fact: Fact): Promise<'stored' | 'duplicate' | 'filtered'> {
  const result = await ctx.receive(factTrigger(ctx, fact))
  if (result === 'stored' || result === 'duplicate') {
    facts.markEmitted(fact.id)
    describe(ctx, fact, result === 'duplicate' ? '已交给 Router（重复投递）' : '已交给 Router 评估')
  } else {
    facts.attempt(fact.id)
    ctx.report(MEMORY_HEALTH, { state: 'paused', detail: `记忆事实“${fact.subject}”未进入 Eval（Source 未监听或被准入规则忽略）；检查 Source 开关与 Policy 的“记忆事实”行。` })
  }
  return result
}

const DELIVERED_PREFIX = 'kairos-memory:delivered:'

/** The ticket fields this Source reads to report a finished deliverable: assigned by the upstream domain, read structurally. */
interface CompletedTicket {
  id: string
  ended?: { outcome?: string }
  assignments?: { report?: { summary?: string } }[]
}

/**
 * Delivers a finished ticket's result to the conversation that started it, at most once.
 *
 * The main Session owns the normal `orchestrator_reply` path. This Source-level notice is the fallback for a Ticket that
 * ended on its own: the Channel belongs to this Source, so it can report the completion where the fact was spoken, without
 * asking the Engine for new authority. The Outbox still applies retries and idempotency, and `fileChannel` writes one file.
 */
export function deliverCompleted(ctx: SourceContextLike, fact: Fact): void {
  const thread = ctx.threads.get(factThreadKey(fact)) as { subscriptions?: string[] } | undefined
  const ticketIds = thread?.subscriptions ?? []
  if (ticketIds.length === 0) return
  const trigger = ctx.triggers.latest(factThreadKey(fact)) as TriggerLike | undefined
  if (!trigger?.channel) return
  for (const id of ticketIds) {
    if (ctx.state.get<boolean>(`${DELIVERED_PREFIX}${id}`)) continue
    const ticket = ctx.tickets.get(id) as CompletedTicket | undefined
    const summary = ticket?.assignments?.at(-1)?.report?.summary
    if (ticket?.ended?.outcome !== 'completed' || !summary) continue
    ctx.notify({
      id: `kairos-result:${ticket.id}`,
      channel: trigger.channel,
      text: summary,
      kind: 'reply',
      ticketId: ticket.id,
    })
    ctx.state.set(`${DELIVERED_PREFIX}${id}`, true)
    describe(ctx, fact, '已完成，结果已交付')
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

export async function watchMemory({ ctx, facts, signal, intervalMs = 2_000 }: WatchOptions): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    try {
      if (!ctx.configured()) {
        ctx.report(MEMORY_HEALTH, { state: 'starting', detail: '等待部署配置（stateDir）' })
      } else if (ctx.config<Record<string, never>>(MEMORY_KIND) === undefined) {
        ctx.report(MEMORY_HEALTH, { state: 'starting', detail: '记忆 Source 未启用' })
      } else {
        const all = facts.list()
        const due = facts.due()
        for (const fact of due) {
          if (signal.aborted) break
          await emitFact(ctx, facts, fact)
        }
        for (const fact of facts.list().filter(item => item.status === 'done')) {
          if (signal.aborted) break
          deliverCompleted(ctx, fact)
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
