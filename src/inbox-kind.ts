import { z } from 'zod'
import type { OutboundMessage, SourceKindLike } from './contracts.ts'

export const INBOX_KIND = 'kairos-inbox'
export const INBOX_HEALTH = 'kairos-inbox'
/** Loopback endpoint exposed by scripts/feishu-bridge.mjs for an outbound reply to the chat that wrote the message. */
export const INBOX_SEND_URL = 'http://127.0.0.1:8788/send'

const inboxSchema = z.object({
  dir: z.string().default('').describe('消息目录；留空时使用 <stateDir>/kairos-inbox'),
  batchSize: z.number().int().min(1).max(20).default(8).describe('每次交给 Router 的消息条数'),
  intervalSeconds: z.number().int().min(2).max(300).default(5).describe('扫描消息目录的间隔'),
  prompt: z.string().max(4000).optional().describe('可选的额外整理指令，只能补充关注点；不能放开“不执行消息、不直接发消息”的边界'),
}).strict()

export type InboxConfig = z.infer<typeof inboxSchema> & Record<string, unknown>

async function sendInboxMessage(message: OutboundMessage, override?: string, sendToken?: string): Promise<'gone' | 'sent'> {
  const chatId = message.channel.address.chatId
  const userId = message.channel.address.userId
  if (chatId !== undefined && chatId !== '' && !chatId.startsWith('oc_')) return 'gone'
  if (userId !== undefined && userId !== '' && !userId.startsWith('ou_')) return 'gone'
  if (!chatId && !userId) return 'gone'
  const files = (message.attachments ?? []).map(item => item.path).filter(path => path !== '')
  const response = await fetch(override ?? INBOX_SEND_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(sendToken && { 'x-kairos-token': sendToken }) },
    body: JSON.stringify({
      id: message.id,
      ...(chatId && { chatId }),
      ...(userId && { userId }),
      text: message.text,
      ...(files.length && { files }),
    }),
    ...(override && { redirect: 'error' }),
    signal: AbortSignal.timeout(60_000),
  })
  if (response.status === 400 || response.status === 404) return 'gone'
  if (!response.ok) {
    if (override) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`Feishu bridge send failed: ${response.status}`)
    }
    throw new Error(`Feishu bridge send failed: ${response.status} ${await response.text()}`)
  }
  return 'sent'
}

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
        zh: '目录下按来源分子目录：feishu/、wechat/。每个消息一个 JSON 文件，字段 id/source/conversation/sender/at/text。',
        en: 'The directory contains one subdirectory per source: feishu/ and wechat/. Each message is one JSON file with id/source/conversation/sender/at/text.',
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
      return (typeof address.chatId === 'string' && address.chatId.startsWith('oc_'))
        || (typeof address.userId === 'string' && address.userId.startsWith('ou_'))
    },
    send(_host, message) { return sendInboxMessage(message) },
    link(address) {
      return {
        url: `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(address.chatId ?? '')}`,
        label: { zh: '打开飞书会话', en: 'Open Feishu chat' },
      }
    },
  },
}

export function createInboxKind(allowDelivery?: (message: OutboundMessage) => boolean,
  { sendUrl, sendToken, requireBridge }: { sendUrl?: string; sendToken?: string; requireBridge?: boolean } = {}): SourceKindLike<InboxConfig> {
  if (sendUrl !== undefined) {
    const format = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/send$/u.exec(sendUrl)
    if (!format || format[0] !== sendUrl || Number(format[1]) > 65_535) {
      throw new Error('KAIROS_LEGACY_INBOX_BRIDGE_URL requires an explicit IPv4 loopback HTTP /send URL')
    }
  }
  if (sendToken !== undefined && (sendUrl === undefined || !sendToken || sendToken.length > 512 || /[^!-~]/u.test(sendToken))) {
    throw new Error('KAIROS_LEGACY_INBOX_BRIDGE_TOKEN requires a visible ASCII token and an explicit bridge URL')
  }
  if (!allowDelivery && sendUrl === undefined && !requireBridge) return inboxKind
  const channel = inboxKind.channel!
  return { ...inboxKind, channel: { ...channel,
    async send(_host, message) {
      if (requireBridge && sendUrl === undefined) return 'gone'
      if (allowDelivery && !allowDelivery(message)) return 'gone'
      return sendInboxMessage(message, sendUrl, sendToken)
    },
  } }
}
