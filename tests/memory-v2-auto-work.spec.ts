import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { sourceContextOf, type SourceContextDeps } from '@upstream/app/source-context.ts'
import { Store } from '@upstream/app/store.ts'
import { Engine } from '@upstream/core/index.ts'
import { Commands } from '@upstream/infra/commands.ts'
import { SettingsSchema, settingsPolicy } from '@upstream/policy.ts'
import { SourceRegistry } from '@upstream/sources/registry.ts'
import { memoryKind, MEMORY_KIND } from '../src/kind.ts'
import { AutomaticWorkReports, findAcceptedWorkTicket } from '../src/memory-v2/auto-work.ts'
import { ScopedReportDelivery } from '../src/memory-v2/report-delivery.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { ScopedWorkTracker, WORK_GRANT_ACTION, type ScopedWorkRecord } from '../src/memory-v2/work.ts'
import { ReportStore } from '../src/reports.ts'

const start = Date.parse('2026-12-02T08:00:00Z')
const scopeId = 'workspace'
const personId = 'owner'
const purpose = 'office'

function setup(mode: 'active' | 'shadow' = 'active') {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-auto-work-'))
  const workDir = join(dir, 'worker')
  mkdirSync(workDir)
  const file = join(workDir, 'report.md')
  const sqlite = join(dir, 'kairos.sqlite')
  let store = new MemoryStore(sqlite)
  store.putScope({ id: scopeId, kind: 'workspace', timeZone: 'Asia/Hong_Kong' })
  store.putPerson({ scopeId, id: personId })
  store.appendEvidence({ scopeId, id: 'request', sourceKey: 'manual', externalId: 'req', receivedAt: start, kind: 'message',
    participants: [{ ref: personId, relation: 'speaker', personId }],
  })
  const grant = { scopeId, purpose, granteeRef: 'kairos', subjectPersonId: personId, grantedByPersonId: personId,
    confirmationEvidenceId: 'request', validFrom: start,
  }
  store.putGrant({ ...grant, id: 'work', operation: 'read', restrictions: { actions: [WORK_GRANT_ACTION] } })

  const dsh = new Store(join(dir, 'dsh.sqlite'))
  dsh.saveSettings(SettingsSchema.parse({
    eval: { mode: 'auto' },
    policy: { rules: [{ id: 'report', name: 'Report', enabled: true, instruction: 'Prepare the approved report.' }],
      sources: { [MEMORY_KIND]: { allowed: [], admission: { memory: { unlistedUnaddressed: 'inferred' } } } },
    },
  }))
  const sources = new SourceRegistry(() => dsh.settings())
  sources.register(memoryKind as never)
  const outbox = { send: vi.fn(), status: () => undefined, withdraw: vi.fn(), sent: async () => {} }
  const engine = new Engine({ repo: dsh, scope: sources, policy: () => settingsPolicy(dsh.settings(), sources),
    assessor: { request: vi.fn(), release: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, outbox,
    now: () => new Date(start).toISOString(),
    prepareTicket: ticket => ({ ...ticket, execution: { name: 'fixture', directory: workDir, assignment: 'Write report' } }),
  })
  const deployment = { stateDir: dir } as SourceContextDeps['deployment']
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn((trigger: Parameters<Engine['receive']>[0]) => engine.receive(trigger))
  const nativeContext = sourceContextOf({ store: dsh, outbox, engine, sources, commands, deployment, receive,
    ready: Promise.resolve(), configured: () => true,
  }, memoryKind)
  const ctx = { ...nativeContext, threads: { ...nativeContext.threads, get(id: string) {
    const thread = nativeContext.threads.get(id)
    return thread && { ...thread, subscriptions: [] }
  } } }
  const reports = new ReportStore(ctx.state)

  function open() {
    const tracker = new ScopedWorkTracker(store)
    const delivery = new ScopedReportDelivery(tracker, ctx, reports)
    const runtime = new MemoryRuntime(store, mode, (intent, now) => delivery.allowed(store, intent, now) && auto.allows(intent, now))
    const auto = new AutomaticWorkReports(runtime, tracker, delivery, ctx, work => findAcceptedWorkTicket({ store: dsh }, work))
    return { tracker, delivery, runtime, auto }
  }
  function finish(work: ScopedWorkRecord) {
    const decision = engine.decide(work.triggerId, { kind: 'accept', title: 'Report', scope: 'summary only', reason: 'approved', rules: ['report'] })
    const ticket = dsh.tickets.get(decision.ticketId!)!
    writeFileSync(file, '# Design review\nConfirmed next steps.')
    engine.assignmentStarted(ticket.id, ticket.assignments[0]!.id)
    engine.report(ticket.id, { state: 'ready', summary: 'Report written' })
    expect(dsh.tickets.get(ticket.id)?.ended?.outcome).toBe('completed')
    return ticket.id
  }
  return {
    open, finish, receive, file,
    request(tracker: ScopedWorkTracker) { return tracker.request({ scopeId, requesterId: personId, purpose, requestKey: 'design-review',
      title: 'Design review', task: 'Summarize the review', acceptanceCriteria: ['Record the decisions'],
      basisEvidenceId: 'request', approvalGrantId: 'work',
    }, start) },
    grant(id: string, workId: string) { store.putGrant({ ...grant, id, operation: 'deliver',
      restrictions: { actions: ['report_result'], channels: ['local-file'], workIds: [workId] },
    }) },
    revoke(id: string, now: number) { store.revokeGrant(scopeId, id, now) },
    restart() { store.close(); store = new MemoryStore(sqlite); return open() },
    close() { store.close(); dsh.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

it('reconciles persisted DSH intake across restart and finds a finished worker before any UI polling', async () => {
  const h = setup()
  try {
    const first = h.open()
    const work = h.request(first.tracker)
    h.receive.mockImplementationOnce(trigger => {
      expect(h.receive.getMockImplementation()?.(trigger)).toBe('stored')
      throw new Error('intake acknowledgment lost')
    })
    await first.auto.tick(start)
    expect(first.tracker.get(scopeId, work.id)?.state).toBe('requested')
    const ticketId = h.finish(work)
    const { auto, tracker, runtime } = h.restart()
    await auto.tick(start + 1_000)
    expect(tracker.get(scopeId, work.id)).toMatchObject({ state: 'reported', ticketId, intake: 'duplicate', report: { version: 1 } })
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(runtime.evaluateDue(start + 1_000)).toEqual([])
    expect(runtime.listActions(scopeId)).toEqual([])

    expect(() => auto.subscribe({ scopeId, workId: work.id, grantId: 'work' }, start + 1_000)).toThrow('grant')
    h.grant('publish', work.id)
    auto.subscribe({ scopeId, workId: work.id, grantId: 'publish' }, start + 1_000)
    await auto.tick(start + 1_000)
    runtime.evaluateDue(start + 1_000)
    expect(runtime.listActions(scopeId)).toHaveLength(1)
    expect(await runtime.dispatchNext(async action => {
      expect(action.report).toMatchObject({ version: 1, automatic: true })
      return 'sent'
    }, start + 1_000)).toBe(true)

    writeFileSync(h.file, '# Design review\nUpdated confirmation.')
    const restarted = h.restart()
    await restarted.auto.tick(start + 2_000)
    restarted.runtime.evaluateDue(start + 2_000)
    await restarted.auto.tick(start + 3_000)
    restarted.runtime.evaluateDue(start + 3_000)
    expect(restarted.auto.get(scopeId, work.id)).toMatchObject({ active: true, lastReportVersion: 2 })
    expect(restarted.runtime.listActions(scopeId).map(row => row.action.report?.version)).toEqual([1, 2])
  } finally { h.close() }
})

it('holds canceled or revoked subscriptions, renews the same report intent, and permits explicit takeover', async () => {
  const h = setup()
  try {
    const { auto, tracker, runtime, delivery } = h.open()
    const work = h.request(tracker)
    h.grant('first', work.id)
    auto.subscribe({ scopeId, workId: work.id, grantId: 'first' }, start)
    await auto.tick(start)
    h.finish(work)
    await auto.tick(start + 1_000)
    runtime.evaluateDue(start + 1_000)
    const initial = runtime.listActions(scopeId)[0]!
    h.revoke('first', start + 2_000)
    runtime.evaluateDue(start + 2_000)
    expect(runtime.listActions(scopeId)).toMatchObject([{ status: 'canceled' }])
    h.grant('renewed', work.id)
    auto.subscribe({ scopeId, workId: work.id, grantId: 'renewed' }, start + 2_000)
    await auto.tick(start + 2_000)
    runtime.evaluateDue(start + 2_000)
    expect(runtime.listActions(scopeId)).toMatchObject([{ status: 'queued', action: { id: initial.action.id, report: { grantId: 'renewed' } } }])
    auto.unsubscribe(scopeId, work.id, start + 3_000)
    runtime.evaluateDue(start + 3_000)
    expect(runtime.listActions(scopeId)).toMatchObject([{ status: 'canceled' }])
    const explicit = delivery.queue(runtime, scopeId, work.id, 'renewed', start + 3_000)
    expect(explicit.report?.automatic).toBeUndefined()
    runtime.evaluateDue(start + 3_000)
    expect(runtime.listActions(scopeId)).toMatchObject([{ status: 'queued', action: { id: initial.action.id } }])
  } finally { h.close() }
})

it('keeps shadow work inert', async () => {
  const h = setup('shadow')
  try {
    const { auto, tracker } = h.open()
    const work = h.request(tracker)
    h.grant('publish', work.id)
    expect(() => auto.subscribe({ scopeId, workId: work.id, grantId: 'publish' }, start)).toThrow('requires active')
    await auto.tick(start)
    expect(tracker.get(scopeId, work.id)?.state).toBe('requested')
    expect(h.receive).not.toHaveBeenCalled()
  } finally { h.close() }
})
