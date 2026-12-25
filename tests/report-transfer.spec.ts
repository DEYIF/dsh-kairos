import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Engine } from '@upstream/core/index.ts'
import { Store } from '@upstream/app/store.ts'
import { Effects } from '@upstream/app/effects.ts'
import { Outbox } from '@upstream/app/outbox.ts'
import { SourceRegistry } from '@upstream/sources/registry.ts'
import { HealthBoard } from '@upstream/infra/health.ts'
import { Commands } from '@upstream/infra/commands.ts'
import { SettingsSchema, settingsPolicy } from '@upstream/policy.ts'
import { sourceContextOf } from '@upstream/app/source-context.ts'
import { memoryKind, MEMORY_HEALTH, MEMORY_KIND } from '../src/kind.ts'
import { inboxKind, INBOX_KIND } from '../src/inbox-kind.ts'
import { withReceipts } from '../src/service-delivery.ts'
import { prepareReport } from '../src/report-workflow.ts'
import { JsonState } from '../src/data.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { UnitStore } from '../src/units.ts'
import { ReportStore } from '../src/reports.ts'
import { EmergentServices } from '../src/emergent-services.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { deliverCompleted, emitFact, factTrigger, notifyFact } from '../src/source.ts'
import type { OutboundMessage, SourceContextLike } from '../src/contracts.ts'

const dirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const owner = 'ou_operator'
const principal = { feishuUserId: owner }
const at = '2026-12-22T13:08:00.000Z'
function harness(dir = mkdtempSync(join(tmpdir(), 'kairos-report-')), identity = principal) {
  if (!dirs.includes(dir)) dirs.push(dir)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at)
  const state = new JsonState(join(dir, 'state.json'))
  const reports = new ReportStore(state)
  const facts = new FactStore(state)
  const client = new MemoRsiClient('http://unused.invalid')
  const decision = vi.spyOn(client, 'recordAgentDecision')
  vi.spyOn(client, 'recordTraceDecision').mockResolvedValue({ ok: true })
  vi.spyOn(client, 'recordTraceReaction').mockResolvedValue({ ok: true })
  vi.spyOn(client, 'delivery').mockResolvedValue({})
  const services = new EmergentServices({ state, client, facts, units: new UnitStore(state), events: new EventStore(state),
    principal: identity, host: { outbox: { withdraw: vi.fn() } }, enabled: true })
  const notify = vi.fn<(message: OutboundMessage) => void>()
  const subscriptions: string[] = []
  const ticket = vi.fn()
  const latest = vi.fn()
  const ctx = { state, notify, report: vi.fn(), deployment: { stateDir: dir }, threads: {
    describe: vi.fn(), get: () => ({ subscriptions }),
  }, tickets: { get: ticket }, triggers: { latest }, receive: () => 'stored' } as unknown as SourceContextLike
  async function propose(goal: string, action = 'report', deliveryPolicy?: unknown, deliveryChoice = 'flexible', actor = owner) {
    const definition = { actor, goal, subject: goal, condition: goal + ' ready', success: 'confirmed',
      content: goal + ' summary', action, origin: 'agreement', recurring: false, deliveryChoice,
      evidenceIds: [goal], spec: { mode: 'once', threshold: 1, maxGapSeconds: 0, windowSeconds: 0 } }
    decision.mockResolvedValueOnce({ traceId: goal, deliveryPolicy, changes: [{ kind: 'create', value: 'yes', reason: 'ready', definition }] })
    await services.observe({ observationId: goal, text: goal + ' evidence', occurredAt: at, modality: 'vision' }, '')
    const a = services.actions().find(a => a.traceId === goal)
    if (!a) return
    return facts.get(a.factId)
  }
  async function report(goal: string) {
    const f = (await propose(goal))!
    const trigger = factTrigger(ctx, f)
    latest.mockReturnValue(trigger)
    await emitFact(ctx, facts, f)
    const complete = () => deliverCompleted(ctx, facts.get(f.id)!, reports, dir, identity)
    return { f, trigger, complete }
  }
  return { dir, notify, ctx, latest, state, services, facts, reports, subscriptions, ticket, propose, report, decision }
}

