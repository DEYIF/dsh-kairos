import { expect, it } from 'vitest'
import { KairosRouter } from '../src/kairos-router.ts'
import { RunVision } from '../src/run-vision.ts'
import { ScenarioEngine, type ScenarioEvent, type ScenarioPack } from '../src/scenario-engine.ts'
import { createRehearsalScenarioPack } from '../src/scenarios/rehearsal-pack.ts'
import { createStudyScenarioPack } from '../src/scenarios/study-pack.ts'
import { setup } from './run-fixture.ts'

const drain = () => new Promise(resolve => setImmediate(resolve))

function healthFor(device: string) {
  return {
    connected: true,
    autonomous: true,
    standalone: false,
    deviceId: device,
    observationEpoch: 'obs-1',
    observationIsolated: false,
    foregroundBusy: false,
  }
}

it('batches standby entry triggers from all enabled ScenarioPacks into one unified RunVision call', async () => {
  const h = setup({}, true)
  const engine = new ScenarioEngine()
  engine.register(createStudyScenarioPack({ enabled: true, entryHits: 2, entryIntervalMs: 1000 }))
  engine.register(createRehearsalScenarioPack({ enabled: true, entryHits: 2, entryIntervalMs: 1000 }))

  const batches: string[][] = []
  const vision = new RunVision(
    h.control,
    {
      judge: async checks => {
        batches.push(checks.map(c => c.id))
        return checks.map(c => ({ id: c.id, value: 'no', reason: 'fixture' }))
      },
    },
    '',
    async () => ({
      deviceId: h.grant.device,
      contentType: 'image/jpeg',
      bytes: Buffer.from('jpeg'),
      capturedAt: new Date(h.now).toISOString(),
    }),
    undefined,
    undefined,
    engine,
  )

  await vision.tick(healthFor(h.grant.device))
  await drain()
  expect(batches).toHaveLength(1)
  expect(batches[0]).toEqual([
    'sc:study-companion:entry:seat',
    'sc:whiteboard-rehearsal:entry:presenter',
  ])
})

