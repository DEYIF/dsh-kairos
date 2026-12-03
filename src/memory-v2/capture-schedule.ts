import { createHash } from 'node:crypto'
import { z } from 'zod'
import { sourceTimestamp } from '../source-time.ts'
import type { NativeIngress, NativeSignal } from './native.ts'
import { canRememberEvidence, type MemoryRuntime } from './runtime.ts'
import { captureFrameCount, type SourceAccess } from './source-access.ts'

const key = z.string().min(1).max(200)
const epoch = z.number().int().nonnegative()
const activeCaptureCheckMs = 250
export const captureScheduleSchema = z.strictObject({
  scopeId: key, endpointId: key, grantId: key, startsAt: epoch, endsAt: epoch,
  intervalMs: z.number().int().min(1_000),
  frameCount: captureFrameCount.optional(),
})
type CaptureInput = z.infer<typeof captureScheduleSchema>
type Target = NonNullable<ReturnType<NativeIngress['captureTarget']>> & { credentialId?: string }
type CapturePermissions = Pick<SourceAccess, 'listObservedCapturePermissions' | 'observedCapturePermission'>

export interface ScheduledCaptureRequest {
  endpointId: string
  signal?: AbortSignal
  current(): boolean
  mediaCurrent?(capturedFrom: number, capturedTo: number): boolean
  frameCount?: number
  captureWindow?: { startsAt: number; endsAt: number }
}
export type CaptureVision = (request: ScheduledCaptureRequest) => Promise<NativeSignal | undefined>

type Row = {
  id: string
  settings: string
  target: string
  next_at: number
  admitted: number
  active: number
  result: string | null
}

const schema = `
  CREATE TABLE IF NOT EXISTS v2_capture_schedule (
    scope_id TEXT NOT NULL REFERENCES memory_scope(id),
    id TEXT NOT NULL, endpoint_id TEXT NOT NULL, settings TEXT NOT NULL, target TEXT NOT NULL,
    next_at INTEGER NOT NULL, admitted INTEGER NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
    result TEXT, PRIMARY KEY (scope_id,id)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS v2_capture_one_schedule
    ON v2_capture_schedule(endpoint_id) WHERE active=1;
  CREATE INDEX IF NOT EXISTS v2_capture_schedule_next ON v2_capture_schedule(active,next_at);
`

export class CaptureSchedules {
  private pending?: Promise<void>
  private activeCapture?: { scopeId: string; id: string; controller: AbortController }

  constructor(private readonly runtime: MemoryRuntime, private readonly ingress: NativeIngress,
    private readonly capture: CaptureVision, private readonly clock: () => number = Date.now,
    private readonly permissions?: CapturePermissions) {
    runtime.store.db.exec(schema)
    runtime.store.db.prepare("UPDATE v2_capture_schedule SET result='unknown' WHERE result='capturing'").run()
  }

  arm(raw: CaptureInput, now = this.clock()): string {
    const input = captureScheduleSchema.parse(raw)
    if (this.runtime.mode !== 'active' || input.endsAt <= Math.max(input.startsAt, now)) throw new Error('Invalid scheduled capture window')
    const starts = Math.max(input.startsAt, now)
    const target = this.ingress.captureTarget(input.scopeId, input.endpointId, starts)
    if (!target || input.endsAt > target.endsAt || !this.authorized(input, target, now)) {
      throw new Error('Scheduled capture requires a verified activity and active source authorization')
    }
    return this.register(input, target, now)
  }

  private register(input: CaptureInput, target: Target, now: number): string {
    const id = 'capture:' + createHash('sha256').update(JSON.stringify([
      input.scopeId, input.endpointId, target.episodeId, input.grantId, input.startsAt, input.endsAt, input.intervalMs,
      ...(target.credentialId ? [target.credentialId] : []),
      ...((input.frameCount ?? 1) > 1 ? [input.frameCount] : []),
    ])).digest('hex')
    return this.runtime.store.transaction(() => {
      const db = this.runtime.store.db
      if (this.row(input.scopeId, id)) return id
      db.prepare('UPDATE v2_capture_schedule SET active=0 WHERE endpoint_id=? AND active=1 AND json_extract(settings, \'$.endsAt\')<=?')
        .run(input.endpointId, now)
      db.prepare('INSERT INTO v2_capture_schedule VALUES (?, ?, ?, ?, ?, ?, 0, 1, NULL)')
        .run(input.scopeId, id, input.endpointId, JSON.stringify(input), JSON.stringify(target), Math.max(input.startsAt, now))
      return id
    })
  }

