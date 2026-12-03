import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import OpusScript from 'opusscript'
import { expect, test, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { createDeviceGateway } from '../scripts/esp32-device-gateway.mjs'
import { qwenTtsUrl } from '../scripts/qwen-realtime-tts.mjs'
import { createRoomSpeakerCapture } from '../scripts/room-speaker-capture.mjs'
import { checkRoomSpeakerSetup } from '../scripts/room-speaker-source.mjs'
import { captureEsp32VisionFrame } from '../src/esp32-kind.ts'

const token = 'a-local-test-token-20'
const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 4, 0xff, 0xd9])

async function bindFixtureHttp<T>(bind: (port: number) => Promise<T>): Promise<T> {
  // An OS-assigned port can fall in Fetch's blocked-port list on Windows hosts.
  // Bind directly in the IANA dynamic range so no port is released and reclaimed.
  for (let attempt = 1; ; attempt++) {
    try {
      return await bind(randomInt(49152, 65536))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt === 8 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error
    }
  }
}

function createTestGateway(options: Parameters<typeof createDeviceGateway>[0]) {
  return bindFixtureHttp(port => createDeviceGateway({ ...options, port }))
}

function listenTestHttp(server: Server) {
  return bindFixtureHttp(async port => {
    const listening = once(server, 'listening')
    server.listen(port, '127.0.0.1')
    await listening
    return port
  })
}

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

async function connect(port: number, handler: (socket: WebSocket) => (message: Buffer, binary: boolean) => void, opus = false,
  bootId = 'test-boot', capabilities?: { audio?: boolean; roomPcmClock?: boolean }) {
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
    type: 'hello', version: 2, deviceId: 'lckfb-szpi', bootId, autonomous: false, opus, ...capabilities,
  }))
  await hello
  return socket
}

test('checks opted-in exact room audio and streaming capabilities without instructing the board to capture', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-room-preflight-'))
  const gateway = await createTestGateway({ host: '127.0.0.1', token, dataDir: dir, wsPort: 0, roomAudio: true, log: () => {} })
  const gatewayUrl = 'http://127.0.0.1:' + gateway.localAddress.port
  const baseUrl = 'http://127.0.0.1:3183'
  const deviceId = 'lckfb-szpi'
  const roomToken = 'kairos-src-' + 'x'.repeat(43)
  const initialFiles = (await readdir(dir, { recursive: true })).sort()
  const sense: unknown[] = []
  const handler = () => (bytes: Buffer, binary: boolean) => {
    if (binary) return
    const message = JSON.parse(bytes.toString())
    if (message.type === 'sense') sense.push(message)
  }
  let board
  try {
    const settings = { url: gatewayUrl, deviceId, captureSpeakerId: 'guardian', continuousAudio: true, streamAudio: true }
    const preflight = (config = settings, credential = token) => checkRoomSpeakerSetup({ baseUrl, gateway: config,
      people: [{ speakerId: 'guardian' }] }, () => roomToken, credential, (url: string, init: RequestInit) =>
      new URL(url).origin === gatewayUrl ? fetch(url, init) : Promise.resolve(Response.json({ endpointId: deviceId })))
    await expect(preflight()).resolves.toMatchObject({ ready: false, gateway: { status: 'device_disconnected' } })
    board = await connect(gateway.deviceAddress.port, handler, false, 'audio-only', { audio: true })
    await expect(preflight()).resolves.toMatchObject({ ready: false, gateway: { status: 'autonomous_disabled' } })
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await preflight()).gateway.status).toBe('clock_unavailable')
    await expect(preflight({ ...settings, continuousAudio: false, streamAudio: false }))
      .resolves.toMatchObject({ ready: true, gateway: { credential: 'authorized' } })
    board = await connect(gateway.deviceAddress.port, handler, false, 'clocked-audio', { audio: true, roomPcmClock: true })
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await preflight()).ready).toBe(true)
    await expect(preflight({ ...settings, deviceId: 'another-board' }))
      .resolves.toMatchObject({ ready: false, gateway: { status: 'different_device' } })
    await expect(preflight(settings, 'plausible-but-wrong'))
      .resolves.toMatchObject({ ready: false, gateway: { status: 'unavailable', credential: 'rejected' } })
    for (const path of [
      '/sense/room-audio-stream?deviceId=' + deviceId + '&roomPcmClock=true',
      '/sense/room-audio?deviceId=' + deviceId + '&deviceId=' + deviceId,
    ]) {
      const response = await fetch(gatewayUrl + path, { headers: { authorization: 'Bearer ' + token } })
      expect(response.status).toBe(400)
      await response.body?.cancel()
    }
    expect(sense).toEqual([])
    expect((await readdir(dir, { recursive: true })).sort()).toEqual(initialFiles)
  } finally {
    board?.terminate()
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('does not expose room audio preflight with room mode disabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-room-mode-off-'))
  const gateway = await createTestGateway({ host: '127.0.0.1', token, dataDir: dir, wsPort: 0, log: () => {} })
  try {
    const base = 'http://127.0.0.1:' + gateway.localAddress.port
    for (const route of ['/sense/room-audio', '/sense/room-audio-stream']) {
      const response = await fetch(base + route + '?deviceId=lckfb-szpi', { headers: { authorization: 'Bearer ' + token } })
      expect(response.status).toBe(404)
      await response.body?.cancel()
    }
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

function client(port: number) {
  return async (path: string, body?: Record<string, unknown>, headers?: Record<string, string>) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    return { status: response.status, data: await response.json() }
  }
}

