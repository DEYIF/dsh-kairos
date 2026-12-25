import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { decode as decodeJpeg } from 'jpeg-js'
import type { Esp32Health, Esp32MemoryFrame, Esp32Snapshot } from './esp32-kind.ts'
import type { ObservationFrame, ObservationStore } from './observations.ts'
import type { ImagePerception, PerceptionProvider } from './perception.ts'
import type { VisualBatch } from './observation-schedule.ts'
import type { ProactiveBridge } from './proactive-bridge.ts'
import { sourceTimestamp } from './source-time.ts'
import { VISUAL_DELIVERY_WINDOW_MS } from './workflow.ts'

const MIN_VALID_JPEG_BYTES = 1_800
const DEFAULT_COOLDOWN_MS = 5_000
const DEFAULT_SETTLE_FRAMES = 1
const DEFAULT_MAX_SETTLE_MS = 1_800
const DEFAULT_MAX_OBSERVATION_DIRS = 200
const CHANGE_THRESHOLD = 0.04
const MAX_SCENE_SPAN_MS = 5_000
const WATCH_WINDOW_MS = 6_000
const WATCH_REARM_MS = 20_000
const WATCH_INTERVAL_MS = 500
const MAX_MOTION_FRAMES = Math.ceil(MAX_SCENE_SPAN_MS / WATCH_INTERVAL_MS)
const WATCH_COOLDOWN_MS = 2_000
const GRID_W = 32
const GRID_H = 24
const GRID_CELLS = GRID_W * GRID_H
const CELL_DIFF_THRESHOLD = 22
const gridCache = new WeakMap<Buffer, Uint8Array>()

function decodeGrid(buf: Buffer): Uint8Array | undefined {
  const cached = gridCache.get(buf)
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
  const grid = new Uint8Array(GRID_CELLS * 3)
  for (let gy = 0; gy < GRID_H; gy++) {
    const y0 = Math.floor((gy * height) / GRID_H)
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / GRID_H))
    for (let gx = 0; gx < GRID_W; gx++) {
      const x0 = Math.floor((gx * width) / GRID_W)
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / GRID_W))
      let red = 0, green = 0, blue = 0
      let count = 0
      for (let y = y0; y < y1; y++) {
        const rowOffset = y * width * 4
        for (let x = x0; x < x1; x++) {
          const idx = rowOffset + x * 4
          red += data[idx]!
          green += data[idx + 1]!
          blue += data[idx + 2]!
          count++
        }
      }
      const index = (gy * GRID_W + gx) * 3
      grid[index] = Math.round(red / count)
      grid[index + 1] = Math.round(green / count)
      grid[index + 2] = Math.round(blue / count)
    }
  }
  gridCache.set(buf, grid)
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
  | 'queued'
  | 'overloaded'
  | 'no_vlm'

/**
 * L2 visual change detector: decodes JPEG frames to a cached 32x24 RGB grid and computes
 * normalized MAD + changed-cell ratio so static sensor/Huffman noise does not trigger VLM calls.
 * Falls back to raw byte sampling only for non-JPEG synthetic buffers.
 */
