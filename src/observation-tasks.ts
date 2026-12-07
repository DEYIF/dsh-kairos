import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { SourceContextLike } from './contracts.ts'

export const observationTaskInput = z.object({
  requestId: z.string().trim().min(1).max(256),
  goal: z.string().trim().min(1).max(1500),
  completionCondition: z.string().trim().min(1).max(1500),
  durationMinutes: z.number().int().min(1).max(180),
  intervalSeconds: z.number().int().min(5).max(300).optional(),
  confirmationRounds: z.number().int().min(1).max(2).optional(),
  notifyOwner: z.boolean().optional(),
})

export type ActivityObservation = 'not_started' | 'started' | 'ended' | 'unknown'
export type InterventionObservation = 'detected' | 'clear' | 'unknown'

interface InterventionRule {
  agreementId: string
  agreementRevision: string
  condition: string
  speech: string
}

export interface InferredObservationPlan {
  observationEpoch?: string
  conversation: string
  sourceMessageId: string
  personId: string
  personDescription: string
  activityStartCondition: string
  agreementId?: string
  intervention?: InterventionRule
}

export interface ObservationIntervention extends InterventionRule {
  id: string
  evidenceId: string
  observedAt: string
}

interface Incident extends ObservationIntervention {
  queued?: boolean
  withdrawn?: boolean
}

export interface ObservationEvidence {
  id: string
  observedAt: string
  summary: string
  verdict: 'unknown' | 'continue' | 'candidate' | 'complete'
  evidenceIds: string[]
  artifactPath?: string
  sessionId?: string
  activity?: ActivityObservation
  intervention?: InterventionObservation
}

type RoundResult = Omit<ObservationEvidence, 'id' | 'observedAt'> & { observedAt?: string }

export interface ObservationTask {
  id: string
  goal: string
  completionCondition: string
  device: string
  ownerId?: string
  startedAt: number
  deadlineAt: number
  nextCheckAt: number
  intervalSeconds: number
  confirmationRounds: number
  status: 'active' | 'completed' | 'expired' | 'cancelled'
  evidence: ObservationEvidence[]
  closedAt?: number
  terminalReason?: 'completed' | 'expired' | 'confirmation_expired' | 'explicit_stop' | 'binding_revoked' | 'device_revoked' | 'authorization_lost'
  completionEvidenceIds?: string[]
  workbenchResultQueued?: boolean
  notification?: 'pending' | 'queued' | 'unavailable'
  inferred?: InferredObservationPlan
  confirmationDeadlineAt?: number
  activityStartedAt?: string
  incident?: Incident
}

type InferredObservationTask = ObservationTask & { inferred: InferredObservationPlan }

export function activityReference(task: ObservationTask): ObservationEvidence | undefined {
  if (task.inferred === undefined || task.activityStartedAt === undefined) return undefined
  const frames = task.evidence.filter(item => item.activity === 'started' && item.artifactPath !== undefined)
  return frames.find(item => item.intervention === 'clear') ?? frames[0]
}

function sameRule(a: InterventionRule | undefined, b: InterventionRule | undefined): boolean {
  return a?.agreementId === b?.agreementId && a?.agreementRevision === b?.agreementRevision
    && a?.condition === b?.condition && a?.speech === b?.speech
}

interface Dependencies {
  now?: () => number
  observe(input: {
    task: ObservationTask
    recent: readonly ObservationEvidence[]
    signal: AbortSignal
  }): Promise<RoundResult>
  resolveInferred?(task: InferredObservationTask, signal: AbortSignal):
    InferredObservationPlan | undefined | Promise<InferredObservationPlan | undefined>
  dispatchIntervention?(task: InferredObservationTask, intervention: ObservationIntervention): void
  withdrawIntervention?(id: string): void
  discardCapture?(sessionId: string): void
  publishResult?(task: ObservationTask): Promise<void | false>
  deliver?(task: ObservationTask): 'queued' | 'unavailable'
}

export class ObservationDeviceBusy extends Error {}

