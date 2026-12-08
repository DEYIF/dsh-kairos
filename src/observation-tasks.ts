import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { SourceContextLike } from './contracts.ts'
import type { PersonBindingMatch } from './person-enrollment-api.ts'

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
  recipientPersonId?: string
  identityObservationId?: string
}

export interface ActivityRoleAssignment {
  label: string
  personId: string
  evidence: { messageId: string; quote: string }
  speakerObservationId?: string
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
  recipientRole?: string
  roleAssignment?: ActivityRoleAssignment
  allowRoleHandoff?: boolean
  handoffPending?: string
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

type IdentityChange = 'binding_removed' | 'identity_corrected'
type IdentityPlayback = ObservationIntervention & {
  identityBindingIds: string[]
  identityChange?: IdentityChange
  changedAt?: number
  actualPlayback?: 'played' | 'withdrawn'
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
  presentPeople?: PersonBindingMatch[]
}

export type SpeakerHint = (PersonBindingMatch & { modality: 'voice' })
  | { personId: string; modality: 'text' | 'workbench'; quote?: string }

export interface ObservationSpeechEvidence {
  observationId: string
  transcript: string
  capturedAt: string
  endedAt: string
  frameEvidenceId?: string
  speakerHints?: SpeakerHint[]
  identityChange?: IdentityChange
}

export function speakerIdentity(
  speech: ObservationSpeechEvidence | undefined,
  bindingActive?: (match: PersonBindingMatch) => boolean,
) {
  const hints = speech?.speakerHints?.filter(hint => hint.modality !== 'voice' || bindingActive?.(hint) !== false) ?? []
  const ids = [...new Set(hints.map(hint => hint.personId))]
  if (ids.length === 1) return { status: 'identified' as const, personId: ids[0]!, hints }
  return { status: ids.length > 1 ? 'conflict' as const : 'unresolved' as const, hints }
}

export interface RoleHandoffObservation {
  observationId: string
  status: 'candidate' | 'confirmed'
}

type RoundResult = Omit<ObservationEvidence, 'id' | 'observedAt'> & { observedAt?: string; handoff?: RoleHandoffObservation }

interface ObservationFrame {
  path: string
  capturedAt: string
  sessionId?: string
}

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
  latestFrame?: ObservationFrame
  speechEvidence?: ObservationSpeechEvidence[]
  closedAt?: number
  terminalReason?: 'completed' | 'expired' | 'confirmation_expired' | 'explicit_stop' | 'binding_revoked' | 'device_revoked' | 'authorization_lost'
  completionEvidenceIds?: string[]
  workbenchResultQueued?: boolean
  notification?: 'pending' | 'queued' | 'unavailable'
  inferred?: InferredObservationPlan
  confirmationDeadlineAt?: number
  activityStartedAt?: string
  incident?: Incident
  identityPlayback?: IdentityPlayback[]
}

type InferredObservationTask = ObservationTask & { inferred: InferredObservationPlan }

export function activityReference(task: ObservationTask): ObservationEvidence | undefined {
  if (task.inferred === undefined || task.activityStartedAt === undefined) return undefined
  const frames = task.evidence.filter(item => item.activity === 'started' && item.artifactPath !== undefined)
  return frames.find(item => item.intervention === 'clear') ?? frames[0]
}

function sameRule(a: InterventionRule | undefined, b: InterventionRule | undefined): boolean {
  return a?.agreementId === b?.agreementId && a?.agreementRevision === b?.agreementRevision
    && a?.condition === b?.condition && a?.speech === b?.speech && a?.recipientPersonId === b?.recipientPersonId
    && a?.identityObservationId === b?.identityObservationId
}

interface Dependencies {
  now?: () => number
  observe(input: {
    task: ObservationTask
    recent: readonly ObservationEvidence[]
    signal: AbortSignal
    recordFrame(frame: ObservationFrame): boolean
  }): Promise<RoundResult>
  resolveInferred?(task: InferredObservationTask, signal: AbortSignal):
    InferredObservationPlan | undefined | Promise<InferredObservationPlan | undefined>
  dispatchIntervention?(task: InferredObservationTask, intervention: ObservationIntervention): void
  withdrawIntervention?(id: string): void
  bindingActive?(conversation: string, match: PersonBindingMatch): boolean
  playbackReceipt?(id: string): 'played' | undefined
  discardCapture?(sessionId: string): void
  recordedObservation?(task: ObservationTask, evidence: ObservationEvidence): void
  closedObservation?(id: string): void
  publishResult?(task: ObservationTask): Promise<void | false>
  deliver?(task: ObservationTask): 'queued' | 'unavailable'
}