test('scheduled vision requires an exact autonomous board and requests one frame without audio', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-vision-'))
  const gateway = await createTestGateway({ host: '127.0.0.1', token, dataDir: dir, wsPort: 0, log: () => {} })
  const captures: Array<{ frames: number; seconds: number }> = []
  let disableAfterFrame = false
  const socket = await connect(gateway.deviceAddress.port, board => (bytes, binary) => {
    if (binary) return
    const command = JSON.parse(bytes.toString())
    if (command.type !== 'sense') return
    captures.push({ frames: command.frames, seconds: command.seconds })
    sendPcm(board, 3, command.id, jpeg)
    if (disableAfterFrame) {
      board.send(JSON.stringify({ type: 'state', autonomous: false }))
      return
    }
    board.send(JSON.stringify({ type: 'sense.done', id: command.id, status: 'ok' }))
  })
  try {
    const request = client(gateway.localAddress.port)
    expect((await request('/sense/vision', { device: 'local' })).status).toBe(400)
    expect(await request('/sense/vision', { device: 'lckfb-szpi' }))
      .toMatchObject({ status: 409, data: { status: 'disabled' } })
    expect(captures).toEqual([])
    socket.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    const result = await request('/sense/vision', { device: 'lckfb-szpi' })
    expect(result).toMatchObject({ status: 200, data: { status: 'ok', audio: null, deviceId: 'lckfb-szpi' } })
    expect(captures).toEqual([{ frames: 1, seconds: 0 }])
    expect(await readFile(result.data.frames[0].path)).toEqual(jpeg)
    disableAfterFrame = true
    expect(await request('/sense/vision', { device: 'lckfb-szpi' }))
      .toMatchObject({ status: 409, data: { status: 'disabled' } })
  } finally {
    socket.terminate()
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('streaming vision returns one authenticated in-memory frame and discards interrupted or malformed captures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-vision-frame-'))
  const gateway = await createTestGateway({ host: '127.0.0.1', token, dataDir: dir, wsPort: 0, log: () => {} })
  const captures: Array<{ id: number; frames: number; seconds: number }> = []
  const cancellations: number[] = []
  let scenario: 'ok' | 'missing' | 'invalid' | 'duplicate' | 'audio' | 'partial' | 'interrupted' | 'disabled' | 'aborted' = 'ok'
  const socket = await connect(gateway.deviceAddress.port, board => (bytes, binary) => {
    if (binary) return
    const command = JSON.parse(bytes.toString())
    if (command.type === 'cancel') {
      cancellations.push(command.id)
      return
    }
    if (command.type !== 'sense') return
    captures.push({ id: command.id, frames: command.frames, seconds: command.seconds })
    if (scenario !== 'missing') {
      sendPcm(board, 3, command.id, scenario === 'invalid' ? jpeg.subarray(0, -2) : jpeg)
    }
    if (scenario === 'duplicate') sendPcm(board, 3, command.id, jpeg)
    if (scenario === 'audio') sendPcm(board, 2, command.id, Buffer.alloc(640))
    if (scenario === 'disabled') board.send(JSON.stringify({ type: 'state', autonomous: false }))
    if (scenario === 'disabled' || scenario === 'aborted') return
    board.send(JSON.stringify({ type: 'sense.done', id: command.id,
      status: scenario === 'partial' || scenario === 'interrupted' ? scenario : 'ok' }))
  })
  try {
    const url = `http://127.0.0.1:${gateway.localAddress.port}/sense/vision-frame`
    const post = (body: Record<string, string> = { deviceId: 'lckfb-szpi' }, auth = token, signal?: AbortSignal) => fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(auth && { authorization: `Bearer ${auth}` }) },
      body: JSON.stringify(body), signal,
    })
    const reject = async (response: Response, status: number, result: string) => {
      expect(response.status).toBe(status)
      expect(response.headers.get('x-kairos-source-event-id')).toBeNull()
      expect(await response.json()).toMatchObject({ ok: false, status: result })
    }
    await reject(await post(undefined, ''), 401, 'unauthorized')
    await reject(await post(undefined, 'wrong'), 401, 'unauthorized')
    await reject(await post({ device: 'lckfb-szpi' }), 400, 'invalid')
    await reject(await post({ deviceId: 'lckfb-szpi', seconds: '1' }), 400, 'invalid')
    await reject(await post({ deviceId: 'local' }), 400, 'invalid')
    await reject(await post({ deviceId: 'other-camera' }), 503, 'offline')
    await reject(await post(), 409, 'disabled')
    expect(captures).toHaveLength(0)

    const enable = async () => {
      socket.send(JSON.stringify({ type: 'state', autonomous: true }))
      await expect.poll(async () => (await client(gateway.localAddress.port)('/health')).data.autonomous).toBe(true)
    }
    await enable()
    const result = await post()
    expect(result.status).toBe(200)
    expect(result.headers.get('content-type')).toBe('image/jpeg')
    expect(result.headers.get('content-length')).toBe(String(jpeg.length))
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(result.headers.get('x-kairos-device-id')).toBe('lckfb-szpi')
    expect(result.headers.get('x-kairos-source-event-id')).toMatch(/^sense-/)
    expect(Number.isFinite(Date.parse(result.headers.get('x-kairos-captured-from')!))).toBe(true)
    expect(result.headers.get('x-kairos-captured-to')).toBeNull()
    expect(Buffer.from(await result.arrayBuffer())).toEqual(jpeg)
    expect(captures).toMatchObject([{ frames: 1, seconds: 0 }])

    for (const broken of ['missing', 'invalid', 'duplicate', 'audio', 'partial'] as const) {
      scenario = broken
      await reject(await post(), 502, 'failed')
    }
    scenario = 'interrupted'
    await reject(await post(), 409, 'interrupted')
    scenario = 'disabled'
    await reject(await post(), 409, 'disabled')
    await expect.poll(() => cancellations).toContain(captures.at(-1)!.id)
    await enable()

    scenario = 'aborted'
    const count = captures.length
    const controller = new AbortController()
    const pending = post(undefined, token, controller.signal).catch(error => error)
    await expect.poll(() => captures.length).toBe(count + 1)
    controller.abort()
    expect(await pending).toMatchObject({ name: 'AbortError' })
    await expect.poll(() => cancellations).toContain(captures.at(-1)!.id)
    scenario = 'ok'
    const final = await post()
    expect(final.status).toBe(200)
    expect(Buffer.from(await final.arrayBuffer())).toEqual(jpeg)
    expect(await readdir(dir)).not.toContain('perceptions')
  } finally {
    socket.terminate()
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('room audio and scheduled vision share a board and recheck authorization before retrying', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-camera-room-audio-'))
  const gateway = await createTestGateway({ host: '127.0.0.1', token, dataDir: dir, wsPort: 0,
    roomAudio: true, log: () => {},
  })
  const captures: Array<{ id: number; frames: number; seconds: number }> = []
  const board = await connect(gateway.deviceAddress.port, () => (bytes, binary) => {
    if (binary) return
    const message = JSON.parse(bytes.toString())
    if (message.type === 'sense') captures.push(message)
  })
  const gatewayUrl = `http://127.0.0.1:${gateway.localAddress.port}`
  const baseUrl = 'http://127.0.0.1:3183'
  const deviceId = 'lckfb-szpi'
  const approveCapture = vi.fn(() => Response.json({ endpointId: deviceId }))
  const submit = vi.fn(async () => ({ status: 'queued' }))
  const room = createRoomSpeakerCapture({ baseUrl, gatewayUrl, gatewayToken: token,
    captureToken: 'kairos-src-' + 'x'.repeat(43), deviceId, seconds: 2, source: { submit },
    fetchImpl: (url: string, options: RequestInit) =>
      String(url).startsWith(baseUrl + '/') ? Promise.resolve(approveCapture()) : fetch(url, options),
  })
  const firstAudio = new AbortController()
  const secondAudio = new AbortController()
  const visionSignal = AbortSignal.timeout(4_000)
  const visionOptions = { bridgeUrl: gatewayUrl + '/say', token, deviceId, signal: visionSignal }
  try {
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await client(gateway.localAddress.port)('/health')).data.autonomous).toBe(true)

    const beforeImage = room.sample({ signal: firstAudio.signal }).catch((error: unknown) => error)
    await expect.poll(() => captures.length).toBe(1)
    expect(captures[0]).toMatchObject({ frames: 0, seconds: 2 })
    const stillApproved = vi.fn(() => true)
    const pendingImage = captureEsp32VisionFrame({ ...visionOptions, current: stillApproved })
    await expect.poll(() => stillApproved.mock.calls.length).toBeGreaterThan(1)
    expect(captures).toHaveLength(1)
    sendPcm(board, 2, captures[0]!.id, Buffer.alloc(64_000))
    board.send(JSON.stringify({ type: 'sense.done', id: captures[0]!.id, status: 'ok' }))
    expect(await beforeImage).toEqual({ status: 'queued' })
    await expect.poll(() => captures.length).toBe(2)
    const image = captures[1]!
    expect(image).toMatchObject({ frames: 1, seconds: 0 })
    await expect(room.sample({})).resolves.toEqual({ status: 'busy' })
    expect(approveCapture).toHaveBeenCalledTimes(3)
    expect(captures).toHaveLength(2)
    sendPcm(board, 3, image.id, jpeg)
    board.send(JSON.stringify({ type: 'sense.done', id: image.id, status: 'ok' }))
    expect(Buffer.from((await pendingImage)!.bytes)).toEqual(jpeg)

    const resumedAudio = room.sample({ signal: secondAudio.signal }).catch((error: unknown) => error)
    await expect.poll(() => captures.length).toBe(3)
    expect(approveCapture).toHaveBeenCalledTimes(4)
    const revoked = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    await expect(captureEsp32VisionFrame({ ...visionOptions, current: revoked })).resolves.toBeUndefined()
    expect(revoked).toHaveBeenCalledTimes(2)
    expect(captures).toHaveLength(3)
    secondAudio.abort()
    expect(await resumedAudio).toMatchObject({ message: 'Room audio capture failed' })
    expect(submit).toHaveBeenCalledOnce()
  } finally {
    firstAudio.abort()
    secondAudio.abort()
    board.terminate()
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('vision bursts return exactly two or three time-ordered complete JPEGs from one autonomous session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-vision-burst-'))
  const gateway = await createTestGateway({ host: '127.0.0.1', token, dataDir: dir, wsPort: 0, log: () => {} })
  const captures: Array<{ id: number; frames: number; seconds: number }> = []
  const board = await connect(gateway.deviceAddress.port, () => (bytes, binary) => {
    if (binary) return
    const command = JSON.parse(bytes.toString())
    if (command.type === 'sense') captures.push(command)
  })
  let replacement: WebSocket | undefined
  try {
    const request = client(gateway.localAddress.port)
    const post = (frames: number, deviceId = 'lckfb-szpi') =>
      request('/sense/vision-frame', { deviceId, frames }, { authorization: 'Bearer ' + token })
    const done = (id: number) => board.send(JSON.stringify({ type: 'sense.done', id, status: 'ok' }))
    const start = async (frames: number) => {
      const count = captures.length
      const response = post(frames)
      await expect.poll(() => captures.length).toBe(count + 1)
      const { id } = captures.at(-1)!
      expect(captures.at(-1)).toMatchObject({ frames, seconds: 0 })
      return { id, response }
    }

    expect((await post(1)).status).toBe(400)
    expect((await post(4)).status).toBe(400)
    expect((await post(2, 'other-board')).status).toBe(503)
    expect((await post(2)).status).toBe(409)
    expect(captures).toEqual([])
    board.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)

    const inputs = [1, 2, 3].map(number => Buffer.from([0xff, 0xd8, number, 0xff, 0xd9]))
    for (const frameCount of [2, 3]) {
      const previous = captures.length
      const response = fetch('http://127.0.0.1:' + gateway.localAddress.port + '/sense/vision-frame', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ deviceId: 'lckfb-szpi', frames: frameCount }),
      })
      await expect.poll(() => captures.length).toBe(previous + 1)
      const { id } = captures.at(-1)!
      expect(captures.at(-1)).toMatchObject({ frames: frameCount, seconds: 0 })
      for (const frame of inputs.slice(0, frameCount)) {
        sendPcm(board, 3, id, frame)
        await delay(20)
      }
      done(id)
      const result = await response
      expect(result.status).toBe(200)
      const body = await result.text()
      const { frames } = JSON.parse(body)
      expect(result.headers.get('content-type')).toBe('application/json')
      expect(result.headers.get('content-length')).toBe(String(Buffer.byteLength(body)))
      expect(result.headers.get('cache-control')).toBe('no-store')
      expect(result.headers.get('x-kairos-device-id')).toBe('lckfb-szpi')
      expect(result.headers.get('x-kairos-source-event-id')).toMatch(/^sense-/)
      expect(frames.map((frame: { jpegBase64: string }) => Buffer.from(frame.jpegBase64, 'base64')))
        .toEqual(inputs.slice(0, frameCount))
      expect(result.headers.get('x-kairos-captured-from')).toBe(frames[0].capturedAt)
      expect(result.headers.get('x-kairos-captured-to')).toBe(frames.at(-1).capturedAt)
      for (let index = 1; index < frames.length; index++) {
        expect(Date.parse(frames[index].capturedAt)).toBeGreaterThan(Date.parse(frames[index - 1].capturedAt))
      }
    }

    const partial = await start(2)
    sendPcm(board, 3, partial.id, jpeg)
    done(partial.id)
    expect(await partial.response).toMatchObject({ status: 502, data: { status: 'failed' } })

    for (const broken of ['extra frame', 'ambiguous time', 'audio'] as const) {
      const capture = await start(2)
      if (broken === 'ambiguous time') vi.useFakeTimers({ toFake: ['Date'] })
      try {
        sendPcm(board, 3, capture.id, jpeg)
        await delay(20)
        sendPcm(board, 3, capture.id, jpeg)
        if (broken === 'extra frame') sendPcm(board, 3, capture.id, jpeg)
        if (broken === 'audio') sendPcm(board, 2, capture.id, Buffer.alloc(640))
        done(capture.id)
        expect(await capture.response).toMatchObject({ status: 502, data: { status: 'failed' } })
      } finally {
        vi.useRealTimers()
      }
    }

    const switched = await start(2)
    sendPcm(board, 3, switched.id, jpeg)
    replacement = await connect(gateway.deviceAddress.port, () => () => {}, false, 'replacement')
    sendPcm(replacement, 3, switched.id, jpeg)
    expect(await switched.response).toMatchObject({ status: 503, data: { status: 'offline' } })
    expect(await readdir(dir)).not.toContain('perceptions')
  } finally {
    replacement?.terminate()
    board.terminate()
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
}) => Promise<void>, roomAudio = false, utteranceUrl?: string) {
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
  const gateway = await createTestGateway({
    host: '127.0.0.1', token, dataDir: dir, wsPort: 0, roomAudio, utteranceUrl, log: () => {},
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

const playbackCheckPath = '/kairos/api/memory-v2/esp32-playback-check'
const playbackProof = 'd'.repeat(64)

async function withPlaybackAuthorization(
  authorize: (body: unknown) => number | Promise<number>,
  run: (utteranceUrl: string, requests: unknown[]) => Promise<void>,
) {
  const requests: unknown[] = []
  const server = createServer(async (req, res) => {
    expect(req.url).toBe(playbackCheckPath)
    expect(req.method).toBe('POST')
    expect(req.headers['x-kairos-token']).toBe(token)
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString())
    requests.push(body)
    res.writeHead(await authorize(body)).end()
  })
  const port = await listenTestHttp(server)
  try {
    await run('http://127.0.0.1:' + port + '/synthetic-utterance', requests)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
}

test('checks guarded Qwen playback after audio buffering and never plays or falls back when denied', () => {
  const response = Promise.withResolvers<number>()
  return withPlaybackAuthorization(() => response.promise, async (utteranceUrl, checks) => {
    await qwenFixture(async ({ request, devicePort, submit, fallbacks }) => {
      const commands: string[] = []
      const device = await connect(devicePort, () => (message, isBinary) => {
        commands.push(isBinary ? 'pcm' : JSON.parse(message.toString()).type)
      })
      try {
        const body = { id: 'guarded-qwen', device: 'lckfb-szpi', text: '撤回后保持静默', roomPlaybackCheck: playbackProof }
        const playback = request('/say', body)
        const upstream = await submit
        expect(checks).toEqual([])
        qwenDelta(upstream, Buffer.alloc(3840))
        await expect.poll(() => checks.length).toBe(1)
        expect(checks).toEqual([{ id: body.id, deviceId: body.device, proof: playbackProof }])
        expect(commands).toEqual(['hello.ack'])
        expect(await request('/say', { ...body, roomPlaybackCheck: undefined }))
          .toMatchObject({ status: 409, data: { status: 'stale', retryable: false } })
        response.resolve(403)
        expect(await playback).toMatchObject({ status: 409, data: { status: 'stale', retryable: false } })
        expect(commands).toEqual(['hello.ack'])
        expect(fallbacks()).toBe(0)
      } finally {
        response.resolve(403)
        device.close()
      }
    }, false, utteranceUrl)
  })
})

test('checks guarded room recall after local synthesis and reuses the durable played receipt', () => {
  const response = Promise.withResolvers<number>()
  return withPlaybackAuthorization(() => response.promise, async (utteranceUrl, checks) => {
    await qwenFixture(async ({ request, devicePort, connections, fallbacks }) => {
      const commands: string[] = []
      const device = await connect(devicePort, socket => (message, isBinary) => {
        if (isBinary) {
          commands.push('pcm')
          return
        }
        const event = JSON.parse(message.toString())
        commands.push(event.type)
        if (event.type === 'play.end') socket.send(JSON.stringify({
          type: 'play.done', id: event.id, status: 'played', samples: event.samples,
        }))
      })
      try {
        device.send(JSON.stringify({ type: 'state', autonomous: true }))
        await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
        const body = { id: 'kairos-room-recall:' + 'f'.repeat(64), device: 'lckfb-szpi', text: '请读记录',
          expiresAt: new Date(Date.now() + 30_000).toISOString(), roomPlaybackCheck: playbackProof }
        const auth = { 'x-kairos-token': token }
        expect((await request('/say/room-memory', { ...body, roomPlaybackCheck: 'invalid' }, auth)).status).toBe(400)
        expect(fallbacks()).toBe(0)
        const playback = request('/say/room-memory', body, auth)
        await expect.poll(() => checks.length).toBe(1)
        expect(checks).toEqual([{ id: body.id, deviceId: body.device, proof: playbackProof }])
        expect(fallbacks()).toBe(1)
        expect(commands).toEqual(['hello.ack'])
        response.resolve(204)
        expect(await playback).toMatchObject({ status: 200, data: { status: 'played' } })
        expect(await request('/say/room-memory', body, auth)).toMatchObject({ status: 200, data: { status: 'played' } })
        expect(commands).toEqual(['hello.ack', 'play', 'pcm', 'play.end'])
        expect(fallbacks()).toBe(1)
        expect(connections()).toBe(0)
        await delay(550)
        expect(checks).toHaveLength(1)
      } finally {
        response.resolve(403)
        device.close()
      }
    }, true, utteranceUrl)
  })
})

test('revokes guarded Qwen playback while the board is still receiving audio', () => {
  let requests = 0
  const recheck = Promise.withResolvers<number>()
  return withPlaybackAuthorization(() => ++requests === 1 ? 204 : recheck.promise, async (utteranceUrl, checks) => {
    await qwenFixture(async ({ request, devicePort, submit, fallbacks }) => {
      const commands: Array<{ type: string; id?: number }> = []
      const device = await connect(devicePort, () => (bytes, isBinary) => {
        commands.push(isBinary ? { type: 'pcm' } : JSON.parse(bytes.toString()))
      })
      try {
        const body = { id: 'guarded-qwen-revoked', device: 'lckfb-szpi', text: '撤回后停止播报',
          roomPlaybackCheck: playbackProof }
        const playing = request('/say', body)
        const upstream = await submit
        qwenDelta(upstream, Buffer.alloc(3840))
        await expect.poll(() => commands.some(command => command.type === 'pcm')).toBe(true)
        await expect.poll(() => checks.length).toBe(2)
        await delay(525)
        expect(checks).toHaveLength(2)
        expect(commands.map(command => command.type)).not.toContain('play.end')
        recheck.resolve(403)
        expect(await playing).toMatchObject({ status: 200, data: { status: 'interrupted' } })
        await expect.poll(() => commands.find(command => command.type === 'cancel')?.id)
          .toBe(commands.find(command => command.type === 'play')?.id)
        expect(fallbacks()).toBe(0)
        expect(await request('/say', body)).toMatchObject({ status: 200, data: { status: 'interrupted' } })
        expect(checks).toHaveLength(2)
        expect(commands.filter(command => command.type === 'play')).toHaveLength(1)
      } finally {
        recheck.resolve(403)
        device.close()
      }
    }, false, utteranceUrl)
  })
})

test.each(['denied', 'unavailable', 'expired'] as const)(
  'stops guarded room playback after play.end when authorization is %s', async reason => {
    let requests = 0
    await withPlaybackAuthorization(() => {
      if (++requests === 1 || reason === 'expired') return 204
      return reason === 'denied' ? 403 : new Promise<number>(() => {})
    }, async (utteranceUrl, checks) => {
      await qwenFixture(async ({ request, devicePort, connections, fallbacks }) => {
        const commands: Array<{ type: string; id?: number }> = []
        const boardEnded = Promise.withResolvers<void>()
        const device = await connect(devicePort, () => (bytes, isBinary) => {
          const command = isBinary ? { type: 'pcm' } : JSON.parse(bytes.toString())
          commands.push(command)
          // Receiving play.end does not prove that the board has drained its audio buffers.
          if (command.type === 'play.end') boardEnded.resolve()
        })
        try {
          device.send(JSON.stringify({ type: 'state', autonomous: true }))
          await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
          const body = { id: 'kairos-room-recall:' + 'e'.repeat(64), device: 'lckfb-szpi', text: '播报时检查权限',
            expiresAt: new Date(Date.now() + (reason === 'expired' ? 750 : 30_000)).toISOString(),
            roomPlaybackCheck: playbackProof }
          const auth = { 'x-kairos-token': token }
          const playing = request('/say/room-memory', body, auth)
          await boardEnded.promise
          expect(commands.map(command => command.type)).toEqual(['hello.ack', 'play', 'pcm', 'play.end'])
          expect(await playing).toMatchObject({ status: 502, data: { status: 'interrupted' } })
          await expect.poll(() => commands.find(command => command.type === 'cancel')?.id)
            .toBe(commands.find(command => command.type === 'play')?.id)
          expect(await request('/say/room-memory', body, auth)).toMatchObject({ status: 502, data: { status: 'interrupted' } })
          expect(checks).toHaveLength(2)
          expect(connections()).toBe(0)
          expect(fallbacks()).toBe(1)
        } finally {
          device.close()
        }
      }, true, utteranceUrl)
    })
  },
)

test('refuses a guarded room playback when the configured utterance origin is not loopback', () =>
  qwenFixture(async ({ request, devicePort }) => {
    const commands: string[] = []
    const device = await connect(devicePort, () => (message, isBinary) => {
      commands.push(isBinary ? 'pcm' : JSON.parse(message.toString()).type)
    })
    try {
      device.send(JSON.stringify({ type: 'state', autonomous: true }))
      await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
      const body = { id: 'kairos-room-recall:' + 'c'.repeat(64), device: 'lckfb-szpi', text: '设备不可用时保持静默',
        expiresAt: new Date(Date.now() + 30_000).toISOString(), roomPlaybackCheck: playbackProof }
      expect(await request('/say/room-memory', body, { 'x-kairos-token': token }))
        .toMatchObject({ status: 503, data: { status: 'offline', retryable: true } })
      expect(commands).toEqual(['hello.ack'])
    } finally {
      device.close()
    }
  }, true, 'http://192.0.2.17:81/not-a-loopback-origin'))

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

test('room memory playback is unavailable unless room audio is enabled', () =>
  qwenFixture(async ({ request, connections, fallbacks }) => {
    const body = { id: 'kairos-room-recall:' + 'a'.repeat(64), device: 'lckfb-szpi', text: '作业记录',
      expiresAt: new Date(Date.now() + 30_000).toISOString() }
    expect((await request('/say/room-memory', body, { 'x-kairos-token': token })).status).toBe(404)
    expect(connections()).toBe(0)
    expect(fallbacks()).toBe(0)
  }))

test('room memory playback uses only local synthesis for the exact authorized autonomous board', () =>
  qwenFixture(async ({ request, devicePort, connections, fallbacks }) => {
    const frames: Buffer[] = []
    const device = await connect(devicePort, socket => (bytes, isBinary) => {
      if (isBinary) {
        frames.push(bytes.subarray(5))
        return
      }
      const event = JSON.parse(bytes.toString())
      if (event.type === 'play.end') socket.send(JSON.stringify({
        type: 'play.done', id: event.id, status: 'played', samples: event.samples,
      }))
    })
    const path = '/say/room-memory'
    const body = { id: 'kairos-room-recall:' + 'b'.repeat(64), device: 'lckfb-szpi', text: '作业记录',
      expiresAt: new Date(Date.now() + 30_000).toISOString() }
    const auth = { 'x-kairos-token': token }
    expect((await request(path, body)).status).toBe(401)
    expect((await request(path, body, { 'x-kairos-token': 'invalid' })).status).toBe(401)
    expect((await request(path, body, auth)).status).toBe(409)
    device.send(JSON.stringify({ type: 'state', autonomous: true }))
    await expect.poll(async () => (await request('/health')).data.autonomous).toBe(true)
    expect((await request(path, { ...body, device: 'local' }, auth)).status).toBe(409)
    expect((await request(path, { ...body, device: 'other-board' }, auth)).status).toBe(409)
    expect((await request('/say', body, auth)).status).toBe(400)
    expect(fallbacks()).toBe(0)
    expect(frames).toEqual([])
    expect(await request(path, body, auth)).toMatchObject({
      status: 200, data: { ok: true, status: 'played', samples: 320 },
    })
    expect(frames).toEqual([Buffer.alloc(640, 0x42)])
    expect(fallbacks()).toBe(1)
    expect(connections()).toBe(0)
  }, true))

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
  const ingressPort = await listenTestHttp(ingest)
  const settings = {
    host: '127.0.0.1', token, dataDir: dir, wsPort: 0, log: () => {},
    utteranceUrl: `http://127.0.0.1:${ingressPort}/utterance`,
    tts: () => Promise.resolve(Buffer.alloc(3200)),
  }
  let gateway = await createTestGateway(settings)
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
    gateway = await createTestGateway(settings)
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
  const gateway = await createTestGateway({
    host: '127.0.0.1', token, dataDir: dir, wsPort: 0, log: () => {},
  })
  try {
    let entered: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const initial = await connect(gateway.deviceAddress.port, () => (bytes, isBinary) => {
      if (!isBinary && JSON.parse(bytes.toString()).type === 'sense') entered()
    })
    const closed = once(initial, 'close')
    const request = client(gateway.localAddress.port)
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
    expect((await request('/camera/snapshot', {})).data.bytes).toBe(jpeg.length)
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('playback rejects premature acknowledgements and sample-count mismatches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-ack-'))
  const gateway = await createTestGateway({
    host: '127.0.0.1', token, dataDir: dir, wsPort: 0, log: () => {},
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
  const ingressPort = await listenTestHttp(ingest)
  const gateway = await createTestGateway({
    host: '127.0.0.1', token, dataDir: dir, wsPort: 0, log: () => {},
    utteranceUrl: `http://127.0.0.1:${ingressPort}/utterance`,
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
