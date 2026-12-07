import type { KeyValueState } from './data.ts'
import { inboxRelaySources, type FeishuMessageSource, type InboxSources, type RelayMessage } from './inbox-source.ts'
import type { ToolContext } from './tools.ts'

interface RouterTurnContext extends Pick<ToolContext, 'on'> {
  agents: {
    get(id: string): {
      session?: { id: string }
      inbox?: { nextTurn: readonly RelayMessage[] }
    } | undefined
  }
}

export interface InboxRouterTurn {
  hasPending(source: FeishuMessageSource): boolean
}

function contains(sources: InboxSources | undefined, source: FeishuMessageSource): boolean {
  return sources?.some(item => item.chatId === source.chatId && item.messageId === source.messageId) ?? false
}

/** Only live Router work blocks an Inbox retry. Persisted session history does not. */
export function trackInboxRouterTurns(
  ctx: RouterTurnContext,
  masterId: string,
  state: Pick<KeyValueState, 'get'>,
): InboxRouterTurn & { dispose(): void } {
  const active = new WeakMap<{ id: string }, readonly FeishuMessageSource[]>()
  const offSession = ctx.on('session/event', (session, event) => {
    if (session.id !== masterId || ctx.agents.get(masterId)?.session !== session) return
    if (event.type === 'turn/start' || event.type === 'turn/end') active.delete(session)
    if (event.type !== 'user/message' || event.data?.source === undefined) return
    const sources = inboxRelaySources(state, event.data)
    if (sources?.length) active.set(session, [...(active.get(session) ?? []), ...sources])
  })
  const offStatus = ctx.on('agent/status', ({ agent, status }) => {
    if (agent.id === masterId && status === 'idle' && agent.session !== undefined) active.delete(agent.session)
  })
  return {
    hasPending(source) {
      const router = ctx.agents.get(masterId)
      const session = router?.session
      if (session !== undefined && contains(active.get(session), source)) return true
      return router?.inbox?.nextTurn.some(message => contains(inboxRelaySources(state, message), source)) ?? false
    },
    dispose() {
      offSession?.()
      offStatus?.()
    },
  }
}
