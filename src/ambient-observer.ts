import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { decode as decodeJpeg } from 'jpeg-js'
import type { Esp32Health, Esp32MemoryFrame, Esp32Snapshot } from './esp32-kind.ts'
import type { ObservationStore } from './observations.ts'
import type { PerceptionProvider } from './perception.ts'
import type { ProactiveBridge } from './proactive-bridge.ts'

const MIN_VALID_JPEG_BYTES = 1_800
const DEFAULT_COOLDOWN_MS = 5_000
const DEFAULT_SETTLE_FRAMES = 1
const DEFAULT_MAX_SETTLE_MS = 1_800
const DEFAULT_MAX_OBSERVATION_DIRS = 200
const GRID_W = 32
const GRID_H = 24
const GRID_CELLS = GRID_W * GRID_H
const LUMA_CELL_DIFF_THRESHOLD = 22
const lumaGridCache = new WeakMap<Buffer, Uint8Array>()

function decodeLumaGrid(buf: Buffer): Uint8Array | undefined {
  const cached = lumaGridCache.get(buf)
  if (cached !== undefined) return cached
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined
  let decoded: { width: number; height: number; data: Uint8Array }
  try {
    decoded = decodeJpeg(buf, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true })
  } catch {
    return undefined
  }
  const { width, height, data } = decoded
  if (width <= 0 || height <= 0 || data.length < width * height * 4) return undefined
  const grid = new Uint8Array(GRID_CELLS)
  for (let gy = 0; gy < GRID_H; gy++) {
    const y0 = Math.floor((gy * height) / GRID_H)
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / GRID_H))
    for (let gx = 0; gx < GRID_W; gx++) {
      const x0 = Math.floor((gx * width) / GRID_W)
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / GRID_W))
      let sum = 0
      let count = 0
      for (let y = y0; y < y1; y++) {
        const rowOffset = y * width * 4
        for (let x = x0; x < x1; x++) {
          const idx = rowOffset + x * 4
          sum += 0.299 * data[idx]! + 0.587 * data[idx + 1]! + 0.114 * data[idx + 2]!
          count++
        }
      }
      grid[gy * GRID_W + gx] = count > 0 ? Math.round(sum / count) : 0
    }
  }
  lumaGridCache.set(buf, grid)
  return grid
}

export async function pruneObservationsDir(
  observationsDir: string,
  maxEntries = DEFAULT_MAX_OBSERVATION_DIRS,
): Promise<void> {
  if (maxEntries <= 0) return
  try {
    const entries = await readdir(observationsDir, { withFileTypes: true })
    const targets = entries.filter(
      entry => entry.isDirectory() && (entry.name.startsWith('ambient-') || entry.name.startsWith('sense-')),
    )
    if (targets.length <= maxEntries) return
    const withMtime = await Promise.all(
      targets.map(async entry => {
        const fullPath = join(observationsDir, entry.name)
        const info = await stat(fullPath).catch(() => undefined)
        return { fullPath, mtimeMs: info?.mtimeMs ?? 0 }
      }),
    )
    withMtime.sort((a, b) => a.mtimeMs - b.mtimeMs)
    const removeCount = withMtime.length - maxEntries
    await Promise.all(
      withMtime.slice(0, removeCount).map(item => rm(item.fullPath, { recursive: true, force: true }).catch(() => undefined)),
    )
  } catch {
    // Non-critical retention pruning
  }
}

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
 * L2 visual change detector: decodes JPEG frames to a cached 32x24 luminance grid and computes
 * normalized MAD + changed-cell ratio so static sensor/Huffman noise does not trigger VLM calls.
 * Falls back to raw byte sampling only for non-JPEG synthetic buffers.
 */
export function frameDeltaScore(prev: Buffer | undefined, next: Buffer): number {
  if (prev === undefined || prev.length === 0 || next.length === 0) return 1.0
  if (prev === next || prev.equals(next)) return 0
  const gridA = decodeLumaGrid(prev)
  const gridB = decodeLumaGrid(next)
  if (gridA !== undefined && gridB !== undefined) {
    let sum = 0
    let changedCells = 0
    for (let i = 0; i < GRID_CELLS; i++) {
      const d = Math.abs(gridA[i]! - gridB[i]!)
      sum += d
      if (d >= LUMA_CELL_DIFF_THRESHOLD) changedCells++
    }
    const mad = sum / (GRID_CELLS * 255)
    const changedRatio = changedCells / GRID_CELLS
    return Math.min(1.0, Math.max(mad, changedRatio * 0.5))
  }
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
    if (this.deps.dataDir) {
      void pruneObservationsDir(join(this.deps.dataDir, 'observations'))
    }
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
