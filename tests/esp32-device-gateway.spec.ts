import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Effects } from '@upstream/app/effects.ts'
import { Outbox } from '@upstream/app/outbox.ts'
import { Store } from '@upstream/app/store.ts'
import { Commands } from '@upstream/infra/commands.ts'
import { HealthBoard } from '@upstream/infra/health.ts'
import { SettingsSchema } from '@upstream/policy.ts'
import { SourceRegistry } from '@upstream/sources/registry.ts'
import OpusScript from 'opusscript'
import { expect, test, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { createDeviceGateway } from '../scripts/esp32-device-gateway.mjs'
import { qwenTtsUrl } from '../scripts/qwen-realtime-tts.mjs'
import type { OutboundMessage, RuntimeLike } from '../src/contracts.ts'
import type { KeyValueState } from '../src/data.ts'
import { registerDeviceApi, type DeviceApiHost } from '../src/device-api.ts'
import { ESP32_KIND, esp32Kind, readEsp32Health } from '../src/esp32-kind.ts'
import { createEsp32Voice } from '../src/esp32-voice.ts'
import { JsonState } from '../src/data.ts'
import { FactStore } from '../src/facts.ts'
import { UnitStore } from '../src/units.ts'
import { EventStore } from '../src/events.ts'
import { EmergentServices } from '../src/emergent-services.ts'
import { actionFor, withReceipts } from '../src/service-delivery.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { notifyFact } from '../src/source.ts'
import { ObservationStore } from '../src/observations.ts'
import { createPerception } from '../src/perception.ts'

const token = 'a-local-test-token-20'
const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 4, 0xff, 0xd9])

test('Qwen credentials use the selected official service endpoint', () => {
  expect(qwenTtsUrl('beijing')).toBe('wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-tts-flash-realtime')
  expect(qwenTtsUrl('singapore')).toBe('wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime?model=qwen3-tts-flash-realtime')
  expect(qwenTtsUrl('qianwen')).toBe('wss://maas.qianwenaiapi.com/api-ws/v1/realtime?model=qwen3-tts-flash-realtime')
  expect(() => qwenTtsUrl('other')).toThrow('Qwen TTS endpoint')
})

function sendPcm(socket: WebSocket, type: number, id: number, bytes: Buffer) {
  const header = Buffer.alloc(5)
  header[0] = type
  header.writeUInt32BE(id, 1)
  socket.send(Buffer.concat([header, bytes]))
}

async function connect(port: number, handler: (socket: WebSocket) => (message: Buffer, binary: boolean) => void, opus = false, bootId = 'test-boot') {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/device`, { headers: { authorization: `Bearer ${token}` } })
  const hello = new Promise<void>(resolve => {
    socket.on('message', (message, isBinary) => {
      if (isBinary) return
      const ack = JSON.parse(message.toString())
      if (ack.type === 'hello.ack') {
        expect(ack.opus).toBe(opus)
        resolve()
      }
    })
  })
  socket.on('message', handler(socket))
  await once(socket, 'open')
  socket.send(JSON.stringify({
    type: 'hello', version: 2, deviceId: 'lckfb-szpi', bootId, autonomous: false, display: true, opus,
  }))
  await hello
  return socket
}

function client(port: number) {
  return async (path: string, body?: Record<string, unknown>, signal?: AbortSignal) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    })
    return { status: response.status, data: await response.json() }
  }
}

async function playbackHost(dir: string, outbox: RuntimeLike['outbox'], beforeCheck?: () => Promise<void>) {
  const state = new JsonState(join(dir, 'state.json'))
  const facts = new FactStore(state)
  const units = new UnitStore(state)
  const events = new EventStore(state)
  const model = new MemoRsiClient('http://unused.invalid')
  const plan = vi.spyOn(model, 'recordAgentDecision')
  vi.spyOn(model, 'recordTraceDecision').mockResolvedValue({ ok: true })
  vi.spyOn(model, 'delivery').mockResolvedValue({})
  vi.spyOn(model, 'recordTraceReaction').mockResolvedValue({ ok: true })
  const runtime = { outbox } as RuntimeLike
  const services = new EmergentServices({ state, facts, units, events, client: model, principal: {}, host: runtime, enabled: true })
  const host = createServer()
  registerDeviceApi({ register: ({ path, handler }) => {
    expect(path).toBe('/kairos/api/esp32/observation-authorize')
    const check: typeof handler = async (req, res) => {
      await beforeCheck?.()
      await handler(req, res)
    }
    host.on('request', check)
    return () => { host.off('request', check) }
  } }, runtime, { gatewayToken: token, playback: { state, facts, units, services } })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const url = `http://127.0.0.1:${(host.address() as {port: number}).port}/kairos/api/esp32/observation-authorize`
  async function schedule(goal: string, content = goal) {
    plan.mockResolvedValueOnce({ traceId: goal, changes: [{
      kind: 'create', value: 'yes', reason: 'test',
      definition: { goal, actor: 'test', subject: goal, condition: goal + ' present', action: 'voice',
        success: 'done', content, origin: 'agreement', recurring: false,
        evidenceIds: [goal], spec: { mode: 'once', threshold: 1, maxGapSeconds: 0, windowSeconds: 0 } },
    }] })
    await services.observe({ observationId: goal, occurredAt: new Date().toISOString(), modality: 'vision', text: goal }, '')
    const notify = vi.fn<(message: OutboundMessage) => void>()
    const action = services.actions().find(a => a.traceId === goal)!
    notifyFact({ state, notify, threads: { describe: vi.fn() } } as never, facts, facts.get(action.factId)!)
    return { ...notify.mock.calls[0]![0], serviceId: action.serviceId }
  }
  return { state, services, host, url, schedule }
}

test('authorizes live service output on the production callback path only for the bound device and current run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-autoplay-callback-'))
  const { state, services, host, url, schedule } = await playbackHost(dir, { withdraw: vi.fn() })
  const synthStarted = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Buffer>()
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    observationAuthorizationUrl: url,
    tts: async (text: string) => {
      if (text === 'second') { synthStarted.resolve(); return pending.promise }
      return Buffer.alloc(640)
    },
  })
  try {
    const request = client(gateway.localAddress.port)
    let plays = 0
    const board = await connect(gateway.deviceAddress.port, socket => (payload, binary) => {
      if (binary) return
      const message = JSON.parse(payload.toString())
      if (message.type === 'play') plays++
      if (message.type === 'play.end') socket.send(JSON.stringify({ type: 'play.done', id: message.id, status: 'played' }))
    })
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    const check = async (id: string, deviceId: string, secret = token) => fetch(url, {
      method: 'POST', headers: { 'x-kairos-token': secret }, body: JSON.stringify({ id, deviceId }),
    })
    const first = await schedule('first')
    expect((await check(first.id, 'lckfb-szpi', 'wrong')).status).toBe(401)
    expect(await (await check(first.id, 'another-board')).json()).toEqual({ authorized: false })
    expect(await (await check('unbound', 'lckfb-szpi')).json()).toEqual({ authorized: false })
    expect(await request('/say/autonomous', { id: first.id, device: 'kairos-szpi', text: 'first' })).toMatchObject({
      status: 200, data: { status: 'played' },
    })
    // A coarse queue settlement must not hide the missing receipt or block later confirmation.
    services.receipt(first.id, 'uncertain')
    services.receipt(first.id, 'channelGone')
    expect(actionFor(state, first.id)?.status).toBe('uncertain')
    services.receipt(first.id, 'played')
    expect(actionFor(state, first.id)?.deliveredAt).toBeDefined()
    expect(await (await check(first.id, 'lckfb-szpi')).json()).toEqual({ authorized: false })
    const second = await schedule('second')
    const playing = request('/say/autonomous', { id: second.id, device: 'kairos-szpi', text: 'second' })
    await synthStarted.promise
    services.command(second.serviceId, 'stop')
    pending.resolve(Buffer.alloc(640))
    expect(await playing).toMatchObject({ status: 409, data: { status: 'revoked' } })
    expect(plays).toBe(1)
  } finally {
    await gateway.close()
    await new Promise<void>(resolve => { host.close(() => resolve()); host.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  }
})

