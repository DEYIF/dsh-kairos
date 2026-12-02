import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Effects } from '@upstream/app/effects.ts'
import { Outbox } from '@upstream/app/outbox.ts'
import { sourceContextOf, type SourceContextDeps } from '@upstream/app/source-context.ts'
import { Store } from '@upstream/app/store.ts'
import { Engine } from '@upstream/core/index.ts'
import { Commands } from '@upstream/infra/commands.ts'
import { HealthBoard } from '@upstream/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '@upstream/policy.ts'
import { SourceRegistry } from '@upstream/sources/registry.ts'
import { memoryKind, MEMORY_KIND } from '../src/kind.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { createWorkReplyKind, ScopedWorkTracker, WORK_GRANT_ACTION, WORK_REPLY_KIND, type StructuredWork } from '../src/memory-v2/work.ts'
import { ReportStore } from '../src/reports.ts'
import { createLocalNoticeTransport, createNoticeChannel, submitNotice } from '../src/memory-v2/channel.ts'
import { ScopedReportDelivery } from '../src/memory-v2/report-delivery.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { TerminalRoutes } from '../src/memory-v2/terminal-routes.ts'
import { createFeishuNoticeTransport } from '../src/memory-v2/terminal-feishu.ts'

const now = Date.parse('2026-12-02T08:00:00Z')
const request: StructuredWork = {
  scopeId: 'office', requesterId: 'person', requestKey: 'requested-report', purpose: 'office-help',
  basisEvidenceId: 'message', approvalGrantId: 'worker-handoff',
  title: 'Summarize design review', task: 'Create a summary of the requested design review.',
  acceptanceCriteria: ['List the agreed decisions.'],
}

