import { describe, expect, it, vi } from 'vitest'
import type { SourceContextLike } from '../src/contracts.ts'
import { ObservationTasks, type InferredObservationPlan } from '../src/observation-tasks.ts'

type ObservationTask = NonNullable<ReturnType<ObservationTasks['get']>>
type Evidence = ObservationTask['evidence'][number]
type Round = Pick<Evidence, 'summary' | 'verdict'> & {
  references?: readonly string[]
}

const START = Date.parse('2026-12-03T09:00:00.000Z')
const DEVICE = 'test-camera'

it('withdraws the old companion reminder and names a confirmed new speaker without reusing the old delivery', async () => {
  let now = START
  const queued: { id: string; speech: string }[] = []
  const withdrawn: string[] = []
  let handoff: { observationId: string; status: 'candidate' | 'confirmed' } | undefined
  const tasks = new ObservationTasks(memoryState(), {
    now: () => now,
    observe: async () => ({
      verdict: 'continue', activity: 'started', intervention: 'detected',
      summary: '小宇在写作业', observedAt: new Date(now).toISOString(), evidenceIds: [], handoff,
    }),
    resolveInferred(task) {
      const plan = task.inferred
      if (plan.handoffPending !== undefined) return plan
      const personId = plan.roleAssignment!.personId
      return { ...plan, intervention: {
        agreementId: 'agreement', agreementRevision: '1', condition: '拿手机',
        recipientPersonId: personId, speech: personId + '，请提醒小宇休息',
        identityObservationId: plan.roleAssignment?.speakerObservationId,
      } }
    },
    dispatchIntervention(_task, rule) { queued.push({ id: rule.id, speech: rule.speech }) },
    withdrawIntervention(id) { withdrawn.push(id) },
  })
  const task = tasks.start({
    requestId: 'homework-handoff', goal: '写作业', completionCondition: '收作业', durationMinutes: 3, intervalSeconds: 5,
  }, DEVICE, undefined, {
    conversation: 'family', sourceMessageId: 'source', personId: '小宇', personDescription: '小宇',
    activityStartCondition: '开始写作业', recipientRole: '陪伴人', allowRoleHandoff: true,
    roleAssignment: { label: '陪伴人', personId: '外婆', evidence: { messageId: 'source', quote: '外婆陪小宇' } },
  })
  await tasks.tick()
  const old = queued[0]!
  expect(old.speech).toBe('外婆，请提醒小宇休息')
  now += 2_000
  const capturedAt = new Date(now).toISOString()
  expect(tasks.recordSpeech(task.id, DEVICE, {
    observationId: 'handoff-speech', transcript: '外婆，我来接手', capturedAt, endedAt: capturedAt,
    speakerHints: [{ modality: 'text', personId: '妈妈' }],
  })).toBe(true)
  now += 3_000
  handoff = { observationId: 'handoff-speech', status: 'confirmed' }
  await tasks.tick()
  expect(withdrawn).toContain(old.id)
  expect(await tasks.authorizeIntervention(old.id, DEVICE, 15_000)).toBe(false)
  expect(tasks.get(task.id)?.inferred?.roleAssignment).toMatchObject({ personId: '妈妈', speakerObservationId: 'handoff-speech' })
  now += 5_000
  handoff = undefined
  await tasks.tick()
  expect(queued[1]).toMatchObject({ speech: '妈妈，请提醒小宇休息' })
  expect(queued[1]!.id).not.toBe(old.id)
})

function memoryState(): SourceContextLike['state'] {
  const records = new Map<string, unknown>()
  return {
    get<T>(key: string): T | undefined { return structuredClone(records.get(key)) as T | undefined },
    set<T>(key: string, value: T | undefined): void {
      if (value === undefined) records.delete(key)
      else records.set(key, structuredClone(value))
    },
    keys(prefix: string): string[] { return [...records.keys()].filter(key => key.startsWith(prefix)) },
  }
}