const PREFIX = 'kairos-memory:observation-task:'
const RECENT_EVIDENCE = 8
const ACTIVITY_CONFIRMATION_MS = 2 * 60_000

function roundDeadline(task: ObservationTask): number {
  if (task.inferred === undefined || task.activityStartedAt !== undefined) return task.deadlineAt
  return Math.min(task.deadlineAt, task.confirmationDeadlineAt ?? task.startedAt + ACTIVITY_CONFIRMATION_MS)
}

export class ObservationTasks {
  private readonly now: () => number
  private currentRound?: { id: string; controller: AbortController }
  private ticking = false

  constructor(private readonly state: SourceContextLike['state'], private readonly deps: Dependencies) {
    this.now = deps.now ?? Date.now
  }

  get(id: string): ObservationTask | undefined {
    return this.state.get<ObservationTask>(PREFIX + id)
  }

  list(): ObservationTask[] {
    return this.state.keys(PREFIX)
      .map(key => this.state.get<ObservationTask>(key))
      .filter((task): task is ObservationTask => task !== undefined)
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  start(
    input: z.input<typeof observationTaskInput>, device: string, ownerId?: string, inferred?: InferredObservationPlan,
  ): ObservationTask {
    const plan = observationTaskInput.parse(input)
    const key = inferred === undefined
      ? [ownerId ?? null, plan.requestId]
      : ['inferred', inferred.conversation, inferred.sourceMessageId, inferred.personId]
    const id = createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 24)
    const existing = this.get(id)
    if (existing !== undefined) return existing
    const now = this.now()
    const active = this.list().find(task => task.status === 'active' && task.device === device)
    if (active !== undefined && roundDeadline(active) > now) throw new Error('此设备已经在执行一项持续观察任务')
    if (active !== undefined) this.close(active, 'expired', now)
    if (inferred === undefined && plan.notifyOwner && ownerId === undefined) throw new Error('自动通知需要已绑定的接收人')
    const deadlineAt = now + plan.durationMinutes * 60_000
    return this.save({
      id, goal: plan.goal, completionCondition: plan.completionCondition, device,
      ...(ownerId === undefined ? {} : { ownerId }),
      startedAt: now, deadlineAt, nextCheckAt: now,
      intervalSeconds: plan.intervalSeconds ?? 30,
      confirmationRounds: plan.confirmationRounds ?? 1,
      status: 'active',
      evidence: [],
      ...(inferred !== undefined && { inferred, confirmationDeadlineAt: Math.min(deadlineAt, now + ACTIVITY_CONFIRMATION_MS) }),
      ...(inferred === undefined && plan.notifyOwner && { notification: 'pending' }),
    })
  }

  stop(id: string): ObservationTask | undefined {
    const current = this.get(id)
    return current?.status === 'active' ? this.close(current, 'cancelled', this.now()) : current
  }

  stopFromVoice(device: string, capturedAt: string): string | undefined {
    const at = Date.parse(capturedAt)
    const now = this.now()
    if (!Number.isFinite(at) || at > now || now - at > 2 * 60_000) return undefined
    const task = this.list().find(item => item.inferred !== undefined && item.device === device
      && item.status === 'active' && item.startedAt <= at && at < roundDeadline(item))
    if (task === undefined) return undefined
    this.close(task, 'cancelled', now)
    return task.id
  }

  pauseIntervention(id: string): void {
    const task = this.get(id)
    if (task?.status === 'active' && task.inferred !== undefined) this.withdrawIncident(task)
  }

  reconcileDevice(
    device: string,
    health: { autonomous: boolean; observationEpoch?: string; observationIsolated?: boolean; foregroundBusy?: boolean },
  ): void {
    for (const task of this.list()) {
      if (task.device !== device || task.status !== 'active' || task.inferred === undefined) continue
      if (!health.autonomous || health.observationIsolated || task.inferred.observationEpoch !== health.observationEpoch) {
        this.close(task, 'cancelled', this.now(), 'device_revoked')
      } else if (health.foregroundBusy && this.currentRound?.id === task.id) {
        this.currentRound.controller.abort(new ObservationDeviceBusy())
      }
    }
  }