test.each(['played', 'disconnect', 'wrong samples', 'local off', 'voice interrupt', 'system revoke'])('boundary K08 · revoke A before dispatch, then deliver identical B once with %s', async outcome => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-outbox-gateway-'))
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const health = new HealthBoard()
  const effects = new Effects(store, health)
  const sources = new SourceRegistry(() => store.settings(), health)
  const commands = new Commands(() => ({ stateDir: dir }) as never, {}, new AbortController().signal)
  const outbox = new Outbox({
    store, effects, commands, sources, paused: () => false,
    onSettled: ({ messageId, status }) => { services.receipt(messageId, status) },
  })
  const checking = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const beforeCheck = vi.fn(async () => {
    checking.resolve()
    await release.promise
  })
  const { state, services, host, url, schedule } = await playbackHost(dir, outbox, beforeCheck)
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    tls: undefined, bargeInUrl: undefined, qwenTts: undefined, omniRealtime: undefined,
    observationAuthorizationUrl: url, tts: async () => Buffer.alloc(640),
  })
  try {
    const bridgeUrl = `http://127.0.0.1:${gateway.localAddress.port}/say`
    vi.stubEnv('KAIROS_ESP32_BRIDGE_URL', bridgeUrl)
    vi.stubEnv('KAIROS_DEVICE_GATEWAY_TOKEN', token)
    store.saveSettings(SettingsSchema.parse({ sources: { [ESP32_KIND]: { enabled: true, config: { bridgeUrl } } } }))
    sources.register(withReceipts(esp32Kind, state, services.receipt.bind(services)) as never)
    const request = client(gateway.localAddress.port)
    const end = Promise.withResolvers<{ id: number, samples: number }>()
    const starts: number[] = []
    const frames: number[] = []
    async function online() {
      const socket = await connect(gateway.deviceAddress.port, () => (bytes, binary) => {
        if (binary) { frames.push(bytes.readUInt32BE(1)); return }
        const message = JSON.parse(bytes.toString())
        if (message.type === 'play') starts.push(message.id)
        if (message.type === 'play.end') end.resolve(message)
      })
      socket.send(JSON.stringify({ type: 'state', autonomous: true }))
      await expect.poll(async () => (await readEsp32Health({ bridgeUrl, token })).autonomous).toBe(true)
      return socket
    }
    const board = await online()
    const a = await schedule('agreement-A', 'same words')
    outbox.send(a)
    effects.start()
    // The authorization request arrives after synthesis, before any play control or audio.
    await checking.promise
    expect(outbox.status(a.id)).toBe('pending')
    services.revoke('agreement-A')
    expect(outbox.status(a.id)).toBeUndefined()
    release.resolve()
    await outbox.sent()
    expect(outbox.status(a.id)).toBe('dropped')
    expect(actionFor(state, a.id)).toMatchObject({ cancelled: true, status: 'disabled' })
    expect([starts, frames]).toEqual([[], []])

    const b = await schedule('agreement-B', 'same words')
    const initialServiceState = services.services().find(s => s.serviceId === b.serviceId)?.state
    expect(initialServiceState).toBeDefined()
    expect(b.text).toBe(a.text)
    expect(actionFor(state, b.id)?.actionId).not.toBe(actionFor(state, a.id)?.actionId)
    outbox.send(b)
    const { id, samples } = await end.promise
    expect(samples).toBe(320)
    expect(outbox.status(b.id)).toBe('pending')
    const userInterrupted = outcome === 'local off' || outcome === 'voice interrupt'
    const receipt = JSON.stringify({ type: 'play.done', id,
      ...((userInterrupted || outcome === 'system revoke') ? { status: 'interrupted' }
        : { status: 'played', samples: outcome === 'wrong samples' ? 319 : samples }) })
    const retry = () => request('/say/autonomous', { id: b.id, text: b.text })
    if (outcome === 'disconnect') {
      const reconnected = await online()
      expect(await retry()).toMatchObject({ status: 502, data: { status: 'uncertain', retryable: false } })
      // A wire ID from another socket is insufficient evidence of playback.
      reconnected.send(receipt)
      reconnected.send(JSON.stringify({ type: 'state', autonomous: false }))
      await expect.poll(async () => (await readEsp32Health({ bridgeUrl, token })).autonomous).toBe(false)
    } else {
      board.send(JSON.stringify({ type: 'play.started', id }))
      // Capture sends speech.start before acknowledging the interruption. GPIO0
      // acknowledges the same wire ID before announcing its autonomy change.
      if (outcome === 'voice interrupt') board.send(JSON.stringify({ type: 'speech.start', id: 0x80000001 }))
      if (outcome === 'system revoke') {
        const response = await fetch(new URL('/observation/playback/revoke', bridgeUrl), {
          method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ id: b.id }),
        })
        expect(response.status).toBe(200)
      }
      board.send(receipt)
      if (outcome === 'local off') board.send(JSON.stringify({ type: 'state', autonomous: false }))
    }
    await outbox.sent()
    const expected = outcome === 'disconnect' ? 'uncertain' : outcome === 'played' ? 'played'
      : userInterrupted ? 'interrupted' : outcome === 'system revoke' ? 'cancelled' : 'failed'
    const cached = await retry()
    expect(cached).toMatchObject({ data: { id: b.id, status: expected === 'cancelled' ? 'interrupted' : expected } })
    expect(Boolean(cached.data.systemCancelled)).toBe(outcome === 'system revoke')
    outbox.send(b)
    await outbox.sent()
    expect(outbox.status(b.id)).toBe(outcome === 'played' ? 'sent' : 'dropped')
    expect(effects.pending('reply')).toBe(false)
    expect(actionFor(state, b.id)?.status).toBe(expected)
    expect(Boolean(actionFor(state, b.id)?.deliveredAt)).toBe(outcome === 'played')
    expect(Boolean(actionFor(state, b.id)?.interrupted)).toBe(userInterrupted)
    expect(actionFor(state, b.id)?.feedback).toBeUndefined()
    if (userInterrupted) expect(services.services().find(s => s.serviceId === b.serviceId)?.state).toBe(initialServiceState)
    expect(actionFor(state, a.id)?.deliveredAt).toBeUndefined()
    expect(beforeCheck).toHaveBeenCalledTimes(2)
    expect([starts, frames]).toEqual([[id], [id]])
    if (process.env.KAIROS_TEST_EVIDENCE === '1') {
      console.log('K08 ' + JSON.stringify({
        outcome, starts, frames, samples, simulatedReceipt: JSON.parse(receipt),
        messages: [a, b].map(m => ({ id: m.id, outbox: outbox.status(m.id), action: actionFor(state, m.id) })),
        pending: store.receipts.waiting().length,
      }))
    }
  } finally {
    release.resolve()
    vi.unstubAllEnvs()
    await gateway.close()
    await effects.drain()
    store.close()
    await new Promise<void>(resolve => { host.close(() => resolve()); host.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  }
})