it('runs Study and Rehearsal packs through the same ScenarioEngine with auto-entry, debounce, cooldown, and exit', async () => {
  const h = setup({}, true)
  const engine = new ScenarioEngine()
  const study = createStudyScenarioPack({ enabled: true, entryHits: 2, alertHits: 2, exitAwayHits: 2, cooldownMs: 60_000, entryIntervalMs: 1000, activeIntervalMs: 1000 })
  const rehearsal = createRehearsalScenarioPack({ enabled: true, entryHits: 1, alertHits: 2, exitAwayHits: 3, cooldownMs: 60_000, entryIntervalMs: 1000, activeIntervalMs: 1000 })
  engine.register(study)
  engine.register(rehearsal)

  const seen: ScenarioEvent[] = []
  const router = new KairosRouter({
    control: h.control,
    router: { ready: true, active: false } as never,
    planner: { plan: async () => ({ kind: 'ignore' }) },
    harnessBridge: { delegate: async () => ({ ok: true, status: 'completed' }) } as never,
    scenarios: engine,
    recordEvent: ev => h.store.recordEvent({ ...ev, epoch: h.grant.epoch }),
    now: () => h.now,
  })
  engine.onEvent = (ev, pack: ScenarioPack) => {
    seen.push(ev)
    router.handleScenarioEvent(ev, pack)
  }

  let readings: Record<string, 'yes' | 'no' | 'unknown'> = {
    'sc:study-companion:entry:seat': 'yes',
    'sc:whiteboard-rehearsal:entry:presenter': 'yes',
  }
  const vision = new RunVision(
    h.control,
    {
      judge: async checks => checks.map(c => ({ id: c.id, value: readings[c.id] ?? 'no', reason: 'fixture' })),
    },
    '',
    async () => ({
      deviceId: h.grant.device,
      contentType: 'image/jpeg',
      bytes: Buffer.from('jpeg'),
      capturedAt: new Date(h.now).toISOString(),
    }),
    undefined,
    undefined,
    engine,
  )

  const step = async (ms = 2000) => {
    h.advance(ms)
    await vision.tick(healthFor(h.grant.device))
    await drain()
  }

  // First frame: rehearsal enters immediately (entryHits=1), study needs 2 hits.
  await step()
  expect(engine.snapshot().find(s => s.id === 'whiteboard-rehearsal')?.phase).toBe('active')
  expect(engine.snapshot().find(s => s.id === 'study-companion')?.phase).toBe('standby')

  // Second frame: study enters active; rehearsal sees board_missing=yes (hit 1).
  readings = {
    'sc:study-companion:entry:seat': 'yes',
    'sc:whiteboard-rehearsal:obs:board_missing': 'yes',
    'sc:whiteboard-rehearsal:obs:presenter': 'yes',
  }
  await step()
  expect(engine.snapshot().find(s => s.id === 'study-companion')?.phase).toBe('active')

  // Third frame: study phone hit 1; rehearsal board_missing hit 2 -> emits alert + queues TTS.
  readings = {
    'sc:study-companion:obs:seat': 'yes',
    'sc:study-companion:obs:phone': 'yes',
    'sc:whiteboard-rehearsal:obs:board_missing': 'yes',
    'sc:whiteboard-rehearsal:obs:presenter': 'yes',
  }
  await step()
  expect(seen.some(e => e.scenarioId === 'whiteboard-rehearsal' && e.type === 'board_out_of_frame')).toBe(true)

  // Fourth frame: study phone hit 2 -> emits distraction_alert; queues TTS; written to event_stream.
  await step()
  expect(seen.some(e => e.scenarioId === 'study-companion' && e.type === 'distraction_alert')).toBe(true)
  expect(h.store.listEvents(h.grant.epoch).some(e => e.id.startsWith('scenario:study-companion:distraction_alert'))).toBe(true)
  expect(h.store.pending(h.grant.epoch).filter(a => a.purpose === 'companion')).toHaveLength(2)

  // Repeated phone hits within cooldown do NOT enqueue a duplicate spoken alert.
  await step()
  await step()
  expect(seen.filter(e => e.type === 'distraction_alert')).toHaveLength(1)

  // Prolonged seat=no exits study back to standby automatically.
  readings = {
    'sc:study-companion:obs:seat': 'no',
    'sc:whiteboard-rehearsal:obs:presenter': 'yes',
  }
  await step()
  await step()
  expect(engine.snapshot().find(s => s.id === 'study-companion')?.phase).toBe('standby')
})

it('supports generic ActionLifecycleHook registration without study-specific fields on RunControl', () => {
  const h = setup({}, true)
  let deferredId = ''
  let startedAt = 0
  const unregister = h.control.registerHook({
    id: 'custom-hook',
    purpose: 'study',
    permit: () => true,
    dispatch: () => true,
    deferred: id => { deferredId = id },
    started: (_a, at) => { startedAt = at },
    reserveIntent: (_s, plan) => plan.kind === 'create' ? '已由自定义场景接管' : undefined,
  })
  const action = {
    id: 'run-test', epoch: h.grant.epoch, channel: 'voice' as const, purpose: 'study' as const,
    content: 'hi', at: h.now, updated: h.now, validUntil: h.now + 10_000, phase: 'queued' as const,
  }
  expect(h.control.canDispatch(action)).toBe(true)
  expect(h.control.notifyDeferred(action)).toBe(true)
  expect(deferredId).toBe('run-test')
  h.control.notifyStarted(action, h.now)
  expect(startedAt).toBe(h.now)
  expect(h.control.isReserved({} as never, { kind: 'create', startNow: false, apply: 'future' })).toBe('已由自定义场景接管')
  unregister()
  expect(h.control.notifyDeferred(action)).toBe(false)
  expect(h.control.isReserved({} as never, { kind: 'create', startNow: false, apply: 'future' })).toBeUndefined()
})
