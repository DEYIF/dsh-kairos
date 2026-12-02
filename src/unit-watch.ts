import type { EventMemory } from './events.ts'
import type { EventStore } from './events.ts'
import type { RuntimeLike, SourceContextLike } from './contracts.ts'
import { MEMORY_KIND } from './kind.ts'
import { fillPrompt, readPrompt } from './prompts.ts'
import type { ProactiveUnit } from './units.ts'
import type { UnitStore } from './units.ts'

export const UNIT_PROMPT_RETRY_MS = 5 * 60_000
const PROMPT_STATE_PREFIX = 'kairos-memory:unit:prompted:'

export const DEFAULT_UNIT_REVIEW_TEMPLATE = [
  '事件记忆 {{eventRevision}} 已变化，主动服务单元需要整体重审。',
  '',
  '事件：{{title}}',
  '事件 id：{{eventId}}',
  '事件时间：{{eventTime}}',
  '事件内容：{{context}}',
  '相关事实：{{facts}}',
  '',
  '当前子服务（可能已经暂停）：{{services}}',
  '',
  '请先重新理解这个事件的当前状态，再决定主动服务；不要只修改其中一个服务。',
  '如果事件仍需要主动服务，调用 kairos_unit_rebuild，传入 eventId 和完整 services 列表；如果事件已取消/不再需要，调用 kairos_unit_cancel。',
  '每个服务必须有稳定的 serviceKey（例如 reminder、outline），重复调用会按 serviceKey 更新。不要直接发送消息或执行操作。',
  '默认只保留一个主交付物：调研报告是主交付物，汇报提纲默认并进报告；只有用户明确要单独提纲时才建第二个交付物。',
  '会议、考试等硬 due 的纯提醒默认 interruptionPolicy=sense；其它纯提醒默认 direct。',
  '用户显式指定提醒渠道时按显式执行；否则按 importance 判断：高重要性可同时用飞书和语音，低重要性只用消息。',
].join('\n')

function eventLine(event: EventMemory | undefined, fallback: string): string {
  return event?.title ?? fallback
}

function factsLine(event: EventMemory | undefined): string {
  if (event === undefined || event.facts.length === 0) return '（无）'
  return event.facts.map(fact => `- [${fact.kind}/${fact.status}] ${fact.text}`).join('\n')
}

function servicesLine(unit: ProactiveUnit): string {
  if (unit.services.length === 0) return '（无）'
  return unit.services.map(service => {
    const channels = service.channels?.map(channel => channel.source).join(', ') ?? '未设置'
    return `- ${service.serviceKey}：${service.kind} / ${service.status} / channel=${channels} / policy=${service.interruptionPolicy ?? 'direct'}`
  }).join('\n')
}

function promptFor(unit: ProactiveUnit, event: EventMemory | undefined, template: string): string {
  return fillPrompt(template, {
    eventRevision: String(unit.eventRevision),
    title: eventLine(event, unit.title),
    eventId: unit.eventId,
    eventTime: event?.time ?? '未指定',
    context: event?.context ?? '（无）',
    facts: factsLine(event),
    services: servicesLine(unit),
  })
}

export interface UnitWatchOptions {
  ctx: SourceContextLike
  host: RuntimeLike
  units: UnitStore
  events: EventStore
  signal: AbortSignal
  intervalMs?: number
  retryMs?: number
  availability?: { render(now?: Date): string }
}

/**
 * Reopens whole proactive units after an event change. A stale unit is paused by `watchMemory`; this loop is the only
 * place that asks the Router to re-form its complete child service set. It deliberately does not create Tickets itself.
 */
export async function watchUnits({
  ctx,
  host,
  units,
  events,
  signal,
  intervalMs = 5_000,
  retryMs = UNIT_PROMPT_RETRY_MS,
  availability,
}: UnitWatchOptions): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    try {
      if (ctx.configured() && ctx.config(MEMORY_KIND) !== undefined) {
        const template = (await readPrompt(ctx.deployment.configDir ?? ctx.deployment.stateDir, 'unit')) ?? DEFAULT_UNIT_REVIEW_TEMPLATE
        for (const unit of units.stale()) {
          if (signal.aborted) break
          const current = units.get(unit.id)
          if (current === undefined || current.status !== 'stale') continue
          const key = `${PROMPT_STATE_PREFIX}${current.id}:${current.eventRevision}`
          const last = ctx.state.get<number>(key)
          const now = Date.now()
          if (last !== undefined && now - last < retryMs) continue
          const event = events.get(current.eventId)
          if (event === undefined) continue
          const base = promptFor(current, event, template)
          const text = availability === undefined ? base : `${base}\n\n## 用户可用性\n${availability.render()}`
          const requestId = `kairos-unit:${current.id}:${current.eventRevision}:${now}`
          const stillCurrent = () => {
            const latest = units.get(current.id)
            return latest?.status === 'stale' && latest.eventRevision === current.eventRevision
          }
          await host.sessions.prompt(host.masterId, requestId, text, 'queue', () => {
            if (!stillCurrent()) throw new Error('Unit was deleted or revised')
          })
          if (!stillCurrent()) continue
          ctx.state.set(key, now)
          ctx.threads.describe(`unit:${current.id}`, {
            label: `主动单元：${eventLine(event, current.title)}`,
            facts: {
              status: { label: { zh: '状态', en: 'Status' }, value: current.status },
              revision: { label: { zh: '版本', en: 'Revision' }, value: String(current.eventRevision) },
              services: { label: { zh: '子服务', en: 'Services' }, value: String(current.services.length) },
            },
          })
        }
      }
    } catch {
      // A missing Engine/admission should not make the watcher die; the same stale unit is retried on the next tick.
    }
    await new Promise<void>(resolve => {
      if (signal.aborted) { resolve(); return }
      const timer = setTimeout(resolve, intervalMs)
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    })
  }
}
