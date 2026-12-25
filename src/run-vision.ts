import { captureFrameOnEsp32, type Esp32Health, type Esp32MemoryFrame } from './esp32-kind.ts'
import type { RunControl } from './run-control.ts'
import type { RunPlanner } from './run-planner.ts'
import { tickAt } from './episodes.ts'

type Health = Esp32Health & { standalone?: boolean }
interface FrameBatch {
  at: number
  epoch: string
  commit: () => void
}

// Bound parallel calls and commit results strictly in acquisition order.
// Sampling never uses the preview page or writes raw images to disk.
export class RunVision {
  readonly stats: { lastFrame?: number; lastResult?: number; error?: string; latencyMs?: number } = {}
  private lastFrame?: Esp32MemoryFrame
  private reading = false
  private lastSubmitted = new Map<string, number>()
  private lastGapSpokenAt = new Map<string, number>()
  private inflight = 0
  private queue: Promise<void> = Promise.resolve()
  private controller = new AbortController()
  private epoch = ''

  constructor(private readonly c: RunControl, private readonly agent: Pick<RunPlanner, 'judge'>,
    private readonly token: string, private readonly capture = captureFrameOnEsp32) {}

  reset() {
    this.controller.abort()
    this.controller = new AbortController()
    this.lastSubmitted.clear()
    this.lastGapSpokenAt.clear()
    this.epoch = ''
    this.lastFrame = undefined
    this.queue = Promise.resolve()
    delete this.stats.lastFrame
    delete this.stats.lastResult
    delete this.stats.error
    delete this.stats.latencyMs
  }

  async tick(health: Health) {
    const g = this.c.grant
    const id = [g.epoch, health.observationEpoch, health.deviceId].join(':')
    const runs = g.active && g.observe && !health.standalone && health.connected && health.autonomous &&
      !health.observationIsolated && health.deviceId === g.device
      ? this.c.open().filter(r => ['running','extended'].includes(r.state) &&
        (r.definition.clock === 'observed' || r.tracks.some(t => !t.until))) : []
    if (this.epoch && (id !== this.epoch || !runs.length)) this.reset()
    if (!runs.length || this.reading) return
    this.epoch = id
    const { signal } = this.controller
    const now = this.c.now()
    for (const run of runs) {
      const missed = run.tracks.filter(t => !t.until && !t.gapNotice &&
        now - Math.max(t.lastSeen ?? t.from, run.pauses.at(-1)?.end ?? 0) > 12_000)
      if (!missed.length) continue
      for (const t of missed) t.gapNotice = now
      this.c.store.save('run', run)
      this.c.store.log(g.epoch, now, 'gap', run.id, '视野或识别中断')
      const lastSpoken = this.lastGapSpokenAt.get(run.id) ?? 0
      if (!run.muted && (!lastSpoken || now - lastSpoken >= 180_000)) {
        this.lastGapSpokenAt.set(run.id, now)
        this.c.queue({ purpose: 'gap', run: run.id, content: '哎，镜头好像有点挡住了，暂时看不清桌面，方便稍微调一下吗？', validUntil: now + 8000 }, String(now))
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
      const frames = previous && at - Date.parse(previous.capturedAt) < 1100 &&
        at - Date.parse(previous.capturedAt) >= 200 ? [previous, frame] : [frame]
      this.inflight++
      const task = this.agent.judge(checks, frames, AbortSignal.any([signal, AbortSignal.timeout(6500)]))
        .then(rows => ({ at, epoch: id, commit: () => {
          this.stats.lastResult = this.c.now()
          this.stats.latencyMs = this.stats.lastResult - at
          delete this.stats.error
          for (const target of targets) {
            const votes = rows.filter(r => r.id.startsWith(target.prefix)).map(r => ({ ...r, id: r.id.slice(target.prefix.length) }))
            this.c.observe(target.run, at, frame.capturedAt, votes)
          }
        } } as FrameBatch))
        .catch((): FrameBatch => ({ at, epoch: id, commit: () => {
          this.stats.error = '画面判断超时或返回结果无效'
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