  reconcileBinding(conversation: string | undefined, enabledAt: number): void {
    for (const task of this.list()) {
      if (task.status === 'active' && task.inferred !== undefined
        && (task.inferred.conversation !== conversation || task.startedAt < enabledAt)) {
        this.close(task, 'cancelled', this.now(), 'binding_revoked')
      }
    }
  }

  async authorizeIntervention(id: string, device: string, maxAgeMs: number, signal?: AbortSignal): Promise<boolean> {
    const candidate = this.list().find(task => task.device === device && task.incident?.id === id)
    if (candidate?.inferred === undefined || candidate.incident === undefined) return false
    const plan = await this.deps.resolveInferred?.({ ...candidate, inferred: candidate.inferred }, signal ?? new AbortController().signal)
    const current = this.get(candidate.id)
    if (current?.status !== 'active' || current.incident?.id !== id || current.incident.withdrawn
      || plan?.intervention === undefined || !sameRule(current.incident, plan.intervention)) return false
    const age = this.now() - Date.parse(current.incident.observedAt)
    return age >= 0 && age <= maxAgeMs && this.now() < current.deadlineAt
  }

  private save(task: ObservationTask): ObservationTask {
    this.state.set(PREFIX + task.id, task)
    return task
  }

  private close(
    task: ObservationTask,
    status: Exclude<ObservationTask['status'], 'active'>,
    now: number,
    terminalReason: ObservationTask['terminalReason'] = status === 'cancelled' ? 'explicit_stop'
      : status === 'expired' && task.inferred !== undefined && task.activityStartedAt === undefined
        ? 'confirmation_expired' : status,
  ): ObservationTask {
    const closed = { ...task, status, closedAt: now, terminalReason }
    if (status === 'cancelled') delete closed.notification
    // The closed state is committed before any asynchronous round can resume.
    this.save(closed)
    if (this.currentRound?.id === task.id) this.currentRound.controller.abort()
    if (task.inferred !== undefined) {
      for (const evidence of task.evidence) {
        if (evidence.sessionId !== undefined) this.deps.discardCapture?.(evidence.sessionId)
      }
    }
    return this.withdrawIncident(closed)
  }

  private withdrawIncident(task: ObservationTask): ObservationTask {
    const incident = task.incident
    if (incident === undefined || incident.withdrawn) return task
    const withdrawn = this.save({ ...task, incident: { ...incident, withdrawn: true } })
    this.deps.withdrawIntervention?.(incident.id)
    return withdrawn
  }

  private async refreshInferred(task: InferredObservationTask, signal: AbortSignal): Promise<ObservationTask | undefined> {
    const plan = await this.deps.resolveInferred?.(task, signal)
    signal.throwIfAborted()
    const current = this.get(task.id)
    if (current?.status !== 'active') return undefined
    if (plan === undefined || plan.conversation !== task.inferred.conversation || plan.sourceMessageId !== task.inferred.sourceMessageId
      || plan.personId !== task.inferred.personId || plan.personDescription !== task.inferred.personDescription
      || plan.activityStartCondition !== task.inferred.activityStartCondition) {
      this.close(current, 'cancelled', this.now(), 'authorization_lost')
      return undefined
    }
    const unchanged = sameRule(plan.intervention, current.inferred?.intervention) && plan.agreementId === current.inferred?.agreementId
    const updated = unchanged ? current : this.save({ ...current, inferred: plan })
    return updated.incident !== undefined && !sameRule(updated.incident, plan.intervention)
      ? this.withdrawIncident(updated)
      : updated
  }