function replay(goal: string, completionCondition: string, confirmationRounds = 2) {
  let now = START
  const schedule: Round[] = []
  const observe = vi.fn(async ({ recent }: { recent: readonly Evidence[] }) => {
    const { summary, verdict, references = [] } = schedule.shift()!
    const evidenceIds = references.map(reference => {
      const evidence = recent.find(item => item.summary === reference)
      if (evidence === undefined) throw new Error(`Missing expected replay evidence: ${reference}`)
      return evidence.id
    })
    return { observedAt: new Date(now).toISOString(), summary, verdict, evidenceIds }
  })
  const tasks = new ObservationTasks(memoryState(), { now: () => now, observe })
  const started = tasks.start({
    requestId: 'replay-request', goal, completionCondition,
    durationMinutes: 12, intervalSeconds: 30, confirmationRounds,
  }, DEVICE)

  function current(): ObservationTask { return tasks.get(started.id)! }

  async function step(round: Round): Promise<ObservationTask> {
    const previousCount = current().evidence.length
    now = current().nextCheckAt
    schedule.push(round)
    await tasks.tick()
    expect(schedule).toHaveLength(0)
    const task = current()
    expect(task.evidence).toHaveLength(previousCount + 1)
    expect(task.evidence.at(-1)).toMatchObject({ summary: round.summary, verdict: round.verdict })
    return task
  }

  return { current, observe, step }
}

const studyGoal = '观察我在桌前自习的过程，等我真正结束后留一份摘要。'
const studyCondition = '看到我收起当前学习材料并离开桌前后，再用一次清晰画面确认。保留材料的暂离继续等待。'
const reading = '学习者在桌前阅读摊开的教材。'
const absentWithBook = '桌前暂时无人，教材仍然摊开。'
const cleared = '桌前无人，之前正在使用的教材已收起。'

