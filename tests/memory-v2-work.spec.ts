import { mkdtempSync, rmSync } from 'node:fs'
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
  return { dsh, engine, outbox, effects, ctx, get memory() { return memory },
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
