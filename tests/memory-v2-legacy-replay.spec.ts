import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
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
import { AvailabilityStore } from '../src/availability.ts'
import type { RuntimeLike } from '../src/contracts.ts'
import { JsonState, scopedContext } from '../src/data.ts'
import type { DeviceApiHost } from '../src/device-api.ts'
import { esp32Kind, ESP32_KIND } from '../src/esp32-kind.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { createInboxKind, inboxKind, INBOX_KIND, INBOX_SEND_URL } from '../src/inbox-kind.ts'
import { memoryKind, MEMORY_KIND } from '../src/kind.ts'
import { migrateMemoryInvariants } from '../src/memory.ts'
import { findAcceptedWorkTicket } from '../src/memory-v2/auto-work.ts'
import { registerMemoryControl } from '../src/memory-v2/control.ts'
import { allowsStoredLegacyDelivery } from '../src/memory-v2/host.ts'
import { importLegacyMemory, legacyMemoryId } from '../src/memory-v2/legacy.ts'
import { LegacyWorkIndex, type LegacyWorkApproval } from '../src/memory-v2/legacy-work.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { TerminalRoutes } from '../src/memory-v2/terminal-routes.ts'
import type { Scope } from '../src/memory-v2/types.ts'
import { WORK_GRANT_ACTION } from '../src/memory-v2/work.ts'
import { ObservationStore } from '../src/observations.ts'
import { ReportStore } from '../src/reports.ts'
import { factThreadKey, reminderOutboundId, watchMemory } from '../src/source.ts'
import { tools } from '../src/tools.ts'
import { UnitStore } from '../src/units.ts'

const start = Date.parse('2026-12-02T08:00:00Z')
const acceptAt = Date.parse('2026-12-02T08:01:00Z')
const free = Date.parse('2026-12-02T08:20:00Z')
const iso = (time: number) => new Date(time).toISOString()
const originalRoom = { source: INBOX_KIND, thread: 'oc_replay_origin', address: { chatId: 'oc_replay_origin' } }
const voice = { source: ESP32_KIND, thread: 'esp32:fixture', address: { device: 'fixture' } }
const principal = { feishuUserId: 'ou_replay_owner' }
const scope: Scope = { id: 'legacy-replay', kind: 'personal', timeZone: 'Asia/Hong_Kong' }
const workspaceReport = { name: 'prepared-review.md', text: '# Prepared design review\nExisting owner report.' }

function legacyStores(state: JsonState) {
  return {
    observations: new ObservationStore(state), events: new EventStore(state), facts: new FactStore(state),
    units: new UnitStore(state), availability: new AvailabilityStore(state), reports: new ReportStore(state),
  }
}

function oldFixture(path: string) {
  const { observations, events, facts, units, availability } = legacyStores(new JsonState(path))
  const recorded = new Date(start - 600_000)
  const observation = observations.record({ modality: 'image', summary: '评审资料已经放在桌上', artifactPath: 'fixture.jpg',
    artifactBytes: 0, contentType: 'image/jpeg', capturedAt: recorded.toISOString() }, recorded)
  const event = events.upsert({ eventKey: 'design-review', title: '设计评审', time: iso(start + 3_600_000),
    facts: [{ text: '已经准备资料', observationIds: [observation.id] }],
  }, recorded)
  const reminder = { channel: originalRoom, kind: 'schedule', delivery: 'notify', dueAt: iso(start - 60_000),
    text: '请检查日程和材料', eventId: event.id, observationIds: [observation.id],
  } as const
  const hard = facts.record({ ...reminder, subject: '固定时间双渠道提醒', timing: 'hard', channels: [originalRoom, voice] }, recorded)
  const flexible = facts.record({ ...reminder, subject: '忙完之后整理评审资料', timing: 'flexible' }, recorded)
  const sense = facts.record({ ...reminder, subject: '视环境决定的提醒', timing: 'hard', interruptionPolicy: 'sense' }, recorded)
  const plan = facts.record({ ...reminder, subject: '复用工作区现有评审材料', timing: 'hard', interruptionPolicy: 'plan' }, recorded)
  const canceled = facts.record({ ...reminder, subject: '取消的提醒' }, recorded)
  facts.cancel(canceled.id)
  const work = facts.record({ ...reminder, subject: '设计评审纪要', delivery: 'ticket', timing: 'hard', reportId: 'review-report' }, recorded)
  availability.record({ title: '家庭安静时段', startAt: iso(start - 5 * 60_000), endAt: iso(start + 10 * 60_000) }, recorded)
  migrateMemoryInvariants(events, units, facts, recorded)
  return { hard, flexible, sense, plan, canceled, work, observation, event }
}