test('Omni suppresses a bystander with stay_quiet and can play a direct turn without waiting for the host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-omni-direction-'))
  const omni = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(omni, 'listening')
  const transcripts = ['小林你等一下，我把这个留给你。', '帮我查一下明天的安排。']
  omni.on('connection', socket => {
    socket.send(JSON.stringify({ type: 'session.created', session: {} }))
    let n = 0
    socket.on('message', data => {
      const { type } = JSON.parse(data.toString())
      if (type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated' }))
      if (type === 'input_audio_buffer.commit') {
        n++
        socket.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'input_' + n }))
      }
      if (type !== 'response.create') return
      const rid = 'response_' + n
      socket.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
      if (n === 1) {
        socket.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid,
          call_id: 'call_1', name: 'stay_quiet', arguments: '{}' }))
      } else {
        socket.send(JSON.stringify({ type: 'response.audio.delta', response_id: rid, delta: Buffer.alloc(4_800, 1).toString('base64') }))
        socket.send(JSON.stringify({ type: 'response.audio_transcript.delta', response_id: rid, delta: '我帮你查。' }))
      }
      socket.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed' } }))
      socket.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'input_' + n, transcript: transcripts.shift() }))
    })
  })
  const state = new JsonState(join(dir, 'state.json'))
  const observations = new ObservationStore(state)
  const prompt = vi.fn().mockResolvedValue(undefined)
  const onUtterance = vi.fn().mockResolvedValueOnce({ directed: false }).mockResolvedValueOnce({ directed: true })
  const runtime = { masterId: 'master', sessions: { prompt } } as unknown as RuntimeLike
  const voice = createEsp32Voice({ observations, state, dataDir: dir, host: runtime, onUtterance, notify: vi.fn() })
  const host = createServer()
  registerDeviceApi({
    register: ({ handler }) => {
      host.on('request', handler)
      return () => { host.off('request', handler) }
    },
  }, runtime, { utterance: voice.utterance, gatewayToken: token })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const hostPort = (host.address() as { port: number }).port
  const omniPort = (omni.address() as { port: number }).port
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    omniRealtime: { url: `ws://127.0.0.1:${omniPort}`, apiKey: 'test-omni' },
    utteranceUrl: `http://127.0.0.1:${hostPort}/kairos/api/esp32/utterance`,
  })
  try {
    let plays = 0
    const board = await connect(gateway.deviceAddress.port, socket => (payload, binary) => {
      if (binary) return
      const message = JSON.parse(payload.toString())
      if (message.type === 'play') plays++
      if (message.type === 'play.end') socket.send(JSON.stringify({
        type: 'play.done', id: message.id, status: 'played', samples: message.samples,
      }))
    })
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    const request = client(gateway.localAddress.port)
    for (const id of [1, 2]) {
      board.send(JSON.stringify({ type: 'speech.start', id }))
      sendPcm(board, 4, id, Buffer.alloc(640))
      board.send(JSON.stringify({ type: 'speech.end', id }))
      await expect.poll(() => onUtterance.mock.calls.length).toBe(id)
      // The audible reply reserves a short follow-up window for another question.
      await expect.poll(async () => (await request('/health')).data.foregroundBusy, { timeout: 3500 }).toBe(false)
      expect(observations.list()).toHaveLength(id)
      expect(plays).toBe(id - 1)
      await expect.poll(() => prompt.mock.calls.length).toBe(id - 1)
    }
    expect(prompt.mock.calls[0]![2]).toContain('我帮你查。')
  } finally {
    await gateway.close()
    await new Promise<void>(resolve => { host.close(() => resolve()); host.closeAllConnections() })
    await new Promise<void>(resolve => omni.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})

test('isolates observation while the Host is unavailable and keeps it isolated across gateway restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-observation-isolation-'))
  const settings = {
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    tts: () => Promise.resolve(Buffer.alloc(640)),
  }
  let gateway = await createDeviceGateway(settings)
  let captureCount = 0
  const bringBoardOnline = async () => {
    const board = await connect(gateway.deviceAddress.port, socket => (payload, binary) => {
      if (binary) return
      const message = JSON.parse(payload.toString())
      if (message.type === 'sense') {
        captureCount++
        sendPcm(socket, 3, message.id, jpeg)
        socket.send(JSON.stringify({ type: 'sense.done', id: message.id, status: 'ok' }))
      }
    })
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    const request = client(gateway.localAddress.port)
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    return request
  }
  try {
    let request = await bringBoardOnline()
    const first = (await request('/health')).data
    expect(first.observationEpoch).toEqual(expect.any(String))
    expect(await request('/observation/isolation', { isolated: true })).toMatchObject({ status: 401 })
    const result = await fetch(`http://127.0.0.1:${gateway.localAddress.port}/observation/isolation`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ isolated: true }),
    })
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ observationIsolated: true })
    expect(await request('/health')).toMatchObject({ data: { observationProtocol: 1, observationIsolated: true } })
    const isolatedEpoch = (await request('/health')).data.observationEpoch
    expect(isolatedEpoch).not.toBe(first.observationEpoch)
    expect(await request('/camera/snapshot/autonomous', {})).toMatchObject({ status: 409 })
    expect(await request('/say/autonomous', { text: 'observation reminder' })).toMatchObject({ status: 409 })
    expect(captureCount).toBe(0)
    expect(await request('/camera/snapshot', {})).toMatchObject({ status: 200, data: { bytes: jpeg.length } })
    expect(captureCount).toBe(1)

    await gateway.close()
    gateway = await createDeviceGateway(settings)
    request = await bringBoardOnline()
    expect(await request('/health')).toMatchObject({ data: { observationIsolated: true } })
    expect((await request('/health')).data.observationEpoch).not.toBe(isolatedEpoch)
    expect(await request('/camera/snapshot/autonomous', {})).toMatchObject({ status: 409 })
    expect(captureCount).toBe(1)
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test.each(['/camera/snapshot/autonomous', '/camera/frame'])('gates autonomous %s and cancels capture on board OFF or host abort', async route => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-autonomous-capture-'))
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
  })
  try {
    let requested = Promise.withResolvers<number>()
    let canceled = Promise.withResolvers<number>()
    const frames: number[] = []
    const board = await connect(gateway.deviceAddress.port, () => (payload, binary) => {
      if (binary) return
      const message = JSON.parse(payload.toString())
      if (message.type === 'sense') {
        frames.push(message.id)
        requested.resolve(message.id)
      }
      if (message.type === 'cancel') canceled.resolve(message.id)
    })
    const request = client(gateway.localAddress.port)
    const input = { requireAutonomous: true }
    const mode = async (autonomous: boolean) => {
      board.send(JSON.stringify({ type: 'state', autonomous }))
      await expect.poll(async () => (await request('/health')).data.autonomous).toBe(autonomous)
    }
    expect(await request(route, input)).toMatchObject({ status: 409, data: { status: 'disabled', retryable: false } })
    expect(frames).toHaveLength(0)
    await mode(true)
    const startEpoch = (await request('/health')).data.observationEpoch

    const withdrawn = request(route, input)
    const withdrawnId = await requested.promise
    sendPcm(board, 3, withdrawnId, jpeg)
    await mode(false)
    expect(await canceled.promise).toBe(withdrawnId)
    expect(await withdrawn).toMatchObject({ status: 409, data: { status: 'disabled', retryable: false } })
    expect(await readdir(dir)).not.toContain('observations')
    expect(await readdir(dir)).not.toContain('perceptions')

    requested = Promise.withResolvers<number>()
    canceled = Promise.withResolvers<number>()
    await mode(true)
    expect((await request('/health')).data.observationEpoch).not.toBe(startEpoch)
    const controller = new AbortController()
    const aborted = expect(request(route, input, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    const abortedId = await requested.promise
    controller.abort()
    await aborted
    expect(await canceled.promise).toBe(abortedId)
    expect(await readdir(dir)).not.toContain('observations')
    expect(await readdir(dir)).not.toContain('perceptions')

    requested = Promise.withResolvers<number>()
    await mode(false)
    const direct = request('/camera/snapshot', {})
    const directId = await requested.promise
    sendPcm(board, 3, directId, jpeg)
    board.send(JSON.stringify({ type: 'sense.done', id: directId, status: 'ok' }))
    expect(await direct).toMatchObject({ status: 200, data: { bytes: jpeg.length } })
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('checks current Host authorization after synthesis before observation audio can start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-authorized-play-'))
  const synthesisStarted = Promise.withResolvers<void>()
  const synthesize = Promise.withResolvers<Buffer>()
  let authorized = true
  const checks: unknown[] = []
  const host = createServer(async (req, res) => {
    const chunks = []
    for await (const bytes of req) chunks.push(bytes)
    checks.push({ token: req.headers['x-kairos-token'], body: JSON.parse(Buffer.concat(chunks).toString()) })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ authorized }))
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const { port } = host.address() as { port: number }
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    observationAuthorizationUrl: `http://127.0.0.1:${port}/authorize`,
    tts: async (words: string) => {
      if (words === 'wait') {
        synthesisStarted.resolve()
        return synthesize.promise
      }
      return Buffer.alloc(640)
    },
  })
  try {
    let starts = 0
    let frames = 0
    const board = await connect(gateway.deviceAddress.port, socket => (payload, binary) => {
      if (binary) { frames++; return }
      const message = JSON.parse(payload.toString())
      if (message.type === 'play') starts++
      if (message.type === 'play.end') {
        socket.send(JSON.stringify({ type: 'play.done', id: message.id, status: 'played', samples: message.samples }))
      }
    })
    const request = client(gateway.localAddress.port)
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    const revoked = request('/say/autonomous', { text: 'wait', id: 'stopped-task' })
    await synthesisStarted.promise
    authorized = false
    synthesize.resolve(Buffer.alloc(640))
    expect(await revoked).toMatchObject({ status: 409, data: { status: 'revoked', retryable: false } })
    expect(checks).toEqual([{ token, body: { id: 'stopped-task', deviceId: 'lckfb-szpi' } }])
    expect([starts, frames]).toEqual([0, 0])

    authorized = true
    expect(await request('/say/autonomous', { text: 'active', id: 'valid-task' })).toMatchObject({
      status: 200, data: { status: 'played', id: 'valid-task' },
    })
    expect([starts, frames]).toEqual([1, 1])
  } finally {
    await gateway.close()
    await new Promise<void>(resolve => { host.close(() => resolve()); host.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  }
})