describe('persistent observation tasks', () => {
  it.each([
    { scenario: 'A：短暂离席后结束', emptyRounds: 1 },
    { scenario: 'B：长时间离席后继续，稍后才结束', emptyRounds: 10 },
  ])('replays study $scenario from the same goal and completion condition', async ({ emptyRounds }) => {
    const run = replay(studyGoal, studyCondition)
    await run.step({ verdict: 'continue', summary: reading })

    for (let index = 0; index < emptyRounds; index++) {
      const task = await run.step({ verdict: 'continue', summary: absentWithBook })
      expect(task.status).toBe('active')
      expect(task.completionEvidenceIds).toBeUndefined()
    }

    await run.step({ verdict: 'continue', summary: reading })
    const first = await run.step({ verdict: 'complete', summary: cleared, references: [reading] })
    expect(first.status).toBe('active')

    const last = await run.step({
      verdict: 'complete',
      summary: '后续清晰观察仍确认材料已收起且桌前无人。',
      references: [cleared],
    })
    expect(last.status).toBe('completed')
    expect(last.completionEvidenceIds).toEqual(expect.arrayContaining([first.evidence.at(-1)!.id, last.evidence.at(-1)!.id]))
    const elapsedSeconds = (last.closedAt! - START) / 1_000
    if (emptyRounds === 10) expect(elapsedSeconds).toBeGreaterThan(300)
    else expect(elapsedSeconds).toBeLessThan(180)
  })

  it('uses the same observation API to recognize a package appearing with somebody still present', async () => {
    const run = replay('留意前台投递托盘，红色包裹放进去后告诉我。', '一次清晰画面显示红色包裹已在托盘内。', 1)
    await run.step({ verdict: 'continue', summary: '前台有人经过，投递托盘空着。' })
    const done = await run.step({
      verdict: 'complete',
      summary: '红色包裹已放进托盘，送件人还站在前台。',
      references: ['前台有人经过，投递托盘空着。'],
    })

    expect(done.status).toBe('completed')
    expect(done.completionEvidenceIds).toContain(done.evidence.at(-1)!.id)
    const calls = run.observe.mock.calls.length
    expect(calls).toBe(2)
  })

  it.each([
    { verdict: 'candidate', confirmWith: cleared },
    { verdict: 'complete', confirmWith: reading },
  ] as const)('accepts a fresh confirmation after $verdict using the cited observation', async ({ verdict, confirmWith }) => {
    const run = replay(studyGoal, studyCondition)
    await run.step({ verdict: 'continue', summary: reading })
    const first = await run.step({ verdict, summary: cleared, references: [reading] })
    expect(first.status).toBe('active')

    const confirmed = await run.step({
      verdict: 'complete',
      summary: '复查仍确认桌前无人且教材已收起。',
      references: [confirmWith],
    })
    expect(confirmed.status).toBe('completed')
    expect(confirmed.completionEvidenceIds).toEqual(expect.arrayContaining([
      first.evidence.at(-1)!.id,
      confirmed.evidence.find(evidence => evidence.summary === confirmWith)!.id,
      confirmed.evidence.at(-1)!.id,
    ]))
  })

  it.each([
    { verdict: 'unknown', summary: '镜头被挡住，当前看不清桌面。' },
    { verdict: 'continue', summary: '学习者已返回，替换了教材并继续阅读。' },
  ] as const)('advances a candidate recheck and restarts confirmation after $verdict', async interruption => {
    const run = replay(studyGoal, studyCondition)
    await run.step({ verdict: 'continue', summary: reading })
    const candidate = await run.step({ verdict: 'candidate', summary: '教材似乎已收起，仍需要复查。' })
    expect(candidate.status).toBe('active')
    expect(candidate.nextCheckAt).toBe(Date.parse(candidate.evidence.at(-1)!.observedAt) + 5_000)

    await run.step({ verdict: 'complete', summary: cleared, references: [reading] })
    const interrupted = await run.step(interruption)
    expect(interrupted.status).toBe('active')

    const recovered = await run.step({
      verdict: 'complete',
      summary: '再次观察，桌面清晰，未见学习者和教材。',
      references: [cleared],
    })
    expect(recovered.status).toBe('active')
    const confirmed = await run.step({
      verdict: 'complete',
      summary: '复查仍确认桌前无人且教材已收起。',
      references: ['再次观察，桌面清晰，未见学习者和教材。'],
    })
    expect(confirmed.status).toBe('completed')
  })

  it('ignores a result that finishes after stop and never captures another round for that task', async () => {
    let signal: AbortSignal | undefined
    const waiting = Promise.withResolvers<void>()
    const lateResult = Promise.withResolvers<{ summary: string; verdict: 'complete'; evidenceIds: string[] }>()
    const observe = vi.fn(async (input: { signal: AbortSignal }) => {
      signal = input.signal
      waiting.resolve()
      return lateResult.promise
    })
    let now = START
    const publishResult = vi.fn<(task: ObservationTask) => Promise<void>>().mockResolvedValue(undefined)
    const tasks = new ObservationTasks(memoryState(), { now: () => now, observe, publishResult })
    const task = tasks.start({ requestId: 'cancel-1', goal: studyGoal, completionCondition: studyCondition, durationMinutes: 10 }, DEVICE)

    const tick = tasks.tick()
    await waiting.promise
    expect(tasks.stop(task.id)?.status).toBe('cancelled')
    expect(signal?.aborted).toBe(true)
    lateResult.resolve({ summary: '迟到的观察结果', verdict: 'complete', evidenceIds: [] })
    await tick

    now += 300_000
    await tasks.tick()
    expect(observe).toHaveBeenCalledTimes(1)
    expect(tasks.get(task.id)).toMatchObject({ status: 'cancelled', evidence: [], closedAt: START })
    expect(publishResult).not.toHaveBeenCalled()
  })

  it('resumes its persisted task once, deduplicates the start, and expires without an extra capture', async () => {
    const saved = memoryState()
    let now = START
    const observe = vi.fn(async () => ({
      observedAt: new Date(now).toISOString(),
      summary: '投递托盘仍是空的。',
      verdict: 'continue' as const,
      evidenceIds: [],
    }))
    const input = {
      requestId: 'deliveries-1',
      goal: '检查托盘是否收到快递。',
      completionCondition: '看到清晰画面里托盘已有包裹。',
      durationMinutes: 2,
      intervalSeconds: 30,
    }

    const initial = new ObservationTasks(saved, { now: () => now, observe })
    const started = initial.start(input, DEVICE)
    await initial.tick()
    expect(observe).toHaveBeenCalledTimes(1)

    const restored = new ObservationTasks(saved, { now: () => now, observe })
    expect(restored.start(input, DEVICE).id).toBe(started.id)
    expect(restored.list()).toHaveLength(1)
    now = restored.get(started.id)!.nextCheckAt
    await restored.tick()
    expect(restored.get(started.id)?.evidence).toHaveLength(2)

    now = START + 120_000
    await restored.tick()
    expect(restored.get(started.id)).toMatchObject({ status: 'expired', closedAt: now })
    expect(restored.get(started.id)?.completionEvidenceIds).toBeUndefined()
    expect(observe).toHaveBeenCalledTimes(2)
  })

  it('publishes a completed result to the workbench without a separate notification request', async () => {
    const saved = memoryState()
    const publishResult = vi.fn<(task: ObservationTask) => Promise<void>>().mockResolvedValue(undefined)
    const observe = vi.fn(async () => ({
      summary: '红色包裹在投递托盘内。',
      verdict: 'complete' as const,
      evidenceIds: [],
    }))
    const dependencies = { now: () => START, observe, publishResult }
    const tasks = new ObservationTasks(saved, dependencies)
    const task = tasks.start({
      requestId: 'workbench-package',
      goal: '帮我留意前台托盘里的包裹。',
      completionCondition: '看到红色包裹放在前台托盘内。',
      durationMinutes: 5,
    }, DEVICE)

    await tasks.tick()
    await tasks.tick()

    expect(publishResult).toHaveBeenCalledTimes(1)
    expect(publishResult).toHaveBeenCalledWith(expect.objectContaining({
      id: task.id,
      status: 'completed',
      evidence: [expect.objectContaining({ summary: '红色包裹在投递托盘内。' })],
    }))
    expect(tasks.get(task.id)?.workbenchResultQueued).toBe(true)

    const restored = new ObservationTasks(saved, dependencies)
    await restored.tick()
    expect(publishResult).toHaveBeenCalledTimes(1)
  })

  it('retries publishing an expired result and remembers success across restarts', async () => {
    const saved = memoryState()
    let now = START
    const failure = new Error('workbench temporarily unavailable')
    const publishResult = vi.fn<(task: ObservationTask) => Promise<void>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined)
    const observe = vi.fn(async () => ({
      summary: '托盘仍然空着。',
      verdict: 'continue' as const,
      evidenceIds: [],
    }))
    const dependencies = { now: () => now, observe, publishResult }
    const tasks = new ObservationTasks(saved, dependencies)
    const task = tasks.start({
      requestId: 'workbench-expiry',
      goal: '帮我留意前台托盘一分钟。',
      completionCondition: '看到红色包裹放在前台托盘内。',
      durationMinutes: 1,
    }, DEVICE)

    now += 60_000
    await tasks.tick().catch(error => expect(error).toBe(failure))
    expect(tasks.get(task.id)).toMatchObject({ status: 'expired' })
    expect(tasks.get(task.id)?.workbenchResultQueued).toBeUndefined()
    expect(publishResult).toHaveBeenCalledTimes(1)

    const restored = new ObservationTasks(saved, dependencies)
    await restored.tick()
    await restored.tick()
    expect(publishResult).toHaveBeenCalledTimes(2)
    expect(publishResult.mock.calls.map(([result]) => [result.id, result.status])).toEqual([
      [task.id, 'expired'], [task.id, 'expired'],
    ])
    expect(restored.get(task.id)?.workbenchResultQueued).toBe(true)
    expect(observe).not.toHaveBeenCalled()
  })
})