  stop(scopeId: string, id: string): boolean {
    const stopped = this.runtime.store.db.prepare('UPDATE v2_capture_schedule SET active=0 WHERE scope_id=? AND id=? AND active=1')
      .run(scopeId, id).changes === 1
    const capture = this.activeCapture
    if (stopped && capture?.scopeId === scopeId && capture.id === id) capture.controller.abort()
    return stopped
  }

  abortActive(): void { this.activeCapture?.controller.abort() }

  status(scopeId: string, id: string) {
    const row = this.row(scopeId, id)
    return row && { id, active: row.active === 1, nextAt: row.next_at, attempts: row.admitted, result: row.result }
  }

  tick(): void {
    if (this.runtime.mode !== 'active' || this.pending) return
    this.pending = this.advance(this.clock())
      .catch(() => { console.error('Kairos scheduled capture could not update its status') })
      .finally(() => { this.pending = undefined })
  }

  async idle(): Promise<void> { await this.pending }

  private async advance(now: number): Promise<void> {
    const db = this.runtime.store.db
    const due = this.runtime.store.transaction(() => {
      db.prepare("UPDATE v2_capture_schedule SET active=0 WHERE active=1 AND json_extract(settings, '$.endsAt')<=?").run(now)
      this.reconcileObservedSchedules(now)
      const row = db.prepare('SELECT * FROM v2_capture_schedule WHERE active=1 AND next_at<=? ORDER BY next_at,id LIMIT 1')
        .get(now) as Row | undefined
      if (!row) return
      const input = JSON.parse(row.settings) as CaptureInput
      const target = JSON.parse(row.target) as Target
      if (!this.matches(input, target, now)) {
        db.prepare("UPDATE v2_capture_schedule SET active=0,result='denied' WHERE id=?").run(row.id)
        return
      }
      db.prepare("UPDATE v2_capture_schedule SET next_at=?,admitted=admitted+1,result='capturing' WHERE id=?")
        .run(now + input.intervalMs, row.id)
      return { row, input, target }
    })
    if (!due) return
    const { row, input, target } = due
    const controller = new AbortController()
    this.activeCapture = { scopeId: input.scopeId, id: row.id, controller }
    let audienceDenied = false
    const mediaCurrent = target.audienceEndpointId ? (capturedFrom?: number, capturedTo?: number) => {
      audienceDenied ||= !this.ingress.cameraAudienceCurrent(input.scopeId, input.endpointId, this.clock(), capturedFrom, capturedTo)
      return !audienceDenied
    } : undefined
    const current = () => !controller.signal.aborted && this.row(input.scopeId, row.id)?.active === 1
      && this.matches(input, target, this.clock()) && mediaCurrent?.() !== false
    const frameCount = input.frameCount ?? 1
    const captureWindow = { startsAt: Math.max(now, input.startsAt), endsAt: Math.min(input.endsAt, target.endsAt) }
    const permissionCheck = setInterval(() => {
      try {
        if (!current()) controller.abort()
      } catch { controller.abort() }
    }, activeCaptureCheckMs)
    permissionCheck.unref()
    let result = 'unavailable'
    try {
      if (!current()) {
        result = 'denied'
        return
      }
      const signal = await this.capture({ endpointId: input.endpointId, signal: controller.signal, current, frameCount, captureWindow,
        ...(mediaCurrent && { mediaCurrent }) })
      if (!current()) result = 'denied'
      else if (signal?.source === 'esp32-sense' && signal.kind === 'vlm' && signal.endpointId === input.endpointId) {
        const receivedAt = this.clock()
        result = (frameCount === 1 || withinCaptureWindow(signal, captureWindow, receivedAt))
          && this.ingress.enqueue(signal, receivedAt) ? 'queued' : 'ignored'
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error
      result = 'denied'
    } finally {
      clearInterval(permissionCheck)
      this.activeCapture = undefined
      db.prepare('UPDATE v2_capture_schedule SET result=? WHERE scope_id=? AND id=?')
        .run(result, input.scopeId, row.id)
    }
  }

  private reconcileObservedSchedules(now: number): void {
    if (!this.permissions) return
    const db = this.runtime.store.db
    const active = db.prepare(`SELECT * FROM v2_capture_schedule WHERE active=1
      AND json_extract(target, '$.credentialId') IS NOT NULL`).all() as unknown as Row[]
    for (const row of active) {
      const input = JSON.parse(row.settings) as CaptureInput
      const target = JSON.parse(row.target) as Target
      if (!this.matches(input, target, now)) {
        db.prepare("UPDATE v2_capture_schedule SET active=0,result='denied' WHERE scope_id=? AND id=?")
          .run(input.scopeId, row.id)
      }
    }

    const occupied = db.prepare('SELECT 1 FROM v2_capture_schedule WHERE endpoint_id=? AND active=1')
    for (const { id, activity, capture } of this.permissions.listObservedCapturePermissions()) {
      if (occupied.get(capture.endpointId)) continue
      const current = this.ingress.observedCaptureTarget(activity, capture.endpointId, now)
      if (!current) continue
      const target = { ...current, credentialId: id }
      const input = { scopeId: current.scopeId, endpointId: capture.endpointId, grantId: capture.grantId,
        startsAt: current.openedAt, endsAt: Math.min(current.endsAt, current.openedAt + capture.maxWindowMs),
        intervalMs: capture.intervalMs, frameCount: capture.frameCount }
      if (input.endsAt > now && this.authorized(input, target, now)) this.register(input, target, now)
    }
  }

  private matches(input: CaptureInput, target: Target, now: number): boolean {
    if (now >= input.endsAt) return false
    const credential = target.credentialId && this.permissions?.observedCapturePermission(target.credentialId)
    const current = target.credentialId
      ? (credential ? this.ingress.observedCaptureTarget(credential.activity, input.endpointId, now) : undefined)
      : this.ingress.captureTarget(input.scopeId, input.endpointId, now)
    if (credential && (credential.capture.endpointId !== input.endpointId || credential.capture.grantId !== input.grantId
      || credential.capture.intervalMs !== input.intervalMs || (credential.capture.frameCount ?? 1) !== (input.frameCount ?? 1)
      || input.endsAt > input.startsAt + credential.capture.maxWindowMs)) return false
    return current?.episodeId === target.episodeId && current.actorId === target.actorId
      && current.sourceKey === target.sourceKey && current.purpose === target.purpose && current.endsAt >= input.endsAt
      && current.audienceEndpointId === target.audienceEndpointId
      && this.authorized(input, target, now)
  }

  private authorized(input: CaptureInput, target: Target, now: number): boolean {
    const grants = this.runtime.store.listGrants(input.scopeId, now)
    const capture = grants.find(grant => grant.id === input.grantId && grant.subjectPersonId === target.actorId
      && grant.purpose === target.purpose && grant.operation === 'capture' && grant.granteeRef === 'kairos')
    if (!capture) return false
    const restrictions = capture.restrictions
    if (!restrictions || typeof restrictions !== 'object' || Array.isArray(restrictions)
      || !Array.isArray(restrictions.sourceKeys) || !restrictions.sourceKeys.includes(target.sourceKey)
      || !Array.isArray(restrictions.kinds) || !restrictions.kinds.includes('vlm')
      || Object.keys(restrictions).some(key => key !== 'sourceKeys' && key !== 'kinds' && key !== 'maxFrames')) return false
    const cap = captureFrameCount.safeParse(restrictions.maxFrames === undefined ? 1 : restrictions.maxFrames)
    if (!cap.success || (input.frameCount ?? 1) > cap.data) return false
    return grants.some(grant => canRememberEvidence(grant, target.actorId, target.purpose, target.sourceKey, 'vlm'))
  }

  private row(scopeId: string, id: string): Row | undefined {
    return this.runtime.store.db.prepare('SELECT * FROM v2_capture_schedule WHERE scope_id=? AND id=?').get(scopeId, id) as Row | undefined
  }
}

function withinCaptureWindow(signal: NativeSignal, window: NonNullable<ScheduledCaptureRequest['captureWindow']>,
  receivedAt: number): boolean {
  const first = sourceTimestamp(signal.capturedFrom)
  const last = sourceTimestamp(signal.capturedTo)
  if (!first || !last) return false
  const startsAt = Date.parse(first)
  const endsAt = Date.parse(last)
  return startsAt >= window.startsAt && startsAt < endsAt && endsAt < window.endsAt && endsAt <= receivedAt
}
