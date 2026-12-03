import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { OutboundAttachment, OutboundMessage, SourceContextLike, TriggerLike } from '../contracts.ts'
import { factDelivery, type Fact, type FactChannel } from '../facts.ts'
import { INBOX_KIND } from '../inbox-kind.ts'
import { MEMORY_KIND } from '../kind.ts'
import type { ReportStore } from '../reports.ts'
import { factThreadKey, legacyTicketResultId } from '../source.ts'
import type { LegacyOutboxStatus } from './legacy-notices.ts'
import type { MemoryStore } from './store.ts'
import { WORK_GRANT_ACTION } from './work.ts'

export interface LegacyWorkApproval {
  scopeId: string
  requesterId: string
  purpose: string
  grantId: string
  ticketId: string
}

type Ticket = {
  id: string
  origin?: { triggerId?: string; triggerIds?: string[] }
  ended?: { outcome?: string }
  assignments?: { report?: { state?: string; summary?: string } }[]
}

type Row = {
  scope_id: string
  requester_id: string
  grant_id: string
  purpose: string
  fact_id: string
  trigger_id: string
  thread: string
  ticket_id: string
  report_id: string | null
}

type DeliveryRow = {
  ticket_id: string
  read_grant_id: string
  deliver_grant_id: string
  route_id: string
  route_revision: number
  user_id: string
  payload_digest: string | null
}

type Terminal = { id: string; revision: number; destination: string }

const resultPrefix = 'kairos-result:'
const privateId = /^ou_[A-Za-z0-9_-]+$/u
const groupId = /^oc_[A-Za-z0-9_-]+$/u
const ticketPathSegment = /^[A-Za-z0-9_-]+$/u
const maxAttachmentBytes = 20 * 1024 * 1024

const schema = `
  CREATE TABLE IF NOT EXISTS v2_legacy_work (
    ticket_id TEXT PRIMARY KEY NOT NULL,
    scope_id TEXT NOT NULL REFERENCES memory_scope(id),
    requester_id TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    fact_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL UNIQUE,
    thread TEXT NOT NULL,
    report_id TEXT,
    FOREIGN KEY (scope_id,grant_id) REFERENCES memory_grant(scope_id,id),
    FOREIGN KEY (scope_id,requester_id) REFERENCES memory_person(scope_id,id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_legacy_work_delivery (
    ticket_id TEXT PRIMARY KEY NOT NULL REFERENCES v2_legacy_work(ticket_id),
    read_grant_id TEXT NOT NULL,
    deliver_grant_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    route_revision INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    payload_digest TEXT
  ) STRICT;
`

/** Holds audit references for work that still executes and delivers through its original DSH routes. */
export class LegacyWorkIndex {
  constructor(
    private readonly store: MemoryStore,
    private readonly source: Pick<SourceContextLike, 'threads' | 'tickets' | 'triggers'>,
    private readonly outboxStatus: (id: string) => LegacyOutboxStatus | undefined,
    private readonly reports?: Pick<ReportStore, 'get'>,
    private readonly hasAcceptDecision?: (thread: string, triggerId: string, ticketId: string) => boolean,
    private readonly dataDir?: string,
    { initialize = true }: { initialize?: boolean } = {},
  ) { if (initialize) store.db.exec(schema) }

