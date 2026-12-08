import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startRuntime } from '../../dsh-superagent-prototype/tests/fixtures/host.ts'
import { apply, Config } from '../src/index.ts'
import { INBOX_KIND } from '../src/inbox-kind.ts'

const panelPath = '/kairos/api/observation-task'
const exampleFrame = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
const household = 'oc_panel_test'
const learner = '小宇正在写作业'

async function startPanel(inferred = false, shadowFixture?: Error | 'request-fails' | 'request-succeeds' | 'fresh-session', dshAuthority = false) {
  const host = await startRuntime()
  const dataDir = join(host.directory, 'kairos')
  const inboxDir = join(dataDir, 'inbox')
  if (inferred) {
    mkdirSync(join(inboxDir, 'feishu'), { recursive: true })
    const settings = host.runtime.store.settings()
    host.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
      [INBOX_KIND]: { enabled: true, config: { dir: inboxDir, batchSize: 1, intervalSeconds: 2 } },
    } })
  }
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
  const server = createServer((req, res) => {
    const route = routes.get(req.url ?? '')
    if (route !== undefined) void route(req, res)
    else res.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Panel test server did not bind TCP')
  const base = `http://127.0.0.1:${address.port}`
  const localFetch = fetch
  const disposers: (() => void)[] = []
  const frame = join(host.directory, 'sample.jpg')
  writeFileSync(frame, exampleFrame)
  let capturedAt: string | undefined
  let captures = 0
  const { promise: vlm, resolve: finishVlm } = Promise.withResolvers<Response>()
  let processing = false
  let legacyImageRequests = 0
  const revocations: string[] = []
  const shadowTools = new Map<string, (args: unknown) => unknown>()
  const shadowListeners = new Set<(session: unknown, event: unknown) => void>()
  const shadowSession = { append() {} }
  const shadowAgent = {
    session: shadowSession,
    ctx: {
      on(_event: string, listener: (session: unknown, event: unknown) => void) {
        shadowListeners.add(listener)
        return () => shadowListeners.delete(listener)
      },
      tools: {
        register(tool: { name: string; execute(args: unknown): unknown }) {
          shadowTools.set(tool.name, tool.execute)
          return () => shadowTools.delete(tool.name)
        },
        restrict: () => () => {},
      },
    },
    followup(message: { id: string; content: readonly { type: string; text?: string }[] }) {
      queueMicrotask(() => {
        for (const emit of shadowListeners) {
          emit(shadowSession, { type: 'user/message', data: message })
          emit(shadowSession, { type: 'assistant/attempt', data: { turn: 1, step: 1 } })
          if (shadowFixture === 'request-succeeds' || shadowFixture === 'fresh-session') {
            const content = message.content.find(item => item.type === 'text')?.text
            const input = JSON.parse(content!.split('\n').at(-1)!)
            expect(shadowTools.get('kairos_submit_shadow_observation')?.({
              taskId: input.taskId, roundId: input.roundId, evidenceIds: [input.evidenceId],
              summary: 'DSH确认小宇拿手机', verdict: 'continue', activity: 'started', intervention: 'detected',
            })).toEqual({ ok: true })
            emit(shadowSession, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
          } else {
            emit(shadowSession, { type: 'turn/end', data: { turn: 1,
              reason: { kind: 'error', error: { code: 'RATE_LIMITED', message: 'private provider response' } },
            } })
          }
        }
      })
    },
    cancel() {},
  }
  let createdSessionId: string | undefined
  vi.stubGlobal('fetch', async (url: string, request?: RequestInit) => {
    if (url.endsWith('/health')) return Response.json({ connected: true, autonomous: true, deviceId: 'panel-board',
      observationProtocol: 1, observationEpoch: 'panel-test',
    })
    if (url.endsWith('/camera/snapshot') || url.endsWith('/camera/snapshot/autonomous')) {
      captures += 1
      capturedAt = new Date().toISOString()
      return Response.json({ path: frame, bytes: exampleFrame.length, contentType: 'image/jpeg', capturedAt })
    }
    if (url.endsWith('/observation/playback/revoke')) {
      revocations.push(JSON.parse(String(request?.body)).id)
      return Response.json({ ok: true })
    }
    if (url === 'https://vision.test/v1/chat/completions') {
      if (String(request?.body).includes('image_url')) legacyImageRequests++
      if (inferred) {
        const result = String(request?.body).includes('image_url')
          ? { summary: '小宇写作业时玩手机', activity: 'started', intervention: 'detected', evidenceIds: [] }
          : { start: true, quote: learner, person: '小宇', agreementId: null, serviceQuote: '玩手机时提醒他收起手机' }
        return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] })
      }
      processing = true
      return vlm
    }
    throw new Error(`Unexpected upstream request: ${url}`)
  })
  apply({
    orchestrator: host.runtime,
    agents: host.agents,
    on: host.ctx.on.bind(host.ctx),
    ...(shadowFixture === undefined ? {} : {
      sessionController: {
        async resolveAgent(sessionId: string) {
          if (shadowFixture === 'fresh-session' && createdSessionId !== sessionId) {
            return { error: { code: 'session/not-found' } }
          }
          return { agent: shadowAgent }
        },
        async create(request: { sessionId: string; cwd?: string }) {
          if (request.cwd !== dataDir) throw new Error('working directory cannot be created')
          createdSessionId = request.sessionId
          return { sessionId: request.sessionId }
        },
      },
      attachments: { async admitPromptContent(content: unknown) { return content } },
      llm: { async resolveCallConfig() {
        if (shadowFixture instanceof Error) throw shadowFixture
        return { provider: 'qwen-candidate', model: 'flash-resolved' }
      } },
    }),
    webServer: {
      host: '127.0.0.1', port: address.port,
      register(route: { path: string; handler?: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }) {
        if (route.handler !== undefined) routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    effect(work: () => void | (() => void)) {
      const dispose = work()
      if (dispose !== undefined) disposers.push(dispose)
    },
  } as never, Config.parse({
    dataDir, configDir: join(host.directory, 'config'),
    vlmUrl: 'https://vision.test/v1', vlmModel: 'vision-test',
    ...(shadowFixture === undefined ? {} : {
      observationShadowModel: { provider: 'qwen-test', model: 'flash-test', reasoningEffort: 'off' },
    }),
    ...(dshAuthority ? { observationInferenceAuthority: 'dsh-session' } : {}),
    ...(inferred ? { observationGroupId: household, observationDeviceId: 'panel-board',
      observationEnabledAt: '2026-01-01T00:00:00.000Z', observationAuthorizedSenders: ['ou_adult'], observationAllowVlmImages: true,
    } : {}),
  }))
  return {
    request: (init?: RequestInit) => localFetch(base + panelPath, { ...init, headers: {
      'x-kairos-request': '1', ...init?.headers,
    } }),
    stop: (id: string, origin = base) => localFetch(base + panelPath, { method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-kairos-request': '1' }, body: JSON.stringify({ id }),
    }),
    async startFromHousehold() {
      const tool = (name: string, input: unknown) => host.runTool(host.runtime.masterId, name, { input })
      const messageId = 'om_panel_observe'
      writeFileSync(join(inboxDir, 'feishu', messageId + '.json'), JSON.stringify({
        id: messageId, conversation: household, sender: 'ou_adult', capturedAt: new Date().toISOString(),
        text: `${learner}。玩手机时提醒他收起手机。`, source: 'feishu', chat_type: 'group',
      }))
      await vi.waitFor(() => expect(host.deliveries.mock.calls.some(([message]) => message.text.includes(messageId))).toBe(true))
      const evidence = [{ messageId, quote: learner }]
      const result = await tool('kairos_conversation_remember', { kind: 'person', messageId, person: { name: '小宇', evidence } })
      expect(result).toMatchObject({ ok: true, person: { name: '小宇' } })
      const personId = (result.person as { id: string }).id
      expect(await tool('kairos_conversation_remember', { kind: 'turn', messageId,
        turn: { messageId, speaker: null, addressee: null, mentioned: [], activitySubject: { personId, evidence } },
      })).toMatchObject({ ok: true })
      const started = await tool('kairos_conversation_observe', { kind: 'start', messageId, quote: learner, personId, goal: '陪小宇写作业',
        activityStartCondition: '小宇在写作业', completionCondition: '小宇收起作业并离开',
        service: { condition: '玩手机', speech: '请收起手机' },
      })
      expect(started).toMatchObject({ ok: true, taskId: expect.any(String) })
      return String(started.taskId)
    },
    outbox: host.runtime.outbox,
    revocations,
    async start(messageId: string) {
      const agentId = host.runtime.masterId
      const tool = host.tools.get(agentId)?.get('kairos_observation_task_start')
      if (tool === undefined) throw new Error('Observation start tool was not registered')
      const execution = { signal: AbortSignal.timeout(5_000), agent: { id: agentId, session: { snapshotEvents: () => [
        { type: 'turn/start' }, { type: 'user/message', data: { id: messageId, source: { kind: 'user', rpcId: messageId } } },
      ] } } }
      const result = await tool.execute({ goal: '观察学习', completionCondition: '完成学习', durationMinutes: 5 }, execution)
      expect(result).toMatchObject({ ok: true, task: { status: 'active' } })
      return (result as { task: { id: string } }).task.id
    },
    get captures() { return captures },
    get legacyImageRequests() { return legacyImageRequests },
    get capturedAt() { return capturedAt },
    get processing() { return processing },
    failVlm() { finishVlm(Response.json({}, { status: 503 })) },
    async close() {
      finishVlm(Response.json({}, { status: 503 }))
      for (const dispose of disposers.reverse()) dispose()
      server.close()
      try { await host.stop() } finally { vi.unstubAllGlobals() }
    },
  }
}

it('reads the active task frame from the panel before inference completes without requesting a new capture', async () => {
  const panel = await startPanel()
  try {
    const idle = await panel.request()
    expect(idle.status).toBe(200)
    expect(await idle.json()).toEqual({ task: null })

    const id = await panel.start('first-task')
    const waiting = await panel.request()
    expect(await waiting.json()).toEqual({ task: { id, phase: 'observing', latestFrame: null } })

    await vi.waitFor(() => expect(panel.processing).toBe(true), { timeout: 4_000 })
    const preview = { task: { id, phase: 'observing', latestFrame: {
      capturedAt: panel.capturedAt, imageUrl: 'data:image/jpeg;base64,' + exampleFrame.toString('base64'),
    } } }
    expect(await (await panel.request()).json()).toEqual(preview)
    panel.failVlm()
    expect(await (await panel.request()).json()).toEqual(preview)
    expect(panel.captures).toBe(1)
  } finally {
    await panel.close()
  }
})

it('stops the requested task and ignores a repeated stop once a different task is running', async () => {
  const panel = await startPanel()
  try {
    const first = await panel.start('first-task')
    const deniedRead = await panel.request({ headers: { origin: 'https://another-workbench.test' } })
    expect(deniedRead.status).toBe(403)
    expect((await panel.stop(first, 'https://another-workbench.test')).status).toBe(403)
    expect(await (await panel.request()).json()).toMatchObject({ task: { id: first } })

    const stopped = await panel.stop(first)
    expect(stopped.status).toBe(200)
    expect(await stopped.json()).toEqual({ task: null })

    const second = await panel.start('second-task')
    expect(await (await panel.stop(first)).json()).toEqual({ task: { id: second, phase: 'observing', latestFrame: null } })
  } finally {
    await panel.close()
  }
})

it('withdraws the queued reminder and revokes device playback when the panel stops its observation', async () => {
  const panel = await startPanel(true)
  try {
    const taskId = await panel.startFromHousehold()
    const reminderId = 'kairos-observation-intervention:' + taskId + '-1'
    await vi.waitFor(() => expect(panel.outbox.status(reminderId)).toBe('pending'), { timeout: 4_000 })
    expect(await (await panel.stop(taskId)).json()).toEqual({ task: null })
    expect(panel.outbox.status(reminderId)).toBeUndefined()
    await vi.waitFor(() => expect(panel.revocations).toEqual([reminderId]))
  } finally {
    await panel.close()
  }
})

it('reports a shadow model selection failure on its own task and keeps the diagnostic after stopping it', async () => {
  const panel = await startPanel(true, Object.assign(new Error('test provider secret'), { code: 'UNSUPPORTED_REASONING_EFFORT' }))
  try {
    const taskId = await panel.startFromHousehold()
    const shadow = {
      state: 'failed', stage: 'selection', reason: 'UNSUPPORTED_REASONING_EFFORT',
      roundId: taskId + '-1', configuredModel: 'flash-test',
    }
    await vi.waitFor(async () => {
      const view = await (await panel.request()).json()
      expect(view.task).toMatchObject({ id: taskId, inference: { decisionModel: 'vision-test', shadow } })
      expect(JSON.stringify(view)).not.toContain('test provider secret')
    }, { timeout: 4_000 })
    expect(await (await panel.stop(taskId)).json()).toMatchObject({
      task: null, latestFinished: { id: taskId, inference: { decisionModel: 'vision-test', shadow } },
    })
  } finally {
    await panel.close()
  }
})

it('displays request errors against the admitted DSH route while the decision model keeps running', async () => {
  const panel = await startPanel(true, 'request-fails')
  try {
    const taskId = await panel.startFromHousehold()
    await vi.waitFor(async () => {
      const view = await (await panel.request()).json()
      expect(view.task).toMatchObject({ id: taskId, inference: {
        decisionModel: 'vision-test', shadow: { state: 'failed', stage: 'request', reason: 'RATE_LIMITED',
          roundId: taskId + '-1', actualModel: 'flash-resolved', sessionId: 'dsh-kairos-observation-' + taskId },
      } })
      expect(JSON.stringify(view)).not.toContain('private provider response')
    }, { timeout: 4_000 })
    expect(panel.outbox.status('kairos-observation-intervention:' + taskId + '-1')).toBe('pending')
  } finally {
    await panel.close()
  }
})

it('keeps an observation unresolved when the configured authoritative DSH request fails', async () => {
  const panel = await startPanel(true, 'request-fails', true)
  try {
    const taskId = await panel.startFromHousehold()
    await vi.waitFor(async () => {
      const view = await (await panel.request()).json()
      expect(view.task).toMatchObject({ id: taskId, phase: 'confirming', inference: {
        shadow: { state: 'failed', stage: 'request', reason: 'RATE_LIMITED' },
      } })
    }, { timeout: 4_000 })
    expect(panel.legacyImageRequests).toBe(0)
    expect(panel.outbox.status('kairos-observation-intervention:' + taskId + '-1')).toBeUndefined()
  } finally {
    await panel.close()
  }
})

it('uses a validated DSH decision to dispatch the observation reminder when DSH is authoritative', async () => {
  const panel = await startPanel(true, 'request-succeeds', true)
  try {
    const taskId = await panel.startFromHousehold()
    await vi.waitFor(async () => {
      expect(panel.outbox.status('kairos-observation-intervention:' + taskId + '-1')).toBe('pending')
      const view = await (await panel.request()).json()
      expect(view.task).toMatchObject({ id: taskId, phase: 'observing', inference: {
        authority: 'dsh-session', decisionModel: 'flash-resolved',
        lastResult: { summary: 'DSH确认小宇拿手机' },
      } })
    }, { timeout: 4_000 })
    expect(panel.legacyImageRequests).toBe(0)
  } finally {
    await panel.close()
  }
})

it('opens a new native DSH session in the Kairos data directory', async () => {
  const panel = await startPanel(true, 'fresh-session')
  try {
    const taskId = await panel.startFromHousehold()
    await vi.waitFor(async () => {
      const view = await (await panel.request()).json()
      expect(view.task).toMatchObject({ id: taskId, inference: {
        shadow: { sessionId: 'dsh-kairos-observation-' + taskId, state: 'accepted' },
      } })
    }, { timeout: 4_000 })
  } finally {
    await panel.close()
  }
})
