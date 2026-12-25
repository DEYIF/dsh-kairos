import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { RuntimeLike } from '../src/contracts.ts'
import { JsonState } from '../src/data.ts'
import { EmergentServices } from '../src/emergent-services.ts'
import { createEsp32Voice } from '../src/esp32-voice.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { ObservationStore } from '../src/observations.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { UnitStore } from '../src/units.ts'

it.each(['把这段留到下次。', '这是排练台词。', '大家再等会。', '小安，帮我一下。', '没想好。'])('defers voice %s to one DSH turn with no speculative audio', async text => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kairos-turn-'))
  onTestFinished(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3 }))
  const state = new JsonState(join(dataDir, 'state.json'))
  const observations = new ObservationStore(state)
  const prompt = vi.fn().mockResolvedValue(undefined)
  const notify = vi.fn()
  const host = { masterId: 'master', sessions: { prompt } } as unknown as RuntimeLike
  const client = new MemoRsiClient('http://unused.invalid')
  const recordDecision = vi.spyOn(client, 'recordAgentDecision')
  const source = vi.spyOn(client, 'upsertSource').mockResolvedValue({ ok: true } as never)
  const events = new EventStore(state)
  const facts = new FactStore(state)
  const services = new EmergentServices({ state, events, facts, client, host, units: new UnitStore(state), principal: {}, enabled: true })
  const bridge = new ProactiveBridge({ state, events, facts, client, host, services })
  const route = vi.spyOn(bridge, 'routeUtterance')
  const voice = createEsp32Voice({
    state, dataDir, observations, notify, host, timeZone: 'Asia/Hong_Kong',
    onUtterance: obs => bridge.routeUtterance(obs),
  })
  const input = { deviceId: 'board', requestId: 'test-1', text }
  const first = await voice.utterance({ ...input, frontPending: true })
  expect(first.directed).toBeUndefined()
  expect(await route.mock.results[0]!.value).toEqual({ directed: 'defer' })
  expect(prompt).not.toHaveBeenCalled()
  await voice.utterance(input)
  await voice.utterance(input)
  expect(route).toHaveBeenCalledTimes(1)
  expect(recordDecision).not.toHaveBeenCalled()
  expect(source).toHaveBeenCalledTimes(1)
  expect(prompt).toHaveBeenCalledTimes(1)
  expect(prompt.mock.calls[0]![2]).toContain(text)
  expect(notify).not.toHaveBeenCalled()
  expect(services.services()).toHaveLength(0)
  expect(services.actions()).toHaveLength(0)
  expect(state.get('kairos-service:history')).toBeUndefined()
  expect(state.get('kairos-memo:source:voice:' + first.observationId)).toMatchObject({ text, actor: '未知说话者' })
})