  adopt(fact: Fact, approval: LegacyWorkApproval, now = Date.now()): LegacyWorkRecord {
    const { scopeId, requesterId, grantId, purpose, ticketId } = approval
    const thread = factThreadKey(fact)
    return this.store.transaction(() => {
      if (!readAllowed(this.store, approval, now)) throw new Error('Legacy work read is not authorized')
      const existing = this.row(ticketId)
      if (existing) {
        if (existing.scope_id !== scopeId || existing.requester_id !== requesterId || existing.fact_id !== fact.id
          || existing.purpose !== purpose) throw new Error('Legacy work identity is already bound')
        if (existing.grant_id !== grantId) {
          this.store.db.prepare('UPDATE v2_legacy_work SET grant_id=? WHERE ticket_id=?').run(grantId, ticketId)
        }
        const record = this.get(scopeId, ticketId, now)
        if (!record) throw new Error('DSH work trace is unavailable')
        return record
      }
      const ticket = this.source.tickets.get(ticketId) as Ticket | undefined
      const triggerId = ticket?.origin?.triggerId
      const trigger = triggerId ? this.source.triggers.get(triggerId) as TriggerLike | undefined : undefined
      const nativeThread = this.source.threads.get(thread) as { subscriptions?: string[] } | undefined
      if (factDelivery(fact) !== 'ticket' || fact.status !== 'done' || !triggerId || ticket?.id !== ticketId
        || !sameOrigin(ticket, triggerId) || trigger?.id !== triggerId || !isLegacyTrigger(trigger, fact.id)
        || (!nativeThread?.subscriptions?.includes(ticketId) && !this.hasAcceptDecision?.(thread, triggerId, ticketId))) {
        throw new Error('Legacy work requires a matching accepted DSH ticket')
      }
      this.store.db.prepare(`INSERT INTO v2_legacy_work
        (ticket_id,scope_id,requester_id,grant_id,purpose,fact_id,trigger_id,thread,report_id)
        VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(ticketId, scopeId, requesterId, grantId, purpose, fact.id, triggerId, thread, fact.reportId ?? null)
      return this.get(scopeId, ticketId, now)!
    })
  }

  get(scopeId: string, ticketId: string, now = Date.now()): LegacyWorkRecord | undefined {
    const row = this.row(ticketId)
    if (!row || row.scope_id !== scopeId
      || !readAllowed(this.store, readApproval(row), now)) return
    const ticket = this.source.tickets.get(ticketId) as Ticket | undefined
    if (ticket?.id !== ticketId || !sameOrigin(ticket, row.trigger_id)) return
    const resultId = legacyTicketResultId(ticketId)
    const resultStatus = this.outboxStatus(resultId) ?? 'unknown'
    const saved = row.report_id ? this.reports?.get(row.report_id) : undefined
    const version = saved?.versions.findLast(item => item.workerId === ticketId)?.version
    const report = saved && version !== undefined ? { id: saved.id, version } : undefined
    const outcome = ticket.ended?.outcome
    let state: LegacyWorkRecord['state'] = 'accepted'
    if (report || resultStatus === 'sent') state = 'reported'
    else if (outcome === 'completed' || outcome === 'merged' || ticket.assignments?.at(-1)?.report?.state === 'ready') state = 'awaiting_report'
    else if (outcome) state = 'closed'
    return { scopeId, requesterId: row.requester_id, factId: row.fact_id, triggerId: row.trigger_id,
      thread: row.thread, ticketId, resultId, state, resultStatus, ...(report && { report }) }
  }

  approveDelivery(scopeId: string, ticketId: string, deliverGrantId: string, now = Date.now()):
  { ticketId: string; resultId: string; routeId: string; routeRevision: number } {
    return this.store.transaction(() => {
      const work = this.row(ticketId)
      const existing = work && deliveryRow(this.store, ticketId)
      const terminal = work && currentTerminal(this.store, work)
      const resultId = legacyTicketResultId(ticketId)
      if (!work || work.scope_id !== scopeId || !readAllowed(this.store, readApproval(work), now)
        || !terminal || !deliverAllowed(this.store, work, deliverGrantId, terminal.id, now)) {
        throw new Error('Legacy work delivery is not authorized')
      }
      const result = { ticketId, resultId, routeId: terminal.id, routeRevision: terminal.revision }
      if (existing) {
        if (existing.deliver_grant_id !== deliverGrantId || !approvedNow(this.store, work, existing, now)) {
          throw new Error('Legacy work delivery is already bound')
        }
        return result
      }
      const ticket = this.source.tickets.get(ticketId) as Ticket | undefined
      const trigger = this.source.triggers.get(work.trigger_id) as TriggerLike | undefined
      const report = work.report_id && this.reports?.get(work.report_id)
      if (!ticketPathSegment.test(ticketId) || ticket?.id !== ticketId || !sameOrigin(ticket, work.trigger_id)
        || ticket.ended || ticket.assignments?.some(assignment => assignment.report?.state === 'ready')
        || !trigger || !isLegacyTrigger(trigger, work.fact_id) || !trustedInboxOrigin(trigger)
        || this.outboxStatus(resultId) !== undefined
        || (report && report.versions.some(version => version.workerId === ticketId))) {
        throw new Error('Legacy work delivery must be approved before the result is ready')
      }
      this.store.db.prepare(`INSERT INTO v2_legacy_work_delivery
        (ticket_id,read_grant_id,deliver_grant_id,route_id,route_revision,user_id) VALUES (?,?,?,?,?,?)`)
        .run(ticketId, work.grant_id, deliverGrantId, terminal.id, terminal.revision, terminal.destination)
      return result
    })
  }

  prepareDelivery(message: OutboundMessage, now = Date.now(), previouslyEnrolled = false): boolean {
    if (!workResultCandidate(message)) return !previouslyEnrolled
    return this.store.transaction(() => {
      const enrollment = deliveryForMessage(this.store, message)
      if (!enrollment) return !previouslyEnrolled
      const work = this.row(enrollment.ticket_id)
      if (!work || !canonicalEnvelope(message, enrollment) || !approvedNow(this.store, work, enrollment, now)) return false
      const ticket = this.source.tickets.get(work.ticket_id) as Ticket | undefined
      if (ticket?.id !== work.ticket_id || !sameOrigin(ticket, work.trigger_id) || ticket.ended?.outcome !== 'completed'
        || ticket.assignments?.at(-1)?.report?.summary !== message.text) return false
      const first = message.attachments?.[0]
      if (first && work.report_id && !this.reports?.get(work.report_id)?.versions.some(version =>
        version.workerId === work.ticket_id && version.summary === message.text && version.path === first.path,
      )) return false
      const digest = deliveryDigest(message, work.ticket_id, this.dataDir)
      if (!digest) return false
      if (enrollment.payload_digest !== null) return digest === enrollment.payload_digest
      this.store.db.prepare('UPDATE v2_legacy_work_delivery SET payload_digest=? WHERE ticket_id=?')
        .run(digest, work.ticket_id)
      return true
    })
  }

  deliveryChannel(ticketId: string): FactChannel | undefined {
    return storedLegacyWorkChannel(this.store, ticketId)
  }

  private row(ticketId: string): Row | undefined {
    return workRow(this.store, ticketId)
  }
}

export function storedLegacyWorkChannel(store: MemoryStore, ticketId: string): FactChannel | undefined {
  if (!tableExists(store, 'v2_legacy_work_delivery')) return
  const enrollment = deliveryRow(store, ticketId)
  if (enrollment) return privateChannel(enrollment.user_id)
}

/** Shared channel gate reads the persisted approval even with the legacy scheduler active. */
export function allowsStoredLegacyWorkDelivery(store: MemoryStore, message: OutboundMessage, dataDir: string, now = Date.now()): boolean {
  if (!workResultCandidate(message)) return true
  return store.transaction(() => {
    if (!tableExists(store, 'v2_legacy_work_delivery')) return true
    const enrollment = deliveryForMessage(store, message)
    if (!enrollment) return true
    const work = workRow(store, enrollment.ticket_id)
    return Boolean(work && enrollment.payload_digest && canonicalEnvelope(message, enrollment) && approvedNow(store, work, enrollment, now)
      && deliveryDigest(message, enrollment.ticket_id, dataDir) === enrollment.payload_digest)
  })
}

function readApproval(row: Row): LegacyWorkApproval {
  return { scopeId: row.scope_id, ticketId: row.ticket_id, requesterId: row.requester_id, grantId: row.grant_id, purpose: row.purpose }
}

function readAllowed(store: MemoryStore, approval: LegacyWorkApproval, now: number): boolean {
  if (!Number.isSafeInteger(now)
    || !store.db.prepare("SELECT 1 FROM memory_scope WHERE id=? AND kind='personal'").get(approval.scopeId)) return false
  const { scopeId, requesterId, purpose, grantId, ticketId } = approval
  const grant = currentSelfGrant(store, scopeId, requesterId, purpose, grantId, now)
  if (grant?.operation !== 'read') return false
  const limits = grant.restrictions
  return !!limits && typeof limits === 'object' && !Array.isArray(limits)
    && Array.isArray(limits.actions) && limits.actions.includes(WORK_GRANT_ACTION)
    && singleton(limits.ticketIds, ticketId)
}

function currentSelfGrant(store: MemoryStore, scopeId: string, requesterId: string, purpose: string, grantId: string, now: number) {
  const grant = store.getGrant(scopeId, grantId)
  if (!grant || grant.granteeRef !== 'kairos' || grant.purpose !== purpose
    || grant.subjectPersonId !== requesterId || grant.grantedByPersonId !== requesterId
    || grant.validFrom > now || (grant.validTo !== undefined && grant.validTo <= now)
    || (grant.revokedAt !== undefined && grant.revokedAt <= now)
    || store.isEvidenceWithdrawn(scopeId, grant.confirmationEvidenceId)) return
  const confirmation = store.getEvidence(scopeId, grant.confirmationEvidenceId, false)
  if (confirmation?.participants?.some(item => item.relation === 'speaker' && item.personId === requesterId)) return grant
}

function deliverAllowed(store: MemoryStore, work: Row, grantId: string, routeId: string, now: number): boolean {
  const grant = currentSelfGrant(store, work.scope_id, work.requester_id, work.purpose, grantId, now)
  if (grant?.operation !== 'deliver') return false
  const limits = grant.restrictions
  return !!limits && typeof limits === 'object' && !Array.isArray(limits) && Object.keys(limits).length === 4
    && singleton(limits.actions, 'report_result') && singleton(limits.ticketIds, work.ticket_id)
    && singleton(limits.channels, 'feishu-private') && singleton(limits.routeIds, routeId)
}

function approvedNow(store: MemoryStore, work: Row, enrollment: DeliveryRow, now: number): boolean {
  if (work.grant_id !== enrollment.read_grant_id || !readAllowed(store, readApproval(work), now)) return false
  const terminal = currentTerminal(store, work)
  return terminal?.id === enrollment.route_id && terminal.revision === enrollment.route_revision
    && terminal.destination === enrollment.user_id && deliverAllowed(store, work, enrollment.deliver_grant_id, terminal.id, now)
}

function currentTerminal(store: MemoryStore, work: Row): Terminal | undefined {
  if (!tableExists(store, 'v2_terminal_route')) return
  const route = store.db.prepare(`SELECT id,revision,destination FROM v2_terminal_route
    WHERE scope_id=? AND recipient_id=? AND channel='feishu-private' AND active=1`)
    .get(work.scope_id, work.requester_id) as Terminal | undefined
  if (route && privateId.test(route.destination)) return route
}

function workRow(store: MemoryStore, ticketId: string): Row | undefined {
  return store.db.prepare('SELECT * FROM v2_legacy_work WHERE ticket_id=?').get(ticketId) as Row | undefined
}

function deliveryRow(store: MemoryStore, ticketId: string): DeliveryRow | undefined {
  return store.db.prepare('SELECT * FROM v2_legacy_work_delivery WHERE ticket_id=?').get(ticketId) as DeliveryRow | undefined
}

function tableExists(store: MemoryStore, name: string): boolean {
  return store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined
}

function singleton(value: unknown, expected: string): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === expected
}

function workResultCandidate(message: OutboundMessage): boolean {
  return message.id.startsWith(resultPrefix)
    || (message.channel.source === INBOX_KIND && message.kind === 'reply' && message.ticketId !== undefined)
}

function deliveryForMessage(store: MemoryStore, message: OutboundMessage): DeliveryRow | undefined {
  if (message.id.startsWith(resultPrefix)) {
    const canonical = deliveryRow(store, message.id.slice(resultPrefix.length))
    if (canonical) return canonical
  }
  if (message.ticketId) return deliveryRow(store, message.ticketId)
}

function privateChannel(userId: string): FactChannel {
  return { source: INBOX_KIND, thread: 'feishu:user:' + userId, address: { userId } }
}

function canonicalEnvelope(message: OutboundMessage, enrollment: DeliveryRow): boolean {
  const channel = privateChannel(enrollment.user_id)
  return message.id === legacyTicketResultId(enrollment.ticket_id) && message.kind === 'reply'
    && message.ticketId === enrollment.ticket_id && message.channel.source === channel.source
    && message.channel.thread === channel.thread && message.channel.address.userId === enrollment.user_id
    && Object.keys(message.channel.address).length === 1
}

function trustedInboxOrigin(trigger: TriggerLike): boolean {
  const channel = trigger.channel
  if (!channel || channel.source !== INBOX_KIND || !channel.thread || Object.keys(channel.address).length !== 1) return false
  const { userId, chatId } = channel.address
  return (userId !== undefined && privateId.test(userId)) || (chatId !== undefined && groupId.test(chatId))
}

function deliveryDigest(message: OutboundMessage, ticketId: string, dataDir?: string): string | undefined {
  const attachments = message.attachments ?? []
  if (!message.text.trim() || attachments.length > 5 || !ticketPathSegment.test(ticketId)) return
  const manifest = attachments.length ? attachmentManifest(attachments, ticketId, dataDir) : []
  if (!manifest) return
  return createHash('sha256').update(JSON.stringify([message.id, message.ticketId, message.kind,
    message.channel.source, message.channel.thread, message.channel.address.userId, message.text, manifest,
  ])).digest('hex')
}

function attachmentManifest(attachments: OutboundAttachment[], ticketId: string, dataDir?: string) {
  if (!dataDir) return
  try {
    const dataRoot = realpathSync(dataDir)
    const expected = join(dataRoot, 'work', 'kairos-results', ticketId)
    const root = realpathSync(join(dataDir, 'work', 'kairos-results', ticketId))
    if (relative(expected, root) !== '' || !lstatSync(root).isDirectory()) return
    const manifest: Array<{ name: string; file: string; size: number; digest: string }> = []
    for (const [index, attachment] of attachments.entries()) {
      const { name, path } = attachment
      if (!name || /[/\\\p{Cc}\p{Cf}]/u.test(name) || !isAbsolute(path)) return
      const file = String(index + 1).padStart(2, '0') + '-' + name
      const filePath = realpathSync(path)
      if (relative(join(root, file), filePath) !== '' || basename(path) !== file
        || relative(join(root, file), resolve(dataRoot, relative(dataDir, path))) !== '') return
      const info = lstatSync(path)
      if (!info.isFile() || info.size > maxAttachmentBytes) return
      const content = readFileSync(path)
      if (content.byteLength !== info.size) return
      manifest.push({ name, file, size: info.size, digest: createHash('sha256').update(content).digest('hex') })
    }
    return manifest
  } catch { return }
}

export interface LegacyWorkRecord {
  scopeId: string
  requesterId: string
  factId: string
  triggerId: string
  thread: string
  ticketId: string
  resultId: string
  state: 'accepted' | 'awaiting_report' | 'reported' | 'closed'
  resultStatus: LegacyOutboxStatus | 'unknown'
  report?: { id: string; version: number }
}

function sameOrigin(ticket: Ticket, triggerId: string): boolean {
  return ticket.origin?.triggerId === triggerId
    && ticket.origin.triggerIds?.length === 1 && ticket.origin.triggerIds[0] === triggerId
}

function isLegacyTrigger(trigger: TriggerLike, factId: string): boolean {
  return trigger.source === MEMORY_KIND && trigger.human === false && trigger.id.startsWith(`${MEMORY_KIND}:${factId}:`)
    && trigger.meta?.factId === factId && trigger.meta.deliverable === true && trigger.threads?.length === 1
    && trigger.threads[0]?.source === MEMORY_KIND && trigger.threads[0].id === `fact:${factId}`
}
