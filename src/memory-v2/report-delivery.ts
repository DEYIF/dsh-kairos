import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, sep } from 'node:path'
import type { SourceContextLike } from '../contracts.ts'
import type { Report, ReportStore } from '../reports.ts'
import { collectAttachments } from '../source.ts'
import type { MemoryRuntime, NoticeAction, NoticeIntent } from './runtime.ts'
import type { ScopedWorkRecord, ScopedWorkTracker } from './work.ts'

const maxReportBytes = 20 * 1024 * 1024
const deliveryPurpose = 'report_result'

function digest(content: Buffer): string { return createHash('sha256').update(content).digest('hex') }

export interface ReportAttachment { name: string; content: Buffer }
export type ReportDeliveryChannel = 'local-file' | 'feishu-private'

interface ReportTicket {
  execution?: { directory?: string }
  assignments?: Array<{ report?: { state?: string; summary?: string } }>
}

export class ScopedReportDelivery {
  constructor(
    private readonly tracker: ScopedWorkTracker,
    private readonly source: SourceContextLike,
    private readonly reports: Pick<ReportStore, 'get' | 'byThread' | 'record'>,
  ) {}

  refresh(scopeId: string, id: string, ticketId?: string): ScopedWorkRecord | undefined {
    let work = this.tracker.refresh(scopeId, id, this.source, ticketId)
    if (!work?.ticketId || (work.state !== 'awaiting_report' && work.state !== 'reported')) return work
    const generated = this.recordWorkerArtifact(work)
    const candidates = generated ? [generated, ...this.reports.byThread(work.thread)] : this.reports.byThread(work.thread)
    for (const report of candidates) {
      if (work.report && report.id !== work.report.id) continue
      if (!this.read(work, report, report.currentVersion)) continue
      work = this.tracker.recordReport(scopeId, id, this.source, {
        id: report.id, version: report.currentVersion, thread: work.thread,
      })
      break
    }
    return work
  }

  queue(runtime: MemoryRuntime, scopeId: string, id: string, grantId: string, now = Date.now(),
    channel: ReportDeliveryChannel = 'local-file', origin: 'explicit' | 'automatic' = 'explicit'): NoticeIntent {
    const work = this.refresh(scopeId, id)
    const pointer = work?.report
    if (!work || !pointer || !this.tracker.canReadResult(work, now)) throw new Error('Report is not available in this work scope')
    const report = this.reports.get(pointer.id)
    const output = report && this.read(work, report, pointer.version)
    if (!report || !output) throw new Error('The report artifact is unavailable')
    const workRequest = work.request
    const intentId = 'report:' + createHash('sha256').update(JSON.stringify([
      work.id, pointer.id, pointer.version, ...(channel === 'local-file' ? [] : [channel]),
    ])).digest('hex')
    const existing = runtime.getIntent(scopeId, intentId)
    const intent: NoticeIntent = existing ?? {
      rule: { id: intentId, scope_id: scopeId, source: 'explicit_request', due_at: now },
      basisEvidenceId: workRequest.basisEvidenceId,
      recipientId: workRequest.requesterId,
      purpose: workRequest.purpose,
      text: '《' + report.title + '》已完成，版本 ' + pointer.version + '。',
      channel,
      terminal: runtime.terminalFor(scopeId, workRequest.requesterId, channel),
      revision: 1,
      state: 'active',
      report: { workId: id, id: pointer.id, version: pointer.version, digest: digest(output.content), grantId,
        ...(origin === 'automatic' ? { automatic: true } : {}),
      },
    }
    let approved = intent
    if (existing?.report?.automatic && (origin === 'explicit' || existing.report.grantId !== grantId)) {
      const { automatic: _automatic, ...report } = existing.report
      approved = { ...existing, revision: existing.revision + 1,
        report: { ...report, grantId, ...(origin === 'automatic' ? { automatic: true } : {}) },
      }
    }
    if (approved.report?.grantId !== grantId || !this.allowed(runtime.store, approved, now)) {
      throw new Error('Report delivery is not authorized')
    }
    runtime.putIntent(approved)
    return approved
  }

