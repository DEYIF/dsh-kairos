import { FactStore } from './facts.ts'
import { EventStore } from './events.ts'
import { agendaKind, AGENDA_KIND } from './agenda-kind.ts'
import { watchAgenda } from './agenda.ts'
import { inboxKind, INBOX_KIND } from './inbox-kind.ts'
import { ESP32_HEALTH, ESP32_KIND, esp32Kind } from './esp32-kind.ts'
import { watchInbox } from './inbox.ts'
import { memoryKind, MEMORY_KIND } from './kind.ts'
import { registerPanelApi, type PanelApiHost } from './panel.ts'
import { watchMemory } from './source.ts'
import { registerFactTools } from './tools.ts'
import { UnitStore } from './units.ts'
import { watchUnits } from './unit-watch.ts'
import { watchWorkers } from './workers.ts'
import type { RuntimeLike, SourceContextLike } from './contracts.ts'

export const name = 'dsh-kairos'
export const inject = ['orchestrator', 'agents', 'webServer']

interface PluginContext {
  effect(work: () => (() => void) | void, label?: string): void
  on(event: 'agent/created', listener: (payload: { agent: { id: string; ctx: { tools: { register(definition: Record<string, unknown>): () => void } } } }) => void): (() => void) | void
  agents: { get(id: string): { id: string; ctx: { tools: { register(definition: Record<string, unknown>): () => void } } } | undefined }
  webServer: PanelApiHost
}

/**
 * Mounts the memory Source, the chat inbox, and the Router tools. No upstream file is modified: both Sources register
 * through the public Source registry, the inbox wakes the master through `Sessions.prompt`, and the tools register on the
 * master agent's own scope.
 */
export function apply(ctx: PluginContext): void {
  const host = (ctx as unknown as { orchestrator: RuntimeLike }).orchestrator
  ctx.effect(() => host.sources.register(memoryKind), 'dsh-kairos: memory Source')
  ctx.effect(() => host.sources.register(inboxKind), 'dsh-kairos: message inbox Source')
  ctx.effect(() => host.sources.register(agendaKind), 'dsh-kairos: memory agenda Source')
  ctx.effect(() => host.sources.register(esp32Kind), 'dsh-kairos: ESP32 output Channel')

  const source: SourceContextLike = host.context({ kind: MEMORY_KIND, health: memoryKind.health })
  const facts = new FactStore(source.state)
  const events = new EventStore(source.state)
  const units = new UnitStore(source.state)
  const inbox: SourceContextLike = host.context({ kind: INBOX_KIND, health: inboxKind.health })
  const agenda: SourceContextLike = host.context({ kind: AGENDA_KIND, health: agendaKind.health })
  const esp32: SourceContextLike = host.context({ kind: ESP32_KIND, health: esp32Kind.health })

  ctx.effect(() => {
    const controller = new AbortController()
    void esp32.ready
      .then(() => {
        if (!controller.signal.aborted) esp32.report(ESP32_HEALTH, { state: 'ready', detail: 'ESP32 输出端点已注册' })
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) esp32.report(ESP32_HEALTH, { state: 'error', detail: String(error) })
      })
    return () => controller.abort()
  }, 'dsh-kairos: ESP32 output health')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchMemory({ ctx: source, facts, units, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: memory watch')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchUnits({ ctx: source, host, units, events, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: proactive unit watch')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchInbox({ ctx: inbox, host, events, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: inbox watch')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchAgenda({ ctx: agenda, host, facts, events, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: memory agenda watch')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchWorkers({ ctx: source, host, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: Worker timebox')

  ctx.effect(() => registerFactTools(ctx, host, facts, events, source.deployment.stateDir, units), 'dsh-kairos: Router fact tools')
  ctx.effect(() => registerPanelApi(ctx.webServer, source, facts), 'dsh-kairos: read-only panel API')
}
