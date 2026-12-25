import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { encode as encodeJpeg } from 'jpeg-js'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { AmbientObserver, frameDeltaScore, pruneObservationsDir } from '../src/ambient-observer.ts'
import type { RuntimeLike } from '../src/contracts.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { ObservationStore } from '../src/observations.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'
import { resolveTime } from '../src/time.ts'
import { VISUAL_DELIVERY_WINDOW_MS, validWorkflowEvidence } from '../src/workflow.ts'
import { JsonState } from '../src/data.ts'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true })
})

describe('boundary K07 · same scene change at different speeds', () => {
  let instant: number[], slow: number[], still: number[]

  beforeAll(async () => {
    // A curtain crosses the same textured surface, one grid column at a time.
    const frames = Array.from({ length: 33 }, (_, columns) => {
      const width = 320, height = 240
      const data = Buffer.alloc(width * height * 4, 255)
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = 4 * (y * width + x)
        const shade = (x < columns * 10 ? 185 : 45) + (((x >> 3) ^ (y >> 3)) & 1) * 20
        data[i] = data[i + 1] = data[i + 2] = shade
      }
      return encodeJpeg({ width, height, data }, 85).data
    })
    expect(Math.min(...frames.map(f => f.length))).toBeGreaterThan(1800)
    expect(frameDeltaScore(frames[0], frames[32]!)).toBeGreaterThan(0.5)
    expect(frames.slice(1).every((f, i) => frameDeltaScore(frames[i], f) < 0.04)).toBe(true)

    async function callsFor(columnAt: (second: number) => number) {
      const dir = await mkdtemp(join(tmpdir(), 'kairos-curtain-'))
      try {
        const describeImages = vi.fn().mockResolvedValue({ summary: 'curtain' })
        let second = 0
        const now = () => Date.parse('2026-12-15T17:00:00+08:00') + second * 1000
        const observer = new AmbientObserver({
          signal: new AbortController().signal, intervalMs: 1000, now, dataDir: dir,
          readHealth: async () => ({ connected: true, autonomous: true, foregroundBusy: false }),
          captureFrame: async () => ({ bytes: frames[columnAt(second)]!, contentType: 'image/jpeg', capturedAt: new Date(now()).toISOString() }),
          observations: new ObservationStore(new JsonState(join(dir, 'state.json'))),
          bridge: { observeAndRoute: vi.fn() } as unknown as ProactiveBridge,
          perception: { describeImages },
        })
        for (; second < 38; second++) await observer.tick()
        return describeImages.mock.calls.map(([input]) =>
          (Date.parse(input.frames.at(-1).capturedAt) - Date.parse('2026-12-15T17:00:00+08:00')) / 1000)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    instant = await callsFor(t => t === 0 ? 0 : 32)
    slow = await callsFor(t => Math.min(t, 32))
    still = await callsFor(() => 0)
  })

  it('detects a sudden change once and ignores a still scene', () => {
    expect({ instant, still }).toEqual({ instant: [2], still: [] })
  })

  it('detects accumulated drift including the final state, without bypassing cooldown', () => {
    expect(slow.at(-1)).toBeGreaterThanOrEqual(32)
    expect(slow.every((t, i) => !i || t - slow[i - 1]! >= 5)).toBe(true)
  })
})

describe('ambient evidence for a visual service', () => {
  async function fixture(extraBridge = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'kairos-visual-watch-'))
    tempDirs.push(dir)
    const observations = new ObservationStore(new JsonState(join(dir, 'state.json')))
    const health = { connected: true, autonomous: true, foregroundBusy: false, observationIsolated: false, observationEpoch: 'session1' }
    const observeAndRoute = vi.fn()
    const describeImages = vi.fn().mockResolvedValue({
      summary: '桌面空着', changes: ['第 2 帧有物体短暂出现'], entities: ['物体'], uncertain: ['无法确认颜色'],
    })
    const base = Date.parse('2026-12-16T10:00:00Z')
    const stamp = (ms: number) => new Date(base + ms).toISOString()
    let now = base, capturedAt = stamp(0), shade = 0
    const captureFrame = vi.fn(async () => ({ bytes: Buffer.alloc(3000, shade), contentType: 'image/jpeg', capturedAt }))
    const visualWatchActive = vi.fn(() => true)
    const observer = new AmbientObserver({
      dataDir: dir, observations, intervalMs: 1_000,
      signal: new AbortController().signal,
      bridge: { observeAndRoute, visualWatchActive, ...extraBridge } as unknown as ProactiveBridge,
      perception: { describeImages }, now: () => now,
      readHealth: async () => ({ ...health }), captureFrame,
    })
    const sample = (ms: number, value: number, sourceMs = ms) => {
      now = base + ms
      capturedAt = stamp(sourceMs)
      shade = value
      return observer.tick()
    }
    return { sample, stamp, observations, observeAndRoute, describeImages, health, captureFrame, visualWatchActive }
  }

  it('passes scheduled conditions to the VLM once and routes the samples with the original batch', async () => {
    const checks = [{ serviceId: 'a', condition: 'target A', mode: 'once' }, { serviceId: 'b', condition: 'target B', mode: 'once' }]
    const batch = { targets: checks, id: 'visual-batch', changed: true }
    const refreshVisualFocus = vi.fn(async () => 'unused')
    const visualChecks = vi.fn(() => checks)
    const { sample, describeImages, observeAndRoute } = await fixture({ refreshVisualFocus, visualChecks,
      observationSchedule: { reserve: () => batch, finish: vi.fn(), delay: () => undefined } })
    const visualSamples = [
      { serviceId: 'a', value: 'no', frameValues: ['yes', 'yes', 'no'], reason: 'left' },
      { serviceId: 'b', value: 'yes', frameValues: ['no', 'no', 'yes'], reason: 'arrived' },
    ]
    describeImages.mockResolvedValueOnce({ summary: 'changed', visualSamples })
    await sample(0, 10)
    await sample(500, 180)
    await sample(1000, 10)
    expect(await sample(1500, 10)).toBe('observed')
    expect(visualChecks).toHaveBeenCalledWith(batch)
    expect(refreshVisualFocus).not.toHaveBeenCalled()
    expect(describeImages).toHaveBeenCalledTimes(1)
    expect(describeImages.mock.calls[0]![0]).toMatchObject({ visualChecks: checks })
    expect(observeAndRoute).toHaveBeenCalledWith(expect.objectContaining({ visualSamples }), expect.anything(), batch)
  })

  it('only sends the current frame for instant conditions', async () => {
    const { sample, stamp, describeImages, observeAndRoute } = await fixture({
      visualChecks: () => [{ serviceId: 'a', mode: 'once', condition: 'visible' }],
    })
    await sample(0, 10)
    await sample(500, 180)
    expect(await sample(1000, 180)).toBe('observed')
    expect(describeImages.mock.calls[0]![0].frames).toHaveLength(1)
    expect(observeAndRoute.mock.calls[0]![0].frameTimes).toEqual([stamp(1000)])
  })

  it('releases a slow watch at the oldest frame deadline and never commits its late response', async () => {
    const finish = vi.fn()
    const { sample, describeImages, observeAndRoute } = await fixture({
      visualChecks: () => [{ serviceId: 'a', mode: 'continuous', condition: 'visible' }],
      observationSchedule: { reserve: () => ({ id: 'slow' }), delay: () => undefined, finish },
    })
    const started = Promise.withResolvers<void>()
    const slow = Promise.withResolvers<{ summary: string }>()
    describeImages.mockImplementationOnce(() => { started.resolve(); return slow.promise })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await sample(0, 10)
      await sample(500, 180)
      const pending = sample(1000, 180)
      await started.promise
      await vi.advanceTimersByTimeAsync(VISUAL_DELIVERY_WINDOW_MS - 1001)
      expect(finish).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(finish).toHaveBeenCalledWith({ id: 'slow' }, 'expired')
      expect(await pending).toBe('skipped_blank')
      slow.resolve({ summary: 'late' })
      await sample(31000, 20)
      expect(await sample(31500, 20)).toBe('observed')
      expect(observeAndRoute).toHaveBeenCalledTimes(1)
      expect(observeAndRoute.mock.calls[0]![0].visualSummary).not.toBe('late')
    } finally {
      slow.resolve({ summary: 'late' })
      vi.useRealTimers()
    }
  })

  it('preserves the capture timestamp for single-snapshot votes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kairos-snapshot-'))
    tempDirs.push(dir)
    const capturedAt = '2026-12-20T08:14:50.000Z'
    const observeAndRoute = vi.fn()
    const visualChecks = () => [{ serviceId: 'a', mode: 'once', condition: 'visible' }]
    const visualSamples = [{ serviceId: 'a', reason: 'clear', value: 'yes' as const, frameValues: ['yes' as const] }]
    const observer = new AmbientObserver({
      bridge: { observeAndRoute, visualChecks } as unknown as ProactiveBridge,
      observations: new ObservationStore(new JsonState(join(dir, 'state.json'))),
      readHealth: async () => ({ connected: true, autonomous: true }),
      captureSnapshot: async () => ({ capturedAt, path: 'snapshot.jpg', bytes: 3000, contentType: 'image/jpeg' }),
      readBytes: async () => Buffer.alloc(3000),
      perception: { describeImage: async () => ({ summary: 'visible', visualSamples }) },
      intervalMs: 1000, now: () => Date.parse(capturedAt) + 500, signal: new AbortController().signal,
    })
    expect(await observer.tick()).toBe('observed')
    const obs = observeAndRoute.mock.calls[0]![0]
    expect(obs.frameTimes).toEqual([capturedAt])
    expect(validWorkflowEvidence({ id: obs.observationId, at: obs.occurredAt, frameTimes: obs.frameTimes, ...obs.visualSamples[0] })).toBe(true)
  })

  it('retains the brief middle state with capture times while reporting the final state and uncertainty', async () => {
    const { sample, stamp, observations, observeAndRoute, describeImages } = await fixture()
    expect(await sample(0, 10)).toBe('skipped_static')
    expect(await sample(500, 180)).toBe('tracking_motion')
    expect(await sample(1000, 10)).toBe('tracking_motion')
    expect(await sample(1500, 10)).toBe('observed')
    const times = [0, 500, 1500].map(stamp)
    expect(describeImages).toHaveBeenCalledTimes(1)
    const obs = observations.list()[0]!
    expect(obs.frames?.map(f => f.capturedAt)).toEqual(times)
    expect(obs.frames?.map(f => basename(f.path))).toEqual(['before.jpg', 'motion.jpg', 'after.jpg'])
    expect(obs.frames?.map(f => f.path)).toEqual(describeImages.mock.calls[0]![0].frames.map((f: { path: string }) => f.path))
    expect((await readFile(obs.frames![1]!.path))[0]).toBe(180)
    expect(obs).toMatchObject({ capturedAt: stamp(1500), changes: ['第 2 帧有物体短暂出现'], entities: ['物体'], uncertain: ['无法确认颜色'] })
    expect(observeAndRoute.mock.calls[0]![0]).toMatchObject({
      occurredAt: stamp(1500), frameTimes: times, visualSummary: '桌面空着', text: expect.stringContaining('无法确认颜色'),
    })
  })

  it('only shortens the cooldown during the bounded watch, and does not scan still scenes', async () => {
    const { sample, describeImages, visualWatchActive } = await fixture()
    await sample(0, 10)
    await sample(500, 90)
    expect(await sample(1000, 90)).toBe('observed')
    expect(await sample(2500, 190)).toBe('skipped_cooldown')
    expect(await sample(3000, 190)).toBe('tracking_motion')
    expect(await sample(3500, 190)).toBe('observed')
    expect(await sample(6000, 10)).toBe('skipped_cooldown')
    expect(await sample(8500, 190)).toBe('skipped_static')
    expect(await sample(20000, 190)).toBe('skipped_static')
    expect(describeImages).toHaveBeenCalledTimes(2)
    expect(await sample(22000, 10)).toBe('tracking_motion')
    expect(await sample(22500, 10)).toBe('observed')
    visualWatchActive.mockReturnValue(false)
    expect(await sample(25000, 160)).toBe('skipped_cooldown')
  })

  it('does not attach old frames after a long gap or use a duplicate or out-of-order frame as evidence', async () => {
    const { sample, stamp, observeAndRoute } = await fixture()
    await sample(0, 10)
    expect(await sample(9000, 90, 1000)).toBe('skipped_blank')
    expect(await sample(10000, 90)).toBe('tracking_motion')
    expect(await sample(10200, 90, 10000)).toBe('skipped_blank')
    expect(await sample(10400, 90, 9900)).toBe('skipped_blank')
    expect(await sample(10500, 90)).toBe('observed')
    expect(observeAndRoute.mock.calls[0]![0].frameTimes).toEqual([stamp(10500)])
  })

  it('does not send frames to the VLM if the observation epoch changes after capture', async () => {
    const { sample, health, captureFrame, describeImages, stamp } = await fixture()
    await sample(0, 10)
    await sample(500, 90)
    captureFrame.mockImplementationOnce(async () => {
      health.observationEpoch = 'session2'
      return { bytes: Buffer.alloc(3000, 90), contentType: 'image/jpeg', capturedAt: stamp(1000) }
    })
    expect(await sample(1000, 90)).toBe('skipped_offline')
    expect(describeImages).not.toHaveBeenCalled()
  })

  it('drops pre-interruption frames, skips isolated devices and suppresses dispatch if autonomy ends during analysis', async () => {
    const { sample, health, captureFrame, observations, describeImages, observeAndRoute } = await fixture()
    await sample(0, 10)
    await sample(500, 180)
    health.foregroundBusy = true
    expect(await sample(1000, 180)).toBe('skipped_offline')
    health.foregroundBusy = false
    health.observationIsolated = true
    expect(await sample(1500, 180)).toBe('skipped_offline')
    expect(captureFrame).toHaveBeenCalledTimes(2)
    health.observationIsolated = false
    expect(await sample(2000, 180)).toBe('skipped_static')
    health.observationEpoch = 'session2'
    expect(await sample(2500, 10)).toBe('skipped_static')
    describeImages.mockImplementationOnce(async () => {
      health.autonomous = false
      return { summary: 'untrusted' }
    })
    await sample(3000, 180)
    expect(await sample(3500, 180)).toBe('skipped_offline')
    expect(describeImages).toHaveBeenCalledTimes(1)
    expect(observations.list()).toEqual([])
    expect(observeAndRoute).not.toHaveBeenCalled()
  })
})

