import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AmbientObserver, frameDeltaScore } from '../src/ambient-observer.ts'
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
})
