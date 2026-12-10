import type { KeyValueState } from './data.ts'
import type { FactChannel } from './facts.ts'
import { INBOX_KIND, resolveInboxSendUrl } from './inbox-kind.ts'

export interface FeishuMessageSource {
  chatId: string
  messageId: string
}

export interface RelayMessage {
  id: string
  source: { kind: string; form?: string }
  content?: readonly { type: string; text?: string }[]
}

export type InboxSources = readonly FeishuMessageSource[] | null

const relayPrefix = 'kairos-inbox:relay:'
const relayMessagePrefix = 'dsh-superagent:kairos-inbox:'

export function feishuChannel(chatId: string): FactChannel {
  return { source: INBOX_KIND, thread: chatId, address: { chatId, bridgeUrl: resolveInboxSendUrl() } }
}

export function rememberInboxRelay(
  state: Pick<KeyValueState, 'get' | 'set'>,
  messageId: string,
  sources: readonly FeishuMessageSource[],
): void {
  const key = relayPrefix + messageId
  if (state.get(key) === undefined) state.set(key, sources)
}

export function inboxRelaySources(
  state: Pick<KeyValueState, 'get'>,
  message: RelayMessage,
): InboxSources | undefined {
  if (message.source.kind !== 'dsh-superagent' || message.source.form !== 'relay') return undefined
  const sources = state.get<FeishuMessageSource[]>(relayPrefix + message.id)
  if (sources !== undefined) return sources
  // Older Inbox relays carried Feishu metadata only in the prompt. It may identify a relay to reject.
  const oldInbox = message.id.startsWith(relayMessagePrefix) || message.content?.some(block =>
    block.type === 'text' && /^\d+\. \[feishu\/oc_[^\]\n]+\].*\n   origin=\{"kind":"message","id":"feishu:/m.test(block.text ?? ''))
  return oldInbox ? null : undefined
}
