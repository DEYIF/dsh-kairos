import type { Fact, FactChannel } from './facts.ts'
import { INBOX_KIND } from './inbox-kind.ts'

/** Where a delivered result is allowed to appear. */
export type DeliveryAudience = 'owner_private' | 'origin_thread' | 'owner_approved_group'

/** The local owner of this Kairos installation. It is not a multi-tenant user directory. */
export interface Principal {
  name?: string
  /** Feishu open_id (`ou_...`). Preferred for a private DM. */
  feishuUserId?: string
  /** Feishu chat_id (`oc_...`) when the private chat already exists. */
  feishuChatId?: string
}

export class DeliveryAudienceError extends Error {}

export function ownerChannel(principal: Principal): FactChannel | undefined {
  if (principal.feishuUserId !== undefined && principal.feishuUserId !== '') {
    return {
      source: INBOX_KIND,
      thread: `feishu:user:${principal.feishuUserId}`,
      address: { userId: principal.feishuUserId },
    }
  }
  if (principal.feishuChatId !== undefined && principal.feishuChatId !== '') {
    return {
      source: INBOX_KIND,
      thread: `feishu:chat:${principal.feishuChatId}`,
      address: { chatId: principal.feishuChatId },
    }
  }
  return undefined
}

type AudienceFact = Pick<Fact, 'audience' | 'delivery' | 'reportId' | 'attachments'>

export function isDeliverable(fact: AudienceFact): boolean {
  return fact.delivery === 'ticket' || fact.reportId !== undefined || (fact.attachments?.length ?? 0) > 0
}

/**
 * Resolve a fact's audience to concrete channels at delivery time.
 *
 * The Router chooses the audience; this function is the fail-closed part:
 * a private deliverable never falls back to the origin group, and a private
 * audience without an owner binding throws instead of silently going public.
 */
export function resolveDeliveryChannels(
  fact: AudienceFact,
  principal: Principal | undefined,
  existing: readonly FactChannel[],
  fallback?: FactChannel,
): FactChannel[] {
  const origin = existing.length > 0 ? [...existing] : fallback === undefined ? [] : [fallback]
  const privateChannel = principal === undefined ? undefined : ownerChannel(principal)
  const nonInbox = origin.filter(channel => channel.source !== INBOX_KIND)
  const inbox = origin.filter(channel => channel.source === INBOX_KIND)

  const audience = fact.audience ?? (isDeliverable(fact) && privateChannel !== undefined ? 'owner_private' : 'origin_thread')

  if (audience === 'owner_private') {
    if (privateChannel === undefined && (inbox.length > 0 || isDeliverable(fact))) {
      throw new DeliveryAudienceError('交付件要求私聊，但 Kairos 还没有绑定 owner 的 Feishu open_id/chat_id；已拒绝发到原群')
    }
    return privateChannel === undefined ? nonInbox : [privateChannel, ...nonInbox]
  }

  if (audience === 'origin_thread') {
    if (origin.length === 0) throw new DeliveryAudienceError('origin_thread 没有可用的来源会话')
    return origin
  }

  const groups = inbox.filter(channel => {
    const chatId = channel.address.chatId
    return typeof chatId === 'string' && chatId.startsWith('oc_')
  })
  if (groups.length === 0 && nonInbox.length === 0) throw new DeliveryAudienceError('owner_approved_group 没有可用的群聊会话')
  return [...groups, ...nonInbox]
}

export function audienceOf(fact: Fact, principal?: Principal, existing: readonly FactChannel[] = []): DeliveryAudience {
  if (fact.audience !== undefined) return fact.audience
  return isDeliverable(fact) && principal !== undefined && ownerChannel(principal) !== undefined
    ? 'owner_private'
    : 'origin_thread'
}