export class ObservationDeviceBusy extends Error {}
class ObservationIdentityChanged extends Error {}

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

  speechTask(device: string, capturedAt: string, endedAt: string): ObservationTask | undefined {
    const start = Date.parse(capturedAt)
    const end = Date.parse(endedAt)
    const now = this.now()
    if (!(now - 2 * 60_000 <= start && start <= end && end <= now)) return undefined
    return this.list().find(task => task.inferred !== undefined && task.device === device && task.status === 'active'
      && task.startedAt <= start && now < roundDeadline(task))
  }

  recordSpeech(taskId: string, device: string, evidence: ObservationSpeechEvidence): boolean {
    const task = this.speechTask(device, evidence.capturedAt, evidence.endedAt)
    if (task?.id !== taskId) return false
    if (task.speechEvidence?.some(item => item.observationId === evidence.observationId)) return true
    const frame = task.evidence.findLast(item => item.artifactPath !== undefined && item.observedAt <= evidence.endedAt)
    this.save({
      ...task,
      speechEvidence: [...(task.speechEvidence ?? []), {
        ...evidence, ...(frame === undefined ? {} : { frameEvidenceId: frame.id }),
      }],
    })
    return true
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
      || plan?.intervention === undefined || !sameRule(current.incident, plan.intervention)
      || !this.recipientIdentityValid({ ...current, inferred: plan }, current.incident)) return false
    const age = this.now() - Date.parse(current.incident.observedAt)
    return age >= 0 && age <= maxAgeMs && this.now() < current.deadlineAt
  }

  speaker(task: ObservationTask, observationId: string) {
    const conversation = task.inferred?.conversation
    return speakerIdentity(task.speechEvidence?.find(item => item.observationId === observationId), conversation === undefined
      ? undefined : match => this.deps.bindingActive?.(conversation, match) !== false)
  }

  private applyRoleHandoff(task: InferredObservationTask, handoff: RoleHandoffObservation, frameTime: number): InferredObservationTask {
    const plan = task.inferred
    if (!plan.allowRoleHandoff || plan.recipientRole === undefined || task.activityStartedAt === undefined
      || plan.roleAssignment?.speakerObservationId === handoff.observationId) return task
    const speech = task.speechEvidence?.find(item => item.observationId === handoff.observationId)
    if (speech === undefined) return task
    const ended = Date.parse(speech.endedAt)
    if (!(ended >= Date.parse(task.activityStartedAt) && ended <= frameTime && frameTime - ended <= 20_000)) return task
    const speaker = this.speaker(task, speech.observationId)
    const assignment = handoff.status === 'confirmed' && speaker.status === 'identified'
      ? {
          label: plan.recipientRole, personId: speaker.personId, speakerObservationId: speech.observationId,
          evidence: { messageId: speech.observationId, quote: speech.transcript },
        }
      : undefined
    if (assignment === undefined && plan.handoffPending === speech.observationId) return task
    const updated = {
      ...task, inferred: {
        ...plan, intervention: undefined, roleAssignment: assignment,
        handoffPending: assignment === undefined ? speech.observationId : undefined,
      },
    }
    const retired = this.withdrawIncident(updated)
    const { incident: _retired, ...next } = retired
    this.save(next)
    return next as InferredObservationTask
  }

  presence(task: ObservationTask): PersonBindingMatch[] {
    const conversation = task.inferred?.conversation
    const latest = task.evidence.at(-1)?.presentPeople ?? []
    return conversation === undefined ? [] : latest.filter(match => match.modality === 'face'
      && this.deps.bindingActive?.(conversation, match) !== false)
  }

  invalidateBinding(conversation: string, match: PersonBindingMatch): void {
    if (match.modality !== 'voice') return
    for (const task of this.list()) {
      if (task.inferred?.conversation !== conversation) continue
      const affected = new Set<string>()
      const speechEvidence = task.speechEvidence?.map(speech => {
        const hints = speech.speakerHints?.filter(hint => hint.modality !== 'voice' || hint.bindingId !== match.bindingId)
        if (hints?.length === speech.speakerHints?.length) return speech
        affected.add(speech.observationId)
        return { ...speech, speakerHints: hints, identityChange: 'binding_removed' as const }
      })
      if (affected.size) this.applyIdentityChange({ ...task, speechEvidence }, 'binding_removed', affected,
        entry => entry.identityBindingIds.includes(match.bindingId))
    }
  }

  correctSpeaker(conversation: string, taskId: string, observationId: string, personId?: string): boolean {
    const task = this.get(taskId)
    if (task?.inferred?.conversation !== conversation || !task.speechEvidence?.some(item => item.observationId === observationId)) return false
    const speakerHints: SpeakerHint[] = personId === undefined ? [] : [{ personId, modality: 'workbench' }]
    const speechEvidence = task.speechEvidence.map(item => item.observationId !== observationId ? item : {
      ...item, speakerHints, identityChange: 'identity_corrected' as const,
    })
    this.applyIdentityChange({ ...task, speechEvidence }, 'identity_corrected', new Set([observationId]),
      entry => entry.identityObservationId === observationId)
    return true
  }

  identityHistory(conversation: string) {
    return this.list().filter(task => task.inferred?.conversation === conversation)
      .flatMap(task => [...(task.identityPlayback ?? [])].reverse())
      .filter(entry => entry.identityChange !== undefined)
      .sort((a, b) => (b.changedAt ?? 0) - (a.changedAt ?? 0))
      .map(({ id, recipientPersonId, observedAt, identityChange, actualPlayback }) => ({
        id, recipientPersonId, observedAt, identityChange,
        actualPlayback: this.deps.playbackReceipt?.(id) ?? actualPlayback,
      }))
  }

  private applyIdentityChange(
    task: ObservationTask, reason: IdentityChange, observations: ReadonlySet<string>, affects: (entry: IdentityPlayback) => boolean,
  ): void {
    const now = this.now()
    const pending: string[] = []
    const identityPlayback = task.identityPlayback?.map(entry => {
      if (!affects(entry) || entry.identityChange !== undefined) return entry
      const actualPlayback = this.deps.playbackReceipt?.(entry.id) ?? ('withdrawn' as const)
      if (actualPlayback !== 'played') pending.push(entry.id)
      return { ...entry, identityChange: reason, changedAt: now, actualPlayback }
    })
    const withdrawCurrent = task.incident !== undefined && pending.includes(task.incident.id)
    const role = task.inferred?.roleAssignment?.speakerObservationId ?? task.inferred?.handoffPending
    const reevaluate = task.status === 'active' && (withdrawCurrent || (role !== undefined && observations.has(role)))
    this.save({
      ...task, identityPlayback,
      ...(withdrawCurrent ? { incident: undefined } : {}),
      ...(reevaluate ? { nextCheckAt: Math.min(task.nextCheckAt, now) } : {}),
    })
    if (reevaluate && this.currentRound?.id === task.id) this.currentRound.controller.abort(new ObservationIdentityChanged())
    for (const id of pending) this.deps.withdrawIntervention?.(id)
  }

  private recipientIdentityValid(task: InferredObservationTask, rule: InterventionRule): boolean {
    if (rule.identityObservationId === undefined) return true
    const identity = this.speaker(task, rule.identityObservationId)
    return identity.status === 'identified' && identity.personId === rule.recipientPersonId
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
    this.deps.closedObservation?.(task.id)
    if (this.currentRound?.id === task.id) this.currentRound.controller.abort()
    if (task.inferred !== undefined) {
      for (const evidence of task.evidence) {
        if (evidence.sessionId !== undefined) this.deps.discardCapture?.(evidence.sessionId)
      }
      const latest = task.latestFrame?.sessionId
      if (latest !== undefined && !task.evidence.some(evidence => evidence.sessionId === latest)) this.deps.discardCapture?.(latest)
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
      result = await this.deps.observe({ task: current, recent, signal: roundSignal,
        recordFrame: frame => {
          const active = this.get(task.id)
          const capturedAt = Date.parse(frame.capturedAt)
          if (roundSignal.aborted || active?.status !== 'active' || roundDeadline(active) <= this.now()
            || !Number.isFinite(capturedAt) || capturedAt < active.startedAt || capturedAt > this.now()
            || (active.latestFrame !== undefined && capturedAt <= Date.parse(active.latestFrame.capturedAt))) return false
          this.save({ ...active, latestFrame: frame })
          const previous = active.latestFrame?.sessionId
          if (active.inferred !== undefined && previous !== undefined && previous !== frame.sessionId
            && !active.evidence.some(evidence => evidence.sessionId === previous)) this.deps.discardCapture?.(previous)
          return true
        },
      })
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
      if (captureSessionId !== undefined && this.get(task.id)?.latestFrame?.sessionId !== captureSessionId) {
        this.deps.discardCapture?.(captureSessionId)
      }
      if (roundSignal.reason instanceof ObservationIdentityChanged) return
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
    if (!fresh && result.sessionId !== undefined && current.latestFrame?.sessionId !== result.sessionId) {
      this.deps.discardCapture?.(result.sessionId)
    }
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
      ...(fresh && result.presentPeople !== undefined ? { presentPeople: result.presentPeople } : {}),
      ...(activity === undefined ? {} : { activity }),
      ...(intervention === undefined ? {} : { intervention }),
    }
    if (current.inferred !== undefined) {
      const active = { ...current, inferred: current.inferred }
      const updated = fresh && activity === 'started' && result.handoff !== undefined
        ? this.applyRoleHandoff(active, result.handoff, captureTime) : active
      this.recordInferredRound(updated, evidence, now)
      const recorded = this.get(task.id)
      if (recorded?.status === 'active') this.deps.recordedObservation?.(recorded, evidence)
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
      this.deps.recordedObservation?.(updated, evidence)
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
    if (evidence.intervention !== 'detected' || rule === undefined || this.deps.dispatchIntervention === undefined
      || !this.recipientIdentityValid(task, rule)) {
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
    const playedIdentity = incident.identityObservationId === undefined ? undefined : this.speaker(dispatching, incident.identityObservationId)
    const identityPlayback = playedIdentity === undefined ? dispatching.identityPlayback : [
      ...(dispatching.identityPlayback ?? []), { ...incident,
        identityBindingIds: playedIdentity.hints.flatMap(hint => hint.modality === 'voice' ? [hint.bindingId] : []),
      },
    ]
    this.save({ ...dispatching, incident: { ...incident, queued: true }, identityPlayback })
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
