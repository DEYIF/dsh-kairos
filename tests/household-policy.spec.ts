import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { buildOmniInstructionLoader } from '../scripts/esp32-device-gateway.mjs'
import type { Agreement, Source } from '../src/agreements.ts'
import { scriptedIntent } from './helpers/intent.ts'
import { definition, setup } from './run-fixture.ts'

const policy = readFileSync(join('config', 'KAIROS_HOUSEHOLD.md'), 'utf8').trim()

async function plan(channel: Source['channel'], householdPolicy?: string, homeIntent?: Source['homeIntent']) {
  const h = setup()
  const first = h.create(definition({ quote: 'private group request' }))
  const group = h.store.get('agreement', first.agreementId!)!
  const origin = { createdFrom: 'feishu', updatedFrom: 'home', homeIntent: 'confirmed', privateText: 'raw identity' } as const
  const agreements: Agreement[] = [
    { ...group, origin, revision: 2 },
    { ...group, origin: undefined },
    { ...group, revision: 3, origin: undefined },
  ]
  const source = h.source(channel, '以后练习时留意是否遮挡白板', {
    actor: h.grant.device, homeIntent,
  })
  const calls: { system: string; context: any }[] = []
  const planner = scriptedIntent((context, system) => {
    calls.push({ system, context })
    return { kind: 'clarify', detail: '仅限本次吗？' }
  }, householdPolicy)
  const result = await planner.plan(source, { grant: h.grant, agreements, recent: [], runs: [] }, new AbortController().signal)
  expect(calls).toHaveLength(1)
  expect(result.kind).toBe('clarify')
  const { system, context } = calls[0]!
  const serialized = JSON.stringify(context)
  for (const secret of [group.id, group.sourceId, group.creator, group.definition.quote, 'raw identity']) {
    expect(serialized).not.toContain(secret)
  }
  return { system, context }
}

it('shares the same household principles with the joint voice front and planner, adding only verified provenance', async () => {
  const { system, context } = await plan('voice', policy)
  expect(system).toContain(policy)
  expect(context.current.channel).toBe('voice')
  expect(context.current).not.toHaveProperty('homeIntent')
  expect(context.agreements[0].origin).toEqual({ createdFrom: 'feishu', updatedFrom: 'home', homeIntent: 'confirmed' })
  expect(context.agreements[1].origin).toEqual({ createdFrom: 'feishu' })
  expect(context.agreements[2]).not.toHaveProperty('origin')
  const voice = await buildOmniInstructionLoader(join('config', 'prompts'), { household: true })
  expect(voice).toContain(policy)
  expect(voice).toContain('当前仅负责 ESP32 现场语音')
  expect(voice).toContain('control_run')
})

it('omits household policy in activity and voice turns when Home is disabled', async () => {
  const { system, context } = await plan('voice')
  expect(system).not.toContain(policy)
  expect(context.agreements[0]).not.toHaveProperty('origin')
  const voice = await buildOmniInstructionLoader(join('config', 'prompts'))
  expect(voice).not.toContain(policy)
  expect(voice).toContain('control_run')
})

it.each(['request', 'discovery', 'confirmed'] as const)('preserves the APP intent %s without inventing a requester', async intent => {
  const { system, context } = await plan('home', policy, intent)
  expect(context.current).toMatchObject({ channel: 'home', homeIntent: intent })
  expect(system).toContain('notify=false')
  if (intent === 'discovery') {
    expect(system).toContain('当前是 Router 的家庭服务建议')
    expect(system).not.toContain('当前是设备主人')
  } else expect(system).toContain('当前是设备主人')
})
