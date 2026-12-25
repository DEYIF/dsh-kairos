import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { AmbientObserver } from '../src/ambient-observer.ts'
import { JsonState } from '../src/data.ts'
import { ObservationSchedule, type VisualBatch } from '../src/observation-schedule.ts'
import { ObservationStore } from '../src/observations.ts'
import type { ProactiveBridge } from '../src/proactive-bridge.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
const origin = Date.UTC(2026, 0, 1)
const iso = (ms: number) => new Date(origin + ms).toISOString()

async function stream(inference?: Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-capture-'))
  dirs.push(dir)
  const state = new JsonState(join(dir, 'state.json'))
  const health = { connected: true, autonomous: true, foregroundBusy: false, observationEpoch: 'e1' }
  let now = origin
  let bytes: Buffer = Buffer.alloc(3000)
  let watching = true
  const target = { serviceId: 'test', revision: 1, run: 1, lastAt: iso(0),
    spec: { mode: 'once', maxGapSeconds: 0 }, visualWatch: 'position', condition: 'presence' }
  const schedule = new ObservationSchedule(state, () => watching ? [target] : [])
  const taken: number[] = [], sent: number[][] = []
  const observer = new AmbientObserver({
    intervalMs: 500, dataDir: dir, observations: new ObservationStore(state),
    now: () => now, signal: new AbortController().signal, readHealth: async () => ({ ...health }),
    captureFrame: async () => {
      taken.push(now - origin)
      return { capturedAt: new Date(now).toISOString(), contentType: 'image/jpeg', bytes }
    },
    bridge: {
      visualWatchActive: () => watching, observationSchedule: schedule,
      observeAndRoute: async (_obs: unknown, _signal: AbortSignal, batch: VisualBatch) => {
        schedule.finish(batch, new Map([[target.serviceId, { value: 'no' }]]))
      },
    } as unknown as ProactiveBridge,
    perception: { describeImages: async ({ frames }) => {
      sent.push(frames.map(f => Date.parse(f.capturedAt!) - origin))
      await inference
      return { summary: 'fixture' }
    } },
  })
  return { taken, sent, health, coverage: () => schedule.coverage(), drain: () => observer.drain(),
    watch: (on: boolean) => { watching = on },
    tick: async (ms: number, frame: number | Buffer, background = false) => {
      bytes = typeof frame === 'number' ? Buffer.alloc(3000, frame) : frame
      now = origin + ms
      return observer.tick(background)
    } }
}

it('retains a transient state during inference cooldown without an extra model request', async () => {
  const { tick, sent, taken } = await stream()
  await tick(0, 10)
  await tick(500, 180)
  await tick(1000, 10)
  await tick(1500, 10)
  expect(sent).toEqual([[0]])
  await tick(2000, 10)
  console.log(JSON.stringify({ taken, sent }))
  expect(sent).toEqual([[0], [0, 500, 2000]])
})

it('resets buffered frames on loss of permission and stops extra capture with the request', async () => {
  const { tick, watch, sent, taken, health } = await stream()
  await tick(0, 10)
  await tick(500, 230)
  health.foregroundBusy = true
  await tick(1000, 200)
  health.foregroundBusy = false
  health.observationEpoch = 'e2'
  await tick(1500, 180)
  await tick(2000, 10)
  await tick(2500, 10)
  expect(sent).toEqual([[0], [1500, 2500]])
  watch(false)
  await tick(3000, 200)
  expect(taken).toEqual([0, 500, 1500, 2000, 2500])
})

it('never increases the inference frequency for static or continuously changing requests', async () => {
  for (const motion of [false, true]) {
    const { tick, sent } = await stream()
    for (let ms = 0; ms <= 12000; ms += 500) await tick(ms, motion && ms % 1000 ? 180 : 10)
    const tips = sent.map(frames => frames.at(-1)!)
    if (!motion) expect(tips).toEqual([0])
    else expect(tips.every((at, i) => i === 0 || at - tips[i-1]! >= (at < 6000 ? 2000 : 5000))).toBe(true)
    expect(sent.every(batch => batch.length <= 3)).toBe(true)
  }
})

it('discards a delayed result even if the device has already recovered and kept the same epoch', async () => {
  const held = Promise.withResolvers<void>()
  const { tick, health, drain, coverage } = await stream(held.promise)
  await tick(0, 0, true)
  health.foregroundBusy = true
  await tick(500, 10)
  health.foregroundBusy = false
  held.resolve()
  await drain()
  expect(coverage()).toMatchObject([{ value: 'missing', reason: 'permission_changed' }])
})

it('forgets hidden motion when the last request stops', async () => {
  const { tick, sent, watch } = await stream()
  await tick(0, 10)
  await tick(500, 200)
  watch(false)
  await tick(1000, 10)
  await tick(5000, 10)
  expect(sent).toEqual([[0]])
})

it('retains an early transition across the maximum inference cooldown', async () => {
  const { tick, sent } = await stream()
  await tick(0, 10)
  await tick(4500, 150)
  await tick(5000, 150)
  await tick(5500, 40)
  for (let t = 6000; t <= 10000; t += 500) await tick(t, 150)
  expect(sent).toEqual([[0], [0, 5000], [5000, 5500, 10000]])
})

// The public 2 Hz sequence is described in docs/internal/multitask-acceptance/rerun.md.
const folder = process.env.KAIROS_TEST_VIDEO_DIR
if (folder) it.each([false, true])('replays continuous public footage, watch at start = %s', async start => {
  const { tick, watch, sent, taken } = await stream()
  const files = (await readdir(folder)).filter(file => file.endsWith('.jpg')).sort()
  const results = []
  watch(start)
  for (const [i, file] of files.entries()) {
    results.push(await tick(i * 500, await readFile(join(folder, file))))
    if (sent.length) watch(true)
  }
  console.log(JSON.stringify({ start, taken, sent, results }))
  expect(taken).toHaveLength(files.length)
  expect(sent.some(batch => batch.at(-1)! >= 4000)).toBe(true)
})