test('foreground Sense cancels an in-flight observation capture and observation can resume', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-observation-priority-'))
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
  })
  try {
    const firstSense = Promise.withResolvers<number>()
    const canceled = Promise.withResolvers<number>()
    let requests = 0
    const board = await connect(gateway.deviceAddress.port, socket => (payload, binary) => {
      if (binary) return
      const message = JSON.parse(payload.toString())
      if (message.type === 'cancel') canceled.resolve(message.id)
      if (message.type !== 'sense') return
      if (++requests === 1) {
        firstSense.resolve(message.id)
      } else {
        sendPcm(socket, 3, message.id, jpeg)
        socket.send(JSON.stringify({ type: 'sense.done', id: message.id, status: 'ok' }))
      }
    })
    const request = client(gateway.localAddress.port)
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    const background = request('/camera/snapshot/autonomous', {}).catch(error => error)
    const id = await firstSense.promise
    expect(await request('/camera/snapshot', {})).toMatchObject({ status: 200, data: { bytes: jpeg.length } })
    expect(await canceled.promise).toBe(id)
    expect(await background).toMatchObject({ status: 503, data: { status: 'busy', retryable: true } })
    expect(await request('/camera/snapshot/autonomous', {})).toMatchObject({ status: 200, data: { bytes: jpeg.length } })
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('isolates observation frames from ordinary captures and deletes only observation data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-observation-retention-'))
  const gateway = await createDeviceGateway({ host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {} })
  try {
    const board = await connect(gateway.deviceAddress.port, socket => (payload, binary) => {
      if (binary) return
      const message = JSON.parse(payload.toString())
      if (message.type === 'sense') {
        sendPcm(socket, 3, message.id, jpeg)
        socket.send(JSON.stringify({ type: 'sense.done', id: message.id, status: 'ok' }))
      }
    })
    const request = client(gateway.localAddress.port)
    const operator = async (path: string, body: Record<string, unknown>) => fetch(`http://127.0.0.1:${gateway.localAddress.port}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    const ordinary = (await request('/camera/snapshot', {})).data
    const observed = (await request('/camera/snapshot/autonomous', {})).data
    expect(basename(dirname(dirname(observed.path)))).toBe('observation-frames')
    expect(observed.sessionId).toBe(basename(dirname(observed.path)))
    expect(await readFile(observed.path)).toEqual(jpeg)
    expect((await operator('/observation/capture/delete', { sessionId: '../perceptions' })).status).toBe(400)
    expect((await request('/observation/capture/delete', { sessionId: observed.sessionId })).status).toBe(401)
    expect((await operator('/observation/capture/delete', { sessionId: observed.sessionId })).status).toBe(200)
    await expect(readFile(observed.path)).rejects.toMatchObject({ code: 'ENOENT' })

    const another = (await request('/camera/snapshot/autonomous', {})).data
    expect((await operator('/observation/isolation', { isolated: true })).status).toBe(200)
    await expect(readFile(another.path)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(ordinary.path)).toEqual(jpeg)
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('observation yields throughout a foreground speech turn until the reply finishes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-observation-turn-'))
  const utterance = Promise.withResolvers<{ turnId: string }>()
  const host = createServer(async (req, res) => {
    const chunks = []
    for await (const bytes of req) chunks.push(bytes)
    res.end('{}')
    utterance.resolve(JSON.parse(Buffer.concat(chunks).toString()))
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const { port } = host.address() as { port: number }
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    utteranceUrl: `http://127.0.0.1:${port}/utterance`,
    tts: () => Promise.resolve(Buffer.alloc(640)),
  })
  try {
    const board = await connect(gateway.deviceAddress.port, socket => (payload, binary) => {
      if (binary) return
      const message = JSON.parse(payload.toString())
      if (message.type === 'sense') {
        sendPcm(socket, 3, message.id, jpeg)
        socket.send(JSON.stringify({ type: 'sense.done', id: message.id, status: 'ok' }))
      }
      if (message.type === 'play.end') {
        socket.send(JSON.stringify({ type: 'play.done', id: message.id, status: 'played', samples: message.samples }))
      }
    })
    const request = client(gateway.localAddress.port)
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    board.send(JSON.stringify({ type: 'speech.start', id: 18 }))
    sendPcm(board, 4, 18, Buffer.alloc(640))
    board.send(JSON.stringify({ type: 'speech.end', id: 18 }))
    const { turnId } = await utterance.promise
    expect(await request('/health')).toMatchObject({ data: { foregroundBusy: true } })
    expect(await request('/camera/snapshot/autonomous', {})).toMatchObject({ status: 503, data: { status: 'busy' } })
    expect(await request('/say/autonomous', { text: 'background' })).toMatchObject({ status: 503, data: { status: 'busy' } })
    expect(await request('/say', { text: 'foreground reply', turnId })).toMatchObject({ status: 200, data: { status: 'played' } })
    expect(await request('/health')).toMatchObject({ data: { foregroundBusy: false } })
    expect(await request('/camera/snapshot/autonomous', {})).toMatchObject({ status: 200, data: { bytes: jpeg.length } })
  } finally {
    await gateway.close()
    await new Promise<void>(resolve => { host.close(() => resolve()); host.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  }
})

