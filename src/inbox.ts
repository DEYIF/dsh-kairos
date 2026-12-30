import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promptTemplate, promptText } from './prompt-text.ts'
import type { RuntimeLike, SourceContextLike } from './contracts.ts'
import type { InboxConfig } from './inbox-kind.ts'
import { INBOX_HEALTH, INBOX_KIND } from './inbox-kind.ts'
import { feishuChannel, rememberInboxRelay } from './inbox-source.ts'
import type { FeishuMessageSource } from './inbox-source.ts'
import type { FactChannel, FactStore } from './facts.ts'
import type { Principal } from './audience.ts'
import { EventStore, relatedEvents, type EventMemory } from './events.ts'
import { renderObservation, type ObservationStore } from './observations.ts'
import { fillPrompt, hasPlaceholder, readPrompt } from './prompts.ts'
import { findSourceTime, rememberMessageSourceTime, sourceTimeInstruction, sourceTimestamp } from './source-time.ts'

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
  host: RuntimeLike
  signal: AbortSignal
  events?: EventStore
  observations?: ObservationStore
  facts?: FactStore
  availability?: { render(now?: Date): string }
  principal?: Principal
  timeZone?: string
  intervalMs?: number
  /** true hands exclusive ownership to the run store. Throw to retry without a legacy relay. */
  onRunInput?(message: InboxMessage): Promise<boolean>
  onInboundBatch?(batch: readonly InboxMessage[]): void | Promise<void>
  serviceContext?(batch: readonly InboxMessage[]): string
}

const SEEN_PREFIX = 'kairos-inbox:seen:'
const RUN_PREFIX = 'kairos-inbox:run:'
export const MEMORY_RULES_FILE = 'kairos-memory-rules.md'

export function memoryRulesPath(stateDir: string): string {
  return join(stateDir, MEMORY_RULES_FILE)
}

/** Optional user-editable narrowing rules. Missing or unreadable files are simply not applied. */
export async function readMemoryRules(stateDir: string): Promise<string | undefined> {
  try {
    const text = await readFile(memoryRulesPath(stateDir), 'utf8')
    const trimmed = text.trim()
    return trimmed.length === 0 ? undefined : truncate(trimmed, 4_000)
  } catch {
    return undefined
  }
}

/** The chat that wrote a message, used only to send a reminder/result back to the same conversation. */
export function factChannelFor(message: InboxMessage): FactChannel | undefined {
  if (message.source !== 'feishu' || !message.conversation.startsWith('oc_')) return undefined
  return feishuChannel(message.conversation)
}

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

function sameScope(a: InboxMessage, b: InboxMessage): boolean {
  if (!a.conversation && !b.conversation) return !a.appId && !b.appId
  return a.source === b.source && a.conversation === b.conversation && a.appId === b.appId && a.tenantKey === b.tenantKey
}

