import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { Esp32Health, Esp32Snapshot } from './esp32-kind.ts'
import type { ObservationStore } from './observations.ts'
import type { PerceptionProvider } from './perception.ts'
import type { ProactiveBridge } from './proactive-bridge.ts'

export interface AmbientObserverDeps {
  bridge: ProactiveBridge
  observations: ObservationStore
  perception?: PerceptionProvider
  readHealth: (signal: AbortSignal) => Promise<Esp32Health>
  captureSnapshot: (device: string | undefined, signal: AbortSignal) => Promise<Esp32Snapshot | 'gone'>
  readBytes?: (path: string, signal: AbortSignal) => Promise<Buffer>
  intervalMs: number
  signal: AbortSignal
  deviceId?: string
  onStatus?: (status: { active: boolean; detail: string }) => void
}

/**
 * Cheap byte-level delta heuristic (samples 64 evenly-spaced bytes across the JPEG payload + byte length ratio).
 * Avoids decoding/calling VLM on static scenes while catching meaningful visual changes.
 */
export function frameDeltaScore(prev: Buffer | undefined, next: Buffer): number {
  if (prev === undefined || prev.length === 0 || next.length === 0) return 1.0
  const lenRatio = Math.abs(prev.length - next.length) / Math.max(prev.length, next.length)
  if (lenRatio >= 0.08) return Math.min(1.0, lenRatio * 2.5)
  const samples = 64
  const prevStep = Math.max(1, Math.floor(prev.length / samples))
  const nextStep = Math.max(1, Math.floor(next.length / samples))
  let diff = 0
  for (let i = 0; i < samples; i++) {
    const a = prev[Math.min(prev.length - 1, i * prevStep)]!
    const b = next[Math.min(next.length - 1, i * nextStep)]!
    diff += Math.abs(a - b) / 255
  }
  return Math.min(1.0, (diff / samples) + lenRatio)
}

export class AmbientObserver {
  private lastFrameBytes: Buffer | undefined

  constructor(private readonly deps: AmbientObserverDeps) {}

  async tick(): Promise<'skipped_offline' | 'skipped_blank' | 'skipped_static' | 'observed' | 'no_vlm'> {
    const { signal } = this.deps
    let health: Esp32Health
    try {
      health = await this.deps.readHealth(signal)
    } catch {
      this.deps.onStatus?.({ active: false, detail: '设备网关不可达' })
      return 'skipped_offline'
    }
    if (!health.connected || !health.autonomous) {
      this.deps.onStatus?.({ active: false, detail: health.connected ? '设备待机中' : '设备未连接' })
      return 'skipped_offline'
    }

    let snap: Esp32Snapshot | 'gone'
    try {
      snap = await this.deps.captureSnapshot(this.deps.deviceId ?? health.deviceId, signal)
    } catch {
      this.deps.onStatus?.({ active: true, detail: '设备正忙，跳过本轮抓拍' })
      return 'skipped_offline'
    }
    if (snap === 'gone' || snap.likelyBlank) {
      this.deps.onStatus?.({ active: true, detail: '跳过空白帧' })
      return 'skipped_blank'
    }

    const readBytes = this.deps.readBytes ?? ((path, sig) => readFile(path, { signal: sig }))
    const bytes = await readBytes(snap.path, signal)
    const delta = frameDeltaScore(this.lastFrameBytes, bytes)
    if (delta < 0.04) {
      this.deps.onStatus?.({ active: true, detail: '画面无显著变化，已跳过 VLM' })
      return 'skipped_static'
    }
    this.lastFrameBytes = bytes

    const describe = this.deps.perception?.describeImage
    if (describe === undefined) {
      this.deps.onStatus?.({ active: false, detail: '未配置 VLM，跳过视觉理解' })
      return 'no_vlm'
    }

    const focusHint = (await this.deps.bridge.refreshVisualFocus?.(signal).catch(() => this.deps.bridge.visualFocusHint?.())) ?? ''
    const analysis = await describe({
      path: snap.path,
      contentType: snap.contentType,
      ...(focusHint ? { focusHint } : {}),
    })
    const obs = this.deps.observations.record({
      modality: 'image',
      device: this.deps.deviceId ?? health.deviceId ?? 'esp32',
      trigger: 'ambient',
      ...(snap.capturedAt === undefined ? {} : { capturedAt: snap.capturedAt }),
      ...(snap.sessionId === undefined ? {} : { sessionId: snap.sessionId }),
      summary: analysis.summary,
      ...(analysis.tags === undefined ? {} : { tags: analysis.tags }),
      ...(analysis.confidence === undefined ? {} : { confidence: analysis.confidence }),
      ...(analysis.model === undefined ? {} : { model: analysis.model }),
      artifactPath: snap.path,
      artifactBytes: snap.bytes,
      contentType: snap.contentType,
    })

    await this.deps.bridge.observeAndRoute({
      observationId: obs.id,
      modality: 'vision',
      occurredAt: obs.capturedAt ?? obs.createdAt,
      actor: obs.device,
      text: obs.summary,
      visualSummary: obs.summary,
    }, signal)

    this.deps.onStatus?.({ active: true, detail: `最近常驻感知：${obs.summary.slice(0, 40)}` })
    return 'observed'
  }

  async run(): Promise<void> {
    while (!this.deps.signal.aborted) {
      try {
        await this.tick()
      } catch {
        // Keep ambient loop alive across transient errors
      }
      await delay(Math.max(5_000, this.deps.intervalMs), undefined, { signal: this.deps.signal }).catch(() => undefined)
    }
  }
}