test('rechecks autonomous playback before dispatch, cancels it during playback, and requires its receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-autonomous-playback-'))
  const synthStarted = Promise.withResolvers<void>()
  const synthAudio = Promise.withResolvers<Buffer>()
  let syntheses = 0
  const bargedIn: string[] = []
  const host = createServer(async (req, res) => {
    let payload = ''
    for await (const chunk of req) payload += chunk
    bargedIn.push(JSON.parse(payload).playbackId)
    res.end('{}')
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const { port } = host.address() as { port: number }
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    bargeInUrl: `http://127.0.0.1:${port}/barge-in`,
    tts: async (text: string) => {
      syntheses++
      if (text === 'wait for synthesis') {
        synthStarted.resolve()
        return synthAudio.promise
      }
      return Buffer.alloc(640)
    },
  })
  try {
    let starts = 0
    let acknowledge: 'played' | 'interrupted' | undefined
    const played = Promise.withResolvers<number>()
    const canceled = Promise.withResolvers<number>()
    const board = await connect(gateway.deviceAddress.port, socket => (payload, binary) => {
      if (binary) return
      const message = JSON.parse(payload.toString())
      if (message.type === 'play') {
        starts++
        played.resolve(message.id)
      }
      if (message.type === 'play.end' && acknowledge) {
        socket.send(JSON.stringify({ type: 'play.done', id: message.id, status: acknowledge, samples: message.samples }))
      }
      if (message.type === 'cancel') {
        canceled.resolve(message.id)
        socket.send(JSON.stringify({ type: 'play.done', id: message.id, status: 'interrupted' }))
      }
    })
    const request = client(gateway.localAddress.port)
    const route = '/say/autonomous'
    const mode = async (autonomous: boolean) => {
      board.send(JSON.stringify({ type: 'state', autonomous }))
      await expect.poll(async () => (await request('/health')).data.autonomous).toBe(autonomous)
    }
    const disabled = { status: 409, data: { status: 'disabled', retryable: false } }
    expect(await request(route, { text: 'already off' })).toMatchObject(disabled)
    expect(syntheses).toBe(0)
    await mode(true)
    const pending = request(route, { text: 'wait for synthesis', id: 'revoked-before-play' })
    await synthStarted.promise
    await mode(false)
    await mode(true)
    synthAudio.resolve(Buffer.alloc(640))
    expect(await pending).toMatchObject(disabled)
    expect(starts).toBe(0)

    const playing = request(route, { text: 'playing', id: 'revoked-during-play' })
    const playingId = await played.promise
    await mode(false)
    expect(await canceled.promise).toBe(playingId)
    const interrupted = { status: 200, data: { status: 'interrupted', systemCancelled: true } }
    expect(await playing).toMatchObject(interrupted)
    await mode(true)
    expect(await request(route, { text: 'playing', id: 'revoked-during-play' })).toMatchObject(interrupted)
    expect(starts).toBe(1)

    acknowledge = 'played'
    expect(await request(route, { text: 'confirmed', id: 'confirmed' })).toMatchObject({
      status: 200, data: { status: 'played', samples: 320 },
    })
    expect(starts).toBe(2)
    expect(bargedIn).toEqual([])

    acknowledge = 'interrupted'
    const userInterrupted = await request(route, { text: 'user interrupted', id: 'user-barge-in' })
    expect(userInterrupted.data.status).toBe('interrupted')
    expect(userInterrupted.data.systemCancelled).toBeUndefined()
    await expect.poll(() => bargedIn).toEqual(['user-barge-in'])
  } finally {
    await gateway.close()
    await new Promise<void>(resolve => { host.close(() => resolve()); host.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  }
})

test.each(['interrupted', 'played', 'local off'])('reconciles late %s by delivery ID on the same connection without replay', async event => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-observation-receipt-'))
  const feedback: string[] = []
  const callback = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    feedback.push(JSON.parse(body).playbackId)
    res.end()
  })
  callback.listen(0, '127.0.0.1')
  await once(callback, 'listening')
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    bargeInUrl: 'http://127.0.0.1:' + (callback.address() as { port: number }).port,
    tts: () => Promise.resolve(Buffer.alloc(640)),
  })
  try {
    const end = Promise.withResolvers<number>()
    const canceled = Promise.withResolvers<number>()
    let starts = 0
    const board = await connect(gateway.deviceAddress.port, () => (payload, binary) => {
      if (binary) return
      const message = JSON.parse(payload.toString())
      if (message.type === 'play') starts++
      if (message.type === 'play.end') end.resolve(message.id)
      if (message.type === 'cancel') canceled.resolve(message.id)
    })
    const request = client(gateway.localAddress.port)
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    const body = { id: 'late-receipt', text: 'watching' }
    const playing = request('/say/autonomous', body).catch(error => error)
    const wire = await end.promise
    const status = event === 'local off' ? 'interrupted' : event
    if (event === 'local off') {
      board.send(JSON.stringify({ type: 'play.started', id: wire }))
      board.send(JSON.stringify({ type: 'state', autonomous: false }))
    } else {
      const response = await fetch(`http://127.0.0.1:${gateway.localAddress.port}/observation/playback/revoke`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ id: body.id }),
      })
      expect(response.status).toBe(200)
    }
    expect(await canceled.promise).toBe(wire)
    expect(await playing).toMatchObject({ status: 502, data: { status: 'uncertain', retryable: false } })
    expect(await request('/say/autonomous', body)).toMatchObject({ status: 502, data: { status: 'uncertain' } })
    expect(starts).toBe(1)
    board.send(JSON.stringify({ type: 'play.done', id: wire, status, samples: 320 }))
    await expect.poll(async () => (await request('/say/autonomous', body)).data)
      .toMatchObject({ status, samples: 320, ...(event === 'interrupted' ? { systemCancelled: true } : {}) })
    await expect.poll(() => feedback).toEqual(event === 'local off' ? [body.id] : [])
    expect(starts).toBe(1)
  } finally {
    await gateway.close()
    callback.closeAllConnections()
    callback.close()
    await rm(dir, { recursive: true, force: true })
  }
})

