import { z } from 'zod'
import type { SourceKindLike } from './contracts.ts'

export const INBOX_KIND = 'kairos-inbox'
export const INBOX_HEALTH = 'kairos-inbox'
/** Default loopback endpoint exposed by scripts/feishu-bridge.mjs for an outbound reply to the chat that wrote the message. */
export const INBOX_SEND_URL = 'http://127.0.0.1:8898/send'

/** Resolves the active Feishu bridge send endpoint from channel metadata or process env before falling back to 8898. */
export function resolveInboxSendUrl(addressBridgeUrl?: string): string {
  const configured = process.env.KAIROS_FEISHU_SEND_URL?.trim()
  if (configured) return configured
  if (typeof addressBridgeUrl === 'string' && addressBridgeUrl.trim() !== '') {
    return addressBridgeUrl.trim()
  }
  const envUrl = process.env.KAIROS_BRIDGE_URL?.trim()
  if (envUrl) return envUrl
  const envPort = process.env.KAIROS_BRIDGE_PORT?.trim()
  if (envPort) return `http://127.0.0.1:${envPort}/send`
  return INBOX_SEND_URL
}

export interface FeishuReceipt {
  status: 'absent' | 'unknown' | 'partial' | 'sent' | 'read' | 'replied' | 'revoked' | 'failed'
  messageId?: string
  acceptedAt?: string
  confirmedAt?: string
  files?: { messageId?: string; status: string }[]
}

const validId = (id: unknown): id is string => typeof id === 'string' && /^om_[A-Za-z0-9_-]+$/.test(id)

async function bridgeRequest(path: '/send' | '/receipt', payload: unknown): Promise<Response> {
  const token = process.env.KAIROS_FEISHU_SEND_TOKEN?.trim()
  if (!token) throw new Error('Feishu bridge authentication is not configured')
  // Channel metadata can originate in a model tool. Never forward the token to a supplied URL.
  const url = new URL(resolveInboxSendUrl())
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password)
    throw new Error('Feishu bridge must use local loopback')
  return fetch(new URL(path, url).href, {
    method: 'POST', redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-kairos-token': token },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(path === '/send' ? 60_000 : 15_000),
  })
}

export async function checkFeishuReceipt(id: string): Promise<FeishuReceipt> {
  try {
    const reply = await bridgeRequest('/receipt', { id })
    if (reply.status === 403) return { status: 'revoked' }
    if (!reply.ok) return { status: 'unknown' }
    const data = await reply.json() as FeishuReceipt
    if (['sent', 'read', 'replied'].includes(data.status) && !validId(data.messageId)) return { status: 'unknown' }
    return data
  } catch {
    return { status: 'unknown' }
  }
}

const inboxSchema = z.object({
  dir: z.string().default('').describe('消息目录。留空时使用 <dataDir>/kairos-inbox'),
  batchSize: z.number().int().min(1).max(20).default(8).describe('每轮最多接收的消息数'),
})

export type InboxConfig = z.infer<typeof inboxSchema> & Record<string, unknown>

export const inboxKind: SourceKindLike<InboxConfig> = {
  kind: INBOX_KIND,
  title: { zh: '飞书收件箱', en: 'Feishu inbox' },
  description: {
    zh: '接收飞书群消息。仅授权范围内的消息进入运行时，任务结果私聊发送给发起人。',
    en: 'Checks Feishu group messages against the active grant and delivers results privately to the requester.',
  },
  schema: inboxSchema,
  fields: [
    {
      key: 'dir',
      label: { zh: '消息目录', en: 'Message directory' },
      hint: {
        zh: '与飞书桥接写入目录一致。留空使用 <dataDir>/kairos-inbox。',
        en: 'Match the Feishu bridge output directory. Defaults to <dataDir>/kairos-inbox.',
      },
      type: 'text',
    },
    {
      key: 'batchSize',
      label: { zh: '每批条数', en: 'Batch size' },
      hint: { zh: '每轮最多接收的消息数。', en: 'Maximum messages processed per scan.' },
      type: 'number',
      min: 1,
      max: 20,
    },
  ],
  health: [INBOX_HEALTH],
  channel: {
    allowed(address) {
      return !address.chatId && typeof address.userId === 'string' && /^ou_[A-Za-z0-9_-]+$/.test(address.userId)
    },
    async send(_host, message, receipt) {
      const chatId = message.channel.address.chatId
      const userId = message.channel.address.userId
      if (chatId || !userId || !/^ou_[A-Za-z0-9_-]+$/.test(userId)) return 'gone'
      const files = (message.attachments ?? []).map(item => item.path).filter(path => path !== '')
      const response = await bridgeRequest('/send', {
        id: message.id, userId, text: message.text, ...(files.length === 0 ? {} : { files }),
      })
      if ([400, 403, 404, 409].includes(response.status)) return 'gone'
      if (!response.ok) throw new Error(`Feishu bridge send failed: ${response.status}`)
      const data = await response.json().catch(() => null) as FeishuReceipt | null
      const ids = [data?.messageId, ...(Array.isArray(data?.files) ? data.files.map(f => f.messageId) : [])].filter(validId)
      if (!data || !['sent', 'read', 'replied'].includes(data.status)
        || (message.text.trim() && !validId(data.messageId)) || new Set(ids).size !== files.length + Number(!!message.text.trim())) {
        receipt?.(data?.status === 'partial' ? 'partial' : 'unknown', ids)
        throw new Error('Feishu platform receipt incomplete, awaiting reconciliation')
      }
      receipt?.('sent', ids)
      return 'sent'
    },
    link(address) {
      return {
        url: `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(address.chatId ?? '')}`,
        label: { zh: '打开飞书会话', en: 'Open Feishu chat' },
      }
    },
  },
}