it('registers an emergent report and binds the Worker before dispatch', async () => {
  const h = harness()
  const { f, trigger, complete } = await h.report('orchard')
  h.subscriptions.push('t')
  h.ticket.mockReturnValue({ id: 't', origin: { triggerId: trigger.id }, assignments: [], execution: { directory: h.dir } })
  complete()
  expect.soft(h.services.actions()[0]?.ticketId).toBe('t')
  writeFileSync(join(h.dir, 'summary.md'), 'orchard results')
  h.ticket.mockReturnValue({ id: 't', origin: { triggerId: trigger.id }, assignments: [{ report: { summary: 'done' } }],
    ended: { outcome: 'completed' }, execution: { directory: h.dir } })
  complete()
  complete()
  expect.soft(h.reports.get(f.reportId!)?.versions[0]?.workerId).toBe('t')
  expect(h.notify).toHaveBeenCalledTimes(1)
})

it('shows a missing ticket link after timeout and rejects unrelated work on the same thread', async () => {
  const h = harness()
  const { complete } = await h.report('lab')
  vi.advanceTimersByTime(301_000)
  complete()
  expect.soft(h.services.actions()[0]?.status).toBe('ticket_unlinked')
  h.subscriptions.push('other')
  h.ticket.mockReturnValue({ id: 'other', origin: { triggerId: 'another' }, ended: { outcome: 'completed' },
    assignments: [{ report: { summary: 'other work' } }] })
  complete()
  expect(h.notify).not.toHaveBeenCalled()
})

const policy = { actor: owner, accepted: true, candidate: 'message', baseline: 'voice', bucket: 3, policyId: 'proof',
  interruptions: 2, textUsed: 2, regressions: 0 }
it('applies a validated personal policy to a flexible first action', async () => {
  const h = harness()
  const fact = (await h.propose('dispatch', 'voice', policy))!
  notifyFact(h.ctx, h.facts, fact, 200, principal)
  expect(h.notify.mock.calls[0]![0].channel.address).toEqual({ userId: owner })
  expect(h.services.actions()[0]?.action).toBe('message')
})