async function qwenFixture(run: (fixture: {
  request: ReturnType<typeof client>
  devicePort: number
  submit: Promise<WebSocket>
  connections: () => number
  fallbacks: () => number
}) => Promise<void>) {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(upstream, 'listening')
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-qwen-'))
  let connections = 0
  let fallbacks = 0
  const submit = new Promise<WebSocket>(resolve => upstream.on('connection', (socket, req) => {
    connections++
    expect(req.headers.authorization).toBe('Bearer test-provider-key')
    expect(req.url).toBe('/api-ws/v1/realtime?model=qwen3-tts-flash-realtime')
    let appended = false
    socket.on('message', bytes => {
      const message = JSON.parse(bytes.toString())
      expect(message.event_id).toBeTruthy()
      if (message.type === 'session.update') {
        expect(message.session).toMatchObject({ mode: 'commit', voice: 'Cherry', response_format: 'pcm', sample_rate: 16000 })
        socket.send(JSON.stringify({ type: 'session.updated', session: message.session }))
      } else if (message.type === 'input_text_buffer.append') {
        expect(message.text).toBeTruthy()
        appended = true
      } else if (message.type === 'input_text_buffer.commit') {
        expect(appended).toBe(true)
        resolve(socket)
      } else if (message.type === 'session.finish') {
        socket.send(JSON.stringify({ type: 'session.finished' }))
      }
    })
  }))
  const address = upstream.address() as { port: number }
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    qwenTts: {
      url: `ws://127.0.0.1:${address.port}/api-ws/v1/realtime?model=qwen3-tts-flash-realtime`,
      apiKey: 'test-provider-key',
    },
    tts: async () => {
      fallbacks++
      return Buffer.alloc(640, 0x42)
    },
  })
  try {
    await run({
      request: client(gateway.localAddress.port), devicePort: gateway.deviceAddress.port,
      submit, connections: () => connections, fallbacks: () => fallbacks,
    })
  } finally {
    await gateway.close()
    for (const socket of upstream.clients) socket.terminate()
    await new Promise<void>(resolve => upstream.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
}

function qwenDelta(socket: WebSocket, bytes: Buffer) {
  socket.send(JSON.stringify({ type: 'response.audio.delta', delta: bytes.toString('base64') }))
}

test.each([false, true])('Qwen sends fragmented PCM before synthesis completes and accounts for its short tail (Opus %s)', opus =>
  qwenFixture(async ({ request, devicePort, submit, connections, fallbacks }) => {
    const playedBuffers: Buffer[] = []
    const first = Promise.withResolvers<void>()
    const pcm = Buffer.alloc(3840 + 10).map((_, i) => i % 251)
    const samples = opus ? 2240 : 1925
    await connect(devicePort, device => (bytes, isBinary) => {
      if (isBinary) {
        expect(bytes[0]).toBe(opus ? 5 : 1)
        playedBuffers.push(bytes.subarray(5))
        first.resolve()
      } else {
        const event = JSON.parse(bytes.toString())
        if (event.type === 'play.end') {
          expect(event.samples).toBe(samples)
          device.send(JSON.stringify({ type: 'play.done', id: event.id, status: 'played', samples }))
        }
      }
    }, opus)
    const body = { id: 'qwen-tail', text: '请完整播报这条测试消息' }
    const playback = request('/say', body)
    const upstream = await submit
    qwenDelta(upstream, pcm.subarray(0, 311))
    qwenDelta(upstream, pcm.subarray(311, 3843))
    await first.promise
    qwenDelta(upstream, pcm.subarray(3843))
    upstream.send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }))
    expect((await playback).data).toMatchObject({ status: 'played', samples })
    expect(playedBuffers).toHaveLength(7)
    if (opus) {
      const decoder = new OpusScript(16000, 1, OpusScript.Application.VOIP)
      try {
        expect(playedBuffers.map(packet => decoder.decode(packet).length)).toEqual(Array(7).fill(640))
      } finally {
        decoder.delete()
      }
    } else {
      expect(Buffer.concat(playedBuffers)).toEqual(pcm)
    }
    expect((await request('/say', body)).data).toMatchObject({ status: 'played', samples })
    expect(connections()).toBe(1)
    expect(fallbacks()).toBe(0)
  }))

test('Qwen failure before the first playable frame falls back to Windows and records a single play', () =>
  qwenFixture(async ({ request, devicePort, submit, connections, fallbacks }) => {
    let plays = 0
    const frames: Buffer[] = []
    await connect(devicePort, device => (bytes, isBinary) => {
      if (isBinary) {
        frames.push(bytes.subarray(5))
        return
      }
      const event = JSON.parse(bytes.toString())
      if (event.type === 'play') plays++
      if (event.type === 'play.end') device.send(JSON.stringify({
        type: 'play.done', id: event.id, status: 'played', samples: event.samples,
      }))
    })
    const body = { id: 'qwen-fallback', text: '回退测试' }
    const playback = request('/say', body)
    const upstream = await submit
    qwenDelta(upstream, Buffer.alloc(200))
    upstream.send(JSON.stringify({ type: 'error', error: { code: 'server_error' } }))
    expect((await playback).data).toMatchObject({ status: 'played', samples: 320 })
    expect((await request('/say', body)).data.status).toBe('played')
    expect(plays).toBe(1)
    expect(frames).toEqual([Buffer.alloc(640, 0x42)])
    expect(connections()).toBe(1)
    expect(fallbacks()).toBe(1)
  }))

test('Qwen output arriving faster than playback drains across the PCM high-water mark', () =>
  qwenFixture(async ({ request, devicePort, submit, connections }) => {
    const frames: Buffer[] = []
    const receivedAt: number[] = []
    let plays = 0
    await connect(devicePort, device => (bytes, isBinary) => {
      if (isBinary) {
        frames.push(bytes.subarray(5))
        receivedAt.push(performance.now())
        return
      }
      const event = JSON.parse(bytes.toString())
      if (event.type === 'play') plays++
      if (event.type === 'play.end') device.send(JSON.stringify({
        type: 'play.done', id: event.id, status: 'played', samples: event.samples,
      }))
    })
    const body = { id: 'qwen-queued', text: '语音合成已进入播放队列' }
    const playing = Promise.all([request('/say', body), request('/say', body)])
    const upstream = await submit
    const pcm = Buffer.alloc(640 * 65).map((_, i) => i % 251)
    for (let offset = 0; offset < pcm.length; offset += 1200) qwenDelta(upstream, pcm.subarray(offset, offset + 1200))
    upstream.send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }))
    for (const result of await playing) expect(result.data).toMatchObject({ status: 'played', samples: pcm.length / 2 })
    expect(Buffer.concat(frames)).toEqual(pcm)
    expect(receivedAt[4] - receivedAt[0]).toBeLessThan(65)
    expect(receivedAt.at(-1)! - receivedAt[0]).toBeGreaterThan(1040)
    expect(receivedAt.at(-1)! - receivedAt[0]).toBeLessThan(1500)
    expect(plays).toBe(1)
    expect(connections()).toBe(1)
  }))

test.each(['disconnect', 'interrupt'])('Qwen %s after audio starts stops the stream and reuses the terminal receipt', stop =>
  qwenFixture(async ({ request, devicePort, submit, connections, fallbacks }) => {
    const first = Promise.withResolvers<number>()
    const canceled = Promise.withResolvers<void>()
    let plays = 0
    let frames = 0
    let endCommands = 0
    const device = await connect(devicePort, () => (bytes, isBinary) => {
      if (isBinary) {
        frames++
        first.resolve(bytes.readUInt32BE(1))
        return
      }
      const event = JSON.parse(bytes.toString())
      if (event.type === 'play') plays++
      if (event.type === 'cancel') canceled.resolve()
      if (event.type === 'play.end') endCommands++
    })
    const body = { id: 'qwen-stop', text: '请打断这段语音' }
    const playback = request('/say', body)
    const upstream = await submit
    const closed = once(upstream, 'close')
    qwenDelta(upstream, Buffer.alloc(3840))
    const playId = await first.promise
    if (stop === 'disconnect') {
      upstream.terminate()
      await canceled.promise
    } else {
      device.send(JSON.stringify({ type: 'play.done', id: playId, status: 'interrupted' }))
      // An upstream delta can race the board's interrupt frame.
      qwenDelta(upstream, Buffer.alloc(16_000))
      await closed
    }
    const expected = stop === 'disconnect' ? { status: 502, data: { status: 'failed', retryable: false } }
      : { status: 200, data: { status: 'interrupted' } }
    expect(await playback).toMatchObject(expected)
    expect(await request('/say', body)).toMatchObject(expected)
    expect(plays).toBe(1)
    expect(frames).toBeGreaterThan(0)
    expect(frames).toBeLessThanOrEqual(6)
    expect(endCommands).toBe(0)
    expect(connections()).toBe(1)
    expect(fallbacks()).toBe(0)
  }))

