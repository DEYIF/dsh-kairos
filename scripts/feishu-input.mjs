import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isoTime } from './inbox-file.mjs'

const valid = (value, prefix) => typeof value === 'string' && value.startsWith(prefix) && /^[a-zA-Z0-9_-]{4,119}$/.test(value)
export const messageId = value => valid(value, 'om_')
export const userId = value => valid(value, 'ou_')
export const chatId = value => valid(value, 'oc_')
export const digest = value => createHash('sha256').update(value).digest('hex')

const read = path => {
  try { return readFileSync(path, 'utf8').trim() } catch { return '' }
}

// Re-read these files for each event and each outbound part. A missing file denies access.
export function feishuPolicy(env, chats) {
  const owner = () => (env.KAIROS_FEISHU_ALLOWED_USERS_FILE
    ? read(env.KAIROS_FEISHU_ALLOWED_USERS_FILE)
    : env.KAIROS_FEISHU_ALLOWED_USERS || '').trim()
  const selected = () => {
    const selection = env.KAIROS_FEISHU_SELECTED_CHAT_FILE
    const chat = selection ? read(selection) : ''
    if (chat === '*') return '*'
    return chatId(chat) && (chats.size === 0 || chats.has(chat)) ? chat : undefined
  }
  const maySend = user => userId(user) && (owner() === '*' || user === owner()) &&
    (!(env.KAIROS_FEISHU_SELECTED_CHAT_FILE || env.KAIROS_FEISHU_ALLOWED_USERS_FILE) || !!selected())
  const accepts = message => {
    if (message.chat_type === 'p2p') return maySend(message.sender)
    if (message.chat_type !== 'group' || !chatId(message.conversation)) return false
    const sel = selected()
    return sel === '*' || sel === message.conversation
  }
  // Bind a waiting request to the exact grant it was admitted under. A switch to standalone and
  // back can restore the same strings while a preceding CLI request still occupies the queue.
  const generation = () => {
    try {
      return [env.KAIROS_FEISHU_SELECTED_CHAT_FILE, env.KAIROS_FEISHU_ALLOWED_USERS_FILE]
        .map(path => path ? statSync(path, { bigint: true }).mtimeNs : 0).join(':')
    } catch { return undefined }
  }
  return { selected, accepts, maySend, generation }
}

export function originalText(content) {
  if (typeof content !== 'string') return typeof content?.text === 'string' ? content.text : ''
  try {
    const parsed = JSON.parse(content)
    return typeof parsed?.text === 'string' ? parsed.text : content
  } catch { return content }
}

// The CLI flattens a v2.0 event, drops the tenant and pre-renders text (including mentions).
export function normalize(envelope, appId) {
  if (!envelope || typeof envelope !== 'object') return
  const header = envelope.header ?? {}
  const kind = header.event_type ?? envelope.type
  if (kind && kind !== 'im.message.receive_v1') return
  const evt = envelope.event ?? envelope
  const msg = evt.message ?? evt
  const author = evt.sender ?? evt
  const sender = author.sender_id?.open_id ?? author.sender_id
  const id = msg.message_id ?? msg.id
  const tenantKey = author.tenant_key ?? header.tenant_key
  const sent = isoTime(msg.create_time)
  if (!appId || (header.app_id && header.app_id !== appId) || author.sender_type !== 'user'
    || !userId(sender) || !messageId(id) || !chatId(msg.chat_id) || msg.message_type !== 'text'
    || !['group', 'p2p'].includes(msg.chat_type) || !sent || msg.deleted) return
  const text = evt.message ? originalText(msg.content) : msg.content
  if (typeof text !== 'string' || !text.trim()) return
  const mentions = Array.isArray(msg.mentions) ? msg.mentions.flatMap(item => {
    const id = item?.id?.open_id ?? item?.id
    return userId(id) ? [{ id, key: item.key, name: item.name }] : []
  }) : []
  return {
    id, appId, tenantKey, sender, conversation: msg.chat_id, chat_type: msg.chat_type,
    capturedAt: sent, message_type: msg.message_type, text, thread_id: msg.thread_id,
    reply_to: msg.parent_id ?? msg.reply_to, root_id: msg.root_id, mentions,
    revision: isoTime(msg.update_time) ?? sent,
  }
}

