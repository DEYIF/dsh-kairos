import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import * as shadow from '../src/observation-shadow.ts'

it('accepts one authoritative observation result for the exact live capture and evidence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-dsh-decision-'))
  const frame = join(directory, 'frame.jpg')
  writeFileSync(frame, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
  const tools = new Map<string, (input: unknown) => unknown>()
  const requests: string[] = []
  const prompts: unknown[] = []
  const status = vi.fn()
  const agent = {
    session: { append() {} },
    ctx: { tools: {
      register(tool: { name: string; execute: (input: unknown) => unknown }) {
        tools.set(tool.name, tool.execute)
        return () => { tools.delete(tool.name) }
      },
      restrict: () => () => {},
    } },
    followup(message: { id: string; content: readonly unknown[] }) {
      requests.push(message.id)
      prompts.push(message.content[0])
    },
    cancel() {},
  }
  const observer = shadow.createObservationShadow({
    sessionController: { async resolveAgent() { return { agent } }, async create() {} },
    attachments: { async admitPromptContent(input: readonly unknown[]) { return input } },
    llm: { async resolveCallConfig(selection: unknown) { return selection } },
  }, { provider: 'vision-test', model: 'flash' }, undefined, status)
  const controller = new AbortController()
  try {
    const round = { taskId: 'task', roundId: 'capture-01', evidenceId: 'task-1', device: 'board', frame,
      capturedAt: '2026-12-08T03:00:00Z', goal: '观察写作业', condition: '写完作业', priorEvidence: [],
      handoffSpeech: [{ observationId: 'speech-1', transcript: '我来接手', endedAt: '2026-12-08T02:59:58Z' }],
    }
    const response = observer.decide(round, controller.signal)
    await expect.poll(() => requests.at(-1)).toBe('dsh-kairos-shadow:capture-01')
    expect(prompts.at(-1)).toMatchObject({
      text: expect.stringMatching(/activity\.started=false[^\n]*不得填 ended[^\n]*not_started/),
    })
    expect(prompts.at(-1)).toMatchObject({
      text: expect.stringMatching(/仅在 activity=started 且有 interventionCondition 时[^\n]*其他情况省略 intervention/),
    })
    const submit = tools.get('kairos_submit_shadow_observation')!
    const result = { taskId: 'task', roundId: 'capture-01', summary: '已开始写作业', evidenceIds: ['task-1', 'speech-1'],
      verdict: 'continue', activity: 'started', intervention: 'detected', handoff: { status: 'confirmed', observationId: 'speech-1' } }
    for (const invalid of [
      { ...result, taskId: 'foreign-task' }, { ...result, roundId: 'late-round' },
      { ...result, handoff: { status: 'confirmed', observationId: 'forged-speech' } },
      { ...result, evidenceIds: ['task-1'] },
      { ...result, verdict: 'unknown' },
    ]) expect(await submit(invalid)).toEqual({ ok: false })
    expect(await submit(result)).toEqual({ ok: true })
    expect(await response).toMatchObject(result)
    expect(await submit(result)).toEqual({ ok: false })

    const aborted = new AbortController()
    const second = observer.decide({ ...round, roundId: 'capture-02' }, aborted.signal)
    await expect.poll(() => requests.at(-1)).toBe('dsh-kairos-shadow:capture-02')
    aborted.abort(new DOMException('Deadline exceeded', 'TimeoutError'))
    await expect(second).resolves.toBeUndefined()
    expect(await submit({ ...result, roundId: 'capture-02' })).toEqual({ ok: false })
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'failed', stage: 'request', reason: 'TIMEOUT' }))
  } finally {
    observer.dispose()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('sends a captured frame and its evidence identity through the task DSH Session', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-shadow-'))
  const frame = join(directory, 'frame.jpg')
  writeFileSync(frame, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
  const attachedImage = { type: 'image', attachment: { id: 'admitted-image' } }
  const admit = vi.fn(async (parts: readonly { type: string }[]) => [parts[0], attachedImage])
  const messages: unknown[] = []
  const agent = {
    session: { append() {} },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} } },
    followup: (message: unknown) => { messages.push(message) },
    cancel() {},
  }
  let session: string | undefined
  const ctx = {
    sessionController: {
      async resolveAgent(id: string) { return id === session ? { agent } : { error: { code: 'session/not-found' } } },
      async create(input: { sessionId: string }) { session = input.sessionId },
    },
    attachments: { admitPromptContent: admit },
    llm: { async resolveCallConfig(selection: unknown) { return selection } },
  }
  try {
    const observer = shadow.createObservationShadow(ctx, { provider: 'vision-test', model: 'flash-test' })
    await observer.observe({
      taskId: 'task-01', evidenceId: 'task-01-1', device: 'board-01', frame,
      capturedAt: '2026-12-08T03:00:00.000Z', goal: '观察托盘', condition: '托盘出现物品', priorEvidence: [],
    }, () => true)
    expect(session).toEqual(expect.any(String))
    expect(admit).toHaveBeenCalledWith(expect.arrayContaining([
      { type: 'image', mediaType: 'image/jpeg', data: '/9j/2Q==' },
    ]))
    expect(messages).toEqual([expect.objectContaining({
      role: 'user', content: [expect.objectContaining({ text: expect.stringContaining('task-01-1') }), attachedImage],
    })])
    observer.dispose()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('records a second round referencing earlier evidence and rejects stale task results', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-shadow-'))
  const frame = join(directory, 'frame.jpg')
  writeFileSync(frame, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
  const tools = new Map<string, (value: unknown) => unknown>()
  const agent = {
    session: { append() {} },
    ctx: { tools: {
      register(tool: { name: string; execute: (value: unknown) => unknown }) {
        tools.set(tool.name, tool.execute)
        return () => { tools.delete(tool.name) }
      },
      restrict: () => () => {},
    } },
    followup() {},
    cancel() {},
  }
  const ctx = {
    sessionController: { async resolveAgent() { return { agent } }, async create() {} },
    attachments: { async admitPromptContent(parts: readonly unknown[]) { return parts } },
    llm: { async resolveCallConfig(selection: unknown) { return selection } },
  }
  const save = vi.fn()
  const observer = shadow.createObservationShadow(ctx, { provider: 'vision-test', model: 'flash-test' }, save)
  try {
    const first = {
      taskId: 'task-01', evidenceId: 'task-01-1', device: 'board-01', frame,
      capturedAt: '2026-12-08T03:00:00.000Z', goal: '观察托盘', condition: '托盘出现物品', priorEvidence: [],
    }
    await observer.observe(first, () => true)
    const submit = () => tools.get('kairos_submit_shadow_observation')!
    expect(await submit()({
      taskId: first.taskId, roundId: first.evidenceId, summary: '托盘仍然为空', evidenceIds: [first.evidenceId],
    })).toMatchObject({ ok: true })
    let active = true
    const second = { ...first, evidenceId: 'task-01-2', capturedAt: '2026-12-08T03:00:05.000Z',
      priorEvidence: [{ id: first.evidenceId, observedAt: first.capturedAt }] }
    await observer.observe(second, () => active)
    const result = {
      taskId: first.taskId, roundId: second.evidenceId, summary: '新包裹出现在托盘', evidenceIds: [first.evidenceId, second.evidenceId],
    }
    expect(await submit()({ ...result, evidenceIds: ['other-task-1'] })).toMatchObject({ ok: false })
    expect(await submit()(result)).toMatchObject({ ok: true })
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining(result))
    active = false
    expect(await submit()(result)).toMatchObject({ ok: false })
    expect(save).toHaveBeenCalledTimes(2)
  } finally {
    observer.dispose()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('matches DSH results to the frame already admitted when another capture arrives', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-shadow-'))
  const frame = join(directory, 'frame.jpg')
  writeFileSync(frame, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
  let submit: ((value: unknown, scope?: { concludeTurn(): void }) => unknown) | undefined
  const session = { append() {} }
  let onEvent: ((session: unknown, event: unknown) => void) | undefined
  const requests: string[] = []
  const concludeTurn = vi.fn()
  const agent = {
    session,
    ctx: {
      on(_name: string, listener: typeof onEvent) { onEvent = listener; return () => {} },
      tools: {
        register(tool: { name: string; execute: (value: unknown) => unknown }) {
          if (tool.name === 'kairos_submit_shadow_observation') submit = tool.execute
          return () => {}
        },
        restrict: () => () => {},
      },
    },
    followup(message: { id: string }) {
      requests.push(message.id)
      onEvent?.(session, { type: 'user/message', data: message })
    },
    cancel() {},
  }
  const observer = shadow.createObservationShadow({
    sessionController: { async resolveAgent() { return { agent } }, async create() {} },
    attachments: { async admitPromptContent(parts: readonly unknown[]) { return parts } },
    llm: { async resolveCallConfig(selection: unknown) { return selection } },
  }, { provider: 'vision-test', model: 'flash' })
  try {
    const round = { taskId: 'task', evidenceId: 'task-1', device: 'board', frame, capturedAt: '2026-12-08T03:00:00Z',
      goal: '观察托盘', condition: '托盘有物品', priorEvidence: [] }
    await observer.observe(round, () => true)
    await observer.observe({ ...round, evidenceId: 'task-2' }, () => true)
    expect(requests).toEqual(['dsh-kairos-shadow:task-1'])
    expect(await submit?.({ taskId: 'task', roundId: 'task-1', summary: '托盘为空', evidenceIds: ['task-1'] }, { concludeTurn }))
      .toMatchObject({ ok: true })
    expect(concludeTurn).toHaveBeenCalledOnce()
    onEvent?.(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await observer.observe({ ...round, evidenceId: 'task-3' }, () => true)
    expect(requests).toEqual(['dsh-kairos-shadow:task-1', 'dsh-kairos-shadow:task-3'])
  } finally {
    observer.dispose()
    rmSync(directory, { recursive: true, force: true })
  }
})
