import { captureFrameOnEsp32, type Esp32Health, type Esp32MemoryFrame } from './esp32-kind.ts'
import type { Reading, RunControl } from './run-control.ts'
import { VISION_UNAVAILABLE, type HarnessVision } from './harness-vision.ts'
import { tickAt } from './episodes.ts'

type Health = Esp32Health & { standalone?: boolean }
export interface VisionEpisode {
  runId: string
  trackId: string
  label: string
  reason: string
  start: number
  confirmedAt: number
  /** Request-local evidence for optional verification. Never serialize it into the event prompt. */
  frames: readonly Esp32MemoryFrame[]
}

export interface VisionWatch {
  id: string
  key: string
  from: number
  intervalMs?: number
  maxAgeMs?: number
  needsPair?: boolean
  checks: { id: string; condition: string }[]
}

export interface VisionSubscriber {
  watch(at: number): VisionWatch | undefined
  onReadings(key: string, at: number, rows: Reading[], frame: Esp32MemoryFrame, paired: boolean, foregroundBusy: boolean): void
}

interface FrameBatch {
  at: number
  epoch: string
  commit: () => void
}

// Some image adapters finish decoding even after cancellation. Let newer
// samples advance as soon as this frame is too old to contribute evidence.
function untilAbort<T>(request: Promise<T>, signal: AbortSignal) {
  const expiry = Promise.withResolvers<T>()
  const abort = () => expiry.reject(signal.reason)
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  return Promise.race([request, expiry.promise]).finally(() => signal.removeEventListener('abort', abort))
}

// Bound parallel calls and commit results strictly in acquisition order.
// The optional home archive sees only frames actually sent for judgment.
export class RunVision {
  readonly stats: { lastFrame?: number; lastResult?: number; error?: string; latencyMs?: number; archiveError?: string } = {}
  private lastFrame?: Esp32MemoryFrame
  private reading = false
  private trackingSince = new Map<string, number>()
  private lastSubmitted = new Map<string, number>()
  private lastGapSpokenAt = new Map<string, number>()
  private subscriberSample = new Map<string, { key: string; tick: number }>()
  private subscriberQueue = new Map<string, Promise<void>>()
  private inflight = 0
  private queue: Promise<void> = Promise.resolve()
  private controller = new AbortController()
  private epoch = ''
  private readonly subscribers: readonly VisionSubscriber[]

  constructor(private readonly c: RunControl, private readonly agent: Pick<HarnessVision, 'judge'>,
    private readonly token: string, private readonly capture = captureFrameOnEsp32,
    private readonly archive?: (device: string, frames: Esp32MemoryFrame[], runs: string[]) => void,
    private readonly onEpisode?: (event: VisionEpisode, signal: AbortSignal) => void,
    subscribers?: VisionSubscriber | readonly VisionSubscriber[]) {
    this.subscribers = !subscribers ? [] : Array.isArray(subscribers) ? subscribers : [subscribers]
  }

  reset() {
    this.controller.abort()
    this.controller = new AbortController()
    this.trackingSince.clear()
    this.lastSubmitted.clear()
    this.lastGapSpokenAt.clear()
    this.subscriberSample.clear()
    this.subscriberQueue.clear()
    this.epoch = ''
    this.lastFrame = undefined
    this.queue = Promise.resolve()
    delete this.stats.lastFrame
    delete this.stats.lastResult
    delete this.stats.error
    delete this.stats.archiveError
    delete this.stats.latencyMs
  }