function setup(options: { sourceEnabled?: boolean; mode?: 'auto' | 'observe' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-work-dsh-'))
  const dsh = new Store(join(dir, 'dsh.sqlite'))
  const memoryPath = join(dir, 'memory.sqlite')
  let memory = new MemoryStore(memoryPath)
  memory.putScope({ id: request.scopeId, kind: 'workspace', timeZone: 'Asia/Hong_Kong' })
  memory.putScope({ id: 'other', kind: 'workspace', timeZone: 'Asia/Hong_Kong' })
  memory.putPerson({ scopeId: request.scopeId, id: request.requesterId })
  memory.appendEvidence({ scopeId: request.scopeId, id: request.basisEvidenceId, sourceKey: 'socket', externalId: 'm1',
    kind: 'message', receivedAt: now, participants: [{ relation: 'speaker', ref: 'speaker', personId: request.requesterId }],
  })
  memory.putGrant({ scopeId: request.scopeId, id: request.approvalGrantId, purpose: request.purpose,
    granteeRef: 'kairos', operation: 'read', grantedByPersonId: request.requesterId, subjectPersonId: request.requesterId,
    confirmationEvidenceId: request.basisEvidenceId, validFrom: now, restrictions: { actions: [WORK_GRANT_ACTION] },
  })
  dsh.saveSettings(SettingsSchema.parse({
    sources: { [MEMORY_KIND]: { enabled: options.sourceEnabled ?? true, config: {} } },
    eval: { mode: options.mode ?? 'auto' },
    policy: { rules: [{ id: 'write-report', name: 'Write report', enabled: true, instruction: 'Prepare the requested written summary.' }],
      sources: { [MEMORY_KIND]: { allowed: [], admission: { memory: { unlistedUnaddressed: 'inferred' } } } },
    },
  }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => dsh.settings(), board)
  sources.register(memoryKind as never)
  sources.register(createWorkReplyKind() as never)
  const effects = new Effects(dsh, board, () => now)
  const deployment = { stateDir: dir } as SourceContextDeps['deployment']
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const outbox = new Outbox({ store: dsh, effects, sources, commands, paused: () => false })
  const engine = new Engine({ repo: dsh, scope: sources, policy: () => settingsPolicy(dsh.settings(), sources),
    assessor: { request: vi.fn(), release: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox, now: () => new Date(now).toISOString(),
  })
  const ctx = sourceContextOf({ store: dsh, outbox, engine, sources, commands, deployment,
    ready: Promise.resolve(), configured: () => true, receive: trigger => engine.receive(trigger),
  }, memoryKind)
  return { dir, dsh, engine, outbox, effects, sources, ctx, get memory() { return memory },
    restart() { memory.close(); memory = new MemoryStore(memoryPath); return new ScopedWorkTracker(memory) },
    async close() { await effects.drain(); memory.close(); dsh.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

it('reconciles real DSH intake, acceptance, result and report without publishing native replies', async () => {
  const h = setup()
  try {
    let work = new ScopedWorkTracker(h.memory)
    const original = work.request(request, now)
    expect(work.request(request, now)).toEqual(original)
    expect(work.get('other', original.id)).toBeUndefined()
    const scope = request.scopeId
    await expect(work.submit(scope, original.id, { ...h.ctx, receive(trigger) {
      expect(h.ctx.receive(trigger)).toBe('stored')
      throw new Error('restart after DSH persisted the Trigger')
    } }, now)).rejects.toThrow('restart after DSH persisted')
    expect(work.get(scope, original.id)?.state).toBe('requested')
    work = h.restart()
    expect(await work.submit(scope, original.id, h.ctx, now)).toMatchObject({ state: 'submitted', intake: 'duplicate' })
    expect(work.refresh(scope, original.id, h.ctx)).toMatchObject({ state: 'submitted' })

    const decision = h.engine.decide(original.triggerId, { kind: 'accept', title: request.title, scope: 'summary only',
      reason: 'matches enabled policy', rules: ['write-report'],
    })
    const ticketId = decision.ticketId!
    const ticket = h.dsh.tickets.get(ticketId)!
    expect(ticket).toMatchObject({ origin: { triggerId: original.triggerId },
      channels: [{ source: WORK_REPLY_KIND, thread: original.thread, address: { workId: original.id } }],
    })
    expect(work.refresh(scope, original.id, h.ctx, 'wrong-ticket')?.state).toBe('submitted')
    expect(work.refresh(scope, original.id, h.ctx)).toMatchObject({ state: 'accepted', ticketId })
    h.engine.assignmentStarted(ticketId, ticket.assignments[0]!.id)
    h.engine.report(ticketId, { state: 'ready', summary: 'Document is ready' })
    expect(work.refresh(scope, original.id, h.ctx)).toMatchObject({ state: 'awaiting_report', ticketId })

    const result = h.engine.reply({ purpose: 'result', ticketId, text: 'No external destination' })
    expect(h.dsh.receipts.get(result.id)?.channel.source).toBe(WORK_REPLY_KIND)
    h.effects.start()
    await h.outbox.sent()
    expect(h.dsh.receipts.get(result.id)).toMatchObject({ status: 'dropped', dropped: { reason: 'channelGone' } })

    expect(work.recordReport(scope, original.id, h.ctx, { id: 'bogus', thread: 'unrelated', version: 1 })?.state).toBe('awaiting_report')
    const reports = new ReportStore(h.ctx.state)
    const report = reports.record({ title: request.title, path: join('private', 'summary.md'), summary: 'Reviewed', thread: original.thread })
    expect(work.recordReport(scope, original.id, h.ctx, { id: report.id, version: report.currentVersion, thread: report.thread! }))
      .toMatchObject({ state: 'reported', report: { id: report.id, version: 1, thread: original.thread } })
    expect(work.get(scope, original.id)?.report).not.toHaveProperty('path')
  } finally { await h.close() }
})

it.each(['local-file', 'feishu-private'] as const)('delivers one scoped report through DSH to %s and rechecks access', async channel => {
  const h = setup()
  try {
    const work = new ScopedWorkTracker(h.memory)
    const { scopeId, purpose, requesterId } = request
    const item = work.request(request, now)
    await work.submit(scopeId, item.id, h.ctx, now)
    const ticketId = h.engine.decide(item.triggerId, { kind: 'accept', title: request.title, scope: 'summary only',
      reason: 'matches enabled policy', rules: ['write-report'] }).ticketId!
    const ticket = h.dsh.tickets.get(ticketId)!
    const directory = join(h.dir, 'worker')
    const output = join(directory, 'summary.md')
    mkdirSync(directory)
    writeFileSync(output, 'Review accepted.')
    h.dsh.tickets.save({ ...ticket, execution: { directory, name: 'test-worker', assignment: 'summary' } })
    h.engine.assignmentStarted(ticketId, ticket.assignments[0]!.id)
    h.engine.report(ticketId, { state: 'ready', summary: 'Review ready' })
    const reports = new ReportStore(h.ctx.state)
    const delivery = new ScopedReportDelivery(work, h.ctx, reports)
    const routes = new TerminalRoutes(h.memory, ['feishu-private'])
    const target = channel === 'feishu-private'
      ? routes.bind({ scopeId, recipientId: requesterId, channel, destination: 'ou_office_test' }) : undefined
    const runtime = new MemoryRuntime(h.memory, 'active', (intent, at) => delivery.allowed(h.memory, intent, at), routes)
    const sink = join(h.dir, 'out')
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body))
      expect(body.userId).toBe('ou_office_test')
      expect(body.chatId).toBeUndefined()
      expect(body.id).toMatch(/^kairos-v2:/)
      expect(body.files).toHaveLength(1)
      expect(readFileSync(body.files[0], 'utf8')).toBe('Review accepted.')
      return Response.json({ ok: true, messageId: 'om_notice', files: [{ messageId: 'om_file' }] })
    })
    const transport = channel === 'local-file'
      ? createLocalNoticeTransport(sink, action => delivery.attachment(action))
      : createFeishuNoticeTransport({
        workDir: join(h.dir, 'staging'),
        resolveUserId: action => routes.resolve(action.scopeId, action.recipientId, action.channel, action.terminal)?.destination,
        readAttachment: action => delivery.attachment(action),
        fetchImpl,
      })
    h.sources.register(createNoticeChannel(runtime, transport, () => now) as never)
    const grant = 'deliver-report'
    expect(delivery.refresh(scopeId, item.id, ticketId)).toMatchObject({ state: 'reported', report: { version: 1 } })
    expect(() => delivery.queue(runtime, 'other', item.id, grant, now)).toThrow('not available')
    expect(() => delivery.queue(runtime, scopeId, item.id, grant, now, channel)).toThrow('not authorized')
    h.memory.putGrant({ scopeId, id: grant, purpose, granteeRef: 'kairos', operation: 'deliver', grantedByPersonId: requesterId,
      subjectPersonId: requesterId, confirmationEvidenceId: request.basisEvidenceId, validFrom: now,
      restrictions: { actions: ['report_result'], channels: [channel], workIds: [item.id],
        ...(target ? { routeIds: [target.id] } : {}),
      },
    })
    expect(delivery.queue(runtime, scopeId, item.id, grant, now, channel))
      .toEqual(delivery.queue(runtime, scopeId, item.id, grant, now + 1, channel))
    runtime.evaluateDue(now)
    const [queued] = runtime.listActions(scopeId)
    expect(queued?.status).toBe('queued')
    await runtime.dispatchNext(action => submitNotice(h.ctx, action), now)
    h.effects.start()
    await h.outbox.sent()
    expect(h.dsh.receipts.get(queued!.action.id)).toMatchObject({ status: 'sent' })
    if (channel === 'local-file') {
      const [file] = readdirSync(sink)
      const delivered = JSON.parse(readFileSync(join(sink, file!), 'utf8'))
      expect(delivered.report).toMatchObject({ version: 1, fileName: 'summary.md' })
      expect(Buffer.from(delivered.report.base64, 'base64').toString()).toBe('Review accepted.')
    } else {
      expect(fetchImpl).toHaveBeenCalledOnce()
    }

    writeFileSync(output, 'Amended review.')
    expect(delivery.refresh(scopeId, item.id)).toMatchObject({ report: { version: 2 } })
    delivery.queue(runtime, scopeId, item.id, grant, now, channel)
    runtime.evaluateDue(now)
    h.memory.revokeGrant(scopeId, grant, now)
    await runtime.dispatchNext(action => submitNotice(h.ctx, action), now)
    expect(runtime.listActions(scopeId).map(value => value.status)).toEqual(['sent', 'canceled'])
    if (channel === 'local-file') expect(readdirSync(sink)).toHaveLength(1)
    else expect(fetchImpl).toHaveBeenCalledOnce()
  } finally { await h.close() }
})

it('retains the filtered state when a replay sees a DSH Trigger with no admitted thread', async () => {
  const h = setup({ sourceEnabled: false })
  try {
    const work = new ScopedWorkTracker(h.memory)
    const original = work.request(request, now)
    await expect(work.submit(request.scopeId, original.id, { ...h.ctx, receive(trigger) {
      expect(h.ctx.receive(trigger)).toBe('filtered')
      throw new Error('interrupted after filtered receipt')
    } }, now)).rejects.toThrow('interrupted')
    expect(await work.submit(request.scopeId, original.id, h.ctx, now)).toMatchObject({ state: 'filtered', intake: 'duplicate' })
    expect(work.refresh(request.scopeId, original.id, h.ctx)?.state).toBe('filtered')
  } finally { await h.close() }
})

it('requires scoped grants, enforces revocation before submission, and leaves admission to DSH', async () => {
  const h = setup({ mode: 'observe' })
  try {
    const work = new ScopedWorkTracker(h.memory)
    expect(() => work.request({ ...request, scopeId: 'other' }, now)).toThrow('lacks scoped authorization')
    const first = work.request(request, now)
    expect(() => work.request({ ...request, task: 'changed' }, now)).toThrow('identity is already bound')
    const second = work.request({ ...request, requestKey: 'other-before-revocation' }, now)
    await expect(work.submit(request.scopeId, first.id, { ...h.ctx, receive(trigger) {
      expect(h.ctx.receive(trigger)).toBe('stored')
      throw new Error('interrupted after stored receipt')
    } }, now)).rejects.toThrow('interrupted')
    expect(() => h.engine.decide(first.triggerId, { kind: 'accept', title: 'x', scope: 'x', reason: 'x', rules: ['write-report'] })).toThrow()
    h.memory.revokeGrant(request.scopeId, request.approvalGrantId, now)
    await expect(work.submit(request.scopeId, second.id, h.ctx, now)).rejects.toThrow('approval is no longer active')
    expect(h.ctx.triggers.get(second.triggerId)).toBeUndefined()
    const receive = vi.fn(h.ctx.receive)
    expect(await work.submit(request.scopeId, first.id, { ...h.ctx, receive }, now)).toMatchObject({ state: 'submitted', intake: 'duplicate' })
    expect(receive).not.toHaveBeenCalled()
  } finally { await h.close() }
})