async function dshReport(h: ReturnType<typeof harness>, goal: string, reused: boolean) {
  const store = new Store(join(h.dir, goal + '.sqlite'))
  const health = new HealthBoard()
  const effects = new Effects(store, health)
  const sources = new SourceRegistry(() => store.settings(), health)
  const deployment = { stateDir: h.dir }
  const commands = new Commands(() => deployment as never, {}, new AbortController().signal)
  const received: OutboundMessage[] = []
  const outbox = new Outbox({ store, effects, commands, sources, paused: () => false,
    onSettled: ({ messageId, status }) => { h.services.receipt(messageId, status) } })
  try {
    store.saveSettings(SettingsSchema.parse({
      sources: { [MEMORY_KIND]: { enabled: true, config: {} }, [INBOX_KIND]: { enabled: true, config: {} } },
      policy: { sources: { [MEMORY_KIND]: { allowed: [], admission: { memory: { unlistedUnaddressed: 'inferred' } } } },
        rules: [{ id: 'reports', name: 'Reports', enabled: true, instruction: 'Prepare authorised reports.' }] },
      eval: { mode: 'auto' },
    }))
    sources.register(memoryKind as never)
    sources.register(withReceipts({ ...inboxKind, channel: { ...inboxKind.channel!, async send(_host, message, receipt) {
      received.push(message)
      receipt?.('sent', [goal + '-receipt'])
      return 'sent' as const
    } } }, h.state, h.services.receipt.bind(h.services)) as never)
    const directory = join(h.dir, goal + '-worker')
    mkdirSync(directory)
    const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
      assessor: { request: async () => {} }, outbox, prepareTicket: ticket => ({
        ...ticket, execution: { directory, name: 'isolated', assignment: goal },
      }),
      executor: { start: async () => {}, deliver: async () => {}, stop: async () => {} },
    })
    const context = sourceContextOf({ store, engine, outbox, sources, commands, deployment: deployment as never,
      ready: Promise.resolve(), configured: () => true, receive: t => engine.receive(t),
    }, { kind: MEMORY_KIND, health: [MEMORY_HEALTH] })
    const ctx = { ...context, state: h.state } as SourceContextLike
    const fact = (await h.propose(goal))!
    const trigger = factTrigger(ctx, fact)
    expect(trigger.text).toContain(goal + ' evidence')
    if (reused) expect(trigger.text).not.toContain('unrelated-work')
    expect(await emitFact(ctx, h.facts, fact)).toBe('stored')
    const ticketId = engine.decide(trigger.id, {
      kind: 'accept', title: goal, scope: 'one document', reason: 'admitted', rules: ['reports'],
    }).ticketId!
    const ticket = ctx.tickets.get(ticketId) as { assignments: { id: string }[] }
    engine.assignmentStarted(ticketId, ticket.assignments[0]!.id)
    const complete = () => deliverCompleted(ctx, h.facts.get(fact.id)!, h.reports, h.dir, principal)
    const action = () => h.services.actions().find(a => a.factId === fact.id)!
    complete()
    expect(action().ticketId).toBe(ticketId)
    vi.advanceTimersByTime(301_000)
    complete()
    expect(action().status).toBe('worker_timeout')
    writeFileSync(join(directory, 'result.md'), goal + ' document')
    engine.report(ticketId, { state: 'ready', summary: goal + ' done' })
    complete()
    complete()
    const outboxId = action().outboxIds[0]!
    expect(outbox.status(outboxId)).toBe('pending')
    expect(action().deliveredAt).toBeUndefined()
    expect(action().report).toMatchObject({ reused, sources: [goal],
      executed: ['collect', 'coverage', 'request', 'ticket', 'artifact', 'register', 'outbox'] })
    expect(h.reports.get(fact.reportId!)?.versions).toHaveLength(1)
    effects.start()
    await outbox.sent()
    complete()
    expect(received).toHaveLength(1)
    expect(received[0]?.channel.address).toEqual({ userId: owner })
    expect(readFileSync(received[0]!.attachments![0]!.path, 'utf8')).toBe(goal + ' document')
    expect(outbox.status(outboxId)).toBe('sent')
    expect(action().adopted).toBeUndefined()
    h.services.command(action().serviceId, 'adopt', action().actionId)
    expect(action().adopted).toBe(true)
    console.log(JSON.stringify({ task: goal, ticketId, reportId: fact.reportId, report: action().report,
      timedOutThenRecovered: true, outboxId, status: outbox.status(outboxId), simulatedReceipts: received.length,
      simulatedAdoption: action().adopted }))
  } finally {
    await effects.drain()
    store.close()
  }
}

it('runs the adopted sequence on an independent task through Engine, ReportStore and Outbox', async () => {
  const h = harness()
  await dshReport(h, 'unrelated-work', false)
  await dshReport(harness(h.dir), 'weather-log', true)
  await dshReport(harness(), 'weather-log', false)
})

it.each(['urgent', 'fixed'])('keeps %s voice requests intact', async choice => {
  const h = harness()
  const f = (await h.propose('priority', 'voice', policy, choice))!
  notifyFact(h.ctx, h.facts, f, 200, principal)
  expect(h.services.actions()[0]?.action).toBe('voice')
  expect(h.notify.mock.calls[0]![0].channel.address.requireAutonomous).toBe('true')
})

it('never infers permission or a new task from a stored recipe or policy', async () => {
  const h = harness(undefined, { feishuUserId: '' })
  expect(await h.propose('unauthorised', 'report')).toBeUndefined()
  expect(h.facts.list()).toHaveLength(0)
  const other = harness()
  await other.propose('voice-user', 'voice', policy, 'flexible', 'different-person')
  expect(other.services.actions()[0]?.action).toBe('voice')
  expect(other.notify).not.toHaveBeenCalled()
})

it('fails closed on a changed recipient, missing artifact and revoked source', async () => {
  const h = harness()
  const { f, trigger, complete } = await h.report('lab')
  h.subscriptions.push('t')
  h.ticket.mockReturnValue({ id: 't', origin: { triggerId: trigger.id }, ended: { outcome: 'completed' },
    assignments: [{ report: { summary: 'work' } }], execution: { directory: h.dir } })
  complete()
  expect(h.services.actions()[0]?.status).toBe('artifact_missing')
  writeFileSync(join(h.dir, 'document.md'), 'content')
  deliverCompleted(h.ctx, f, h.reports, h.dir, { feishuUserId: 'ou_other' })
  expect(h.services.actions()[0]?.status).toBe('recipient_unbound')
  h.services.revoke('lab')
  complete()
  expect(h.notify).not.toHaveBeenCalled()
  expect(h.reports.list()).toHaveLength(0)
})


