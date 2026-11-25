import { FactStore } from './facts.ts'
import { memoryKind, MEMORY_KIND } from './kind.ts'
import { watchMemory } from './source.ts'
import { registerFactTools } from './tools.ts'
import type { RuntimeLike, SourceContextLike } from './contracts.ts'

export const name = 'dsh-kairos'
export const inject = ['orchestrator', 'agents']

interface PluginContext {
  effect(work: () => (() => void) | void, label?: string): void
  on(event: 'agent/created', listener: (payload: { agent: { id: string; ctx: { tools: { register(definition: Record<string, unknown>): () => void } } } }) => void): (() => void) | void
  agents: { get(id: string): { id: string; ctx: { tools: { register(definition: Record<string, unknown>): () => void } } } | undefined }
}

/**
 * Mounts the memory Source and its Router tools. No upstream file is modified: the Source registers through the public
 * Source registry and the tools register on the master agent's own scope.
 */
export function apply(ctx: PluginContext): void {
  const host = (ctx as unknown as { orchestrator: RuntimeLike }).orchestrator
  ctx.effect(() => host.sources.register(memoryKind), 'dsh-kairos: memory Source')
  const source: SourceContextLike = host.context({ kind: MEMORY_KIND, health: memoryKind.health })
  const facts = new FactStore(source.state)
  ctx.effect(() => {
    const controller = new AbortController()
    void watchMemory({ ctx: source, facts, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: memory watch')
  ctx.effect(() => registerFactTools(ctx, host, facts), 'dsh-kairos: Router fact tools')
}