function openReplay(dataDir: string, shadow: boolean, { managedDelivery = false, paused = false } = {}) {
  const state = new JsonState(join(dataDir, 'state.json'))
  const legacy = legacyStores(state)
  const dsh = new Store(join(dataDir, 'orchestrator.sqlite'))
  dsh.saveSettings(SettingsSchema.parse({ eval: { mode: 'auto' }, policy: {
    sources: { [MEMORY_KIND]: { allowed: [], admission: { memory: { unlistedUnaddressed: 'inferred' } } } },
    rules: [{ id: 'report', name: 'Prepare report', enabled: true, instruction: 'Summarize the requested review.' }],
  } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => dsh.settings(), board)
  const deliver = vi.fn(async () => 'sent' as const)
  sources.register(memoryKind as never)
  const inbox = managedDelivery ? createInboxKind(message =>
    allowsStoredLegacyDelivery(dataDir, message, id => legacy.facts.get(id)))
    : { ...inboxKind, channel: { ...inboxKind.channel!, send: deliver } }
  sources.register(inbox as never)
  sources.register({ ...esp32Kind, channel: { ...esp32Kind.channel!, send: deliver } } as never)
  const deployment = { stateDir: dataDir } as SourceContextDeps['deployment']
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const effects = new Effects(dsh, board)
  const outbox = new Outbox({ store: dsh, effects, sources, commands, paused: () => paused })
  const submissionTimes = new Map<string, number>()
  const send = outbox.send.bind(outbox)
  vi.spyOn(outbox, 'send').mockImplementation(message => {
    if (!submissionTimes.has(message.id)) submissionTimes.set(message.id, Date.now())
    return send(message)
  })
  const outputDir = join(dataDir, 'worker')
  mkdirSync(outputDir, { recursive: true })
  const launch = vi.fn()
  const engine = new Engine({ repo: dsh, scope: sources, policy: () => settingsPolicy(dsh.settings(), sources),
    assessor: { request: vi.fn(), release: vi.fn() }, executor: { start: launch, deliver: vi.fn(), stop: vi.fn() }, outbox,
    prepareTicket: ticket => ({ ...ticket, execution: { name: 'fixture', directory: outputDir, assignment: 'Write review notes' } }),
  })
  const base = sourceContextOf({ store: dsh, outbox, engine, sources, commands, deployment,
    ready: Promise.resolve(), configured: () => true, receive: trigger => engine.receive(trigger),
  }, memoryKind)
  const ctx = scopedContext(base, dataDir, state)
  const prompt = vi.fn(async (..._input: Parameters<RuntimeLike['sessions']['prompt']>) => {})
  const memoryDir = managedDelivery ? join(dataDir, 'memory-v2') : dataDir
  if (shadow && managedDelivery) mkdirSync(memoryDir, { recursive: true })
  const v2 = shadow ? new MemoryStore(join(memoryDir, managedDelivery ? 'kairos.sqlite' : 'shadow.sqlite')) : undefined
  const runtime = v2 && new MemoryRuntime(v2, managedDelivery ? 'active' : 'shadow')
  const workIndex = managedDelivery && v2 ? new LegacyWorkIndex(v2, ctx, id => dsh.replyStatus(id), legacy.reports,
    (thread, triggerId, ticketId) => findAcceptedWorkTicket({ store: dsh }, { thread, triggerId }, ticketId) === ticketId,
    dataDir) : undefined
  const abort = new AbortController()
  const workspaceDir = join(dataDir, 'workspace')
  const legacyOwner = managedDelivery ? { feishuUserId: 'ou_replay_legacy_owner' } : principal
  const watching = watchMemory({ ...legacy, ctx, principal: legacyOwner, dataDir, workspaceDir, signal: abort.signal, intervalMs: 5,
    host: { masterId: 'fixture-master', sessions: { prompt } },
    ...(workIndex && {
      handoffWorkResult: message => workIndex.prepareDelivery(message),
      handoffWorkChannel: ticketId => workIndex.deliveryChannel(ticketId),
    }),
  })
  effects.start()
  return { legacy, dsh, ctx, engine, launch, outputDir, workspaceDir, prompt, deliver, outbox, submissionTimes, v2, runtime, workIndex,
    async close() { abort.abort(); await watching; await effects.drain(); v2?.close(); dsh.close() },
  }
}

async function replay(dataDir: string, snapshot: string, fixture: ReturnType<typeof oldFixture>, shadow: boolean) {
  mkdirSync(dataDir)
  mkdirSync(join(dataDir, 'workspace'))
  writeFileSync(join(dataDir, 'workspace', workspaceReport.name), workspaceReport.text)
  copyFileSync(snapshot, join(dataDir, 'state.json'))
  const initial = openReplay(dataDir, shadow)
  let resultId: string
  let plannedReportId: string
  const { hard, flexible, sense, plan, canceled, work, observation, event } = fixture
  const hardIds = [reminderOutboundId(hard), reminderOutboundId(hard, 1)]
  const senseId = reminderOutboundId(sense)
  const flexibleId = reminderOutboundId(flexible)
  try {
    if (initial.v2 && initial.runtime) {
      expect(importLegacyMemory(initial.v2, scope, initial.legacy)).toEqual({ observationsInserted: 1, eventRevisions: 1, factRevisions: 6 })
      expect(importLegacyMemory(initial.v2, scope, initial.legacy)).toEqual({ observationsInserted: 0, eventRevisions: 0, factRevisions: 0 })
      expect(initial.v2.getClaim(scope.id, legacyMemoryId('fact', canceled.id))).toMatchObject({ state: 'retracted' })
      expect(initial.v2.getClaim(scope.id, legacyMemoryId('event', event.id))?.evidence).toHaveLength(1)
      initial.v2.putPerson({ scopeId: scope.id, id: 'owner' })
      const basis = legacyMemoryId('observation', observation.id)
      initial.v2.putGrant({ scopeId: scope.id, id: 'shadow-grant', operation: 'deliver', purpose: 'replay', granteeRef: 'kairos',
        grantedByPersonId: 'owner', subjectPersonId: 'owner', confirmationEvidenceId: basis, validFrom: start - 1,
        restrictions: { channels: ['local-file'] },
      })
      initial.runtime.putIntent({ rule: { id: 'shadow-candidate', scope_id: scope.id, source: 'explicit_request', due_at: start },
        basisEvidenceId: basis, recipientId: 'owner', purpose: 'replay', text: '同一时段的影子候选', channel: 'local-file', revision: 1, state: 'active',
      })
      expect(initial.runtime.evaluateDue(start)).toMatchObject([{ kind: 'deliver' }])
      const send = vi.fn()
      expect(await initial.runtime.dispatchNext(send, start)).toBe(false)
      expect(send).not.toHaveBeenCalled()
    }

    await vi.waitFor(() => {
      expect(initial.prompt).toHaveBeenCalledTimes(2)
      expect(initial.legacy.facts.get(hard.id)?.status).toBe('done')
      expect(initial.legacy.facts.get(flexible.id)?.availableAt).toBe(iso(free))
      expect(initial.legacy.facts.get(work.id)?.status).toBe('done')
    })
    expect(initial.dsh.receipts.get(senseId)).toBeUndefined()
    expect(initial.prompt.mock.calls.map(([, id]) => id)).toEqual(expect.arrayContaining([
      `kairos-delivery:${sense.id}:${sense.dueAt}`, `kairos-plan:${plan.id}:${plan.dueAt}`,
    ]))
    expect(initial.dsh.receipts.get(reminderOutboundId(plan))).toBeUndefined()
    const availableTools = tools(initial.legacy.facts, initial.legacy.events, initial.legacy.units, undefined, undefined, undefined, {
      reports: initial.legacy.reports, workspaceDir: initial.workspaceDir, dataDir, principal,
    })
    const choose = availableTools.find(tool => tool.name === 'kairos_fact_deliver')!
    expect(await choose.execute({ factId: sense.id, mode: 'text', reason: '安静时段使用文字' })).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(initial.legacy.facts.get(sense.id)?.status).toBe('done'))

    const search = availableTools.find(tool => tool.name === 'kairos_workspace_search')!
    const lookup = (await search.execute({ query: 'Prepared design review', limit: 2 })) as { ok: boolean; hits: { path: string }[] }
    expect(lookup).toMatchObject({ ok: true, hits: [{ relativePath: workspaceReport.name }] })
    const record = availableTools.find(tool => tool.name === 'kairos_report_record')!
    expect(await record.execute({ id: plan.id, title: plan.subject, path: lookup.hits[0]!.path,
      summary: '复用已存在的评审材料。', eventId: event.id })).toMatchObject({ ok: true, report: { currentVersion: 1 } })
    expect(await choose.execute({ factId: plan.id, mode: 'text', reportId: plan.id, deliveryVersion: plan.deliveryVersion }))
      .toMatchObject({ ok: true, fact: { reportId: plan.id, interruptionPolicy: 'direct' } })
    plannedReportId = reminderOutboundId(initial.legacy.facts.get(plan.id)!)
    await vi.waitFor(() => expect(initial.dsh.receipts.get(plannedReportId)?.status).toBe('sent'))
    expect(initial.ctx.triggers.latest(factThreadKey(plan))).toBeUndefined()
    expect(initial.launch).not.toHaveBeenCalled()

    const stored = initial.ctx.triggers.latest(factThreadKey(work)) as { id: string }
    expect(stored.id).toMatch(new RegExp(`^${MEMORY_KIND}:${work.id}:`))
    // The DSH evaluation ID includes its source time. Give both fixtures the same acceptance event.
    vi.setSystemTime(acceptAt)
    const accepted = initial.engine.decide(stored.id, { kind: 'accept', title: work.subject, scope: 'meeting notes', reason: 'approved', rules: ['report'] })
    const ticket = initial.dsh.tickets.get(accepted.ticketId!)!
    expect(initial.launch).toHaveBeenCalledTimes(1)
    writeFileSync(join(initial.outputDir, 'review.md'), '# 已确认的评审事项')
    initial.engine.assignmentStarted(ticket.id, ticket.assignments[0]!.id)
    initial.engine.report(ticket.id, { state: 'ready', summary: '纪要已完成' })
    resultId = `kairos-result:${ticket.id}`
    await initial.outbox.sent()
    expect(initial.deliver).toHaveBeenCalledTimes(4)
    expect(hardIds.map(id => initial.dsh.receipts.get(id)?.channel.source)).toEqual([INBOX_KIND, ESP32_KIND])
    expect(initial.dsh.receipts.get(resultId)).toBeUndefined()
    expect(initial.dsh.receipts.get(flexibleId)).toBeUndefined()
  } finally { await initial.close() }

  vi.setSystemTime(free)
  const reopened = openReplay(dataDir, shadow)
  try {
    await vi.waitFor(() => {
      expect(reopened.dsh.receipts.get(flexibleId)?.status).toBe('sent')
      expect(reopened.dsh.receipts.get(resultId)?.status).toBe('sent')
    })
    expect(reopened.prompt).not.toHaveBeenCalled()
    expect(reopened.launch).not.toHaveBeenCalled()
    expect(reopened.deliver).toHaveBeenCalledTimes(2)
    const result = reopened.dsh.receipts.get(resultId)!
    expect(result.channel.address).toEqual({ userId: principal.feishuUserId })
    const artifacts = (result as typeof result & { attachments?: { path: string; name: string }[] }).attachments ?? []
    expect(artifacts.map(item => [item.name, readFileSync(item.path, 'utf8')])).toEqual([['review.md', '# 已确认的评审事项']])
    expect(reopened.legacy.reports.get('review-report')?.currentVersion).toBe(1)
    expect(reopened.dsh.receipts.get(reminderOutboundId(canceled))).toBeUndefined()
    expect(reopened.dsh.db.prepare('SELECT COUNT(*) AS count FROM outbox').get()?.count).toBe(6)
    const planned = reopened.dsh.receipts.get(plannedReportId)!
    expect(planned.channel.address).toEqual({ userId: principal.feishuUserId })
    const reused = (planned as typeof planned & { attachments?: { path: string; name: string }[] }).attachments ?? []
    expect(reused.map(item => [item.path, readFileSync(item.path, 'utf8')])).toEqual([
      [join(dataDir, 'work', 'reports', `${plan.id}-${workspaceReport.name}`), workspaceReport.text],
    ])
    expect(reopened.legacy.reports.get(plan.id)?.currentVersion).toBe(1)
    if (reopened.v2 && reopened.runtime) {
      expect(importLegacyMemory(reopened.v2, scope, reopened.legacy).factRevisions).toBe(5)
      expect(importLegacyMemory(reopened.v2, scope, reopened.legacy).factRevisions).toBe(0)
      expect(reopened.runtime.evaluateDue(free)).toMatchObject([{ kind: 'deliver' }])
      expect(reopened.runtime.listActions(scope.id)).toEqual([])
    }
    return [...hardIds, senseId, plannedReportId, flexibleId, resultId].map(id => {
      const receipt = reopened.dsh.receipts.get(id)!
      const result = { id, status: receipt.status, source: receipt.channel.source, address: receipt.channel.address, text: receipt.text }
      if (id !== hardIds[1]) return result
      const { expiresAt, ...address } = receipt.channel.address
      expect(expiresAt).toBeDefined()
      const submittedAt = initial.submissionTimes.get(id)
      expect(submittedAt).toBeDefined()
      const ttlMs = Date.parse(expiresAt!) - submittedAt!
      expect(ttlMs).toBe(5 * 60_000)
      return { ...result, address, ttlMs }
    })
  } finally { await reopened.close() }
}

it('replays copied legacy state and gets identical reminder and result receipts with V2 in shadow', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  const dir = mkdtempSync(join(tmpdir(), 'kairos-legacy-replay-'))
  try {
    const snapshot = join(dir, 'original.json')
    const fixture = oldFixture(snapshot)
    const original = readFileSync(snapshot, 'utf8')
    const baseline = await replay(join(dir, 'legacy'), snapshot, fixture, false)
    vi.setSystemTime(start)
    const withShadow = await replay(join(dir, 'shadow'), snapshot, fixture, true)
    expect(withShadow).toEqual(baseline)
    expect(readFileSync(snapshot, 'utf8')).toBe(original)
  } finally {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

function grantLegacyWorkRead(store: MemoryStore, approval: LegacyWorkApproval) {
  const { scopeId, requesterId, grantId, purpose, ticketId } = approval
  store.putPerson({ scopeId, id: requesterId })
  store.appendEvidence({ scopeId, id: 'ticket-consent', sourceKey: 'fixture', externalId: 'ticket-consent',
    kind: 'message', receivedAt: start, participants: [{ relation: 'speaker', ref: 'speaker', personId: requesterId }],
  })
  store.putGrant({ scopeId, id: grantId, purpose, operation: 'read', granteeRef: 'kairos', grantedByPersonId: requesterId,
    subjectPersonId: requesterId, confirmationEvidenceId: 'ticket-consent', validFrom: start,
    restrictions: { actions: [WORK_GRANT_ACTION], ticketIds: [ticketId] },
  })
}

function legacyWorkControl(run: ReturnType<typeof openReplay>, index: LegacyWorkIndex) {
  let route!: Parameters<DeviceApiHost['register']>[0]
  const token = 'test-only-control-secret'
  registerMemoryControl({ register(value) { route = value; return () => {} } }, run.runtime!, token,
    { legacyWork: { index, facts: run.legacy.facts } })
  expect(route.path).toBe('/kairos/api/memory-v2')
  return async (command: unknown, suppliedToken = token) => {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(command))]), {
      method: 'POST', headers: { 'x-kairos-control-token': suppliedToken },
    }) as unknown as IncomingMessage
    let status = 0
    let body: unknown
    const response = { writeHead(code: number) { status = code }, end(data: string) { body = JSON.parse(data) } }
    await route.handler(request, response as unknown as ServerResponse)
    return { status, body }
  }
}

