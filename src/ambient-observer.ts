import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Esp32Health, Esp32MemoryFrame, Esp32Snapshot } from './esp32-kind.ts'
import type { ObservationStore } from './observations.ts'
import type { PerceptionProvider } from './perception.ts'
import type { ProactiveBridge } from './proactive-bridge.ts'

const MIN_VALID_JPEG_BYTES = 1_800
const DEFAULT_COOLDOWN_MS = 5_000
const DEFAULT_SETTLE_FRAMES = 1
const DEFAULT_MAX_SETTLE_MS = 1_800

export interface AmbientObserverDeps {
  bridge: ProactiveBridge
  observations: ObservationStore
  perception?: PerceptionProvider
  readHealth: (signal: AbortSignal) => Promise<Esp32Health>
  captureSnapshot?: (device: string | undefined, signal: AbortSignal) => Promise<Esp32Snapshot | 'gone'>
  captureFrame?: (device: string | undefined, signal: AbortSignal) => Promise<Esp32MemoryFrame | 'busy' | 'gone'>
  readBytes?: (path: string, signal: AbortSignal) => Promise<Buffer>
  dataDir?: string
  intervalMs: number
  cooldownMs?: number
  settleFrames?: number
  maxSettleMs?: number
  now?: () => number
  signal: AbortSignal
  deviceId?: string
  onStatus?: (status: { active: boolean; detail: string }) => void
}