  async tick(signal?: AbortSignal): Promise<void> {
    if (this.ticking || signal?.aborted) return
    this.ticking = true
    try {
      const now = this.now()
      const tasks = this.list()
      for (const task of tasks) {
        const current = task.status === 'active' && roundDeadline(task) <= now ? this.close(task, 'expired', now) : task
        if (current.status === 'active') continue
        this.withdrawIncident(current)
        if (current.notification === 'pending' && this.deps.deliver !== undefined) {
          this.save({ ...current, notification: this.deps.deliver(current) })
        }
      }
      const next = tasks
        .filter(task => task.status === 'active' && task.nextCheckAt <= now && roundDeadline(task) > now)
        .sort((a, b) => a.nextCheckAt - b.nextCheckAt)[0]
      if (next !== undefined) await this.runRound(next, signal)
      if (!signal?.aborted && this.deps.publishResult !== undefined) {
        const final = this.list().find(task => task.inferred === undefined && task.workbenchResultQueued === undefined
          && (task.status === 'completed' || task.status === 'expired'))
        if (final !== undefined) {
          const delivered = await this.deps.publishResult(final)
          this.save({ ...final, workbenchResultQueued: delivered !== false })
        }
      }
    } finally {
      this.ticking = false
    }
  }

  private async runRound(task: ObservationTask, signal?: AbortSignal): Promise<void> {
    const controller = new AbortController()
    this.currentRound = { id: task.id, controller }
    const startedAt = this.now()
    const timeout = AbortSignal.timeout(Math.min(20_000, Math.max(1, roundDeadline(task) - startedAt)))
    const roundSignal = AbortSignal.any([controller.signal, timeout, ...(signal === undefined ? [] : [signal])])
    const recent = task.evidence.slice(-RECENT_EVIDENCE)
    let result: RoundResult
    let captureSessionId: string | undefined
    let authorizedRule: InterventionRule | undefined
    try {
      const current = task.inferred === undefined ? task : await this.refreshInferred({ ...task, inferred: task.inferred }, roundSignal)
      if (current === undefined) return
      roundSignal.throwIfAborted()
      if (roundDeadline(current) <= this.now()) {
        this.close(current, 'expired', this.now())
        return
      }
      result = await this.deps.observe({ task: current, recent, signal: roundSignal })
      captureSessionId = result.sessionId
      roundSignal.throwIfAborted()
      if (current.inferred !== undefined) {
        const revalidated = await this.refreshInferred({ ...current, inferred: current.inferred }, roundSignal)
        if (revalidated === undefined) {
          if (captureSessionId !== undefined) this.deps.discardCapture?.(captureSessionId)
          return
        }
        authorizedRule = current.inferred.intervention
      }
    } catch (error) {
      if (captureSessionId !== undefined) this.deps.discardCapture?.(captureSessionId)
      if (error instanceof ObservationDeviceBusy || roundSignal.reason instanceof ObservationDeviceBusy) {
        const current = this.get(task.id)
        if (current?.status === 'active') this.save({ ...current, nextCheckAt: this.now() + 1_000 })
        return
      }
      result = { summary: '本轮没有可用观察', verdict: 'unknown', evidenceIds: [] }
    } finally {
      this.currentRound = undefined
    }
    const current = this.get(task.id)
    const now = this.now()
    if (signal?.aborted || current?.status !== 'active') return
    if (roundDeadline(current) <= now) {
      this.close(current, 'expired', now)
      return
    }

    const previous = recent.at(-1)
    const captureTime = result.observedAt === undefined ? startedAt : Date.parse(result.observedAt)
    const fresh = Number.isFinite(captureTime) && captureTime >= task.startedAt && captureTime <= now
      && (current.inferred === undefined || result.observedAt !== undefined)
      && (previous === undefined || captureTime > Date.parse(previous.observedAt))
    if (!fresh && result.sessionId !== undefined) this.deps.discardCapture?.(result.sessionId)
    const reference = activityReference(current)
    const linked = fresh ? [...new Set(result.evidenceIds)].filter(id => id === reference?.id
      || recent.some(item => item.id === id && item.verdict !== 'unknown')) : []
    const activity = current.inferred === undefined ? undefined : (fresh ? result.activity ?? 'unknown' : 'unknown')
    const intervention = current.inferred === undefined ? undefined
      : (activity === 'started' && current.inferred.intervention !== undefined && sameRule(authorizedRule, current.inferred.intervention)
        ? result.intervention ?? 'unknown' : 'unknown')
    const evidence: ObservationEvidence = {
      id: task.id + '-' + (current.evidence.length + 1),
      observedAt: new Date(fresh ? captureTime : now).toISOString(),
      summary: fresh ? result.summary : '采集时间无效或结果已过期',
      verdict: fresh ? result.verdict : 'unknown',
      evidenceIds: linked,
      ...(fresh && result.artifactPath !== undefined ? { artifactPath: result.artifactPath } : {}),
      ...(fresh && result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
      ...(activity === undefined ? {} : { activity }),
      ...(intervention === undefined ? {} : { intervention }),
    }
    if (current.inferred !== undefined) {
      this.recordInferredRound({ ...current, inferred: current.inferred }, evidence, now)
      return
    }
    const confirmsPrevious = previous !== undefined && (
      ((previous.verdict === 'candidate' || previous.verdict === 'complete') && linked.includes(previous.id))
      || (previous.verdict === 'complete' && previous.evidenceIds.some(id => linked.includes(id)))
    )
    const completed = evidence.verdict === 'complete' && (current.confirmationRounds === 1 || confirmsPrevious)
    const retrySoon = evidence.verdict === 'candidate' || evidence.verdict === 'complete'
    const updated: ObservationTask = {
      ...current,
      evidence: [...current.evidence, evidence],
      nextCheckAt: now + (retrySoon ? 5 : current.intervalSeconds) * 1_000,
    }
    if (completed) {
      const confirmationId = current.confirmationRounds === 2 && previous !== undefined ? [previous.id] : []
      const completionEvidenceIds = [...new Set([...linked, ...confirmationId, evidence.id])]
      this.close({ ...updated, completionEvidenceIds }, 'completed', now)
    } else {
      this.save(updated)
    }
  }

  private recordInferredRound(task: InferredObservationTask, evidence: ObservationEvidence, now: number): void {
    const updated = {
      ...task,
      evidence: [...task.evidence, evidence],
      nextCheckAt: Math.max(now, Date.parse(evidence.observedAt) + task.intervalSeconds * 1_000),
    }
    if (evidence.activity === 'ended' && task.activityStartedAt !== undefined) {
      this.close({ ...updated, completionEvidenceIds: [...evidence.evidenceIds, evidence.id] }, 'completed', now)
      return
    }
    if (evidence.activity !== 'started') {
      this.save({ ...updated, nextCheckAt: Math.min(updated.nextCheckAt, roundDeadline(task)) })
      return
    }
    updated.activityStartedAt ??= evidence.observedAt

    const rule = task.inferred.intervention
    const sameAgreement = rule !== undefined && rule.agreementId === updated.incident?.agreementId
    if (evidence.intervention === 'clear' && sameAgreement) {
      // Fresh evidence of clear permits another incident. Withdraw any unsent prompt for the old one.
      this.withdrawIncident(updated)
      delete updated.incident
    }
    if (evidence.intervention !== 'detected' || rule === undefined || this.deps.dispatchIntervention === undefined) {
      this.save(updated)
      return
    }

    const existing = sameAgreement ? updated.incident : undefined
    const incident = existing ?? {
      ...rule,
      id: 'kairos-observation-intervention:' + evidence.id,
      evidenceId: evidence.id,
      observedAt: evidence.observedAt,
    }
    const dispatching = { ...updated, incident }
    this.save(dispatching)
    if (incident.queued || incident.withdrawn) return
    this.deps.dispatchIntervention(dispatching, incident)
    this.save({ ...dispatching, incident: { ...incident, queued: true } })
  }
}

export async function watchObservationTasks(
  tasks: ObservationTasks,
  signal: AbortSignal,
  onError: () => void,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await tasks.tick(signal)
    } catch {
      onError()
    }
    await delay(1_000, undefined, { signal }).catch(() => undefined)
  }
}