function feishuSourceOf(message: InboxMessage): FeishuMessageSource | undefined {
  return factChannelFor(message) === undefined ? undefined : { chatId: message.conversation, messageId: message.id }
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

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

export const DEFAULT_INBOX_TEMPLATE = promptTemplate('inbox')

export interface InboxPromptContext {
  recent?: readonly InboxMessage[]
  events?: readonly EventMemory[]
  template?: string
  now?: Date
  availability?: string
  principal?: Principal
  timeZone?: string
}

function renderMessage(message: InboxMessage, index: number): string {
  const who = message.sender || '未知发送者'
  const where = message.conversation || '未知会话'
  const channel = factChannelFor(message)
  const suffix = channel === undefined ? '' : `\n   channel=${JSON.stringify(channel)}`
  const origin = { kind: 'message', id: inboxMessageKey(message), capturedAt: message.capturedAt ?? null }
  const attribution = message.source !== 'feishu' ? '' : `\n   sender=${JSON.stringify({
    appId: message.appId, tenantKey: message.tenantKey, openId: who, groupNickname: message.groupNickname ?? null,
    groupNicknameSource: message.groupNicknameSource, replyTo: message.replyTo, rootId: message.rootId,
    mentions: message.mentions, revision: message.revision,
  })}`
  return `${index + 1}. [${message.source}/${where}] ${who} (id=${message.id})\n   origin=${JSON.stringify(origin)}${attribution}\n${truncate(message.text, 1500)}${suffix}`
}

function renderEvent(event: EventMemory): string {
  const facts = event.facts.length === 0
    ? '   facts: 无'
    : `   facts:\n${event.facts.map(fact => `   - [${fact.kind}/${fact.status}] ${truncate(fact.text, 500)}`).join('\n')}`
  const cues = event.cues.length === 0
    ? '   cues: 无'
    : `   cues:\n${event.cues.map(cue => `   - ${cue.type}: ${truncate(cue.at ?? cue.when ?? '', 300)}${cue.reason === undefined ? '' : `（${cue.reason}）`}`).join('\n')}`
  return [
    `- id=${event.id} eventKey=${event.eventKey} status=${event.status}`,
    `  title=${event.title}${event.time === undefined ? '' : ` time=${event.time}`} participants=${event.participants.join('、') || '未知'}`,
    `  context: ${truncate(event.context, 800) || '无'}`,
    facts,
    cues,
  ].join('\n')
}

/** The text one inbox batch sends to the Router. Messages are data; the template is user-editable. */
export function memoryPrompt(
  messages: readonly InboxMessage[],
  extra?: string,
  context: InboxPromptContext = {},
): string {
  const template = context.template !== undefined && hasPlaceholder(context.template, 'messages')
    ? context.template
    : DEFAULT_INBOX_TEMPLATE
  const custom = extra?.trim()
  const recent = (context.recent ?? []).filter(message => messages[0] && sameScope(messages[0], message)).map(renderMessage)
  const events = (context.events ?? []).map(renderEvent)
  const ownerId = context.principal?.feishuUserId
  const prompt = fillPrompt(template, {
    extra: [
      custom === undefined ? '' : promptText('classic-memory#extra', { custom }),
      promptText('classic-memory#partial'),
      messages.some(message => factChannelFor(message) !== undefined) ? promptText('classic-memory#feishu') : '',
      ownerId === undefined ? '' : promptText('classic-memory#owner', { ownerId }),
      context.availability === undefined ? '' : `## 用户可用性（全局状态）\n${context.availability}`,
    ].filter(Boolean).join('\n\n'),
    events: events.length === 0 ? '无相关事件。' : events.join('\n'),
    recent: recent.length === 0 ? '无。' : recent.join('\n'),
    messages: messages.map(renderMessage).join('\n'),
    now: (context.now ?? new Date()).toISOString(),
  })
  return `${sourceTimeInstruction(context.timeZone)}\n\n${prompt}`
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

/**
 * Polls the inbox and gives each batch to the master Session as a queued relay. The Router turn is the only place the
 * text is interpreted; `sessions.prompt` deduplicates by request id, so a crash between delivery and the seen marker does
 * not create a second extraction.
 */
export async function watchInbox({ ctx, host, events: providedEvents, observations, facts, availability, principal, signal, intervalMs, timeZone, onRunInput, onInboundBatch, serviceContext }: InboxWatchOptions): Promise<void> {
  await ctx.ready
  const events = providedEvents ?? new EventStore(ctx.state)
  while (!signal.aborted) {
    let wait = intervalMs ?? 5_000
    try {
      if (!ctx.configured()) {
        ctx.report(INBOX_HEALTH, { state: 'starting', detail: '等待部署配置（stateDir）' })
      } else {
        const config = ctx.config<InboxConfig>(INBOX_KIND)
        if (config === undefined) {
          ctx.report(INBOX_HEALTH, { state: 'starting', detail: '消息收件箱未启用' })
        } else {
          const root = inboxDir(ctx.deployment.stateDir, config)
          const scan = await scanInbox(root)
          const unique = new Set<string>()
          const fresh = scan.messages.filter(message => {
            if (unique.has(seenKey(message)) || ctx.state.get<boolean>(seenKey(message))) return false
            unique.add(seenKey(message))
            const run = ctx.state.get<string>(runKey(message))
            return run !== 'owned' && (run !== 'pending' || !!onRunInput)
          })
          if (scan.missingRoot && config.dir?.trim()) {
            ctx.report(INBOX_HEALTH, {
              state: 'error',
              detail: `配置的消息目录不存在（${root}）。请核对桥接写入目录。收件箱会继续重试此路径。`,
            })
          } else if (fresh.length === 0) {
            ctx.report(INBOX_HEALTH, {
              state: 'ready',
              detail: `${root}：${scan.messages.length} 条消息，0 条待整理${scan.invalid > 0 ? `；${scan.invalid} 个文件无法解析` : ''}`,
            })
          } else {
            const chatId = factChannelFor(fresh[0]!)?.thread
            const boundary = fresh.findIndex(message => !sameScope(fresh[0]!, message))
            const maxBatch = Math.max(1, Math.min(20, config.batchSize))
            const incoming = fresh.slice(0, boundary === -1 ? maxBatch : Math.min(boundary, maxBatch)).map(message => ({
              ...message,
              capturedAt: rememberMessageSourceTime(ctx.state, inboxMessageKey(message), message.capturedAt),
            }))
            const batch: InboxMessage[] = []
            for (const message of incoming) {
              if (signal.aborted) return
              if (onRunInput) {
                ctx.state.set(runKey(message), 'pending')
                const owned = await onRunInput(message)
                ctx.state.set(runKey(message), owned ? 'owned' : undefined)
                if (owned) continue
              }
              batch.push(message)
            }
            if (!batch.length) {
              ctx.report(INBOX_HEALTH, { state: 'ready', detail: `运行时已接收 ${incoming.length} 条消息` })
              if (fresh.length <= incoming.length) await delay(intervalMs ?? 500, signal)
              continue
            }
            try {
              await onInboundBatch?.(batch)
            } catch {
              // Keep the direct Router path available during a sidecar outage.
            }
            if (signal.aborted) return
            const ids = batch.map(inboxMessageKey).join('|')
            const requestId = `kairos-inbox:${createHash('sha1').update(ids).digest('hex').slice(0, 16)}`
            const rules = await readMemoryRules(ctx.deployment.configDir ?? ctx.deployment.stateDir)
            const extra = [config.prompt?.trim(), rules?.trim(), serviceContext?.(batch)].filter((text): text is string => Boolean(text)).join('\n\n')
            const batchIds = new Set(batch.map(inboxMessageKey))
            const recent = scan.messages
              .filter(message => sameScope(batch[0]!, message) && !ctx.state.get(runKey(message))
                && !batchIds.has(inboxMessageKey(message)) && ctx.state.get<boolean>(seenKey(message)))
              .slice(-20)
              .map(message => ({
                ...message,
                capturedAt: findSourceTime(ctx.state, undefined, { kind: 'message', id: inboxMessageKey(message) }),
              }))
            const queries = batch.flatMap(message => [
              { text: message.text, at: message.capturedAt, timeZone, sender: message.sender },
              { text: message.conversation },
            ])
            const related = relatedEvents(events, queries, 8, events.list().filter(event => event.source?.chatId === chatId))
            const template = await readPrompt(ctx.deployment.configDir ?? ctx.deployment.stateDir, 'inbox')
            // Legacy observations have no app/tenant/chat ACL and cannot be shared with a chat.
            const observationContext = chatId ? [] : observations?.recent(5) ?? []
            const observationSection = observationContext.length === 0 ? '' : '\n' + promptText('classic-memory#observations', {
              observations: observationContext.map(renderObservation).join('\n'),
            })
            const unlinked = (facts?.list() ?? [])
              .filter(fact => fact.source?.chatId === chatId
                && fact.eventId === undefined && fact.status !== 'done' && fact.status !== 'cancelled')
              .slice(-5)
            const unlinkedSection = unlinked.length === 0 ? '' : '\n' + promptText('classic-memory#facts', {
              facts: unlinked.map(fact => `- id=${fact.id} status=${fact.status}${fact.dueAt === undefined ? '' : ` dueAt=${fact.dueAt}`} subject=${fact.subject}`).join('\n'),
            })
            const sources = batch.flatMap(message => feishuSourceOf(message) ?? [])
            const prompt = `${memoryPrompt(batch, extra || undefined, { recent, events: related, template, timeZone, ...(principal === undefined ? {} : { principal }), ...(availability === undefined ? {} : { availability: availability.render() }) })}${observationSection}${unlinkedSection}`
            const relayId = host.sessions.promptedId?.(requestId) ?? `dsh-superagent:${requestId}`
            rememberInboxRelay(ctx.state, relayId, sources)
            await host.sessions.prompt(host.masterId, requestId, prompt, 'queue')
            for (const message of batch) ctx.state.set(seenKey(message), true)
            ctx.report(INBOX_HEALTH, {
              state: 'ready',
              detail: `已把 ${batch.length} 条消息交给 Router 整理；${fresh.length - batch.length} 条等待下一批`,
            })
          }
          wait = intervalMs ?? (onRunInput ? 500 : Math.max(2_000, config.intervalSeconds * 1_000))
        }
      }
    } catch (error) {
      ctx.report(INBOX_HEALTH, { state: 'error', detail: `消息收件箱处理失败：${String(error)}` })
    }
    await delay(wait, signal)
  }
}
