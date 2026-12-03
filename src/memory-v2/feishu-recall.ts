import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SourceContextLike, SourceKindLike } from '../contracts.ts'
import type { AdmittedInboxMessage } from '../inbox.ts'
import { applyMemberNoticeCommand, parseMemberNoticeCommand, renderMemberNoticeReason, renderMemberNotices, type MemberNoticeCommand } from './member-notices.ts'
import { queryMemory } from './query.ts'
import { parseMemoryRecall, renderMemoryRecall } from './recall-text.ts'
import type { MemoryRuntime } from './runtime.ts'
import type { MemoryStore } from './store.ts'
import { FEISHU_NOTICE_CHANNEL, type FeishuDeliveryMessage, type FeishuResult } from './terminal-feishu.ts'
import type { TerminalRoutes } from './terminal-routes.ts'

const kind = 'kairos-recall'
const stub = 'Kairos member memory reply'
const freshnessMs = 5 * 60_000
const requestId = /^kairos-recall:[a-f0-9]{64}$/u
export const recallConversation = z.string().max(200).regex(/^oc_[A-Za-z0-9_-]+$/u)
const id = z.string().min(1).max(200)
export const feishuRecallBindingSchema = z.strictObject({
  conversation: recallConversation,
  sender: z.string().max(200).regex(/^ou_[A-Za-z0-9_-]+$/u),
  scopeId: id, principalId: id, purpose: id,
  manageReminders: z.boolean().optional(),
})

export type FeishuMemberRequest = { kind: 'recall'; query: string } | { kind: 'notice'; command: MemberNoticeCommand }

export function parseFeishuMemberRequest(text: string): FeishuMemberRequest | undefined {
  const command = parseMemberNoticeCommand(text)
  if (command) return { kind: 'notice', command }
  const recall = parseMemoryRecall(text)
  if (recall) return { kind: 'recall', query: recall.query }
}

type BindingInput = z.infer<typeof feishuRecallBindingSchema>
type Binding = BindingInput & { terminalId: string; terminalRevision: number; enrolledAt: number; revision: number }
type RequestOperation = 'recall' | 'notice-list' | 'notice-result'
type RecallRequest = {
  conversation: string; binding_revision: number; query: string | null
  operation: RequestOperation
  expires_at: number; status: 'pending' | 'sent' | 'gone' | 'unknown'
}
export type FeishuRecallDelivery = FeishuDeliveryMessage & { userId: string }

const schema = `
  CREATE TABLE IF NOT EXISTS v2_feishu_recall_binding (
    conversation TEXT PRIMARY KEY NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    revision INTEGER NOT NULL,
    active INTEGER NOT NULL CHECK(active IN (0,1))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_feishu_recall_request (
    id TEXT PRIMARY KEY NOT NULL,
    conversation TEXT NOT NULL REFERENCES v2_feishu_recall_binding(conversation),
    binding_revision INTEGER NOT NULL, query TEXT, expires_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','sent','gone','unknown')),
    operation TEXT NOT NULL DEFAULT 'recall' CHECK(operation IN ('recall','notice-list','notice-result'))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS v2_feishu_recall_expiry ON v2_feishu_recall_request(expires_at);
`

/** Retains the question only until delivery; the DSH Outbox carries an opaque request ID. */
export class FeishuMemoryRecall {
  private pruneAfter = 0

  constructor(private readonly store: MemoryStore, private readonly routes: TerminalRoutes,
    private readonly deliver: (message: FeishuRecallDelivery) => Promise<FeishuResult>,
    private readonly runtime: MemoryRuntime,
    private readonly withdrawOutbox?: (id: string) => void,
  ) {
    store.db.exec(schema)
    if (!store.db.prepare("SELECT 1 FROM pragma_table_info('v2_feishu_recall_request') WHERE name='operation'").get()) {
      store.db.exec(`ALTER TABLE v2_feishu_recall_request ADD COLUMN operation TEXT NOT NULL DEFAULT 'recall'
        CHECK(operation IN ('recall','notice-list','notice-result'))`)
    }
  }

