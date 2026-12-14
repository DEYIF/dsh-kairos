import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encode as encodeJpeg } from 'jpeg-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AmbientObserver, frameDeltaScore, pruneObservationsDir } from '../src/ambient-observer.ts'
import type { RuntimeLike } from '../src/contracts.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { ObservationStore } from '../src/observations.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'
import { resolveTime } from '../src/time.ts'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true })
})

describe('AmbientObserver & cross-modal coalescing', () => {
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
    let fakeNow = 100_000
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

  it('uses decoded luminance grid for real JPEGs (ignoring minor sensor/compression noise) and prunes oldest observations', async () => {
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

  it('records implicit post-intervention observation and injects live interruptibility + scene trajectory', async () => {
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

    expect(reactions).toHaveLength(1)
    expect(reactions[0]).toMatchObject({
      traceId: 'tr_1',
      body: { kind: 'post_intervention_observation', polarity: 'neutral' },
    })
    expect(String(reactions[0]!.body.text)).toContain('放下手机开始翻看教材')
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(prompt.mock.calls[1]![2]).toContain('ESP32 语音前台忙碌')
    expect(prompt.mock.calls[1]![2]).toContain('近期物理状态轨迹')
    expect(prompt.mock.calls[1]![2]).toContain('坐在书桌前低头看手机')
  })
})
