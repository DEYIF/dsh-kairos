import type { KeyValueState } from './data.ts'
import type { EventStore, LegacyEventOwnership } from './events.ts'
import type { Fact, FactStore } from './facts.ts'
import type { InboxMessage } from './inbox.ts'
import { findSourceTime } from './source-time.ts'
import type { ResolvedTime } from './time.ts'

function schedulingReferences(
  state: Pick<KeyValueState, 'get'>,
  sources: ReadonlyMap<string, InboxMessage[]>,
  details: ResolvedTime | undefined,
  factId?: string,
): LegacyEventOwnership['references'] {
  const origin = details?.intent && 'origin' in details.intent ? details.intent.origin : undefined
  if (origin?.kind !== 'message' || !origin.id.startsWith('feishu:')) return []
  const messageId = origin.id.slice('feishu:'.length)
  const reference = { messageId, ...(factId === undefined ? {} : { factId }) }
  const anchor = findSourceTime(state, undefined, origin)
  if (anchor === undefined || anchor !== details?.anchorAt) return [reference]
  const chatIds = [...new Set((sources.get(messageId) ?? [])
    .filter(message => anchor === message.capturedAt)
    .map(message => message.conversation))].sort()
  return chatIds.length > 0 ? chatIds.map(chatId => ({ ...reference, chatId })) : [reference]
}

/**
 * Legacy scheduling persisted the original Inbox reference and the time resolved from it. The
 * matching bridge record supplies the conversation independently of any destination on the Fact.
 */
export function reconcileLegacyEventOwnership(
  state: Pick<KeyValueState, 'get'>,
  events: EventStore,
  facts: FactStore | undefined,
  messages: readonly InboxMessage[],
): void {
  const sourceMessages = new Map<string, InboxMessage[]>()
  for (const message of messages) {
    if (message.source !== 'feishu' || !message.conversation.startsWith('oc_')) continue
    const copies = sourceMessages.get(message.id) ?? []
    copies.push(message)
    sourceMessages.set(message.id, copies)
  }
  const factsByEvent = new Map<string, Fact[]>()
  for (const fact of facts?.list() ?? []) {
    if (fact.eventId === undefined) continue
    const linked = factsByEvent.get(fact.eventId) ?? []
    linked.push(fact)
    factsByEvent.set(fact.eventId, linked)
  }
  for (const event of events.list()) {
    if (event.source !== undefined) continue
    const references = [
      ...schedulingReferences(state, sourceMessages, event.timeDetails),
      ...(factsByEvent.get(event.id) ?? []).flatMap(fact => [
        ...(fact.source === undefined ? [] : [{ ...fact.source, factId: fact.id }]),
        ...schedulingReferences(state, sourceMessages, fact.dueDetails, fact.id),
      ]),
    ]
    const chatIds = new Set(references.flatMap(reference => reference.chatId === undefined ? [] : [reference.chatId]))
    const first = references[0]
    if (chatIds.size !== 1 || first?.chatId === undefined || references.some(reference => reference.chatId === undefined)) {
      events.recordLegacyOwnership(event.id, {
        status: chatIds.size > 1 ? 'conflicting' : 'missing',
        references,
      })
      continue
    }
    const { chatId, messageId } = first
    const sameKey = events.findByKey(event.eventKey, chatId)
    if (sameKey !== undefined) {
      events.recordLegacyOwnership(event.id, { status: 'conflicting', references, conflictingEventId: sameKey.id })
      continue
    }
    events.recordLegacyOwnership(event.id, { status: 'confirmed', references }, { chatId, messageId })
  }
}
