import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { agentTools } from '../src/agent-tools.ts'
import { JsonState } from '../src/data.ts'
import { EmergentServices } from '../src/emergent-services.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { initiativeLevel } from '../src/initiative.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'
import { bindOutbox } from '../src/service-delivery.ts'
import { UnitStore } from '../src/units.ts'

const paths: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const first = { quote: '柜门开着就提醒关门', goal: '合上柜门', actor: '当班人员', condition: '柜门开着', content: '请关柜门' }
const second = { quote: '推车挡住过道就提醒移开', goal: '整理推车', actor: '当班人员', condition: '推车挡住过道', content: '请移开推车' }

function setup() {
  vi.useFakeTimers({ toFake: ['Date'] })
  const dir = mkdtempSync(join(tmpdir(), 'agent-relay-'))
  paths.push(dir)
  const state = new JsonState(join(dir, 'state.json'))
  const calls: { path: string; body: any }[] = []
  const client = new MemoRsiClient('http://local.invalid', async (url, init) => {
    calls.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body ?? '{}')) })
    return Response.json({ ok: true, traceId: 'tr_' + calls.length })
  })
  const host = { outbox: { withdraw: vi.fn() } } as never
  const deps = { client, state, facts: new FactStore(state), units: new UnitStore(state),
    events: new EventStore(state), principal: { feishuUserId: 'ou_owner' }, host, enabled: true }
  const services = new EmergentServices(deps)
  const bridge = new ProactiveBridge({ ...deps, services })
  const tool = (name: string) => agentTools(services).find(t => t.name === name)!
  async function message(id: string, sender = 'operator') {
    const at = new Date().toISOString()
    await bridge.ingestInboxBatch([{ id, at, text: '柜门开着就提醒关门，推车挡住过道就提醒移开', sender, source: 'feishu', conversation: 'room' }])
    return [{ chatId: 'room', messageId: id }]
  }
  async function frame(id: string, yes: string[]) {
    vi.setSystemTime(Date.now() + 10_000)
    const at = new Date().toISOString()
    const batch = bridge.observationSchedule!.reserve(Date.now(), true, id)
    const visualSamples = bridge.visualChecks(batch).map(({ serviceId }) => {
      const value = yes.includes(serviceId) ? 'yes' as const : 'no' as const
      return { serviceId, value, frameValues: [value], reason: '现场采样' }
    })
    await bridge.observeAndRoute({ observationId: id, modality: 'vision', text: '现场', occurredAt: at,
      frameTimes: [at], visualSamples }, undefined, batch)
  }
  return { tool, frame, state, message, services, bridge, calls }
}

it('uses the registered watch and the ordered visual result directly, leaving the agreement enabled after playback interruption', async () => {
  const { tool, frame, state, message, services, bridge, calls } = setup()
  await message('prior')
  const inbox = await message('a')
  await expect(tool('kairos_watch').execute({ sourceId: 'feishu:a', watches: [
    first, { ...second, quote: '每天提醒清点工具' },
  ] }, undefined, inbox)).rejects.toThrow('未在消息中找到需求原文')
  expect(services.services()).toHaveLength(0)
  const result = await tool('kairos_watch').execute({
    sourceId: 'feishu:a', evidenceIds: ['feishu:prior'], watches: [first, second],
  }, undefined, inbox)
  expect(bridge.visualChecks()[0]?.condition).toContain(first.quote)
  expect(services.services().every(s => s.evidenceIds.includes('feishu:prior'))).toBe(true)
  expect(result).toMatchObject({ ok: true })
  const [a, b] = services.services().map(s => s.serviceId) as [string, string]
  expect(services.actions()).toHaveLength(0)
  await frame('f1', [a])
  expect(services.actions()).toMatchObject([{ serviceId: a, status: 'scheduled' }])
  bindOutbox(state, services.actions()[0]!.factId, 'speech-a')
  await bridge.recordBargeIn({ playbackId: 'speech-a', deviceId: 'dev' })
  services.receipt('speech-a', 'interrupted')
  expect(services.services().map(s => s.state)).toEqual(['completed', 'active'])
  expect(services.actions()[0]?.feedback).toBeUndefined()
  expect(services.actions()[0]?.interrupted).toBe(true)
  expect(initiativeLevel(state, first.actor, 'voice')).toBe('eager')
  expect(calls.filter(c => c.body.kind === 'barge_in').map(c => c.body.polarity)).toEqual([])
  await frame('f2', [a, b])
  expect(services.actions().map(a => a.serviceId)).toEqual([a, b])
  bindOutbox(state, services.actions()[1]!.factId, 'speech-b')
  services.receipt('speech-b', 'played')
  await frame('f3', [])
  await frame('f4', [a, b])
  expect(services.actions().map(a => a.serviceId)).toEqual([a, b, a, b])
  expect(calls.some(c => c.path === '/services/discover')).toBe(false)
})

it('accepts an idle local voice complaint, refuses unbound feedback and supports an explicit restart', async () => {
  const { tool, state, message, services, bridge } = setup()
  await tool('kairos_watch').execute({ sourceId: 'feishu:a', watches: [first] }, undefined, await message('a'))
  const serviceId = services.services()[0]!.serviceId
  const feedback = (sourceId: string, reaction = 'negative') => ({ sourceId, reaction, serviceId })
  const react = tool('kairos_service_feedback')
  expect(await react.execute(feedback('missing'), undefined)).toEqual({ ok: false })
  expect(await react.execute(feedback('feishu:b'), undefined, await message('b', 'other'))).toEqual({ ok: false })
  for (const [id, summary] of [['v1', '我不喜欢关柜门的提醒'], ['v2', '请重新提醒我关柜门']] as const) {
    await bridge.routeUtterance({ id, summary, modality: 'audio', createdAt: new Date().toISOString(),
      device: 'dev', artifactPath: '', artifactBytes: 0, contentType: 'audio/wav' })
    expect(services.context()).toContain(serviceId)
    const negative = id === 'v1'
    const args = feedback(id, negative ? 'negative' : 'positive')
    const expected = { ok: true, state: negative ? 'paused' : 'active' }
    expect(await react.execute(args, undefined)).toEqual(expected)
    expect(await react.execute(args, undefined)).toEqual(expected)
    expect(initiativeLevel(state, first.actor, 'voice')).toBe(negative ? 'balanced' : 'eager')
  }
  expect(services.actions()).toEqual([])
})

it('revises a role-based watch after newer camera frames, using only the original author’s authority', async () => {
  const { tool, frame, message, services } = setup()
  const watch = tool('kairos_watch')
  await watch.execute({ sourceId: 'feishu:a', watches: [first] }, undefined, await message('a'))
  const serviceId = services.services()[0]!.serviceId
  vi.setSystemTime(Date.now() + 3000)
  const inbox = await message('b')
  for (let i = 0; i < 4; i++) await frame('f' + i, [])
  const revised = { ...first, condition: '柜门完全打开', replace: serviceId }
  expect(await watch.execute({ sourceId: 'feishu:b', watches: [revised] }, undefined, inbox)).toMatchObject({ ok: true })
  expect(services.services()).toMatchObject([{ serviceId, revision: 2, condition: revised.condition }])
  await expect(watch.execute({ sourceId: 'feishu:c', watches: [revised] }, undefined,
    await message('c', 'other'))).rejects.toThrow('不能修改其他人的约定')
  expect(services.services()).toHaveLength(1)
})
