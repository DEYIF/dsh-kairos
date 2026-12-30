import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { archiveDays } from '../scripts/home/archive.mjs'
import { trusted, type Source } from './agreements.ts'
import type { DuplexRuntime } from './duplex-runtime.ts'

const token = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32)
const clean = (value: string) => value.replace(/(?:ou|oc|om|on|cli)_[a-z0-9_-]+/gi, '[已隐藏]').trim()
type Message = { id: string; at: number; sender: string; text: string }
type Group = { id: string; name: string; messages: Message[] }

// Older origins don't record chat_type, and the study handler intentionally blanks their text.
// Accept only the bridge file for this exact authorized revision, never a directory-wide import.
async function legacyText(root: string, s: Source) {
  const id = /^feishu:(om_[\w-]{1,116}):/.exec(s.id)?.[1]
  if (!id) return
  try {
    const file = join(root, 'data', 'kairos-inbox', 'feishu', id + '.json')
    const m = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    if (m.source === 'feishu' && m.chat_type === 'group' && m.message_type === 'text' && m.id === id &&
        s.id === 'feishu:' + id + ':' + (m.revision ?? '1') && m.revision === s.revision &&
        m.sender === s.actor && m.conversation === s.chat && m.appId === s.appId && m.tenantKey === s.tenantKey &&
        Date.parse(m.capturedAt) === s.at && typeof m.text === 'string' && (!s.text || s.text === m.text)) return m.text as string
  } catch { /* A missing or malformed file does not establish group membership. */ }
}

// Read-only management view. Never feed the transcript to the household model or the activity planner.
export async function homeFeishu(rt: DuplexRuntime, group?: string, before?: string) {
  const g = rt.control.grant, now = rt.control.now()
  const days = Math.min(archiveDays() || 7, 7)
  const since = Math.max(g.since, now - days * 86_400_000)
  const byChat = new Map<string, Group>()
  function ensure(chat: string, label?: string) {
    const id = token('group', g.epoch, g.appId, g.tenantKey, chat)
    if (!byChat.has(chat)) byChat.set(chat, { id, name: clean(label ?? '') || '授权群 ' + id.slice(0, 4), messages: [] })
    return byChat.get(chat)!
  }
  if (g.active && g.chat) {
    for (const item of rt.chats) if (g.chat === '*' || item.id === g.chat) ensure(item.id, item.label)
    if (g.chat !== '*') ensure(g.chat)
  }
  const seen = new Set<string>()
  if (g.active && g.chat && g.appId && g.tenantKey) {
    for (const { source: s, original } of rt.store.groupOrigins(g.epoch, since, now)) {
      if (s.channel !== 'feishu' || !s.chat || !trusted(g, s) || s.outcome?.status === 'context') continue
      const text = original ?? await legacyText(rt.opts.root, s)
      if (!text?.trim()) continue
      const target = ensure(s.chat)
      const id = token(target.id, s.id.split(':')[1])
      if (seen.has(id)) continue
      seen.add(id)
      const sender = clean(s.groupNickname ?? '') ||
        (s.actor === g.owner ? '设备主人' : '群成员 ' + token(target.id, s.actor).slice(0, 4))
      target.messages.push({ id, sender, text: clean(text), at: s.at })
    }
  }
  const current = rt.control.grant
  if (!current.active || current.epoch !== g.epoch || current.since !== g.since || current.chat !== g.chat ||
      current.appId !== g.appId || current.tenantKey !== g.tenantKey) throw new Error('家庭授权已变化')
  const groups = [...byChat.values()].map(({ id, name, messages }) => ({
    id, name, count: messages.length, lastAt: messages[0]?.at,
  })).sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
  const selected = [...byChat.values()].find(item => item.id === (group ?? groups[0]?.id))
  if (group && !selected) throw new Error('群聊不在当前授权范围内')
  const [at, key] = before?.split('-') ?? []
  const rows = (selected?.messages ?? []).filter(m => !before || m.at < Number(at) || m.at === Number(at) && m.id < key!)
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
  const messages = rows.slice(0, 50).reverse()
  const oldest = messages[0]
  const nextBefore = rows.length > messages.length && oldest ? oldest.at + '-' + oldest.id : undefined
  return { groups, group: selected?.id, since, days, messages, nextBefore }
}
