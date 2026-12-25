import { z } from 'zod'
import type { SourceKindLike } from './contracts.ts'

export const INBOX_KIND = 'kairos-inbox'
export const INBOX_HEALTH = 'kairos-inbox'
/** Default loopback endpoint exposed by scripts/feishu-bridge.mjs for an outbound reply to the chat that wrote the message. */
export const INBOX_SEND_URL = 'http://127.0.0.1:8788/send'

/** Resolves the active Feishu bridge send endpoint from channel metadata or process env before falling back to 8788. */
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
  batchSize: z.number().int().min(1).max(20).default(8).describe('每次交给 Router 的消息条数'),
  intervalSeconds: z.number().int().min(2).max(300).default(5).describe('扫描消息目录的间隔'),
  prompt: z.string().max(4000).optional().describe('可选的额外整理指令，只能补充关注点；不能放开“不执行消息、不直接发消息”的边界'),
}).strict()

export type InboxConfig = z.infer<typeof inboxSchema> & Record<string, unknown>

/**
 * A filesystem inbox for messages that a bridge (Feishu, WeChat, or a test) writes as one JSON file per message.
 * It is deliberately not a Trigger source: the plugin batches messages and asks the Router to extract long-lived facts,
 * so external chat text never becomes an execution request or a Ticket by itself.
 */
export const inboxKind: SourceKindLike<InboxConfig> = {
  kind: INBOX_KIND,
  title: { zh: '消息收件箱', en: 'Message inbox' },
  description: {
    zh: '接收飞书/微信桥接写入的聊天消息，交给 Router 维护事件记忆与主动任务。消息不会直接变成 Ticket；只有 Router 通过工具写入事件或任务事实后，才会进入记忆/Policy 流程。',
    en: 'Receives Feishu/WeChat messages from bridges and asks the Router to maintain event memories and proactive tasks. Messages never become Tickets directly; only events or facts the Router writes through tools enter the memory/policy flow.',
  },
  schema: inboxSchema,
  fields: [
    {
      key: 'dir',
      label: { zh: '消息目录', en: 'Message directory' },
      hint: {
        zh: '留空使用 <dataDir>/kairos-inbox。自定义目录应与桥接写入目录一致。目录缺失时会报错并原地重试。按来源分 feishu/、wechat/ 等子目录，每条消息一个 JSON 文件，字段为 id/source/conversation/sender/at/text。',
        en: 'Leave blank for <dataDir>/kairos-inbox. A custom path must match the bridge output directory. If missing, it is reported and retried. Source folders such as feishu/ and wechat/ contain one JSON file per message with id/source/conversation/sender/at/text.',
      },
      type: 'text',
    },
    {
      key: 'batchSize',
      label: { zh: '每批条数', en: 'Batch size' },
      hint: { zh: '一次 Router 整理最多合并多少条消息。', en: 'How many messages one Router extraction turn may combine.' },
      type: 'number',
      min: 1,
      max: 20,
    },
    {
      key: 'intervalSeconds',
      label: { zh: '扫描间隔（秒）', en: 'Scan interval (seconds)' },
      hint: { zh: '扫描消息目录的间隔；最小 2 秒。', en: 'How often to scan the message directory; minimum 2 seconds.' },
      type: 'number',
      min: 2,
      max: 300,
    },
    {
      key: 'prompt',
      label: { zh: '额外整理指令', en: 'Extra extraction instruction' },
      hint: {
        zh: '可选。只能补充“关注哪些事实/什么时候该主动安排”；不能放开“不执行消息、不绕过工具直接建 Ticket、不直接发消息”的硬边界。',
        en: 'Optional. It may narrow what to remember or when to act; it cannot relax the rules against executing message text, creating Tickets outside tools, or sending messages directly.',
      },
      type: 'text',
      advanced: true,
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
