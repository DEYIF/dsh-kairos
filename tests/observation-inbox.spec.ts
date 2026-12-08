import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startRuntime } from '../../dsh-superagent-prototype/tests/fixtures/host.ts'
import { Config, apply } from '../src/index.ts'
import { INBOX_KIND } from '../src/inbox-kind.ts'
import { ESP32_KIND, ESP32_SEND_URL } from '../src/esp32-kind.ts'

const conversation = 'oc_observation'
const device = 'board-test'
const activity = '柚子现在开始浇花。托盘积水时请提醒她放下水壶。'

async function startObservationRuntime(shadow?: { ctx: object }) {
  const host = await startRuntime()
  const dataDir = join(host.directory, 'kairos')
  const inboxDir = join(dataDir, 'inbox')
  mkdirSync(join(inboxDir, 'feishu'), { recursive: true })
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    [INBOX_KIND]: { enabled: true, config: { dir: inboxDir, batchSize: 1, intervalSeconds: 2 } },
    [ESP32_KIND]: { enabled: true, config: { bridgeUrl: ESP32_SEND_URL, device } },
  } })
  const disposers: (() => void)[] = []
  const configure = () => apply({
    orchestrator: host.runtime,
    agents: host.agents,
    on: host.ctx.on.bind(host.ctx),
    ...shadow?.ctx,
    webServer: { host: '127.0.0.1', register: () => () => {} },
    effect(work: () => void | (() => void)) {
      const dispose = work()
      if (dispose !== undefined) disposers.push(dispose)
    },
  } as never, Config.parse({
    dataDir,
    configDir: join(host.directory, 'config'),
    vlmUrl: 'https://vision.test/v1',
    vlmModel: 'vision-test',
    observationGroupId: conversation,
    observationDeviceId: device,
    observationEnabledAt: '2026-01-01T00:00:00Z',
    observationAuthorizedSenders: ['ou_adult'],
    observationAllowVlmImages: true,
    ...(shadow === undefined ? {} : { observationShadowModel: { provider: 'vision-test', model: 'flash-test' } }),
  }))

  const tool = (name: string, input: unknown) => host.runTool(host.runtime.masterId, name, { input })
  return {
    dataDir, configure, tool, outbox: host.runtime.outbox,
    async relay(messageId: string, text: string) {
      writeFileSync(join(inboxDir, 'feishu', messageId + '.json'), JSON.stringify({
        id: messageId, source: 'feishu', conversation, sender: 'ou_adult', chat_type: 'group',
        capturedAt: new Date().toISOString(), text,
      }))
      await vi.waitFor(() => expect(host.deliveries.mock.calls.some(([message]) =>
        message.text.includes('id=' + messageId + ')'))).toBe(true))
    },
    async close() {
      for (const dispose of disposers.reverse()) dispose()
      try { await host.stop() } finally { vi.unstubAllGlobals() }
    },
  }
}

async function beginObservation(host: Awaited<ReturnType<typeof startObservationRuntime>>, messageId = 'om_activity') {
  await host.relay(messageId, activity)
  const evidence = [{ messageId, quote: '柚子现在开始浇花' }]
  const person = await host.tool('kairos_conversation_remember', { kind: 'person', messageId, person: { name: '柚子', evidence } })
  expect(person).toMatchObject({ ok: true, person: { name: '柚子' } })
  const personId = (person.person as { id: string }).id
  expect(await host.tool('kairos_conversation_remember', { kind: 'turn', messageId,
    turn: { messageId, speaker: null, addressee: null, mentioned: [], activitySubject: { personId, evidence } },
  })).toMatchObject({ ok: true })
  return host.tool('kairos_conversation_observe', {
    kind: 'start', messageId, quote: evidence[0]!.quote, personId, goal: '陪柚子浇花',
    activityStartCondition: '柚子在浇水', completionCondition: '柚子放下水壶并离开',
    service: { condition: '托盘积水', speech: '请放下水壶' },
  })
}

const startAssessment = { start: true, quote: '柚子现在开始浇花', person: '柚子', agreementId: null,
  serviceQuote: '托盘积水时请提醒她放下水壶' }