export function frameDeltaScore(prev: Buffer | undefined, next: Buffer): number {
  if (prev === undefined || prev.length === 0 || next.length === 0) return 1.0
  if (prev === next || prev.equals(next)) return 0
  const gridA = decodeGrid(prev)
  const gridB = decodeGrid(next)
  if (gridA !== undefined && gridB !== undefined) {
    let sum = 0
    let changedCells = 0
    for (let i = 0; i < gridA.length; i += 3) {
      const r = gridA[i]! - gridB[i]!
      const g = gridA[i + 1]! - gridB[i + 1]!
      const b = gridA[i + 2]! - gridB[i + 2]!
      // Similar luminance can hide a change in item colour. Compare chroma as well.
      const d = Math.max(Math.abs(0.299 * r + 0.587 * g + 0.114 * b), Math.abs(r - g) / 2, Math.abs(b - g) / 2)
      sum += d
      if (d >= CELL_DIFF_THRESHOLD) changedCells++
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
  private driftAnchor: Esp32MemoryFrame | undefined
  private motionBeforeFrame: Esp32MemoryFrame | undefined
  private motionFrames: Esp32MemoryFrame[] = []
  private motionStartedAtMs = 0
  private calmCount = 0
  private lastVlmAtMs: number | undefined
  private lastCheckedAtMs: number | undefined
  private lastEpoch?: string
  private lastDevice?: string
  private sceneGeneration = 0
  private watching = false
  private watchUntil = 0
  private nextWatchAt = 0
  private inflight = 0
  private committed = Promise.resolve()

  drain() { return this.committed }

  constructor(private readonly deps: AmbientObserverDeps) {}

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private recheckDue(now: number): boolean {
    const schedule = this.deps.bridge.observationSchedule
    if (schedule) return schedule.delay(now) === 0
    const interval = this.deps.bridge.observationIntervalMs?.()
    return interval !== undefined && Number.isFinite(interval) && interval > 0
      && (this.lastCheckedAtMs === undefined || now - this.lastCheckedAtMs >= interval)
  }

  private resetMotion(): void {
    this.motionBeforeFrame = undefined
    this.motionFrames = []
    this.motionStartedAtMs = 0
    this.calmCount = 0
  }

  private resetScene(): void {
    this.sceneGeneration++
    this.resetMotion()
    this.stableFrame = undefined
    this.driftAnchor = undefined
    this.lastFrameBytes = undefined
    // A temporary interruption invalidates evidence, but does not renew or
    // shorten the reserved burst. An idle camera cannot use the burst.
    this.watching = false
  }

  private startWatch(now: number): void {
    if (!this.watching || now < this.nextWatchAt) return
    this.watchUntil = now + WATCH_WINDOW_MS
    this.nextWatchAt = now + WATCH_REARM_MS
  }

  // At most three distinct views. A brief appearance can be absent from both endpoints.
  private selectFrames(after: Esp32MemoryFrame): Esp32MemoryFrame[] {
    const earliest = Date.parse(after.capturedAt) - MAX_SCENE_SPAN_MS
    const before = this.motionBeforeFrame
    if (!before || Date.parse(before.capturedAt) < earliest) {
      const fresh = this.motionFrames.find(f => Date.parse(f.capturedAt) >= earliest &&
        frameDeltaScore(f.bytes, after.bytes) >= CHANGE_THRESHOLD)
      return fresh ? [fresh, after] : [after]
    }
    let middle: Esp32MemoryFrame | undefined
    let best = CHANGE_THRESHOLD
    for (const candidate of this.motionFrames) {
      const score = Math.min(frameDeltaScore(before.bytes, candidate.bytes), frameDeltaScore(candidate.bytes, after.bytes))
      if (score >= best) {
        best = score
        middle = candidate
      }
    }
    return middle ? [before, middle, after] : [before, after]
  }

  private async persistFrames(selected: Esp32MemoryFrame[]): Promise<ObservationFrame[]> {
    const baseDir = this.deps.dataDir
      ? join(this.deps.dataDir, 'observations', `ambient-${randomUUID()}`)
      : join(tmpdir(), 'kairos-ambient', randomUUID())
    await mkdir(baseDir, { recursive: true })
    const frames = await Promise.all(selected.map(async (frame, i) => {
      const name = i === selected.length - 1 ? 'after.jpg' : i === 0 ? 'before.jpg' : 'motion.jpg'
      const path = join(baseDir, name)
      await writeFile(path, frame.bytes)
      return { path, contentType: frame.contentType, capturedAt: frame.capturedAt, bytes: frame.bytes.length }
    }))
    if (this.deps.dataDir) {
      void pruneObservationsDir(join(this.deps.dataDir, 'observations'))
    }
    return frames
  }

  private async tickInMemory(health: Esp32Health, background: boolean): Promise<AmbientTickOutcome> {
    const { signal } = this.deps
    const now = this.nowMs()
    const wasWatching = this.watching
    this.watching = this.deps.bridge.visualWatchActive?.() ?? false
    if (!this.watching) {
      if (wasWatching) this.resetScene()
      this.watchUntil = 0
    } else if (!wasWatching) this.startWatch(now)
    const cooldownMs = Math.min(this.deps.cooldownMs ?? DEFAULT_COOLDOWN_MS,
      now < this.watchUntil ? WATCH_COOLDOWN_MS : Infinity)
    const recheck = this.recheckDue(now)
    const cooling = !recheck && this.lastVlmAtMs !== undefined && now - this.lastVlmAtMs < cooldownMs
    // A scheduled watch needs local motion evidence even while inference is
    // throttled. Unscheduled ambient polling keeps its lower capture budget.
    if (cooling && !(this.watching && this.deps.bridge.observationSchedule?.delay(now) !== undefined)) {
      this.deps.onStatus?.({ active: true, detail: '视觉冷却保护中（避免重复调用 VLM）' })
      return 'skipped_cooldown'
    }

    let frame: Esp32MemoryFrame | 'busy' | 'gone'
    try {
      frame = await this.deps.captureFrame!(this.deps.deviceId ?? health.deviceId, signal)
    } catch {
      this.resetScene()
      this.deps.onStatus?.({ active: true, detail: '设备正忙，跳过本轮抓拍' })
      return 'skipped_offline'
    }
    if (frame === 'busy' || frame === 'gone' || signal.aborted) {
      this.failure = frame === 'busy' ? 'busy' : 'disconnected'
      this.resetScene()
      this.deps.onStatus?.({ active: true, detail: '语音或前台忙碌，让路跳过抓拍' })
      return 'skipped_offline'
    }
    if (frame.bytes.length < MIN_VALID_JPEG_BYTES) {
      this.resetScene()
      this.deps.onStatus?.({ active: true, detail: '跳过空白帧' })
      return 'skipped_blank'
    }

    const at = Date.parse(sourceTimestamp(frame.capturedAt) ?? '')
    const previous = this.motionFrames.at(-1) ?? this.stableFrame
    const age = this.nowMs() - at
    if (!Number.isFinite(at) || age > MAX_SCENE_SPAN_MS || age < -1_000 ||
        (previous && at <= Date.parse(previous.capturedAt)) ||
        (frame.deviceId && health.deviceId && frame.deviceId !== health.deviceId)) {
      this.deps.onStatus?.({ active: true, detail: '跳过过期、重复或来源不符的画面' })
      return 'skipped_blank'
    }

    // A resumed clock needs fresh evidence even when motion detection has no baseline.
    if (!recheck && this.stableFrame === undefined) {
      this.stableFrame = this.driftAnchor = frame
      this.deps.onStatus?.({ active: true, detail: '已建立视觉基线帧' })
      return 'skipped_static'
    }

    if (!recheck && this.motionBeforeFrame === undefined && this.stableFrame !== undefined) {
      // Compare both adjacent images and a short-lived anchor to catch slow changes.
      const anchor = this.driftAnchor ?? this.stableFrame
      const sudden = frameDeltaScore(this.stableFrame.bytes, frame.bytes) >= CHANGE_THRESHOLD
      if (!sudden && frameDeltaScore(anchor.bytes, frame.bytes) < CHANGE_THRESHOLD) {
        if (at - Date.parse(anchor.capturedAt) >= MAX_SCENE_SPAN_MS) this.driftAnchor = frame
        this.stableFrame = frame
        this.deps.onStatus?.({ active: true, detail: '画面无显著变化，已跳过 VLM' })
        return 'skipped_static'
      }
      this.motionBeforeFrame = sudden ? this.stableFrame : anchor
      this.motionFrames = [frame]
      this.motionStartedAtMs = now
      this.calmCount = 0
      this.startWatch(now)
      this.deps.onStatus?.({ active: true, detail: '检测到画面变化，等待动作稳定…' })
      return 'tracking_motion'
    }

    const settleDelta = frameDeltaScore(this.motionFrames.at(-1)?.bytes, frame.bytes)
    this.calmCount = settleDelta < CHANGE_THRESHOLD ? this.calmCount + 1 : 0

    const settleFrames = this.deps.settleFrames ?? DEFAULT_SETTLE_FRAMES
    const maxSettleMs = this.deps.maxSettleMs ?? DEFAULT_MAX_SETTLE_MS
    if (cooling || (!recheck && this.calmCount < settleFrames && (now - this.motionStartedAtMs) < maxSettleMs)) {
      this.motionFrames = [...this.motionFrames, frame].slice(-MAX_MOTION_FRAMES)
      if (cooling) return 'skipped_cooldown'
      this.deps.onStatus?.({ active: true, detail: '动作尚未稳定，继续跟踪…' })
      return 'tracking_motion'
    }

    const afterFrame = frame
    const changed = !!this.motionBeforeFrame || (!!this.stableFrame &&
      frameDeltaScore(this.stableFrame.bytes, frame.bytes) >= CHANGE_THRESHOLD)
    const selected = this.selectFrames(afterFrame)
    this.resetMotion()
    this.stableFrame = this.driftAnchor = afterFrame

    const describeImages = this.deps.perception?.describeImages
    const describeImage = this.deps.perception?.describeImage
    if (describeImages === undefined && describeImage === undefined) {
      this.deps.onStatus?.({ active: false, detail: '未配置 VLM，跳过视觉理解' })
      return 'no_vlm'
    }

    const schedule = this.deps.bridge.observationSchedule
    const batch = schedule?.reserve(now, changed)
    if (this.inflight >= 2) {
      schedule?.finish(batch, 'backlog')
      return 'overloaded'
    }
    // Start inference without blocking the capture loop. Only the final write
    // and service evaluation wait for earlier captures from this observer.
    const earlier = this.committed
    this.inflight++
    this.lastVlmAtMs = now
    const job = this.analyze(health, selected, afterFrame, earlier, this.sceneGeneration, batch).catch(() => {
      schedule?.finish(batch, 'perception_failed')
      return 'no_vlm' as const
    }).finally(() => {
      schedule?.finish(batch, 'permission_changed')
      this.inflight--
    })
    this.committed = Promise.all([earlier, job]).then(() => undefined)
    return background ? 'queued' : job
  }

  private async visualContext(batch?: VisualBatch) {
    const { bridge, signal } = this.deps
    const visualChecks = bridge.visualChecks?.(batch)
    if (visualChecks?.length) return { visualChecks }
    const focusHint = await bridge.refreshVisualFocus?.(signal, batch).catch(() => bridge.visualFocusHint?.(batch))
    return focusHint ? { focusHint } : {}
  }

  // Bound both inference and the wait for earlier frames. Late completions cannot commit.
  private async readScene(start: () => Promise<ImagePerception>, oldest?: string, previous?: Promise<void>) {
    const deadline = oldest === undefined ? Infinity : Date.parse(oldest) + VISUAL_DELIVERY_WINDOW_MS
    const remaining = deadline - this.nowMs()
    if (!(remaining > 0)) return
    const result = Promise.all([start(), previous]).then(([scene]) => scene)
    if (oldest === undefined) return result
    let timer: NodeJS.Timeout | undefined
    const expired = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), remaining) })
    try {
      const scene = await Promise.race([result, expired])
      if (this.nowMs() < deadline) return scene
    } finally {
      clearTimeout(timer)
    }
  }

  private async analyze(health: Esp32Health, selected: Esp32MemoryFrame[], afterFrame: Esp32MemoryFrame,
    previous: Promise<void>, generation: number, batch?: VisualBatch): Promise<AmbientTickOutcome> {
    const { signal, bridge } = this.deps
    const { describeImage, describeImages } = this.deps.perception!
    const at = Date.parse(afterFrame.capturedAt)
    const context = await this.visualContext(batch)
    if (!await this.stillAllowed(health, generation)) return 'skipped_offline'
    if (this.nowMs() - at > MAX_SCENE_SPAN_MS) {
      bridge.observationSchedule?.finish(batch, 'expired')
      return 'skipped_blank'
    }
    // Instant conditions depend only on the current scene. Preserve ordered evidence for clocks.
    const currentOnly = context.visualChecks?.length && context.visualChecks.every(check => check.mode === 'once')
    const frames = await this.persistFrames(describeImages && !currentOnly ? selected : [afterFrame])
    const afterPath = frames.at(-1)!.path
    this.lastVlmAtMs = this.nowMs()
    const read = () => describeImages !== undefined
      ? describeImages({ frames, ...context })
      : describeImage!({ path: afterPath, contentType: afterFrame.contentType, ...context })
    const analysis = await this.readScene(read, context.visualChecks ? frames[0]!.capturedAt : undefined, previous)
    if (!analysis) {
      bridge.observationSchedule?.finish(batch, 'expired')
      return 'skipped_blank'
    }
    if (!await this.stillAllowed(health, generation)) return 'skipped_offline'
    this.lastCheckedAtMs = at
    const summaryText = [
      frames.length > 1 ? `末帧：${analysis.summary}` : analysis.summary,
      ...(analysis.uncertain?.length ? [`不确定：${analysis.uncertain.join('；')}`] : []),
      ...(analysis.changes?.length ? [`过程（不等同于末帧状态）：${analysis.changes.join('；')}`] : []),
    ].join('。')
    const obs = this.deps.observations.record({
      modality: 'image',
      device: this.deps.deviceId ?? health.deviceId ?? 'esp32',
      trigger: 'ambient',
      capturedAt: afterFrame.capturedAt,
      summary: summaryText,
      frames,
      changes: analysis.changes,
      entities: analysis.entities,
      uncertain: analysis.uncertain,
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
      frameTimes: frames.map(f => f.capturedAt!),
      frameSummaries: analysis.frameSummaries,
      ...(context.visualChecks ? { visualSamples: analysis.visualSamples ?? [] } : {}),
      sceneChanged: batch?.changed,
      deviceId: obs.device,
      actor: obs.device,
      text: obs.summary,
      visualSummary: analysis.summary,
    }, signal, batch)

    this.deps.onStatus?.({ active: true, detail: `最近常驻感知：${obs.summary.slice(0, 40)}` })
    return 'observed'
  }

  private async stillAllowed(start: Esp32Health, generation: number): Promise<boolean> {
    const current = await this.deps.readHealth(this.deps.signal).catch(() => undefined)
    if (generation !== this.sceneGeneration) return false
    if (!this.deps.signal.aborted && current?.connected && current.autonomous && !current.foregroundBusy && !current.observationIsolated &&
        current.observationEpoch === start.observationEpoch && current.deviceId === start.deviceId) return true
    this.resetScene()
    return false
  }

  async tick(background = false): Promise<AmbientTickOutcome> {
    const result = await this.capture(background)
    if (result === 'skipped_offline' || result === 'skipped_blank' || result === 'no_vlm') {
      const schedule = this.deps.bridge.observationSchedule
      const now = this.nowMs()
      if (schedule?.delay(now) === 0) schedule.finish(schedule.reserve(now, false), this.failure ?? result)
    }
    return result
  }

  private failure?: string
  private async capture(background: boolean): Promise<AmbientTickOutcome> {
    this.failure = undefined
    const { signal } = this.deps
    let health: Esp32Health
    try {
      health = await this.deps.readHealth(signal)
    } catch {
      this.resetScene()
      this.deps.onStatus?.({ active: false, detail: '设备网关不可达' })
      return 'skipped_offline'
    }
    if (!health.connected || !health.autonomous || health.observationIsolated || health.foregroundBusy || signal.aborted) {
      this.failure = health.foregroundBusy ? 'busy' : !health.connected ? 'disconnected' : 'unauthorized'
      this.resetScene()
      this.deps.onStatus?.({ active: false, detail: health.connected ? '设备待机中' : '设备未连接' })
      return 'skipped_offline'
    }
    if (health.observationEpoch !== this.lastEpoch || health.deviceId !== this.lastDevice) this.resetScene()
    this.lastEpoch = health.observationEpoch
    this.lastDevice = health.deviceId

    if (this.deps.captureFrame !== undefined) {
      return this.tickInMemory(health, background)
    }

    if (this.deps.captureSnapshot === undefined) {
      return 'skipped_offline'
    }
    const now = this.nowMs()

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
    if (delta < 0.04 && !this.recheckDue(now)) {
      this.deps.onStatus?.({ active: true, detail: '画面无显著变化，已跳过 VLM' })
      return 'skipped_static'
    }
    this.lastFrameBytes = bytes

    const describe = this.deps.perception?.describeImage
    if (describe === undefined) {
      this.deps.onStatus?.({ active: false, detail: '未配置 VLM，跳过视觉理解' })
      return 'no_vlm'
    }

    const context = await this.visualContext()
    const capturedAt = context.visualChecks ? sourceTimestamp(snap.capturedAt) : snap.capturedAt
    if (context.visualChecks && !capturedAt) return 'skipped_blank'
    const analysis = await this.readScene(() => describe({ path: snap.path, contentType: snap.contentType, ...context }),
      context.visualChecks ? capturedAt : undefined)
    if (!analysis) return 'skipped_blank'
    this.lastCheckedAtMs = now
    const obs = this.deps.observations.record({
      modality: 'image',
      device: this.deps.deviceId ?? health.deviceId ?? 'esp32',
      trigger: 'ambient',
      ...(capturedAt === undefined ? {} : { capturedAt }),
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
      ...(context.visualChecks ? { visualSamples: analysis.visualSamples ?? [], frameTimes: [capturedAt!] } : {}),
    }, signal)

    this.deps.onStatus?.({ active: true, detail: `最近常驻感知：${obs.summary.slice(0, 40)}` })
    return 'observed'
  }

  async run(): Promise<void> {
    while (!this.deps.signal.aborted) {
      try {
        await this.tick(true)
      } catch {
        // Keep ambient loop alive across transient errors
      }
      const interval = this.deps.bridge.observationIntervalMs?.()
      const nextCheck = this.deps.bridge.observationSchedule?.delay(this.nowMs()) ??
        (interval && this.lastCheckedAtMs !== undefined
          ? this.lastCheckedAtMs + interval - this.nowMs() : this.deps.intervalMs)
      const pollMs = this.watching && this.nowMs() < this.watchUntil ? WATCH_INTERVAL_MS : this.deps.intervalMs
      await delay(Math.max(WATCH_INTERVAL_MS, Math.min(pollMs, nextCheck)), undefined, { signal: this.deps.signal }).catch(() => undefined)
    }
  }
}