const wateringPlan: InferredObservationPlan = {
  conversation: 'garden', sourceMessageId: 'm-31', personId: 'tay',
  personDescription: '在庭院使用标有名字的浇水壶的 Tay',
  activityStartCondition: '看见 Tay 正拿水壶给幼苗浇水',
  agreementId: 'valve-limit',
  intervention: {
    agreementId: 'valve-limit', agreementRevision: 'v1',
    condition: 'Tay 浇水时旁边的水龙头仍在出水', speech: '记得关水龙头。',
  },
}

const inferredInput = {
  requestId: 'start-gardening', goal: '庭院浇水时检查水龙头',
  completionCondition: '看到放回水壶并关好水龙头', durationMinutes: 10,
}

function inferredReplay(input: typeof inferredInput & { intervalSeconds?: number } = inferredInput) {
  let now = START
  let plan: InferredObservationPlan | undefined = wateringPlan
  const state = memoryState()
  const dispatchIntervention = vi.fn()
  const withdrawIntervention = vi.fn()
  const publishResult = vi.fn()
  type Round = Pick<Evidence, 'activity' | 'intervention' | 'artifactPath'> & { evidenceIds?: string[] }
  let observed: Round = {}
  let analysisMs = 0
  const observe = vi.fn(async () => {
    const observedAt = new Date(now).toISOString()
    now += analysisMs
    return { ...observed, evidenceIds: observed.evidenceIds ?? [], summary: '庭院当前画面', verdict: 'continue' as const, observedAt }
  })
  const resolveInferred = vi.fn(() => plan)
  const deps = { now: () => now, observe, resolveInferred, dispatchIntervention, withdrawIntervention, publishResult }
  let tasks = new ObservationTasks(state, deps)
  const { id } = tasks.start(input, DEVICE, undefined, wateringPlan)
  const current = () => tasks.get(id)!
  return {
    id, current, dispatchIntervention, withdrawIntervention, publishResult, observe,
    updatePlan: (next: InferredObservationPlan | undefined) => { plan = next },
    pauseIntervention: () => tasks.pauseIntervention(id),
    restore: () => { tasks = new ObservationTasks(state, deps) },
    async round(result: Round, processingMs = 0) {
      now = current().nextCheckAt
      observed = result
      analysisMs = processingMs
      await tasks.tick()
      return current()
    },
  }
}

