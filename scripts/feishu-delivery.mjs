import { DatabaseSync } from 'node:sqlite'
import { isoTime } from './inbox-file.mjs'
import { chatId, digest, messageId, originalText, userId } from './feishu-input.mjs'

const bot = ['--as', 'bot', '--format', 'json']
const settled = new Set(['sent', 'read', 'replied'])
const now = () => new Date().toISOString()

// Keep only digests and receipt metadata. A crash after the durable 'unknown' write can never
// turn a possibly successful platform request into another send, even past Feishu's UUID TTL.
export function createDeliveries({ path, appId, policy, cli, attachment, privateUser, privateChat }) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;' +
    'CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, entry TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS dms (recipient TEXT PRIMARY KEY, chat TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS platform_ids (message_id TEXT PRIMARY KEY, key TEXT NOT NULL)')
  const keyOf = id => digest(appId + '\n' + id)
  const get = key => JSON.parse(db.prepare('SELECT entry FROM receipts WHERE key=?').get(key)?.entry ?? 'null')
  function save(key, entry) {
    db.prepare('INSERT OR REPLACE INTO receipts VALUES(?,?)').run(key, JSON.stringify(entry))
  }
  function rememberChat(user, chat) {
    if (chatId(chat) && policy.maySend(user)) db.prepare('INSERT OR REPLACE INTO dms VALUES(?,?)').run(keyOf(user), chat)
  }
  if (privateUser && privateChat) rememberChat(privateUser, privateChat)

  function accepted(key, entry, part, id) {
    if (!messageId(id)) return
    const conflict = db.prepare('SELECT key FROM platform_ids WHERE message_id=?').get(id)
    if ((conflict && conflict.key !== key) || entry.parts.some(p => p.messageId === id)) return
    db.prepare('INSERT OR IGNORE INTO platform_ids VALUES(?,?)').run(id, key)
    Object.assign(part, { messageId: id, status: 'sent', acceptedAt: now() })
    save(key, entry)
  }
  function recordInbound(message) {
    if (message.chat_type !== 'p2p' || message.appId !== appId || !policy.maySend(message.sender)) return
    rememberChat(message.sender, message.conversation)
    if (!messageId(message.reply_to)) return
    const key = db.prepare('SELECT key FROM platform_ids WHERE message_id=?').get(message.reply_to)?.key
    const entry = key && get(key)
    const part = entry?.parts.find(p => p.messageId === message.reply_to)
    if (entry?.user !== message.sender || !part || Date.parse(message.capturedAt) < part.at) return
    Object.assign(part, { status: 'replied', confirmedAt: message.capturedAt })
    save(key, entry)
  }

  function describe(entry) {
    if (!entry) return { status: 'absent' }
    const parts = entry.parts
    const body = parts.find(p => p.kind === 'text')
    const files = parts.filter(p => p.kind === 'file').map(({ messageId, status }) => ({ messageId, status }))
    const complete = parts.every(p => settled.has(p.status))
    const status = complete ? (body ?? parts[0]).status : parts.some(p => settled.has(p.status)) ? 'partial'
      : parts.some(p => p.status === 'unknown') ? 'unknown' : 'failed'
    return { status, messageId: body?.messageId, acceptedAt: body?.acceptedAt, confirmedAt: body?.confirmedAt, files }
  }

  async function reconcile(key, entry) {
    const dm = db.prepare('SELECT chat FROM dms WHERE recipient=?').get(keyOf(entry.user))?.chat
    for (const part of entry.parts) {
      if (!policy.maySend(entry.user)) return
      try {
        if (part.status === 'unknown' && part.kind === 'text' && dm) {
          const query = { container_id_type: 'chat', container_id: dm, page_size: 50,
            start_time: String(Math.floor(part.at / 1000) - 2), end_time: String(Math.ceil(part.at / 1000) + 65) }
          const history = await cli(['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(query), ...bot])
          const candidates = history.data?.items?.filter(m => m.chat_id === dm && m.sender?.id === appId &&
            m.sender?.sender_type === 'app' && m.msg_type === 'text' && !m.deleted &&
            Number(m.create_time) >= part.at - 2000 && Number(m.create_time) <= part.at + 65000 &&
            digest(originalText(m.body?.content)) === part.hash)
          if (candidates?.length === 1 && !history.data.has_more) accepted(key, entry, part, candidates[0].message_id)
        }
        if (part.status !== 'sent' || Date.now() - part.at > 7 * 86400_000 || Date.now() - (part.lastChecked ?? 0) < 8000) continue
        part.lastChecked = Date.now()
        save(key, entry)
        const r = await cli(['im', 'messages', 'read_users', '--message-id', part.messageId, '--user-id-type', 'open_id', ...bot])
        const reader = r.data?.items?.find(item => item.user_id === entry.user)
        if (reader && policy.maySend(entry.user)) {
          Object.assign(part, { status: 'read', confirmedAt: isoTime(reader.timestamp) ?? now() })
          save(key, entry)
        }
      } catch { /* Missing read scope and transient errors are never positive receipts. */ }
    }
  }

  async function deliver({ id, userId: user, chatId: group, text = '', files = [] }, grant) {
    const valid = () => policy.maySend(user) && grant !== undefined && grant === policy.generation()
    if (group || !userId(user) || !valid()) return { status: 'revoked' }
    if (!id || typeof id !== 'string' || typeof text !== 'string' || !Array.isArray(files) || files.length > 5
      || files.some(f => typeof f !== 'string') || (!text.trim() && !files.length)) return { status: 'invalid' }
    const key = keyOf(id)
    const fingerprint = digest(JSON.stringify([user, text, files, policy.selected()]))
    const existing = get(key)
    if (existing && existing.fingerprint !== fingerprint) return { status: 'conflict' }
    const parts = [
      ...(text.trim() ? [{ kind: 'text', hash: digest(text), status: 'pending' }] : []),
      ...files.map((_, index) => ({ kind: 'file', index, status: 'pending' })),
    ]
    const entry = existing ?? { user, fingerprint, parts }
    if (existing && entry.parts.some(p => p.status === 'unknown')) await reconcile(key, entry)
    for (const [i, part] of entry.parts.entries()) {
      if (settled.has(part.status)) continue
      if (!valid()) return { status: 'revoked' }
      if (part.status === 'unknown') break
      let file
      if (part.kind === 'file') {
        try { file = attachment(files[part.index]) } catch {
          part.status = 'failed'
          save(key, entry)
          break
        }
        if (part.hash && part.hash !== file.hash) return { status: 'conflict' }
        part.hash = file.hash
      }
      if (!valid()) return { status: 'revoked' }
      part.at = Date.now()
      part.status = 'unknown'
      save(key, entry)
      try {
        const response = await cli(['im', '+messages-send', '--user-id', user,
          ...(file ? ['--file', file.name] : ['--text', text]), ...bot,
          '--idempotency-key', digest(key + ':' + i).slice(0, 44)], file?.cwd)
        const data = response.data ?? response
        accepted(key, entry, part, data.message_id ?? data.message?.message_id)
        if (part.status === 'sent') rememberChat(user, data.chat_id ?? data.message?.chat_id)
      } catch (error) {
        if (error?.rejected) {
          part.status = 'failed'
          save(key, entry)
        }
      }
      if (!settled.has(part.status)) break
    }
    return describe(entry)
  }

  async function status(id) {
    const key = keyOf(id)
    const entry = get(key)
    if (!entry) return { status: 'absent' }
    if (!policy.maySend(entry.user)) return { status: 'revoked' }
    await reconcile(key, entry)
    return describe(entry)
  }
  // Serialize reads and writes so two simultaneous HTTP requests cannot send the same part.
  let queue = Promise.resolve()
  function serialize(fn) {
    return (...args) => {
      const next = queue.then(() => fn(...args))
      queue = next.catch(() => undefined)
      return next
    }
  }
  const submit = serialize(deliver)
  return { deliver: payload => submit(payload, policy.generation()), status: serialize(status),
    recordInbound: serialize(recordInbound), close: () => db.close() }
}