it('reads a running legacy DSH ticket across cutover and keeps its single private result', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  const dir = mkdtempSync(join(tmpdir(), 'kairos-legacy-work-replay-'))
  try {
    const legacy = legacyStores(new JsonState(join(dir, 'state.json')))
    const work = legacy.facts.record({ kind: 'schedule', delivery: 'ticket', timing: 'hard', channel: originalRoom,
      subject: '设计评审纪要', text: '整理已确认的评审事项', dueAt: iso(start - 60_000), reportId: 'inflight-review',
    }, new Date(start - 600_000))
    migrateMemoryInvariants(legacy.events, legacy.units, legacy.facts, new Date(start - 600_000))
    const thread = factThreadKey(work)

    const original = openReplay(dir, false)
    let triggerId: string
    let ticketId: string
    let assignmentId: string
    try {
      await vi.waitFor(() => expect(original.legacy.facts.get(work.id)?.status).toBe('done'))
      triggerId = (original.ctx.triggers.latest(thread) as { id: string }).id
      const accepted = original.engine.decide(triggerId, { kind: 'accept', title: work.subject, scope: 'meeting notes',
        reason: 'approved before migration', rules: ['report'],
      })
      ticketId = accepted.ticketId!
      assignmentId = original.dsh.tickets.get(ticketId)!.assignments[0]!.id
      original.engine.assignmentStarted(ticketId, assignmentId)
      expect(original.launch).toHaveBeenCalledTimes(1)
      expect(original.deliver).not.toHaveBeenCalled()
    } finally { await original.close() }

    const resultId = `kairos-result:${ticketId}`
    const approval: LegacyWorkApproval = { scopeId: scope.id, requesterId: 'owner', purpose: 'replay',
      grantId: 'legacy-ticket-read', ticketId,
    }
    const existing = { scopeId: scope.id, requesterId: approval.requesterId, factId: work.id, triggerId, thread, ticketId, resultId }
    const inFlight = { ...existing, state: 'accepted', resultStatus: 'unknown' }
    const adopt = { command: 'legacy-adopt-work', factId: work.id, input: approval }
    const status = { command: 'legacy-work-status', scopeId: scope.id, ticketId }
    const index = (run: ReturnType<typeof openReplay>) => new LegacyWorkIndex(run.v2!, run.ctx,
      id => run.dsh.replyStatus(id), run.legacy.reports,
      (thread, triggerId, ticketId) => findAcceptedWorkTicket({ store: run.dsh }, { thread, triggerId }, ticketId) === ticketId)

    const cutover = openReplay(dir, true)
    try {
      const store = cutover.v2!
      importLegacyMemory(store, scope, cutover.legacy)
      const otherScope = { ...scope, id: 'other-owner' }
      store.putScope(otherScope)
      grantLegacyWorkRead(store, approval)
      grantLegacyWorkRead(store, { ...approval, scopeId: otherScope.id })
      const reading = index(cutover)
      const post = legacyWorkControl(cutover, reading)
      const emitted = cutover.legacy.facts.get(work.id)!
      expect(reading.get(scope.id, ticketId)).toBeUndefined()
      expect(() => reading.adopt(emitted, { ...approval, requesterId: 'wrong-owner' })).toThrow('not authorized')
      expect(() => reading.adopt({ ...emitted, id: 'another-fact' }, approval)).toThrow('matching accepted DSH ticket')
      expect(await post(adopt, 'wrong-secret')).toEqual({ status: 401, body: { error: 'Unauthorized' } })
      expect(await post(adopt)).toEqual({ status: 200, body: { result: inFlight } })
      expect(reading.adopt(emitted, approval)).toEqual(inFlight)
      expect(await post({ ...status, scopeId: otherScope.id })).toEqual({ status: 200, body: { result: null } })
      expect(() => reading.adopt(emitted, { ...approval, scopeId: otherScope.id })).toThrow('already bound')
      expect(cutover.launch).not.toHaveBeenCalled()
      expect(cutover.deliver).not.toHaveBeenCalled()
    } finally { await cutover.close() }

    vi.setSystemTime(free)
    const resumed = openReplay(dir, true)
    try {
      expect(await legacyWorkControl(resumed, index(resumed))(status)).toEqual({ status: 200, body: { result: inFlight } })
      expect(resumed.dsh.tickets.get(ticketId)?.assignments).toMatchObject([{ id: assignmentId, state: 'running' }])
      expect(resumed.dsh.receipts.get(resultId)).toBeUndefined()
      writeFileSync(join(resumed.outputDir, 'inflight.md'), '# 迁移前受理的评审纪要')
      resumed.engine.report(ticketId, { state: 'ready', summary: '原工单已完成' })
      await vi.waitFor(() => expect(resumed.dsh.replyStatus(resultId)).toBe('sent'))
      expect(resumed.launch).not.toHaveBeenCalled()
      expect(resumed.deliver).toHaveBeenCalledTimes(1)
      expect(resumed.runtime?.listActions(scope.id)).toEqual([])
    } finally { await resumed.close() }

    const completed = openReplay(dir, true)
    try {
      const reading = index(completed)
      const delivered = { ...existing, state: 'reported', resultStatus: 'sent',
        report: { id: work.reportId, version: 1 },
      }
      expect(reading.get(scope.id, ticketId)).toEqual(delivered)
      const receipt = completed.dsh.receipts.get(resultId)!
      expect(receipt).toMatchObject({ id: resultId, ticketId, text: '原工单已完成', channel: { source: INBOX_KIND,
        address: { userId: principal.feishuUserId },
      } })
      const attachments = (receipt as typeof receipt & { attachments?: { path: string; name: string }[] }).attachments ?? []
      expect(attachments.map(item => [item.name, readFileSync(item.path, 'utf8')])).toEqual([['inflight.md', '# 迁移前受理的评审纪要']])
      expect(completed.dsh.db.prepare('SELECT COUNT(*) AS count FROM trigger').get()?.count).toBe(1)
      expect(completed.dsh.db.prepare('SELECT COUNT(*) AS count FROM ticket').get()?.count).toBe(1)
      expect(completed.dsh.db.prepare('SELECT COUNT(*) AS count FROM outbox').get()?.count).toBe(1)
      completed.v2!.revokeGrant(scope.id, approval.grantId, free + 1)
      expect(reading.get(scope.id, ticketId, free + 1)).toBeUndefined()
      expect(completed.dsh.replyStatus(resultId)).toBe('sent')
      expect(completed.launch).not.toHaveBeenCalled()
      expect(completed.deliver).not.toHaveBeenCalled()

      const record = completed.dsh.threads.get(thread)!
      completed.dsh.threads.save({ ...record, subscriptions: [] })
      const lateStore = new MemoryStore(':memory:')
      try {
        lateStore.putScope(scope)
        grantLegacyWorkRead(lateStore, approval)
        const emitted = completed.legacy.facts.get(work.id)!
        const withoutDecision = new LegacyWorkIndex(lateStore, completed.ctx, id => completed.dsh.replyStatus(id), completed.legacy.reports)
        expect(() => withoutDecision.adopt(emitted, approval)).toThrow('matching accepted DSH ticket')
        const withDecision = new LegacyWorkIndex(lateStore, completed.ctx, id => completed.dsh.replyStatus(id), completed.legacy.reports,
          (thread, triggerId, ticketId) => findAcceptedWorkTicket({ store: completed.dsh }, { thread, triggerId }, ticketId) === ticketId)
        expect(withDecision.adopt(emitted, approval)).toEqual(delivered)
      } finally { lateStore.close() }
    } finally { await completed.close() }

    const rolledBack = openReplay(dir, false)
    try {
      await rolledBack.outbox.sent()
      expect(rolledBack.v2).toBeUndefined()
      expect(rolledBack.dsh.tickets.get(ticketId)?.assignments).toMatchObject([{ id: assignmentId, state: 'ended' }])
      expect(rolledBack.dsh.receipts.get(resultId)).toMatchObject({ status: 'sent', text: '原工单已完成', channel: {
        source: INBOX_KIND, address: { userId: principal.feishuUserId },
      } })
      expect(rolledBack.dsh.db.prepare('SELECT COUNT(*) AS count FROM outbox').get()?.count).toBe(1)
    } finally { await rolledBack.close() }
    expect(rolledBack.launch).not.toHaveBeenCalled()
    expect(rolledBack.deliver).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each([
  { label: 'still authorized', change: null },
  { label: 'revoked before restart', change: 'revoke' },
  { label: 'staged attachment changed before restart', change: 'tamper' },
])('replays one adopted legacy work result through the original receipts when $label', async ({ change }) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  const dir = mkdtempSync(join(tmpdir(), 'kairos-legacy-work-delivery-'))
  const bridge = vi.fn<typeof fetch>(async () => Response.json({ ok: true }))
  vi.stubGlobal('fetch', bridge)
  try {
    const legacy = legacyStores(new JsonState(join(dir, 'state.json')))
    const work = legacy.facts.record({ kind: 'schedule', delivery: 'ticket', timing: 'hard', channel: originalRoom,
      subject: '确认私聊交付的评审', text: '整理评审事项', dueAt: iso(start - 60_000), reportId: 'adopted-report',
    }, new Date(start - 600_000))
    migrateMemoryInvariants(legacy.events, legacy.units, legacy.facts, new Date(start - 600_000))
    const thread = factThreadKey(work)

    const original = openReplay(dir, false, { managedDelivery: true, paused: true })
    let ticketId: string
    let assignmentId: string
    try {
      await vi.waitFor(() => expect(original.legacy.facts.get(work.id)?.status).toBe('done'))
      const triggerId = (original.ctx.triggers.latest(thread) as { id: string }).id
      const accepted = original.engine.decide(triggerId, { kind: 'accept', title: work.subject, scope: 'meeting notes',
        reason: 'approved before migration', rules: ['report'],
      })
      ticketId = accepted.ticketId!
      assignmentId = original.dsh.tickets.get(ticketId)!.assignments[0]!.id
      original.engine.assignmentStarted(ticketId, assignmentId)
      expect(original.launch).toHaveBeenCalledTimes(1)
    } finally { await original.close() }

    const resultId = 'kairos-result:' + ticketId
    const deliverGrantId = 'legacy-ticket-deliver'
    const text = '旧工单私聊完成件。'
    const attachmentName = 'approved.md'
    const attachmentText = '# 原 Worker 生成的评审纪要'
    const approval = { scopeId: scope.id, requesterId: 'owner', purpose: 'work-delivery-fixture',
      grantId: 'legacy-ticket-read', ticketId }
    let nativeReplyId: string
    let attachmentPath: string

    vi.setSystemTime(free)
    const cutover = openReplay(dir, true, { managedDelivery: true, paused: true })
    try {
      const store = cutover.v2!
      store.putScope(scope)
      grantLegacyWorkRead(store, approval)
      const terminal = new TerminalRoutes(store, ['feishu-private']).bind({
        scopeId: scope.id, recipientId: approval.requesterId, channel: 'feishu-private', destination: principal.feishuUserId,
      })
      store.putGrant({ scopeId: scope.id, id: deliverGrantId, purpose: approval.purpose, operation: 'deliver', granteeRef: 'kairos',
        grantedByPersonId: approval.requesterId, subjectPersonId: approval.requesterId, confirmationEvidenceId: 'ticket-consent',
        validFrom: start, restrictions: { actions: ['report_result'], ticketIds: [ticketId],
          channels: ['feishu-private'], routeIds: [terminal.id] },
      })
      const post = legacyWorkControl(cutover, cutover.workIndex!)
      expect((await post({ command: 'legacy-adopt-work', factId: work.id, input: approval })).status).toBe(200)
      expect(await post({ command: 'legacy-work-approve-delivery', scopeId: scope.id, ticketId, grantId: deliverGrantId }))
        .toEqual({ status: 200, body: { result: { ticketId, resultId, routeId: terminal.id, routeRevision: terminal.revision } } })

      expect(cutover.dsh.tickets.get(ticketId)?.assignments).toMatchObject([{ id: assignmentId, state: 'running' }])
      writeFileSync(join(cutover.outputDir, attachmentName), attachmentText)
      cutover.engine.report(ticketId, { state: 'ready', summary: text })
      const nativeReply = cutover.engine.reply({ purpose: 'result', ticketId, text: '原生结果将沿原群聊路由。' })
      nativeReplyId = nativeReply.id
      expect(nativeReplyId).not.toBe(resultId)
      expect(cutover.dsh.receipts.get(nativeReplyId)).toMatchObject({ id: nativeReplyId, ticketId, status: 'pending', channel: originalRoom })
      await vi.waitFor(() => expect(cutover.dsh.replyStatus(resultId)).toBe('pending'))
      const canonical = cutover.dsh.receipts.get(resultId)
      expect(canonical).toMatchObject({
        id: resultId, ticketId, text, status: 'pending',
        channel: { source: INBOX_KIND, thread: 'feishu:user:' + principal.feishuUserId, address: { userId: principal.feishuUserId } },
        attachments: [{ name: attachmentName }],
      })
      attachmentPath = canonical!.attachments![0]!.path
      expect(readFileSync(attachmentPath, 'utf8')).toBe(attachmentText)
      expect(cutover.launch).not.toHaveBeenCalled()
      expect(bridge).not.toHaveBeenCalled()
      if (change === 'revoke') store.revokeGrant(scope.id, deliverGrantId, free)
      if (change === 'tamper') writeFileSync(attachmentPath, '# 已被替换的附件')
    } finally { await cutover.close() }

    const restarted = openReplay(dir, false, { managedDelivery: true })
    try {
      await restarted.outbox.sent()
      expect(restarted.dsh.receipts.get(nativeReplyId)).toMatchObject({
        id: nativeReplyId, ticketId, channel: originalRoom, status: 'dropped', dropped: { reason: 'channelGone' },
      })
      expect(restarted.dsh.receipts.get(resultId)).toMatchObject({
        id: resultId, ticketId, status: change ? 'dropped' : 'sent',
      })
      expect(restarted.dsh.tickets.get(ticketId)?.assignments).toMatchObject([{ id: assignmentId, state: 'ended' }])
      expect(restarted.dsh.db.prepare('SELECT COUNT(*) AS count FROM trigger').get()?.count).toBe(1)
      expect(restarted.dsh.db.prepare('SELECT COUNT(*) AS count FROM ticket').get()?.count).toBe(1)
      expect(restarted.dsh.db.prepare('SELECT COUNT(*) AS count FROM outbox').get()?.count).toBe(2)
      expect(restarted.launch).not.toHaveBeenCalled()
      expect(bridge.mock.calls.map(([url, options]) => [url, JSON.parse(String(options?.body))])).toEqual(
        change ? [] : [[INBOX_SEND_URL, { id: resultId, userId: principal.feishuUserId, text, files: [attachmentPath] }]],
      )
    } finally { await restarted.close() }
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})
