import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import OpusScript from 'opusscript'
import { expect, test, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { createDeviceGateway } from '../scripts/esp32-device-gateway.mjs'
import { qwenTtsUrl } from '../scripts/qwen-realtime-tts.mjs'
import type { RuntimeLike } from '../src/contracts.ts'
import type { KeyValueState } from '../src/data.ts'
import { registerDeviceApi, type DeviceApiHost } from '../src/device-api.ts'
import { readEsp32Health } from '../src/esp32-kind.ts'
import { createEsp32Voice } from '../src/esp32-voice.ts'
import { ObservationTasks } from '../src/observation-tasks.ts'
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
    type: 'hello', version: 2, deviceId: 'lckfb-szpi', bootId, autonomous: false, opus,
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

test('gates autonomous snapshots and cancels a capture on board OFF or host abort', async () => {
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
    const route = '/camera/snapshot/autonomous'
    const mode = async (autonomous: boolean) => {
      board.send(JSON.stringify({ type: 'state', autonomous }))
      await expect.poll(async () => (await request('/health')).data.autonomous).toBe(autonomous)
    }
    expect(await request(route, {})).toMatchObject({ status: 409, data: { status: 'disabled', retryable: false } })
    expect(frames).toHaveLength(0)
    await mode(true)
    const startEpoch = (await request('/health')).data.observationEpoch

    const withdrawn = request(route, {})
    const withdrawnId = await requested.promise
    sendPcm(board, 3, withdrawnId, jpeg)
    await mode(false)
    expect(await canceled.promise).toBe(withdrawnId)
    expect(await withdrawn).toMatchObject({ status: 409, data: { status: 'disabled', retryable: false } })
    expect(await readdir(dir)).not.toContain('perceptions')

    requested = Promise.withResolvers<number>()
    canceled = Promise.withResolvers<number>()
    await mode(true)
    expect((await request('/health')).data.observationEpoch).not.toBe(startEpoch)
    const controller = new AbortController()
    const aborted = expect(request(route, {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    const abortedId = await requested.promise
    controller.abort()
    await aborted
    expect(await canceled.promise).toBe(abortedId)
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

test('a household utterance between snapshots becomes timed evidence for the active task', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-household-turn-'))
  const values = new Map<string, unknown>()
  const state: KeyValueState = {
    get: <T>(key: string) => values.get(key) as T | undefined,
    set: (key, value) => { values.set(key, value) },
    keys: prefix => [...values.keys()].filter(key => key.startsWith(prefix)),
  }
  const tasks = new ObservationTasks(state, {
    resolveInferred: task => task.inferred,
    observe: async () => ({
      verdict: 'continue', summary: '小宇正在写作业', activity: 'started',
      observedAt: new Date().toISOString(), artifactPath: join(dir, 'current.jpg'), evidenceIds: [],
    }),
  })
  const router: string[] = []
  const runtime = { masterId: 'master', sessions: { prompt: async (_: string, __: string, content: string) => { router.push(content) } } } as unknown as RuntimeLike
  const delayed = Promise.withResolvers<Response>()
  const model = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"addressee":"household"}' } }] }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"addressee":"unknown"}' } }] }))
    .mockImplementationOnce(() => delayed.promise)
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"addressee":"device"}' } }] }))
    .mockRejectedValueOnce(new Error('Classifier unavailable'))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"addressee":"unknown","eventCorrection":"reschedule"}' } }] }))
  const transcribeAudio = vi.fn()
    .mockResolvedValueOnce({ transcript: '外婆，我来接手。' })
    .mockResolvedValueOnce({ transcript: '知道了。' })
    .mockResolvedValueOnce({ transcript: '外婆，我稍后来接手。' })
    .mockResolvedValueOnce({ transcript: 'Kairos，几点了？' })
    .mockResolvedValueOnce({ transcript: '计时还剩几分钟？' })
    .mockResolvedValueOnce({ transcript: '哦，我好像记错了，原来考试不是明天是后天。' })
  const voice = createEsp32Voice({
    dataDir: dir, state, host: runtime, observations: new ObservationStore(state), notify() {},
    perception: {
      ...createPerception({ vlmUrl: 'http://127.0.0.1:1', vlmModel: 'test-model' }, {}, model),
      transcribeAudio,
    },
    observationTasks: () => tasks,
    readDeviceHealth: () => readEsp32Health({ bridgeUrl: `http://127.0.0.1:${gateway.localAddress.port}/say` }),
  })
  const routes: Parameters<DeviceApiHost['register']>[0][] = []
  const dispose = registerDeviceApi({ register(route) { routes.push(route); return () => {} } }, runtime, {
    utterance: voice.utterance, gatewayToken: token,
  })
  const host = createServer((req, res) => {
    const route = routes.find(item => item.path === req.url)
    if (route !== undefined) void route.handler(req, res)
    else { res.statusCode = 404; res.end() }
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const { port } = host.address() as { port: number }
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    utteranceUrl: `http://127.0.0.1:${port}/kairos/api/esp32/utterance`,
  })
  try {
    const board = await connect(gateway.deviceAddress.port, () => () => {})
    const request = client(gateway.localAddress.port)
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    let observationEpoch = (await request('/health')).data.observationEpoch as string
    const start = (sourceMessageId: string) => tasks.start({
      requestId: 'homework', goal: '写作业', completionCondition: '写完作业',
      durationMinutes: 3, intervalSeconds: 5,
    }, 'lckfb-szpi', undefined, {
      conversation: 'family', sourceMessageId, personId: 'xiaoyu',
      personDescription: '小宇', activityStartCondition: '开始写作业', observationEpoch,
    })
    const task = start('chat-1')
    await tasks.tick()
    const frame = tasks.get(task.id)?.evidence[0]
    expect(frame).toMatchObject({ summary: '小宇正在写作业' })
    board.send(JSON.stringify({ type: 'speech.start', id: 34 }))
    sendPcm(board, 4, 34, Buffer.alloc(640))
    board.send(JSON.stringify({ type: 'speech.end', id: 34 }))
    await expect.poll(() => tasks.get(task.id)?.speechEvidence?.[0]).toMatchObject({
      transcript: '外婆，我来接手。', frameEvidenceId: frame!.id,
    })
    const speech = tasks.get(task.id)!.speechEvidence![0]!
    expect(Date.parse(speech.capturedAt)).toBeGreaterThanOrEqual(Date.parse(frame!.observedAt))
    expect(Date.parse(speech.endedAt)).toBeGreaterThanOrEqual(Date.parse(speech.capturedAt))
    expect(Date.parse(speech.endedAt)).toBeLessThan(Date.parse(frame!.observedAt) + 5_000)
    await expect.poll(async () => (await request('/health')).data.foregroundBusy).toBe(false)
    expect(router).toEqual([])
    board.send(JSON.stringify({ type: 'speech.start', id: 35 }))
    sendPcm(board, 4, 35, Buffer.alloc(640))
    board.send(JSON.stringify({ type: 'speech.end', id: 35 }))
    await expect.poll(() => model.mock.calls.length).toBe(2)
    await expect.poll(async () => (await request('/health')).data.foregroundBusy).toBe(false)
    expect(router).toEqual([])
    board.send(JSON.stringify({ type: 'speech.start', id: 36 }))
    sendPcm(board, 4, 36, Buffer.alloc(640))
    board.send(JSON.stringify({ type: 'speech.end', id: 36 }))
    await expect.poll(() => model.mock.calls.length).toBe(3)
    board.send(JSON.stringify({ type: 'state', autonomous: false }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(false)
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    observationEpoch = (await request('/health')).data.observationEpoch as string
    delayed.resolve(Response.json({ choices: [{ message: { content: '{"addressee":"household"}' } }] }))
    await expect.poll(() => tasks.get(task.id)?.status).toBe('cancelled')
    const newer = start('chat-2')
    board.send(JSON.stringify({ type: 'speech.start', id: 37 }))
    sendPcm(board, 4, 37, Buffer.alloc(640))
    board.send(JSON.stringify({ type: 'speech.end', id: 37 }))
    await expect.poll(() => router[0]).toContain('Kairos，几点了？')
    expect(tasks.get(task.id)?.speechEvidence).toHaveLength(1)
    expect(tasks.get(newer.id)?.speechEvidence).toBeUndefined()
    expect(await request('/health')).toMatchObject({ data: { foregroundBusy: true } })
    board.send(JSON.stringify({ type: 'speech.start', id: 38 }))
    sendPcm(board, 4, 38, Buffer.alloc(640))
    board.send(JSON.stringify({ type: 'speech.end', id: 38 }))
    await expect.poll(() => router[1]).toContain('计时还剩几分钟？')
    board.send(JSON.stringify({ type: 'speech.start', id: 39 }))
    sendPcm(board, 4, 39, Buffer.alloc(640))
    board.send(JSON.stringify({ type: 'speech.end', id: 39 }))
    await expect.poll(() => router[2]).toContain('考试不是明天是后天')
    expect(router[2]).toContain('请先确认这句话是否在向设备更正事件')
    expect(tasks.get(newer.id)?.speechEvidence).toBeUndefined()
  } finally {
    await gateway.close()
    await new Promise<void>(resolve => { host.close(() => resolve()); host.closeAllConnections() })
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('rechecks autonomous playback before dispatch, cancels it during playback, and requires its receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-autonomous-playback-'))
  const synthStarted = Promise.withResolvers<void>()
  const synthAudio = Promise.withResolvers<Buffer>()
  let syntheses = 0
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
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
    let acknowledge = false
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
        socket.send(JSON.stringify({ type: 'play.done', id: message.id, status: 'played', samples: message.samples }))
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
    const interrupted = { status: 200, data: { status: 'interrupted' } }
    expect(await playing).toMatchObject(interrupted)
    await mode(true)
    expect(await request(route, { text: 'playing', id: 'revoked-during-play' })).toMatchObject(interrupted)
    expect(starts).toBe(1)

    acknowledge = true
    expect(await request(route, { text: 'confirmed', id: 'confirmed' })).toMatchObject({
      status: 200, data: { status: 'played', samples: 320 },
    })
    expect(starts).toBe(2)
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('reconciles a late interruption receipt by delivery ID without replaying the observation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-observation-receipt-'))
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {},
    tts: () => Promise.resolve(Buffer.alloc(640)),
  })
  try {
    const media = Promise.withResolvers<number>()
    const canceled = Promise.withResolvers<number>()
    let starts = 0
    const board = await connect(gateway.deviceAddress.port, () => (payload, binary) => {
      if (binary) { media.resolve(payload.readUInt32BE(1)); return }
      const message = JSON.parse(payload.toString())
      if (message.type === 'play') starts++
      if (message.type === 'cancel') canceled.resolve(message.id)
    })
    const request = client(gateway.localAddress.port)
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    const body = { id: 'late-receipt', text: 'watching' }
    const playing = request('/say/autonomous', body).catch(error => error)
    const wire = await media.promise
    const response = await fetch(`http://127.0.0.1:${gateway.localAddress.port}/observation/playback/revoke`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: body.id }),
    })
    expect(response.status).toBe(200)
    expect(await canceled.promise).toBe(wire)
    expect(await playing).toMatchObject({ status: 502, data: { status: 'uncertain', retryable: false } })
    expect(await request('/say/autonomous', body)).toMatchObject({ status: 502, data: { status: 'uncertain' } })
    expect(starts).toBe(1)
    board.send(JSON.stringify({ type: 'play.done', id: wire, status: 'interrupted' }))
    await expect.poll(async () => (await request('/say/autonomous', body)).data.status).toBe('interrupted')
    expect(starts).toBe(1)
  } finally {
    await gateway.close()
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
