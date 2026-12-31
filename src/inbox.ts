import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { SourceContextLike } from './contracts.ts'
import type { InboxConfig } from './inbox-kind.ts'
import { INBOX_HEALTH, INBOX_KIND } from './inbox-kind.ts'

export interface InboxMessage {
  id: string
  source: string
  conversation: string
  sender: string
  at?: string
  capturedAt?: string
  text: string
  chatType?: string
  threadId?: string
  replyTo?: string
  appId?: string
  tenantKey?: string
  groupNickname?: string
  groupNicknameSource?: string
  revision?: string
  rootId?: string
  mentions?: { id: string; key?: string; name?: string }[]
}

export interface InboxScan {
  messages: InboxMessage[]
  invalid: number
  missingRoot?: true
}

export interface InboxWatchOptions {
  ctx: SourceContextLike
  signal: AbortSignal
  intervalMs?: number
  onRunInput(message: InboxMessage): Promise<boolean>
}

const SEEN_PREFIX = 'kairos-inbox:seen:'
const RUN_PREFIX = 'kairos-inbox:run:'
export function inboxDir(dataDir: string, config: InboxConfig | undefined): string {
  const configured = config?.dir?.trim()
  return configured ? resolve(configured) : join(dataDir, 'kairos-inbox')
}

export function inboxMessageKey(message: InboxMessage): string {
  return `${message.source}:${message.id}`
}

function seenKey(message: InboxMessage): string {
  return `${SEEN_PREFIX}${inboxMessageKey(message)}`
}

function runKey(message: InboxMessage): string {
  return RUN_PREFIX + inboxMessageKey(message)
}

const instant = z.iso.datetime({ offset: true })

function sourceTimestamp(value: unknown): string | undefined {
  const parsed = instant.safeParse(value)
  if (!parsed.success) return undefined
  const time = Date.parse(parsed.data)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/** Writers on Windows may prepend a UTF-8 BOM; JSON.parse does not accept it. */
function parseJson(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, ''))
}

function parseMessage(raw: unknown, directory: string, file: string): InboxMessage | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const id = asString(value.id) ?? file.replace(/\.json$/i, '')
  const declaredSource = asString(value.source)
  if (declaredSource !== undefined && declaredSource !== directory) return undefined
  const source = declaredSource ?? directory
  const text = asString(value.text)
  if (!id || !source || !text) return undefined
  const capturedAt = sourceTimestamp(value.capturedAt)
  const at = capturedAt ?? sourceTimestamp(value.at)
  return {
    id,
    source,
    conversation: asString(value.conversation) ?? '',
    sender: asString(value.sender) ?? '',
    ...(at === undefined ? {} : { at }),
    ...(capturedAt === undefined ? {} : { capturedAt }),
    ...(typeof value.chat_type === 'string' ? { chatType: value.chat_type } : {}),
    ...(typeof value.thread_id === 'string' ? { threadId: value.thread_id } : {}),
    ...(typeof value.reply_to === 'string' ? { replyTo: value.reply_to } : {}),
    appId: asString(value.appId ?? value.app_id),
    tenantKey: asString(value.tenantKey ?? value.tenant_key),
    groupNickname: asString(value.groupNickname),
    groupNicknameSource: asString(value.groupNicknameSource),
    rootId: asString(value.root_id),
    revision: asString(value.revision),
    mentions: Array.isArray(value.mentions) ? value.mentions.flatMap(m => {
      const id = asString(m?.id)
      return id ? [{ id, key: asString(m?.key), name: asString(m?.name) }] : []
    }) : undefined,
    text,
  }
}

async function readProvider(dir: string, directory: string, invalid: { count: number }): Promise<InboxMessage[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const messages: InboxMessage[] = []
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.json')) continue
    try {
      const raw = parseJson(await readFile(join(dir, name), 'utf8'))
      const message = parseMessage(raw, directory, name)
      if (message) messages.push(message)
      else invalid.count += 1
    } catch {
      invalid.count += 1
    }
  }
  return messages
}

/**
 * Reads one JSON file per chat message. The layout is `<root>/<source>/<message>.json`; a JSON file directly under the
 * root is also accepted and must name its own `source`.
 */
export async function scanInbox(root: string): Promise<InboxScan> {
  const invalid = { count: 0 }
  let entries: import('node:fs').Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { messages: [], invalid: 0, missingRoot: true }
    throw error
  }
  const messages: InboxMessage[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) {
      messages.push(...await readProvider(join(root, entry.name), entry.name, invalid))
      continue
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue
    try {
      const raw = parseJson(await readFile(join(root, entry.name), 'utf8'))
      const message = parseMessage(raw, asString((raw as Record<string, unknown> | null)?.source) ?? 'unknown', entry.name)
      if (message) messages.push(message)
      else invalid.count += 1
    } catch {
      invalid.count += 1
    }
  }
  messages.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '') || a.id.localeCompare(b.id))
  return { messages, invalid: invalid.count }
}

// Preserve first-seen timestamps, including missing capture times, across retries and upgrades.
function received(ctx: SourceContextLike, message: InboxMessage): InboxMessage {
  const id = inboxMessageKey(message)
  function remember(key: string, at?: string) {
    const previous = ctx.state.get<string | null>(key)
    if (previous !== undefined) return previous ?? undefined
    ctx.state.set(key, at ?? null)
    return at
  }
  const capturedAt = remember('kairos-inbox:source-time:' + id, message.capturedAt)
  const at = remember('kairos-inbox:timestamp:' + id, capturedAt ?? message.at)
  return { ...message, at, capturedAt }
}

/** Hand each Feishu message to the grant-checked duplex runtime. The run store also deduplicates after a crash. */
export async function watchInbox({ ctx, signal, intervalMs, onRunInput }: InboxWatchOptions): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    let wait = intervalMs ?? 500
    try {
      const config = ctx.configured() ? ctx.config<InboxConfig>(INBOX_KIND) : undefined
      if (!config) {
        ctx.report(INBOX_HEALTH, { state: 'starting', detail: '等待启用飞书收件箱' })
        wait = intervalMs ?? 5000
      } else {
        const root = inboxDir(ctx.deployment.stateDir, config)
        const scan = await scanInbox(root)
        if (scan.missingRoot && config.dir?.trim()) throw new Error('找不到桥接写入目录，请检查配置')
        let count = 0
        for (const message of scan.messages) {
          if (signal.aborted) return
          if (message.source !== 'feishu' || ctx.state.get(seenKey(message)) || ctx.state.get(runKey(message)) === 'owned') continue
          const input = received(ctx, message)
          ctx.state.set(runKey(message), 'pending')
          if (!await onRunInput(input)) throw new Error('运行时未接收飞书消息')
          ctx.state.set(runKey(message), 'owned')
          if (++count >= config.batchSize) { wait = 0; break }
        }
        ctx.report(INBOX_HEALTH, { state: 'ready', detail: `本次接收 ${count} 条，无法解析 ${scan.invalid} 个文件` })
      }
    } catch (error) {
      if (!signal.aborted) ctx.report(INBOX_HEALTH, { state: 'error', detail: `飞书收件箱将在下次扫描重试。\n${String(error)}` })
      wait = intervalMs ?? 5000
    }
    await delay(wait, undefined, { signal }).catch(error => { if (!signal.aborted) throw error })
  }
}