  async tick(health: Health) {
    const g = this.c.grant
    const id = [g.epoch, health.observationEpoch, health.deviceId].join(':')
    const now = this.c.now()
    const activeSubs = this.subscribers.flatMap(sub => {
      const watch = sub.watch(now)
      return watch ? [{ sub, watch }] : []
    })
    const runs = g.active && g.observe && !health.standalone && health.connected && health.autonomous &&
      !health.observationIsolated && health.deviceId === g.device
      ? this.c.open().filter(r => ['running','extended'].includes(r.state) &&
        (r.definition.clock === 'observed' || r.tracks.some(t => !t.until))) : []
    if (this.epoch && (id !== this.epoch || !runs.length && !activeSubs.length)) this.reset()
    if ((!runs.length && !activeSubs.length) || this.reading) return
    this.epoch = id
    const { signal } = this.controller
    for (const key of this.trackingSince.keys()) {
      if (!runs.some(run => run.id === key)) this.trackingSince.delete(key)
    }
    for (const run of runs) {
      const since = this.trackingSince.get(run.id) ?? now
      this.trackingSince.set(run.id, since)
      const missed = run.tracks.filter(t => !t.until && !t.gapNotice &&
        now - Math.max(since, t.lastSeen ?? t.from, run.pauses.at(-1)?.end ?? 0) > 12_000)
      if (!missed.length) continue
      for (const t of missed) t.gapNotice = now
      this.c.store.save('run', run)
      this.c.store.log(g.epoch, now, 'gap', run.id, '视野或识别中断')
      const lastSpoken = this.lastGapSpokenAt.get(run.id) ?? 0
      if (!run.muted && (!lastSpoken || now - lastSpoken >= 180_000)) {
        this.lastGapSpokenAt.set(run.id, now)
        this.c.queue({ purpose: 'gap', run: run.id, content: '这边暂时看不清现场，方便检查一下镜头角度吗？', validUntil: now + 8000 }, String(now))
      }
    }
    if (this.inflight >= 6) return
    this.reading = true
    try {
      const frame = await this.capture({ device: g.device, requireAutonomous: true, token: this.token, signal })
      if (signal.aborted || typeof frame === 'string' || frame.deviceId && frame.deviceId !== g.device) return
      const at = Date.parse(frame.capturedAt)
      if (!Number.isFinite(at) || (this.stats.lastFrame ?? 0) >= at || this.c.now() - at > 1800 || at > this.c.now() + 200) return
      const previous = this.lastFrame
      this.lastFrame = frame
      this.stats.lastFrame = at
      const checks: { id: string; condition: string }[] = []
      const previousAt = previous ? Date.parse(previous.capturedAt) : 0
      const selectedSubs: { sub: VisionSubscriber; watch: VisionWatch; ids: Set<string>; paired: boolean }[] = []
      let needsPair = false
      let earliestDeadline = Infinity
      for (const { sub, watch } of activeSubs) {
        if (at < watch.from || !watch.checks.length) continue
        const step = watch.intervalMs ?? 1000
        const index = Math.floor(at / step)
        const prior = this.subscriberSample.get(watch.id)
        if (prior?.key === watch.key && index <= prior.tick) continue
        if (prior?.key !== watch.key) this.subscriberQueue.set(watch.id, Promise.resolve())
        this.subscriberSample.set(watch.id, { key: watch.key, tick: index })
        const ids = new Set(watch.checks.map(c => c.id))
        checks.push(...watch.checks)
        const paired = Boolean(watch.needsPair && previousAt >= watch.from && previous && at - previousAt < 1100 && at - previousAt >= 200)
        if (watch.needsPair && previousAt >= watch.from) needsPair = true
        if (watch.maxAgeMs !== undefined) earliestDeadline = Math.min(earliestDeadline, at + watch.maxAgeMs)
        selectedSubs.push({ sub, watch, ids, paired })
      }
      const targets: { run: string; tick: number; prefix: string }[] = []
      for (const run of runs) {
        if (at < run.last) continue
        const tick = tickAt(run, at)
        if (tick <= (this.lastSubmitted.get(run.id) ?? -1)) continue
        this.lastSubmitted.set(run.id, tick)
        const prefix = targets.length + ':'
        targets.push({ run: run.id, tick, prefix })
        const add = (id: string, test: string) => checks.push({ id: prefix + id, condition: test })
        if (run.definition.activity && run.definition.clock === 'observed') add('activity', run.definition.activity)
        for (const t of run.tracks.filter(t => !t.until)) add(t.id, t.goal.condition)
      }
      if (!checks.length) return
      const pair = targets.length > 0 || needsPair
      const frames = pair && previous && at - previousAt < 1100 && at - previousAt >= 200 ? [previous, frame] : [frame]
      if (this.archive && targets.length) {
        try {
          this.archive(g.device, frames, targets.map(t => t.run))
          delete this.stats.archiveError
        } catch {
          this.stats.archiveError = '无法保存本次观察图片'
        }
      }
      const deadline = Number.isFinite(earliestDeadline)
        ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.ceil(earliestDeadline - this.c.now())))])
        : undefined
      const requestSignal = deadline && !targets.length ? deadline : AbortSignal.any([signal, AbortSignal.timeout(6500)])
      let request = this.agent.judge(checks, frames, requestSignal)
      if (selectedSubs.length) {
        const bounded = deadline ? untilAbort(request, deadline) : request
        if (deadline && !targets.length) request = bounded
        const sample = bounded.catch(() => [])
        for (const { sub, watch, ids, paired } of selectedSubs) {
          const prevQueue = this.subscriberQueue.get(watch.id) ?? Promise.resolve()
          const nextQueue = prevQueue.then(async () => {
            const rows = (await sample).filter(r => ids.has(r.id))
            if (!deadline?.aborted && id === this.epoch && this.subscriberSample.get(watch.id)?.key === watch.key) {
              sub.onReadings(watch.key, at, rows, frame, paired && frames.length === 2, !!health.foregroundBusy)
            }
          }).catch(() => { if (!signal.aborted) this.stats.error = '观察记录写入失败' })
          this.subscriberQueue.set(watch.id, nextQueue)
        }
      }
      this.inflight++
      const task = request
        .then(rows => ({ at, epoch: id, commit: () => {
          this.stats.lastResult = this.c.now()
          this.stats.latencyMs = this.stats.lastResult - at
          if (rows.some(r => r.value === 'unknown' && r.reason === VISION_UNAVAILABLE)) this.stats.error = VISION_UNAVAILABLE
          else delete this.stats.error
          for (const target of targets) {
            const votes = rows.filter(r => r.id.startsWith(target.prefix)).map(r => ({ ...r, id: r.id.slice(target.prefix.length) }))
            const events = this.c.observe(target.run, at, frame.capturedAt, votes)
            if (!this.onEpisode) continue
            for (const event of events) {
              try { this.onEpisode({ ...event, runId: target.run, frames }, signal) }
              catch { this.stats.error = '无法提交本次观察事件' }
            }
          }
        } } as FrameBatch))
        .catch((): FrameBatch => ({ at, epoch: id, commit: () => {
          this.stats.error = VISION_UNAVAILABLE
          for (const target of targets) this.c.observe(target.run, at, frame.capturedAt, [])
        } }))
        .finally(() => this.inflight--)
      this.queue = this.queue.then(async () => {
        const batch = await task
        if (!signal.aborted && batch.epoch === this.epoch && this.c.now() - batch.at < 8000) batch.commit()
      }).catch(() => { if (!signal.aborted) this.stats.error = '观察记录写入失败' })
    } catch { if (!signal.aborted) this.stats.error = '暂时无法取得新画面' }
    finally { this.reading = false }
  }
}