test('OFF blocks spontaneous audio, while authorized Sense and speech commands work and canceled playback does not restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-test-'))
  const forwarded: { authorization: string | string[] | undefined, body: Record<string, string> }[] = []
  const ingest = createServer(async (req, res) => {
    const chunks = []
    for await (const bytes of req) chunks.push(bytes)
    forwarded.push({ authorization: req.headers['x-kairos-token'], body: JSON.parse(Buffer.concat(chunks).toString()) })
    res.writeHead(200)
    res.end('{}')
  })
  ingest.listen(0, '127.0.0.1')
  await once(ingest, 'listening')
  const ingressAddress = ingest.address() as { port: number }
  const settings = {
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    utteranceUrl: `http://127.0.0.1:${ingressAddress.port}/utterance`,
    tts: () => Promise.resolve(Buffer.alloc(3200)),
  }
  let gateway = await createDeviceGateway(settings)
  let socket: WebSocket | undefined
  try {
    let plays = 0
    let playId = 0
    let playBytes = 0
    const handler = (board: WebSocket) => (bytes: Buffer, binary: boolean) => {
      if (binary) {
        expect(bytes.length).toBeLessThanOrEqual(645)
        expect(bytes.readUInt32BE(1)).toBe(playId)
        playBytes += bytes.length - 5
        if (plays === 2 && playBytes === bytes.length - 5) {
          board.send(JSON.stringify({ type: 'play.done', id: playId, status: 'interrupted' }))
          // The device screens spontaneous speech while OFF and permits a host-started spoken turn.
          board.send(JSON.stringify({ type: 'speech.start', id: 660 }))
          sendPcm(board, 4, 660, Buffer.alloc(640))
          board.send(JSON.stringify({ type: 'speech.end', id: 660 }))
        }
        return
      }
      const message = JSON.parse(bytes.toString())
      if (message.type === 'sense') {
        for (let index = 0; index < message.frames; index++) sendPcm(board, 3, message.id, jpeg)
        for (let index = 0; index < message.seconds * 50; index++) sendPcm(board, 2, message.id, Buffer.alloc(640))
        board.send(JSON.stringify({ type: 'sense.done', id: message.id, status: 'ok' }))
      }
      if (message.type === 'play') {
        plays++
        playId = message.id
        playBytes = 0
      }
      if (message.type === 'play.end') {
        expect(playBytes).toBe(3200)
        board.send(JSON.stringify({ type: 'play.done', id: message.id, status: 'played' }))
      }
    }
    let request = client(gateway.localAddress.port)
    expect((await request('/say', { text: 'Offline', id: 'delivery' })).status).toBe(503)
    socket = await connect(gateway.deviceAddress.port, handler)
    expect((await request('/health')).data).toMatchObject({ connected: true, autonomous: false })
    socket.send(JSON.stringify({ type: 'speech.start', id: 659 }))
    sendPcm(socket, 4, 659, Buffer.alloc(640))
    socket.send(JSON.stringify({ type: 'speech.end', id: 659 }))
    const sensing = await request('/sense', { device: 'kairos-szpi' })
    expect(sensing).toMatchObject({ status: 200, data: { status: 'ok', audio: { durationMs: 5000 } } })
    expect(sensing.data.frames).toHaveLength(5)
    expect(await readFile(sensing.data.frames[0].path)).toEqual(jpeg)
    expect((await readFile(sensing.data.audio.path)).subarray(0, 4).toString()).toBe('RIFF')
    expect(forwarded).toHaveLength(0)
    expect((await request('/say', { text: 'Say this once', id: 'delivery' })).data.status).toBe('played')
    expect((await request('/say', { text: 'Say this once', id: 'delivery' })).data.status).toBe('played')
    expect(plays).toBe(1)
    expect((await request('/say', { text: 'Cut me off', id: 'cut' })).data.status).toBe('interrupted')
    for (let attempt = 0; forwarded.length === 0 && attempt < 40; attempt++) await delay(25)
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]).toMatchObject({ authorization: token, body: { deviceId: 'lckfb-szpi' } })
    const speech = forwarded[0].body
    expect(speech.requestId).toBe(speech.turnId)
    expect((await readFile(speech.audioPath)).length).toBe(684)
    expect(await request('/say', { text: 'Old utterance', id: 'old', turnId: 'old-turn' })).toMatchObject({
      status: 409, data: { status: 'stale', retryable: false },
    })
    expect((await request('/say', {
      text: 'New utterance', id: 'reply', turnId: speech.turnId, deviceId: speech.deviceId,
    })).data.status).toBe('played')
    await gateway.close()
    socket = undefined
    gateway = await createDeviceGateway(settings)
    socket = await connect(gateway.deviceAddress.port, handler)
    request = client(gateway.localAddress.port)
    expect((await request('/say', { text: 'Cut me off', id: 'cut' })).data.status).toBe('interrupted')
    expect(plays).toBe(3)
  } finally {
    socket?.terminate()
    await gateway.close()
    await new Promise<void>(resolve => { ingest.close(() => resolve()); ingest.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  }
})