describe('observation inferred from dialogue', () => {
  it('measures the sampling interval from capture, without adding the model response time', async () => {
    const run = inferredReplay({ ...inferredInput, intervalSeconds: 5 })
    const first = await run.round({ activity: 'started' }, 3_000)
    expect(first.nextCheckAt).toBe(START + 5_000)
    const delayed = await run.round({ activity: 'started' }, 7_000)
    expect(delayed.nextCheckAt).toBe(START + 12_000)
  })
  it('keeps the confirmed activity frame as end evidence beyond the recent window', async () => {
    const run = inferredReplay()
    const started = await run.round({ activity: 'started', intervention: 'clear', artifactPath: '/frames/active.jpg' })
    const reference = started.evidence[0]!
    for (let index = 0; index < 9; index++) {
      await run.round({ activity: 'started', intervention: 'clear', artifactPath: '/frames/later.jpg' })
    }
    run.restore()
    const ended = await run.round({ activity: 'ended', evidenceIds: [reference.id, 'unrelated-frame'] })
    expect(ended.status).toBe('completed')
    expect(ended.completionEvidenceIds).toEqual([reference.id, ended.evidence.at(-1)!.id])
  })
  it.each([10, 1])('expires silently without another capture when a %i-minute task is still unconfirmed', async durationMinutes => {
    const run = inferredReplay({ ...inferredInput, durationMinutes, intervalSeconds: 300 })
    const deadline = START + Math.min(durationMinutes, 2) * 60_000
    expect(await run.round({ activity: 'unknown' })).toMatchObject({
      status: 'active', confirmationDeadlineAt: deadline, nextCheckAt: deadline,
    })
    run.restore()
    expect(await run.round({ activity: 'started' })).toMatchObject({ status: 'expired', closedAt: deadline })
    expect(run.observe).toHaveBeenCalledTimes(1)
    expect(run.publishResult).not.toHaveBeenCalled()
    expect(run.dispatchIntervention).not.toHaveBeenCalled()
  })

  it('waits for activity evidence and speaks once per incident until a clear observation', async () => {
    const run = inferredReplay()
    const detected = { activity: 'started', intervention: 'detected' } as const

    expect(await run.round({ activity: 'not_started', intervention: 'detected' })).not.toHaveProperty('activityStartedAt')
    expect(await run.round({ activity: 'ended' })).toMatchObject({ status: 'active' })
    expect(run.dispatchIntervention).not.toHaveBeenCalled()
    const started = await run.round(detected)
    const first = started.evidence.at(-1)!
    expect(started.activityStartedAt).toBe(first.observedAt)
    expect(run.dispatchIntervention).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      id: 'kairos-observation-intervention:' + first.id, evidenceId: first.id, speech: '记得关水龙头。',
    }))

    run.restore()
    await run.round({ activity: 'unknown', intervention: 'clear' })
    await run.round(detected)
    expect(run.dispatchIntervention).toHaveBeenCalledTimes(1)

    await run.round({ activity: 'started', intervention: 'clear' })
    expect(run.withdrawIntervention).toHaveBeenCalledWith('kairos-observation-intervention:' + first.id)
    await run.round(detected)
    expect(run.dispatchIntervention).toHaveBeenCalledTimes(2)

    expect(await run.round({ activity: 'ended' })).toMatchObject({ status: 'completed' })
    expect(run.withdrawIntervention).toHaveBeenCalledTimes(2)
    expect(run.publishResult).not.toHaveBeenCalled()
  })

  it('withdraws a queued intervention immediately while leaving observation active', async () => {
    const run = inferredReplay()
    const detected = { activity: 'started', intervention: 'detected' } as const
    const initial = await run.round(detected)
    const incidentId = initial.incident!.id

    run.pauseIntervention()
    expect(run.withdrawIntervention).toHaveBeenCalledExactlyOnceWith(incidentId)
    expect(run.current()).toMatchObject({ status: 'active', incident: { id: incidentId, withdrawn: true } })
    expect(run.observe).toHaveBeenCalledTimes(1)

    run.restore()
    run.pauseIntervention()
    await run.round(detected)
    expect(run.dispatchIntervention).toHaveBeenCalledTimes(1)
    expect(run.withdrawIntervention).toHaveBeenCalledTimes(1)
  })

  it('suppresses a revised or muted rule during capture and cancels when authorization is lost', async () => {
    const run = inferredReplay()
    const detected = { activity: 'started', intervention: 'detected' } as const
    await run.round(detected)
    const incidentId = run.current().incident!.id
    run.observe.mockImplementationOnce(async () => {
      const { intervention, ...muted } = wateringPlan
      run.updatePlan(muted)
      return {
        ...detected, evidenceIds: [], summary: '收到临时例外后结束本轮感知', verdict: 'continue' as const,
        observedAt: new Date(run.current().nextCheckAt).toISOString(),
      }
    })
    expect((await run.round(detected)).evidence.at(-1)?.intervention).toBe('unknown')
    expect(run.withdrawIntervention).toHaveBeenCalledWith(incidentId)
    expect(run.current().inferred?.agreementId).toBe(wateringPlan.agreementId)
    run.updatePlan(wateringPlan)
    await run.round(detected)
    expect(run.dispatchIntervention).toHaveBeenCalledTimes(1)
    const count = run.observe.mock.calls.length
    run.updatePlan(undefined)
    expect(await run.round(detected)).toMatchObject({ status: 'cancelled' })
    expect(run.observe).toHaveBeenCalledTimes(count)
  })

  it('aborts a pending authorization check on stop before sending a capture request', async () => {
    let finish!: () => void
    const authorization = new Promise<void>(resolve => { finish = resolve })
    let checking!: (signal: AbortSignal) => void
    const entered = new Promise<AbortSignal>(resolve => { checking = resolve })
    const observe = vi.fn()
    const tasks = new ObservationTasks(memoryState(), {
      now: () => START, observe,
      async resolveInferred(task, signal) {
        checking(signal)
        await authorization
        return task.inferred
      },
    })
    const task = tasks.start(inferredInput, DEVICE, undefined, wateringPlan)
    const tick = tasks.tick()
    const signal = await entered
    expect(tasks.stop(task.id)?.status).toBe('cancelled')
    expect(signal.aborted).toBe(true)
    finish()
    await tick
    expect(observe).not.toHaveBeenCalled()
  })

  it('retries a failed dispatch using the persisted incident id after a fresh detection', async () => {
    const run = inferredReplay()
    const detected = { activity: 'started', intervention: 'detected' } as const
    run.dispatchIntervention.mockImplementationOnce(() => { throw new Error('outbox unavailable') })
    await expect(run.round(detected)).rejects.toThrow('outbox unavailable')
    const incidentId = run.current().incident!.id
    run.restore()
    await run.round({ activity: 'unknown', intervention: 'unknown' })
    expect(run.dispatchIntervention).toHaveBeenCalledTimes(1)
    await run.round(detected)
    expect(run.dispatchIntervention.mock.calls[1]?.[1]).toMatchObject({ id: incidentId })
  })
})