  bind(input: BindingInput, now = Date.now()): { conversation: string; revision: number } {
    const binding = feishuRecallBindingSchema.parse(input)
    return this.store.transaction(() => {
      const terminal = this.routes.find(binding.scopeId, binding.principalId, FEISHU_NOTICE_CHANNEL)
      if (terminal?.destination !== binding.sender) throw new Error('Recall requires a private Feishu terminal bound to the same sender')
      const current = this.binding(binding.conversation)
      if (current?.terminalId === terminal.id && current.terminalRevision === terminal.revision
        && current.sender === binding.sender && current.scopeId === binding.scopeId && current.principalId === binding.principalId
        && current.purpose === binding.purpose && Boolean(current.manageReminders) === Boolean(binding.manageReminders)) {
        return { conversation: binding.conversation, revision: current.revision }
      }
      const next = JSON.stringify({ ...binding, terminalId: terminal.id, terminalRevision: terminal.revision, enrolledAt: now })
      const row = this.store.db.prepare(`INSERT INTO v2_feishu_recall_binding VALUES (?,?,1,1)
        ON CONFLICT(conversation) DO UPDATE SET payload=excluded.payload,revision=revision+1,active=1 RETURNING revision`)
        .get(binding.conversation, next)!
      return { conversation: binding.conversation, revision: Number(row.revision) }
    })
  }

  unbind(conversation: string): boolean {
    return this.store.db.prepare('UPDATE v2_feishu_recall_binding SET active=0,revision=revision+1 WHERE conversation=? AND active=1')
      .run(conversation).changes === 1
  }

  enqueue(message: AdmittedInboxMessage, request: FeishuMemberRequest, source: Pick<SourceContextLike, 'notify'>,
    now = Date.now()): void {
    if (message.source !== 'feishu' || message.addressed !== 'direct') return
    const capturedAt = Date.parse(message.capturedAt ?? '')
    if (!Number.isFinite(capturedAt) || capturedAt > now + 5_000 || capturedAt + freshnessMs <= now) return
    const id = kind + ':' + createHash('sha256').update(JSON.stringify([message.source, message.id])).digest('hex')
    const pending = this.store.transaction(() => {
      const binding = this.currentBinding(message.conversation)
      if (!binding || binding.sender !== message.sender || capturedAt < binding.enrolledAt
        || (request.kind === 'notice' && !binding.manageReminders)) return
      const previous = this.request(id)
      if (previous) {
        if (previous.status === 'pending' && previous.conversation === message.conversation
          && previous.binding_revision === binding.revision) return { withdrawnActionIds: [] }
        return
      }
      let operation: RequestOperation = 'recall'
      let content: string | null = null
      let withdrawnActionIds: readonly string[] = []
      if (request.kind === 'recall') content = request.query
      else if (request.command.kind === 'list' || request.command.kind === 'explain') {
        operation = 'notice-list'
        if (request.command.kind === 'explain') content = request.command.code
      }
      else {
        operation = 'notice-result'
        const result = applyMemberNoticeCommand(this.runtime, binding, request.command, now, capturedAt)
        content = result.text
        withdrawnActionIds = result.withdrawnActionIds
      }
      this.store.db.prepare(`INSERT INTO v2_feishu_recall_request
        (id,conversation,binding_revision,query,expires_at,status,operation) VALUES (?,?,?,?,?,'pending',?)`)
        .run(id, message.conversation, binding.revision, content, capturedAt + freshnessMs, operation)
      return { withdrawnActionIds }
    })
    if (!pending) return
    for (const actionId of pending.withdrawnActionIds) {
      try { this.withdrawOutbox?.(actionId) } catch { console.error('Kairos could not withdraw a muted reminder') }
    }
    source.notify({ id, kind: 'reply', text: stub,
      channel: { source: kind, thread: id, address: { routeId: id } } })
  }