const python = process.platform === 'win32' ? 'services/memo-rsi-service/.venv/Scripts/python.exe'
  : 'services/memo-rsi-service/.venv/bin/python'
it.skipIf(!existsSync(python))('compares no experience, workflow, attributed feedback and regression from one snapshot', async () => {
  const policies = JSON.parse(execFileSync(python, ['services/memo-rsi-service/tests/test_delivery_transfer.py'],
    { encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } }).trim().split('\n').at(-1)!)
  const snapshot = join(harness().dir, 'state.json')
  const experience = harness()
  await dshReport(experience, '帆船维修保养记录', false)
  const key = 'kairos-workflow:adopted-report'
  const recipe = experience.state.get(key)
  expect(recipe).toBeDefined()
  expect(JSON.stringify(recipe)).not.toMatch(/帆船|ou_operator|receipt/)
  const results = []
  for (const [index, candidate] of policies.entries()) {
    const dir = mkdtempSync(join(tmpdir(), 'kairos-branch-'))
    copyFileSync(snapshot, join(dir, 'state.json'))
    const h = harness(dir)
    if (index !== 0) h.state.set(key, recipe)
    h.decision.mockResolvedValueOnce({ traceId: 'context', changes: [] })
    await h.services.observe({ observationId: 'background', modality: 'voice', text: '今天好冷', occurredAt: at }, '')
    expect(h.services.services()).toHaveLength(0)
    expect(h.services.actions()).toHaveLength(0)
    const fact = (await h.propose('展览开幕前切换灯光', 'voice', candidate))!
    notifyFact(h.ctx, h.facts, fact, 200, principal)
    const a = h.services.actions().find(item => item.factId === fact.id)!
    const endpoint = h.notify.mock.calls[0]![0].channel.address
    results.push({ index, task: fact.subject, actionId: a.actionId, action: a.action, policyId: a.policyId, candidate,
      userEndpoint: endpoint.userId, voiceEndpoint: endpoint.requireAutonomous })
    await dshReport(h, '陶坯入窑批次清单', index !== 0)
  }
  console.log(JSON.stringify({ firstActions: results }))
  expect(new Set(results.map(row => row.actionId)).size).toBe(1)
  expect(results.map(row => row.action)).toEqual(['voice', 'voice', 'message', 'voice'])
  expect(results.map(row => row.userEndpoint)).toEqual([undefined, undefined, owner, undefined])
  expect(results.map(row => row.voiceEndpoint)).toEqual(['true', 'true', undefined, 'true'])
})

it('deduplicates current gaps and discards stale coverage and unknown recipe versions', () => {
  const { state } = harness()
  const serviceId = 'task'
  const observationId = 'partial'
  const target = { serviceId, revision: 1, run: 2, evidenceIds: ['agreement'], runStartedAt: at }
  const unknown = { ...target, observationId, at, dueAt: at, finishedAt: at, nextAt: at, value: 'unknown' as const }
  state.set('kairos-service:timeline', [{ serviceId, observationId, decision: 'wait', at, modelValue: 'unknown' }])
  state.set('kairos-workflow:adopted-report', { id: 'old', steps: ['outbox'] })
  const { instructions, report } = prepareReport(state, target, { observationId: 'now', modality: 'vision', text: 'kiosk',
    occurredAt: at }, [unknown, { ...unknown, run: 1, observationId: 'old', reason: 'old-run' },
    { ...unknown, revision: 0, observationId: 'old-edit', reason: 'old-revision' },
    { ...unknown, serviceId: 'other', observationId: 'foreign', reason: 'other' },
    { ...unknown, observationId: 'missed', value: 'missing', reason: 'device_busy' }])
  expect(report).toMatchObject({ reused: false, missing: 2 })
  expect(instructions).toContain('device_busy')
  expect(instructions).not.toMatch(/old-run|old-revision|other/)
})

