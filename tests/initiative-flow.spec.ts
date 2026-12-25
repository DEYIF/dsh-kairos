import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { JsonState } from '../src/data.ts'
import { FactStore } from '../src/facts.ts'
import { EventStore } from '../src/events.ts'
import { UnitStore } from '../src/units.ts'
import { EmergentServices } from '../src/emergent-services.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { bindOutbox } from '../src/service-delivery.ts'

const paths: string[] = []
afterEach(() => {
  vi.useRealTimers()
  paths.splice(0).forEach(path => rmSync(path, { recursive: true, force: true }))
})
function setup() {
  vi.useFakeTimers({ toFake: ['Date'] })
  const dir = mkdtempSync(join(tmpdir(), 'initiative-'))
  paths.push(dir)
  const state = new JsonState(join(dir, 'state.json'))
  const facts = new FactStore(state)
  const client = new MemoRsiClient('http://unused.invalid')
  const recordDecision = vi.spyOn(client, 'recordAgentDecision')
  vi.spyOn(client, 'recordTraceDecision').mockResolvedValue({ ok: true })
  vi.spyOn(client, 'delivery').mockResolvedValue({})
  const host = { outbox: { withdraw: vi.fn() } }
  const services = new EmergentServices({ enabled: true, state, client, host, facts,
    units: new UnitStore(state), events: new EventStore(state), principal: { feishuUserId: 'ou_self' } })
  const step = async (id: string, reply: object, visual = false, actor = 'ou_other') => {
    vi.setSystemTime(Date.now() + 5000)
    const at = new Date().toISOString()
    recordDecision.mockResolvedValueOnce({ traceId: 't' + id, changes: [], ...reply })
    await services.observe({ observationId: id, actor: visual ? undefined : actor,
      occurredAt: at, modality: visual ? 'vision' : 'feishu', frameTimes: visual ? [at] : undefined,
      text: visual ? '阿青手持工具，型号不明' : '工作台操作人把物料放入盒中。不知道这段时间的整体进度' }, '')
  }
  return { step, state, services, facts, host, recordDecision }
}

const offer = { title: '进展概览', text: '汇总近期有记录的进展', channel: 'report', quote: '不知道这段时间的整体进度' }
const watch = { quote: '把物料放入盒中', goal: '提示收好物料', condition: '物料在盒外', content: '请收好', actor: '工作台操作人' }
const inbox = [{ chatId: 'room', messageId: 'm1' }]

function installContext() {
  const h = setup()
  h.state.set('kairos-memo:source:feishu:m1', {
    sourceId: 'feishu:m1', revision: '1', modality: 'feishu', conversationId: 'room', actor: 'other',
    occurredAt: new Date().toISOString(), text: '工作台操作人把物料放入盒中。',
  })
  h.recordDecision.mockImplementation(async input => ({ traceId: 'tm1', ...(input.decision as object) }))
  return h
}

it('installs once from the authenticated source without replay or retroactive delivery', async () => {
  const { services, recordDecision } = installContext()
  const install = () => services.installWatches('feishu:m1', [watch], inbox)
  await Promise.all([install(), install()])
  expect(recordDecision).toHaveBeenCalledTimes(1)
  expect(services.actions()).toEqual([])
  expect(services.services()).toMatchObject([{ state: 'active', evidenceIds: ['feishu:m1'], revision: 1 }])
  expect(services.overview().timeline.map(r => r.traceId)).toEqual(['tm1'])
})

it('rejects a different thread, remote actions and withdrawn inputs before recording a decision', async () => {
  const { services, recordDecision } = installContext()
  const id = 'feishu:m1'
  expect((await services.installWatches(id, [watch], [{ chatId: 'another', messageId: 'm1' }])).ok).toBe(false)
  await expect(services.installWatches(id, [{ ...watch, action: 'report' }], inbox)).rejects.toThrow()
  services.revoke(id)
  expect((await services.installWatches(id, [watch], inbox)).ok).toBe(false)
  expect(recordDecision).not.toHaveBeenCalled()
  expect(services.services()).toEqual([])
  expect(services.actions()).toEqual([])
})

it('offers on one concern, never assumes that a group sender is the private recipient', async () => {
  const { step, services, facts } = setup()
  await step('m1', { offer })
  expect(services.actions()).toHaveLength(0)
  const [item] = services.overview().offers
  expect(item?.status).toBe('open')
  expect(services.respondToOffer(item!.id, true)).toBe(true)
  expect(services.respondToOffer(item!.id, true)).toBe(false)
  const [action] = services.actions()
  expect(action).toMatchObject({ actor: 'ou_self', action: 'report' })
  expect(facts.get(action!.factId)?.delivery).toBe('ticket')
})
it('withdraws stale opportunities and never accepts a revoked source', async () => {
  const { step, services } = setup()
  await step('m1', { offer })
  const [item] = services.overview().offers
  services.revoke('m1')
  expect(services.respondToOffer(item!.id, true)).toBe(false)
  expect(services.actions()).toHaveLength(0)
})
it('queues one private owner report and reacts to an explicit negative after delivery', async () => {
  const { step, services, state } = setup()
  await step('m1', { offer }, false, 'ou_self')
  const [a] = services.actions()
  expect(a?.report?.sources).toContain('m1')
  expect(services.rateAction(a!.actionId, false)).toBe(false)
  bindOutbox(state, a!.factId, 'o1')
  services.receipt('o1', 'sent')
  expect(services.rateAction(a!.actionId, false)).toBe(true)
  expect(services.rateAction(a!.actionId, false)).toBe(false)
  vi.setSystemTime(Date.now() + 3_600_000)
  await step('m2', { offer: { ...offer, title: '新建议' } }, false, 'ou_self')
  expect(services.actions()).toHaveLength(1)
  expect(services.overview().offers.some(o => o.status === 'open')).toBe(true)
})
it('keeps uncertainty and the clock intact, warns once and withdraws on counterevidence', async () => {
  const { step, services, state, host } = setup()
  await step('m', { changes: [{ kind: 'create', reason: '现场约定', definition: {
    goal: '提示核对', condition: '阿青误用工具', subject: '工具', actor: '阿青', conditionActor: '阿青',
    visualWatch: '工具型号', origin: 'agreement', action: 'voice', recurring: true, content: '型号错了',
    success: '更换', evidenceIds: ['m'], spec: { mode: 'once', threshold: 1, windowSeconds: 0, maxGapSeconds: 0 },
  } }] })
  const { serviceId } = services.services()[0]!
  const change = { kind: 'sample', serviceId, reason: '型号看不清', value: 'unknown', observedActor: '阿青',
    hint: { quote: '阿青手持工具', text: '请确认一下工具型号。' } }
  await step('v1', { changes: [change] }, true)
  expect(services.actions()).toHaveLength(1)
  const [a] = services.actions()
  expect(a?.tentative).toBe(true)
  bindOutbox(state, a!.factId, 'voice-1')
  expect(services.services()[0]?.state).toBe('active')
  expect(services.overview().coverage.at(-1)?.value).toBe('unknown')
  await step('v2', { changes: [change] }, true)
  expect(services.actions()).toHaveLength(1)
  await step('v3', { changes: [{ ...change, value: 'no' }] }, true)
  expect(host.outbox.withdraw).toHaveBeenCalledWith('voice-1')
})
