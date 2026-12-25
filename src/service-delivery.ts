import type { KeyValueState } from './data.ts'
import type { SourceKindLike } from './contracts.ts'
import type { ReportRun } from './report-workflow.ts'

export const actionPrefix = 'kairos-service:action:'
export const factPrefix = 'kairos-service:fact:'
export const outboxPrefix = 'kairos-service:outbox:'

export interface ServiceAction {
  actionId: string
  serviceId: string
  runId: string
  traceId: string
  actor: string
  action: 'voice' | 'message' | 'report'
  factId: string
  unitId: string
  createdAt: string
  status: string
  outboxIds: string[]
  messageIds?: string[]
  ticketId?: string
  report?: ReportRun
  policyId?: string
  cancelled?: boolean
  adopted?: boolean
  interrupted?: boolean
  deliveredAt?: string
  visualExpiresAt?: string
  tentative?: boolean
  feedback?: 'positive' | 'negative'
  hintSource?: string
}

export function expiredVisualAction(action: ServiceAction, now = Date.now()) {
  return action.visualExpiresAt !== undefined && !(Date.parse(action.visualExpiresAt) > now)
}

export function bindOutbox(state: KeyValueState, factId: string, outboxId: string, ticketId?: string): boolean {
  const id = state.get<string>(factPrefix + factId)
  if (!id) return true
  const action = state.get<ServiceAction>(actionPrefix + id)
  if (!action || action.cancelled) return false
  state.set(outboxPrefix + outboxId, id)
  state.set(actionPrefix + id, {
    ...action, ticketId, outboxIds: [...new Set([...action.outboxIds, outboxId])],
  })
  return true
}

export function actionFor(state: KeyValueState, outboxId: string) {
  const id = state.get<string>(outboxPrefix + outboxId)
  return id ? state.get<ServiceAction>(actionPrefix + id) : undefined
}

export function withReceipts<C extends Record<string, unknown>>(kind: SourceKindLike<C>, state: KeyValueState,
  receipt: (id: string, status: string, messageIds?: string[]) => void): SourceKindLike<C> {
  const channel = kind.channel!
  return { ...kind, channel: { ...channel, async send(host, message) {
    const action = actionFor(state, message.id)
    if (!action) return channel.send(host, message)
    if (action.cancelled) return 'gone'
    if (action.deliveredAt) return 'sent'
    if (action.interrupted) return 'gone'
    if (expiredVisualAction(action)) {
      receipt(message.id, 'cancelled')
      return 'gone'
    }
    return channel.send(host, message, (status, ids) => receipt(message.id, status, ids))
  } } }
}