test('reconnecting the same ESP32 closes the old socket and completes its pending Sense as offline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-reconnect-'))
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
  })
  try {
    let entered: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const initial = await connect(gateway.deviceAddress.port, () => (bytes, isBinary) => {
      if (!isBinary && JSON.parse(bytes.toString()).type === 'sense') entered()
    })
    const closed = once(initial, 'close')
    const request = client(gateway.localAddress.port)
    const before = (await request('/health')).data.observationEpoch
    const pending = request('/sense', {})
    await started
    await connect(gateway.deviceAddress.port, socket => (bytes, isBinary) => {
      if (isBinary) return
      const message = JSON.parse(bytes.toString())
      if (message.type === 'sense') {
        sendPcm(socket, 3, message.id, jpeg)
        socket.send(JSON.stringify({ type: 'sense.done', id: message.id, status: 'ok' }))
      }
    }, false, 'test-reboot')
    await closed
    expect((await pending).data.status).toBe('offline')
    expect((await request('/health')).data).toMatchObject({ connected: true, bootId: 'test-reboot' })
    expect((await request('/health')).data.observationEpoch).not.toBe(before)
    expect((await request('/camera/snapshot', {})).data.bytes).toBe(jpeg.length)
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('playback receipts separate device time from acknowledgement latency and never log arbitrary board errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-diagnostics-'))
  const traces: Record<string, unknown>[] = []
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0,
    log: (_prefix: string, json: string) => traces.push(JSON.parse(json)),
    tts: async () => Buffer.alloc(3200),
  })
  try {
    const errors = ['ESP_ERR_TIMEOUT', 'playback sample count mismatch', 'invalid Opus audio', 'private error payload']
    let index = 0
    await connect(gateway.deviceAddress.port, socket => (data, binary) => {
      if (binary) return
      const message = JSON.parse(data.toString())
      if (message.type === 'play') socket.send(JSON.stringify({ type: 'play.started', id: message.id, clockMs: 0xfffffff0 }))
      if (message.type !== 'play.end') return
      const error = errors[index++]
      socket.send(JSON.stringify({ type: 'play.done', id: message.id, ...(error
        ? { status: 'failed', error }
        : { status: 'played', samples: message.samples, generation: 5, clockMs: 0x54 }) }))
    })
    const request = client(gateway.localAddress.port)
    for (let i = 0; i <= errors.length; i++) {
      const result = await request('/say', { text: 'private speech payload', id: 'play-test-' + i })
      expect(result.data.status).toBe(i === errors.length ? 'played' : 'failed')
    }
    const receipts = traces.filter(t => t.event === 'play.receipt')
    expect(receipts.map(t => t.error)).toEqual(['ESP_ERR_TIMEOUT', 'playback sample count mismatch', 'invalid Opus audio', 'unknown', undefined])
    expect(receipts[0]).not.toHaveProperty('durationMs')
    expect(receipts.at(-1)).toMatchObject({
      durationMs: 100, endSent: true, audioMs: 100, sentFrames: 5, sentSamples: 1600, playedSamples: 1600,
      sendMs: expect.any(Number), receiptMs: expect.any(Number), endAckMs: expect.any(Number),
    })
    expect(JSON.stringify(traces)).not.toMatch(/private speech payload|private error payload/)
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('playback rejects premature acknowledgements and sample-count mismatches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-ack-'))
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    tts: text => Promise.resolve(Buffer.alloc(text === 'Too early' ? 6400 : 3200)),
  })
  try {
    let playCount = 0
    await connect(gateway.deviceAddress.port, socket => (data, isBinary) => {
      if (isBinary) return
      const message = JSON.parse(data.toString())
      if (message.type === 'play') {
        playCount++
        if (playCount === 1) socket.send(JSON.stringify({ type: 'play.done', id: message.id, status: 'played' }))
      }
      if (message.type === 'play.end') {
        expect(message.samples).toBe(1600)
        socket.send(JSON.stringify({ type: 'play.done', id: message.id, status: 'played', samples: 320 }))
      }
    })
    const request = client(gateway.localAddress.port)
    expect(await request('/say', { text: 'Too early', id: 'early' })).toMatchObject({
      status: 502, data: { status: 'failed', retryable: false, error: 'ESP32 acknowledged playback before the end of the stream' },
    })
    expect(await request('/say', { text: 'Missing audio', id: 'short' })).toMatchObject({
      status: 502, data: { status: 'failed', retryable: false, error: 'ESP32 played 320 of 1600 samples' },
    })
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('negotiated Opus transport plays Windows speech and forwards only complete Opus turns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-opus-'))
  const forwarded: Record<string, string>[] = []
  const ingest = createServer(async (req, res) => {
    const chunks = []
    for await (const bytes of req) chunks.push(bytes)
    forwarded.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.writeHead(200)
    res.end()
  })
  ingest.listen(0, '127.0.0.1')
  await once(ingest, 'listening')
  const ingressAddress = ingest.address() as { port: number }
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    utteranceUrl: `http://127.0.0.1:${ingressAddress.port}/utterance`,
    ...(process.platform !== 'win32' ? { tts: () => Promise.resolve(Buffer.alloc(640, 0x11)) } : {}),
  })
  const encoder = new OpusScript(16_000, 1, OpusScript.Application.VOIP)
  const decoder = new OpusScript(16_000, 1, OpusScript.Application.VOIP)
  let socket: WebSocket | undefined
  try {
    let decodedBytes = 0
    let heardSignal = false
    socket = await connect(gateway.deviceAddress.port, board => (bytes, binary) => {
      if (binary) {
        expect(bytes[0]).toBe(5)
        const frame = decoder.decode(bytes.subarray(5))
        expect(frame.length).toBe(640)
        decodedBytes += frame.length
        heardSignal ||= frame.some(value => value !== 0)
        return
      }
      const message = JSON.parse(bytes.toString())
      if (message.type === 'play.end') board.send(JSON.stringify({
        type: 'play.done', id: message.id, status: 'played',
      }))
    }, true)
    const request = client(gateway.localAddress.port)
    expect((await request('/say', { text: '现在开始测试。', id: 'opus' })).data.status).toBe('played')
    expect(decodedBytes).toBeGreaterThanOrEqual(640)
    expect(heardSignal).toBe(true)
    socket.send(JSON.stringify({ type: 'state', autonomous: true }))
    for (const [id, status] of [[717, 'failed'], [718, 'ok']]) {
      socket.send(JSON.stringify({ type: 'speech.start', id }))
      sendPcm(socket, 6, Number(id), encoder.encode(Buffer.alloc(640, 0x10), 320))
      socket.send(JSON.stringify({ type: 'speech.end', id, status }))
    }
    for (let attempt = 0; forwarded.length === 0 && attempt < 40; attempt++) await delay(25)
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0].turnId).toMatch(/-718$/)
    expect((await readFile(forwarded[0].audioPath)).length).toBe(684)
  } finally {
    socket?.terminate()
    encoder.delete()
    decoder.delete()
    await gateway.close()
    await new Promise<void>(resolve => { ingest.close(() => resolve()); ingest.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  }
})

test('on-demand MJPEG video stream sends video.start/video.stop and forwards JPEG frames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-video-'))
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
  })
  const commands: Array<{ type: string; fps?: number; quality?: number }> = []
  let socket: WebSocket | undefined
  const viewerAbort = new AbortController()
  try {
    const offline = await fetch(`http://127.0.0.1:${gateway.localAddress.port}/camera/stream`)
    expect(offline.status).toBe(503)

    socket = await connect(gateway.deviceAddress.port, () => (bytes, isBinary) => {
      if (isBinary) return
      const msg = JSON.parse(bytes.toString())
      if (msg.type === 'video.start' || msg.type === 'video.stop') commands.push(msg)
    })

    const streamRes = await fetch(`http://127.0.0.1:${gateway.localAddress.port}/camera/stream?fps=15&quality=70`, {
      signal: viewerAbort.signal,
    })
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get('content-type')).toContain('multipart/x-mixed-replace')

    for (let i = 0; commands.length === 0 && i < 40; i++) await delay(20)
    expect(commands[0]).toEqual({ type: 'video.start', fps: 15, quality: 70 })

    sendPcm(socket, 7, 1, jpeg)
    const reader = streamRes.body!.getReader()
    let received = Buffer.alloc(0)
    while (!received.includes(jpeg)) {
      const { value, done } = await reader.read()
      if (done) break
      received = Buffer.concat([received, Buffer.from(value)])
    }
    expect(received.toString('latin1')).toContain('--kairos-frame')
    expect(received.includes(jpeg)).toBe(true)

    const healthRes = await fetch(`http://127.0.0.1:${gateway.localAddress.port}/health`)
    const health = await healthRes.json() as { videoStreaming: boolean; videoViewers: number }
    expect(health).toMatchObject({ videoStreaming: true, videoViewers: 1 })

    viewerAbort.abort()
    await reader.cancel().catch(() => {})
    for (let i = 0; commands.length < 2 && i < 40; i++) await delay(20)
    expect(commands[1]).toEqual({ type: 'video.stop' })
  } finally {
    viewerAbort.abort()
    socket?.terminate()
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})