export type AmbientTickOutcome =
  | 'skipped_offline'
  | 'skipped_cooldown'
  | 'skipped_blank'
  | 'skipped_static'
  | 'tracking_motion'
  | 'observed'
  | 'no_vlm'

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
  private stableFrame: Esp32MemoryFrame | undefined
  private motionBeforeFrame: Esp32MemoryFrame | undefined
  private motionLastFrame: Esp32MemoryFrame | undefined
  private motionStartedAtMs = 0
  private calmCount = 0
  private lastVlmAtMs = 0

  constructor(private readonly deps: AmbientObserverDeps) {}

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private resetMotion(): void {
    this.motionBeforeFrame = undefined
    this.motionLastFrame = undefined
    this.motionStartedAtMs = 0
    this.calmCount = 0
  }

  private async persistPair(before: Esp32MemoryFrame, after: Esp32MemoryFrame): Promise<{ beforePath: string; afterPath: string }> {
    const baseDir = this.deps.dataDir
      ? join(this.deps.dataDir, 'observations', `ambient-${randomUUID()}`)
      : join(tmpdir(), 'kairos-ambient', randomUUID())
    await mkdir(baseDir, { recursive: true })
    const beforePath = join(baseDir, 'before.jpg')
    const afterPath = join(baseDir, 'after.jpg')
    await Promise.all([
      writeFile(beforePath, before.bytes),
      writeFile(afterPath, after.bytes),
    ])
    return { beforePath, afterPath }
  }

  private async tickInMemory(health: Esp32Health): Promise<AmbientTickOutcome> {
    const { signal } = this.deps
    const now = this.nowMs()
    const cooldownMs = this.deps.cooldownMs ?? DEFAULT_COOLDOWN_MS
    if (this.lastVlmAtMs > 0 && now - this.lastVlmAtMs < cooldownMs) {
      this.deps.onStatus?.({ active: true, detail: '视觉冷却保护中（避免重复调用 VLM）' })
      return 'skipped_cooldown'
    }
    if (health.foregroundBusy) {
      this.resetMotion()
      this.deps.onStatus?.({ active: true, detail: '语音交互中，暂停视觉采样' })
      return 'skipped_offline'
    }

    let frame: Esp32MemoryFrame | 'busy' | 'gone'
    try {
      frame = await this.deps.captureFrame!(this.deps.deviceId ?? health.deviceId, signal)
    } catch {
      this.deps.onStatus?.({ active: true, detail: '设备正忙，跳过本轮抓拍' })
      return 'skipped_offline'
    }
    if (frame === 'busy' || frame === 'gone') {
      this.resetMotion()
      this.deps.onStatus?.({ active: true, detail: '语音或前台忙碌，让路跳过抓拍' })
      return 'skipped_offline'
    }
    if (frame.bytes.length < MIN_VALID_JPEG_BYTES) {
      this.deps.onStatus?.({ active: true, detail: '跳过空白帧' })
      return 'skipped_blank'
    }

    // Initialize baseline without invoking VLM on boot frame.
    if (this.stableFrame === undefined) {
      this.stableFrame = frame
      this.deps.onStatus?.({ active: true, detail: '已建立视觉基线帧' })
      return 'skipped_static'
    }

    if (this.motionBeforeFrame === undefined) {
      const delta = frameDeltaScore(this.stableFrame.bytes, frame.bytes)
      if (delta < 0.04) {
        this.stableFrame = frame
        this.deps.onStatus?.({ active: true, detail: '画面无显著变化，已跳过 VLM' })
        return 'skipped_static'
      }
      this.motionBeforeFrame = this.stableFrame
      this.motionLastFrame = frame
      this.motionStartedAtMs = now
      this.calmCount = 0
      this.deps.onStatus?.({ active: true, detail: '检测到画面变化，等待动作稳定…' })
      return 'tracking_motion'
    }

    const settleDelta = frameDeltaScore(this.motionLastFrame?.bytes, frame.bytes)
    this.calmCount = settleDelta < 0.04 ? this.calmCount + 1 : 0
    this.motionLastFrame = frame

    const settleFrames = this.deps.settleFrames ?? DEFAULT_SETTLE_FRAMES
    const maxSettleMs = this.deps.maxSettleMs ?? DEFAULT_MAX_SETTLE_MS
    if (this.calmCount < settleFrames && (now - this.motionStartedAtMs) < maxSettleMs) {
      this.deps.onStatus?.({ active: true, detail: '动作尚未稳定，继续跟踪…' })
      return 'tracking_motion'
    }

    const beforeFrame = this.motionBeforeFrame
    const afterFrame = frame
    this.resetMotion()
    this.stableFrame = afterFrame

    const describeImages = this.deps.perception?.describeImages
    const describeImage = this.deps.perception?.describeImage
    if (describeImages === undefined && describeImage === undefined) {
      this.deps.onStatus?.({ active: false, detail: '未配置 VLM，跳过视觉理解' })
      return 'no_vlm'
    }

    const { beforePath, afterPath } = await this.persistPair(beforeFrame, afterFrame)
    const focusHint = (await this.deps.bridge.refreshVisualFocus?.(signal).catch(() => this.deps.bridge.visualFocusHint?.())) ?? ''
    const analysis = describeImages !== undefined
      ? await describeImages({
        frames: [
          { path: beforePath, contentType: beforeFrame.contentType, capturedAt: beforeFrame.capturedAt },
          { path: afterPath, contentType: afterFrame.contentType, capturedAt: afterFrame.capturedAt },
        ],
        ...(focusHint ? { focusHint } : {}),
      })
      : await describeImage!({
        path: afterPath,
        contentType: afterFrame.contentType,
        ...(focusHint ? { focusHint } : {}),
      })

    this.lastVlmAtMs = this.nowMs()
    const changesSuffix = analysis.changes?.length ? `（变化：${analysis.changes.join('；')}）` : ''
    const summaryText = `${analysis.summary}${changesSuffix}`
    const obs = this.deps.observations.record({
      modality: 'image',
      device: this.deps.deviceId ?? health.deviceId ?? 'esp32',
      trigger: 'ambient',
      capturedAt: afterFrame.capturedAt,
      summary: summaryText,
      ...(analysis.tags === undefined ? {} : { tags: analysis.tags }),
      ...(analysis.confidence === undefined ? {} : { confidence: analysis.confidence }),
      ...(analysis.model === undefined ? {} : { model: analysis.model }),
      artifactPath: afterPath,
      artifactBytes: afterFrame.bytes.length,
      contentType: afterFrame.contentType,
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

  async tick(): Promise<AmbientTickOutcome> {
    const { signal } = this.deps
    let health: Esp32Health
    try {
      health = await this.deps.readHealth(signal)
    } catch {
      this.resetMotion()
      this.deps.onStatus?.({ active: false, detail: '设备网关不可达' })
      return 'skipped_offline'
    }
    if (!health.connected || !health.autonomous) {
      this.resetMotion()
      this.deps.onStatus?.({ active: false, detail: health.connected ? '设备待机中' : '设备未连接' })
      return 'skipped_offline'
    }

    if (this.deps.captureFrame !== undefined) {
      return this.tickInMemory(health)
    }

    if (this.deps.captureSnapshot === undefined) {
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
      await delay(Math.max(500, this.deps.intervalMs), undefined, { signal: this.deps.signal }).catch(() => undefined)
    }
  }
}