  allowed(store: MemoryRuntime['store'], intent: NoticeIntent, now: number): boolean {
    const pointer = intent.report
    if (!pointer || !['local-file', 'feishu-private'].includes(intent.channel)) return false
    const work = this.tracker.get(intent.rule.scope_id, pointer.workId)
    if (!work || work.state !== 'reported' || work.request.requesterId !== intent.recipientId
      || work.request.purpose !== intent.purpose || work.request.basisEvidenceId !== intent.basisEvidenceId
      || work.report?.id !== pointer.id || work.report.version !== pointer.version || !this.tracker.canReadResult(work, now)) return false
    return this.grantAllows(store, work, pointer.grantId, intent.channel, intent.terminal?.id, now)
  }

  grantAllows(store: MemoryRuntime['store'], work: ScopedWorkRecord, grantId: string, channel: string, routeId: string | undefined, now: number): boolean {
    const grant = store.listGrants(work.request.scopeId, now).find(value => value.id === grantId)
    if (!grant || grant.operation !== 'deliver' || grant.granteeRef !== 'kairos'
      || grant.subjectPersonId !== work.request.requesterId || grant.purpose !== work.request.purpose) return false
    const limits = grant.restrictions
    return Boolean(limits && typeof limits === 'object' && !Array.isArray(limits)
      && Array.isArray(limits.actions) && limits.actions.includes(deliveryPurpose)
      && Array.isArray(limits.channels) && limits.channels.includes(channel)
      && Array.isArray(limits.workIds) && limits.workIds.includes(work.id)
      && (channel === 'local-file' || (routeId && Array.isArray(limits.routeIds) && limits.routeIds.includes(routeId))))
  }

  attachment(action: NoticeAction): ReportAttachment | undefined {
    const pointer = action.report
    if (!pointer) return
    const work = this.tracker.get(action.scopeId, pointer.workId)
    const report = this.reports.get(pointer.id)
    if (!work || work.request.requesterId !== action.recipientId || !report) return
    const attachment = this.read(work, report, pointer.version)
    if (attachment && digest(attachment.content) === pointer.digest) return attachment
  }

  private read(work: ScopedWorkRecord, report: Report, version: number): ReportAttachment | undefined {
    if (!work.ticketId || report.thread !== work.thread || report.currentVersion !== version) return
    const item = report.versions.find(candidate => candidate.version === version)
    if (!item || !isAbsolute(item.path) || (item.workerId && item.workerId !== work.ticketId)) return
    const directory = this.ticket(work)?.execution?.directory
    if (!directory) return
    return this.readFile(directory, item.path)
  }

  private ticket(work: ScopedWorkRecord): ReportTicket | undefined {
    return work.ticketId ? this.source.tickets.get(work.ticketId) as ReportTicket | undefined : undefined
  }

  private recordWorkerArtifact(work: ScopedWorkRecord): Report | undefined {
    const ticket = this.ticket(work)
    const directory = ticket?.execution?.directory
    const report = ticket?.assignments?.at(-1)?.report
    if (!directory || report?.state !== 'ready' || !report.summary) return
    const id = 'worker-report:' + work.id
    if (work.report && work.report.id !== id) return
    if (!work.report && this.reports.byThread(work.thread).some(existing => this.read(work, existing, existing.currentVersion))) return
    const attachments = collectAttachments(directory)
    const [file] = attachments
    if (attachments.length !== 1 || !file) return
    const artifact = this.readFile(directory, file.path)
    if (!artifact) return
    const contentDigest = digest(artifact.content)
    const existing = this.reports.get(id)
    if (existing?.versions.at(-1)?.contentDigest === contentDigest) return existing
    return this.reports.record({
      id, title: work.request.title, path: file.path, thread: work.thread, workerId: work.ticketId,
      summary: report.summary, contentDigest,
    })
  }

  private readFile(directory: string, candidate: string): ReportAttachment | undefined {
    try {
      const root = realpathSync(directory)
      const path = realpathSync(candidate)
      const child = relative(root, path)
      if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) return
      const stat = statSync(path)
      if (!stat.isFile() || stat.size > maxReportBytes) return
      const content = readFileSync(path)
      if (content.byteLength <= maxReportBytes) return { name: basename(path), content }
    } catch (error) {
      if (typeof error !== 'object' || !error || !('code' in error)) throw error
    }
  }
}