it('admits a cited temporary observation and delivers the detected behavior through DSH Outbox', async () => {
  const shadowTurns: unknown[] = []
  const shadowAgent = {
    session: { append() {} },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} } },
    followup(message: unknown) { shadowTurns.push(message) },
    cancel() {},
  }
  const host = await startObservationRuntime({ ctx: {
    sessionController: { async resolveAgent() { return { agent: shadowAgent } }, async create() {} },
    attachments: { async admitPromptContent(parts: readonly unknown[]) { return parts } },
    llm: { async resolveCallConfig(model: unknown) { return model } },
  } })
  try {
    mkdirSync(host.dataDir, { recursive: true })
    const frame = join(host.dataDir, 'sample.jpg')
    writeFileSync(frame, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    const captures: string[] = []
    const playback: string[] = []
    vi.stubGlobal('fetch', async (url: string, request?: RequestInit) => {
      if (url.endsWith('/health')) return Response.json({
        connected: true, autonomous: true, deviceId: device, observationProtocol: 1, observationEpoch: 'test:0',
      })
      if (url.endsWith('/camera/snapshot/autonomous')) {
        captures.push(url)
        return Response.json({ path: frame, bytes: 4, contentType: 'image/jpeg', capturedAt: new Date().toISOString() })
      }
      if (url.endsWith('/say/autonomous')) {
        const send = JSON.parse(String(request?.body))
        expect(send).toMatchObject({ device, text: '请放下水壶' })
        playback.push(send.id)
        return Response.json({ status: 'played' })
      }
      if (url === 'https://vision.test/v1/chat/completions') {
        const image = request?.body?.toString().includes('image_url')
        const value = image
          ? { summary: '柚子正在浇花，托盘有积水', activity: 'started', intervention: 'detected', evidenceIds: [] }
          : startAssessment
        return Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] })
      }
      throw new Error('Unexpected isolated endpoint ' + url)
    })
    host.configure()
    const result = await beginObservation(host)
    expect(result).toMatchObject({ ok: true, taskId: expect.any(String) })
    await vi.waitFor(() => expect(captures).toHaveLength(1), { timeout: 2200 })
    await vi.waitFor(async () => {
      await host.outbox.sent()
      expect(playback).toEqual(['kairos-observation-intervention:' + String(result.taskId) + '-1'])
      expect(host.outbox.status(playback[0]!)).toBe('sent')
    }, { timeout: 2200 })
    await vi.waitFor(() => expect(shadowTurns).toEqual([expect.objectContaining({
      id: 'dsh-kairos-shadow:' + String(result.taskId) + '-1',
      content: [
        expect.objectContaining({ type: 'text', text: expect.stringContaining(String(result.taskId)) }),
        { type: 'image', mediaType: 'image/jpeg', data: '/9j/2Q==' },
      ],
    })]), { timeout: 2200 })
  } finally {
    await host.close()
  }
})

it('discards a captured frame when OFF→ON happened before the model upload', async () => {
  const host = await startObservationRuntime()
  try {
    const frame = join(host.dataDir, 'sample.jpg')
    writeFileSync(frame, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    let observationEpoch = 'test:0'
    let captures = 0
    let modelUploads = 0
    const discarded: string[] = []
    vi.stubGlobal('fetch', async (url: string, request?: RequestInit) => {
      if (url.endsWith('/health')) {
        return Response.json({ connected: true, autonomous: true, deviceId: device, observationProtocol: 1, observationEpoch })
      }
      if (url.endsWith('/camera/snapshot/autonomous')) {
        captures += 1
        observationEpoch = 'test:1'
        return Response.json({ path: frame, bytes: 4, contentType: 'image/jpeg', capturedAt: new Date().toISOString(), sessionId: 'sense-test-1' })
      }
      if (url.endsWith('/observation/capture/delete')) {
        discarded.push(JSON.parse(String(request?.body)).sessionId)
        return Response.json({ ok: true })
      }
      if (url.endsWith('/chat/completions')) {
        if (request?.body?.toString().includes('image_url')) modelUploads += 1
        return Response.json({ choices: [{ message: { content: JSON.stringify(startAssessment) } }] })
      }
      throw new Error('Unexpected isolated endpoint ' + url)
    })
    host.configure()
    expect(await beginObservation(host)).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(discarded).toEqual(['sense-test-1']), { timeout: 2200 })
    expect(captures).toBe(1)
    expect(modelUploads).toBe(0)
  } finally {
    await host.close()
  }
})