export async function enrichMessage(message, { cli, profiles = [''], nicknamesFile } = {}) {
  // Fetch the exact event by ID. Never infer an external sender's tenant from the app owner.
  const detail = !message.tenantKey ? cli(['api', 'GET', '/open-apis/im/v1/messages/' + message.id, '--as', 'bot', '--format', 'json'])
    .then(payload => payload.data?.items?.[0]) : undefined
  const nickname = message.chat_type === 'group'
    ? resolveGroupNickname(message, cli, profiles, nicknamesFile) : undefined
  const row = await detail
  if (!message.tenantKey) {
    if (row?.deleted || row?.sender?.is_agent) return
    if (!row?.sender?.tenant_key || row.sender.id_type !== 'open_id' || row.sender.id !== message.sender
      || row.chat_id !== message.conversation || row.message_id !== message.id || row.msg_type !== 'text') {
      throw new Error('unverified sender')
    }
    message.tenantKey = row.sender.tenant_key
    message.text = originalText(row.body?.content)
    if (!message.text.trim()) return
    message.revision = isoTime(row.update_time) ?? message.revision
  }
  if (nickname) Object.assign(message, await nickname)
  return message
}

const memberNameCache = new Map()

async function lookupMemberName(message, cli) {
  const key = `${message.appId}:${message.conversation}`
  let entry = memberNameCache.get(key)
  if (!entry || Date.now() > entry.expires) {
    try {
      const result = await cli(['api', 'GET', `/open-apis/im/v1/chats/${message.conversation}/members`,
        '--params', JSON.stringify({ member_id_type: 'open_id', page_size: 50 }), '--as', 'bot', '--format', 'json'])
      const items = result?.data?.items ?? result?.items ?? []
      const map = new Map()
      for (const item of items) {
        if (item?.member_id && typeof item.name === 'string' && item.name.trim()) {
          map.set(item.member_id, item.name.trim())
        }
      }
      entry = { map, expires: Date.now() + 60_000 }
      memberNameCache.set(key, entry)
    } catch {
      return undefined
    }
  }
  return entry.map.get(message.sender)
}

function lookupLocalNickname(message, nicknamesFile) {
  if (!nicknamesFile) return undefined
  try {
    const raw = JSON.parse(readFileSync(nicknamesFile, 'utf8').replace(/^\uFEFF/, ''))
    const byChat = raw?.[message.conversation]?.[message.sender]
    const byUser = raw?.[message.sender]
    const val = typeof byChat === 'string' ? byChat.trim() : typeof byUser === 'string' ? byUser.trim() : ''
    return val || undefined
  } catch { return undefined }
}

async function resolveGroupNickname(message, cli, profiles, nicknamesFile) {
  const own = await getOwnNickname(message, cli, profiles)
  if (own.groupNicknameSource !== 'unavailable') return own
  const local = lookupLocalNickname(message, nicknamesFile)
  if (local) return { groupNickname: local, groupNicknameSource: 'local-map' }
  const memberName = await lookupMemberName(message, cli)
  if (memberName) return { groupNickname: memberName, groupNicknameSource: 'chat.members.get' }
  return own
}

async function getOwnNickname(message, cli, profiles) {
  // The API allows a user to fetch only their own nickname. Neither name nor mentions are substitutes.
  for (const profile of profiles) {
    const flags = profile ? ['--profile', profile] : []
    try {
      const status = await cli(['auth', 'status', '--json', ...flags])
      if (status.appId !== message.appId || !status.identities?.user?.available ||
        status.identities.user.openId !== message.sender) continue
      const result = await cli(['im', 'chat.nickname', 'get', '--chat-id', message.conversation, '--as', 'user', '--json', ...flags])
      const nickname = result.data?.nickname
      if (typeof nickname !== 'string') continue
      // A profile can be re-authorized under a different account during a request.
      const check = await cli(['auth', 'status', '--json', ...flags])
      if (check.appId !== message.appId || check.identities?.user?.openId !== message.sender) continue
      return nickname.trim() ? { groupNickname: nickname, groupNicknameSource: 'chat.nickname.get' }
        : { groupNicknameSource: 'unset' }
    } catch { /* Missing scope, login or cross-tenant availability. Keep the field missing. */ }
  }
  return { groupNicknameSource: 'unavailable' }
}