describe('AmbientObserver & cross-modal coalescing', () => {
  it('rechecks a static scene only while a clock is active and never invents observations while busy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kairos-ambient-clock-'))
    tempDirs.push(dir)
    const observations = new ObservationStore(new JsonState(join(dir, 'state.json')))
    const describeImages = vi.fn().mockResolvedValue({ summary: 'still active' })
    const observeAndRoute = vi.fn()
    const bytes = Buffer.alloc(3200, 0x22)
    let now = Date.parse('2026-12-15T08:00:00Z')
    let gap: number | undefined = 2_000
    let busy = false
    const observer = new AmbientObserver({
      dataDir: dir, observations, intervalMs: 1_000, cooldownMs: 5_000,
      signal: new AbortController().signal,
      bridge: { observeAndRoute, observationIntervalMs: () => gap } as unknown as ProactiveBridge,
      perception: { describeImages },
      now: () => now,
      readHealth: async () => ({ connected: true, autonomous: true, foregroundBusy: busy }),
      captureFrame: async () => ({ bytes, contentType: 'image/jpeg', capturedAt: new Date(now).toISOString() }),
    })
    expect(await observer.tick()).toBe('observed')
    expect(describeImages.mock.calls[0]![0].frames).toHaveLength(1)
    now += 1_000
    expect(await observer.tick()).toBe('skipped_cooldown')
    now += 1_000
    expect(await observer.tick()).toBe('observed')
    now += 2_000
    busy = true
    expect(await observer.tick()).toBe('skipped_offline')
    now += 10_000
    busy = false
    expect(await observer.tick()).toBe('observed')
    expect(observeAndRoute.mock.calls.map(([obs]) => obs.occurredAt)).toEqual([
      '2026-12-15T08:00:00.000Z', '2026-12-15T08:00:02.000Z', '2026-12-15T08:00:14.000Z',
    ])
    gap = undefined
    now += 10_000
    expect(await observer.tick()).toBe('skipped_static')
    expect(describeImages).toHaveBeenCalledTimes(3)
  })

  it('skips blank and static frames with zero VLM calls, then triggers on real visual change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kairos-ambient-'))
    tempDirs.push(dir)

    const frameA = join(dir, 'a.jpg')
    const frameB = join(dir, 'b.jpg')
    const bytesA = Buffer.alloc(1024, 0x11)
    const bytesB = Buffer.alloc(2048, 0x77)
    await writeFile(frameA, bytesA)
    await writeFile(frameB, bytesB)

    expect(frameDeltaScore(bytesA, bytesA)).toBe(0)
    expect(frameDeltaScore(bytesA, bytesB)).toBeGreaterThan(0.3)

    const describeImage = vi.fn().mockResolvedValue({ summary: '用户正在门口穿鞋准备出门' })
    const observeAndRoute = vi.fn().mockResolvedValue(undefined)
    const refreshVisualFocus = vi.fn().mockResolvedValue('近期活跃记忆实体（MemoProAgent）：门禁卡')
    const stateMap = new Map<string, unknown>()
    const state = {
      get: <V>(k: string) => stateMap.get(k) as V | undefined,
      set: <V>(k: string, v: V | undefined) => { if (v === undefined) stateMap.delete(k); else stateMap.set(k, v) },
      keys: (p: string) => [...stateMap.keys()].filter(k => k.startsWith(p)),
    }

    let snapIndex = 0
    const snaps = [
      { path: frameA, bytes: bytesA.length, contentType: 'image/jpeg', likelyBlank: true },
      { path: frameA, bytes: bytesA.length, contentType: 'image/jpeg', likelyBlank: false, capturedAt: '2026-12-09T10:00:00Z' },
      { path: frameA, bytes: bytesA.length, contentType: 'image/jpeg', likelyBlank: false, capturedAt: '2026-12-09T10:00:20Z' },
      { path: frameB, bytes: bytesB.length, contentType: 'image/jpeg', likelyBlank: false, capturedAt: '2026-12-09T10:00:40Z' },
    ]

    const observer = new AmbientObserver({
      bridge: { observeAndRoute, refreshVisualFocus } as unknown as ProactiveBridge,
      observations: new ObservationStore(state),
      perception: { describeImage },
      readHealth: async () => ({ connected: true, autonomous: true, deviceId: 'board-1' }),
      captureSnapshot: async () => snaps[snapIndex++]!,
      intervalMs: 10_000,
      signal: new AbortController().signal,
    })

    expect(await observer.tick()).toBe('skipped_blank')
    expect(await observer.tick()).toBe('observed') // First non-blank frame triggers VLM
    expect(await observer.tick()).toBe('skipped_static') // Identical frame skipped (0 VLM calls!)
    expect(await observer.tick()).toBe('observed') // Changed frame triggers VLM
    expect(describeImage).toHaveBeenCalledTimes(2)
    expect(describeImage).toHaveBeenNthCalledWith(1, {
      path: frameA,
      contentType: 'image/jpeg',
      focusHint: '近期活跃记忆实体（MemoProAgent）：门禁卡',
    })
    expect(observeAndRoute).toHaveBeenCalledTimes(2)
  })

  it('coalesces duplicate cross-modal observations within window and keeps explicit schedules invariant', async () => {
    const prompt = vi.fn().mockResolvedValue(undefined)
    const stateMap = new Map<string, unknown>()
    const state = {
      get: <V>(k: string) => stateMap.get(k) as V | undefined,
      set: <V>(k: string, v: V | undefined) => { if (v === undefined) stateMap.delete(k); else stateMap.set(k, v) },
      keys: (p: string) => [...stateMap.keys()].filter(k => k.startsWith(p)),
    }
    const fakeFetch = (async (url: string) => {
      if (url.endsWith('/observe')) {
        return Response.json({
          traceId: `tr_${Math.random().toString(36).slice(2, 6)}`,
          decision: 'CANDIDATE',
          memoryIndexVersion: 1,
          playbookVersion: 1,
          retrievedEvidence: [{ sourceId: 'feishu:om_1', text: '带钥匙' }],
          candidate: {
            intent: '提醒带钥匙', summary: '出门提醒', urgency: 'medium',
            suggestedAction: 'notify', evidenceIds: ['feishu:om_1'], rationale: 'match',
          },
        })
      }
      return Response.json({ ok: true })
    }) as typeof fetch

    const bridge = new ProactiveBridge({
      host: { masterId: 'master', sessions: { prompt } } as unknown as RuntimeLike,
      client: new MemoRsiClient('http://127.0.0.1:9999', fakeFetch),
      state,
      events: new EventStore(state),
      facts: new FactStore(state),
      coalesceWindowMs: 20_000,
    })

    await bridge.observeAndRoute({ observationId: 'v1', modality: 'vision', occurredAt: '2026-12-09T10:00:00Z', text: '拿起包准备出门' })
    await bridge.observeAndRoute({ observationId: 'a1', modality: 'audio_cue', occurredAt: '2026-12-09T10:00:05Z', text: '玄关门铃提示音' })
    expect(prompt).toHaveBeenCalledTimes(1)

    // Explicit time commitment remains deterministic regardless of proactive coalescing/playbook
    const due = resolveTime({ kind: 'calendar', date: '2026-12-09', localTime: '20:00' }, { timeZone: 'Asia/Hong_Kong' })
    expect(due.at).toBe('2026-12-09T12:00:00.000Z')
  })

  it('runs 1Hz zero-disk settle funnel, packs before+after frames on motion settle, and enforces 5s cooldown', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'kairos-ambient-1hz-'))
    tempDirs.push(dataDir)

    const bytesA = Buffer.alloc(3200, 0x11)
    const bytesB = Buffer.alloc(5200, 0x77)
    const frames = [
      { bytes: Buffer.alloc(800, 0x00), contentType: 'image/jpeg', capturedAt: '2026-12-10T10:00:00Z' }, // blank
      { bytes: bytesA, contentType: 'image/jpeg', capturedAt: '2026-12-10T10:00:01Z' }, // baseline
      { bytes: bytesA, contentType: 'image/jpeg', capturedAt: '2026-12-10T10:00:02Z' }, // static
      { bytes: bytesB, contentType: 'image/jpeg', capturedAt: '2026-12-10T10:00:03Z' }, // motion starts
      { bytes: bytesB, contentType: 'image/jpeg', capturedAt: '2026-12-10T10:00:04Z' }, // settled -> 1 VLM call!
      { bytes: bytesA, contentType: 'image/jpeg', capturedAt: '2026-12-10T10:00:05Z' }, // within 5s cooldown
    ]

    let idx = 0
    let fakeNow = Date.parse('2026-12-10T10:00:00Z')
    const describeImages = vi.fn().mockResolvedValue({
      summary: '用户从工位起身走向门口',
      changes: ['人物站起拿起门禁卡'],
      confidence: 0.92,
    })
    const observeAndRoute = vi.fn().mockResolvedValue(undefined)
    const refreshVisualFocus = vi.fn().mockResolvedValue('近期活跃记忆实体（MemoProAgent）：门禁卡')
    const stateMap = new Map<string, unknown>()
    const state = {
      get: <V>(k: string) => stateMap.get(k) as V | undefined,
      set: <V>(k: string, v: V | undefined) => { if (v === undefined) stateMap.delete(k); else stateMap.set(k, v) },
      keys: (p: string) => [...stateMap.keys()].filter(k => k.startsWith(p)),
    }

    const observer = new AmbientObserver({
      bridge: { observeAndRoute, refreshVisualFocus } as unknown as ProactiveBridge,
      observations: new ObservationStore(state),
      perception: { describeImages },
      readHealth: async () => ({ connected: true, autonomous: true, foregroundBusy: false, deviceId: 'board-1' }),
      captureFrame: async () => frames[idx++]!,
      dataDir,
      intervalMs: 1_000,
      cooldownMs: 5_000,
      settleFrames: 1,
      now: () => fakeNow,
      signal: new AbortController().signal,
    })

    expect(await observer.tick()).toBe('skipped_blank')
    fakeNow += 1_000
    expect(await observer.tick()).toBe('skipped_static') // baseline recorded, 0 VLM
    fakeNow += 1_000
    expect(await observer.tick()).toBe('skipped_static') // unchanged, 0 VLM
    fakeNow += 1_000
    expect(await observer.tick()).toBe('tracking_motion') // change onset, waiting for settle
    fakeNow += 1_000
    expect(await observer.tick()).toBe('observed') // settled -> 1 describeImages call with 2 frames
    fakeNow += 1_000
    expect(await observer.tick()).toBe('skipped_cooldown') // 5s cooldown skips before calling captureFrame

    expect(idx).toBe(5)
    expect(describeImages).toHaveBeenCalledTimes(1)
    expect(describeImages.mock.calls[0]![0].frames).toHaveLength(2)
    expect(describeImages.mock.calls[0]![0].focusHint).toBe('近期活跃记忆实体（MemoProAgent）：门禁卡')
    expect(observeAndRoute).toHaveBeenCalledTimes(1)
    expect(observeAndRoute.mock.calls[0]![0].text).toContain('人物站起拿起门禁卡')
  })

  it('detects a colour change at equal luminance', () => {
    const jpeg = (r: number, g: number, b: number) => encodeJpeg({
      width: 320, height: 240, data: Buffer.alloc(320 * 240 * 4, Buffer.from([r, g, b, 255])),
    }, 85).data
    expect(frameDeltaScore(jpeg(74, 74, 74), jpeg(200, 20, 20))).toBeGreaterThan(0.04)
  })

  it('uses decoded colour grids for real JPEGs (ignoring sensor/compression noise) and prunes oldest observations', async () => {
    const makeJpeg = (base: number, boxVal = base, noise = 0) => {
      const w = 320
      const h = 240
      const data = Buffer.alloc(w * h * 4)
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const inBox = x >= 80 && x < 240 && y >= 60 && y < 180
          const v = Math.max(0, Math.min(255, (inBox ? boxVal : base) + ((x + y) % 2 === 0 ? noise : -noise)))
          const i = (y * w + x) * 4
          data[i] = v
          data[i + 1] = v
          data[i + 2] = v
          data[i + 3] = 255
        }
      }
      return encodeJpeg({ width: w, height: h, data }, 75).data
    }

    const staticA = makeJpeg(80, 80, 0)
    const staticNoisy = makeJpeg(80, 80, 3)
    const moved = makeJpeg(80, 210, 0)
    expect(frameDeltaScore(staticA, staticNoisy)).toBeLessThan(0.03)
    expect(frameDeltaScore(staticA, moved)).toBeGreaterThanOrEqual(0.05)

    const obsDir = await mkdtemp(join(tmpdir(), 'kairos-prune-obs-'))
    tempDirs.push(obsDir)
    for (let i = 0; i < 4; i++) {
      const name = i < 2 ? `ambient-${i}` : `sense-${i}`
      const dir = join(obsDir, name)
      await mkdir(dir, { recursive: true })
      const t = new Date(1_700_000_000_000 + i * 10_000)
      await utimes(dir, t, t)
    }
    await mkdir(join(obsDir, 'keep-other'), { recursive: true })
    await pruneObservationsDir(obsDir, 2)
    const remaining = await readdir(obsDir)
    expect(remaining.sort()).toEqual(['keep-other', 'sense-2', 'sense-3'])
  })

  it('injects live scene trajectory without attributing feedback to a queued Router request', async () => {
    const prompt = vi.fn().mockResolvedValue(undefined)
    const reactions: Array<{ traceId: string; body: Record<string, unknown> }> = []
    let fakeNow = 10_000
    let callNum = 0
    const stateMap = new Map<string, unknown>()
    const state = {
      get: <V>(k: string) => stateMap.get(k) as V | undefined,
      set: <V>(k: string, v: V | undefined) => { if (v === undefined) stateMap.delete(k); else stateMap.set(k, v) },
      keys: (p: string) => [...stateMap.keys()].filter(k => k.startsWith(p)),
    }
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/observe')) {
        callNum++
        return Response.json({
          traceId: `tr_${callNum}`,
          decision: 'CANDIDATE',
          memoryIndexVersion: 1,
          playbookVersion: 2,
          retrievedEvidence: [{ sourceId: `feishu:om_${callNum}`, text: '学习专注提醒' }],
          candidate: {
            intent: '学习提醒',
            summary: `建议#${callNum}`,
            urgency: 'medium',
            suggestedAction: 'notify',
            evidenceIds: [`feishu:om_${callNum}`],
            rationale: 'scene transition matched',
          },
        })
      }
      const match = url.match(/\/traces\/([^/]+)\/reaction$/)
      if (match) {
        reactions.push({ traceId: match[1]!, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
      }
      return Response.json({ ok: true })
    }) as typeof fetch

    const bridge = new ProactiveBridge({
      host: { masterId: 'master', sessions: { prompt } } as unknown as RuntimeLike,
      client: new MemoRsiClient('http://127.0.0.1:9999', fakeFetch),
      state,
      events: new EventStore(state),
      facts: new FactStore(state),
      coalesceWindowMs: 1_000,
      now: () => fakeNow,
      getDeviceContext: async () => ({ connected: true, autonomous: true, foregroundBusy: true }),
    })

    await bridge.observeAndRoute({
      observationId: 'v_1', modality: 'vision', occurredAt: '2026-12-10T10:00:00Z', text: '坐在书桌前低头看手机',
    })
    fakeNow += 15_000
    await bridge.observeAndRoute({
      observationId: 'v_2', modality: 'vision', occurredAt: '2026-12-10T10:00:15Z', text: '放下手机开始翻看教材',
    })

    expect(reactions).toEqual([])
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(prompt.mock.calls[1]![2]).toContain('ESP32 语音前台忙碌')
    expect(prompt.mock.calls[1]![2]).toContain('近期物理状态轨迹')
    expect(prompt.mock.calls[1]![2]).toContain('坐在书桌前低头看手机')
  })
})