  prune(now = Date.now()): void {
    if (now < this.pruneAfter) return
    this.store.db.prepare('DELETE FROM v2_feishu_recall_request WHERE expires_at<=?').run(now)
    this.pruneAfter = now + 30_000
  }

  channel(): SourceKindLike {
    const title = { zh: 'Kairos 私聊记忆查询', en: 'Kairos private memory recall' }
    const route = (address: Record<string, string>) =>
      Object.keys(address).length === 1 && requestId.test(address.routeId ?? '') ? address.routeId : undefined
    return { kind, title, description: title, schema: z.object({}), fields: [], health: [],
      scope: () => ({ listened: false, reason: 'outbound_only' }),
      channel: {
        allowed: address => route(address) !== undefined,
        link: () => ({ url: '', label: title }),
        send: async (_host, message) => {
          if (message.channel.source !== kind || message.channel.thread !== message.id || route(message.channel.address) !== message.id
            || message.kind !== 'reply' || message.text !== stub || message.ticketId !== undefined || message.attachments?.length) return 'gone'
          return this.send(message.id)
        },
      },
    }
  }

  private async send(id: string): Promise<'sent' | 'gone'> {
    const prepared = this.store.transaction(() => {
      const now = Date.now()
      const row = this.request(id)
      if (row?.status === 'sent') return 'sent'
      if (row?.status !== 'pending') return 'gone'
      const binding = this.currentBinding(row.conversation)
      if (!binding || binding.revision !== row.binding_revision || row.expires_at <= now
        || (row.operation !== 'recall' && !binding.manageReminders)
        || (row.operation !== 'notice-list' && row.query === null)) {
        this.finish(id, 'gone')
        return 'gone'
      }
      const text = row.operation === 'notice-list' ? (row.query === null ? renderMemberNotices(this.runtime, binding, now)
        : renderMemberNoticeReason(this.runtime, binding, row.query, now))
        : row.operation === 'notice-result' ? row.query!
          : renderMemoryRecall(queryMemory(this.store, binding, { query: row.query!, limit: 5 }, now))
      return {
        id, scopeId: binding.scopeId, recipientId: binding.principalId, userId: binding.sender, channel: FEISHU_NOTICE_CHANNEL,
        text,
      }
    })
    if (typeof prepared === 'string') return prepared
    const result = await this.deliver(prepared)
    this.finish(id, typeof result === 'string' ? result : 'unknown')
    return result === 'sent' ? 'sent' : 'gone'
  }

  private finish(id: string, status: 'sent' | 'gone' | 'unknown'): void {
    this.store.db.prepare('UPDATE v2_feishu_recall_request SET query=NULL,status=? WHERE id=? AND status=\'pending\'')
      .run(status, id)
  }

  private binding(conversation: string): Binding | undefined {
    const row = this.store.db.prepare('SELECT payload,revision FROM v2_feishu_recall_binding WHERE conversation=? AND active=1')
      .get(conversation) as { payload: string; revision: number } | undefined
    return row && { ...JSON.parse(row.payload) as Omit<Binding, 'revision'>, revision: row.revision }
  }

  private currentBinding(conversation: string): Binding | undefined {
    const binding = this.binding(conversation)
    const terminal = binding && this.routes.resolve(binding.scopeId, binding.principalId, FEISHU_NOTICE_CHANNEL,
      { id: binding.terminalId, revision: binding.terminalRevision })
    return terminal?.destination === binding?.sender ? binding : undefined
  }

  private request(id: string): RecallRequest | undefined {
    return this.store.db.prepare('SELECT conversation,binding_revision,query,expires_at,status,operation FROM v2_feishu_recall_request WHERE id=?')
      .get(id) as RecallRequest | undefined
  }
}
