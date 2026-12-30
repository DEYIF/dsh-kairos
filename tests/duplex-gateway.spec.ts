import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import OpusScript from 'opusscript'
import jpeg from 'jpeg-js'
import WebSocket, { WebSocketServer } from 'ws'
import { expect, test, vi } from 'vitest'
import { createDeviceGateway } from '../scripts/esp32-device-gateway.mjs'
import { createDeviceMedia, createVideoAssembler, rectifyJpeg } from '../scripts/device-media.mjs'
import { createWeatherQuery } from '../scripts/duplex-weather.mjs'
import { createDuplexToolRunner, inspectView } from '../scripts/duplex-tools.mjs'

const jpegBytes = Buffer.from([255, 216, 0, 1, 2, 255, 217])
const token = 'ephemeral-duplex-lab-credential'
const host = '127.0.0.1'
type Item = Record<string, any>

function control(socket: WebSocket, type: string, fields: Item = {}) {
  socket.send(JSON.stringify({ type, ...fields }))
}

function media(socket: WebSocket, type: number, seq: number, bytes: Buffer, time?: number) {
  const extra = time === undefined ? 5 : 9
  const h = Buffer.alloc(extra)
  h[0] = type
  h.writeUInt32BE(seq, 1)
  if (time !== undefined) h.writeUInt32BE(time, 5)
  socket.send(Buffer.concat([h, bytes]))
}

function piece(sequence: number, time: number, total: number, offset: number, data: Buffer) {
  const header = Buffer.alloc(13)
  header[0] = 10
  header.writeUInt32BE(sequence, 1)
  header.writeUInt32BE(time, 5)
  header.writeUInt16BE(total, 9)
  header.writeUInt16BE(offset, 11)
  return Buffer.concat([header, data])
}

// Use a temporary, in-memory keypair. Never load real device credentials or
// bypass certificate validation, even when the gateway and board are local.
function loopbackTls() {
  let openssl = 'openssl'
  if (process.platform === 'win32' && spawnSync(openssl, ['version']).error) {
    const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' })
    if (git.status === 0) openssl = resolve(git.stdout.trim(), '../../../usr/bin/openssl.exe')
  }
  const result = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', '-', '-out', '-'], { encoding: 'utf8' })
  if ((result.error as NodeJS.ErrnoException)?.code === 'ENOENT') return
  const index = result.stdout?.indexOf('-----BEGIN CERTIFICATE-----')
  if (result.status !== 0 || !(index > 0)) throw new Error('Unable to generate a temporary loopback TLS certificate')
  return { key: result.stdout.slice(0, index), cert: result.stdout.slice(index) }
}

async function setup(standalone = false, singleSocket = false, {
  videoChunks = false, videoDisabled = false, transport = '', receiptError = '',
  expectedTransport = 'auto', tls = undefined as ReturnType<typeof loopbackTls>,
  holdFirstReceipt = false, harnessResult = undefined as Item | undefined,
  lookupResult = undefined as Item | undefined,
  runResult = undefined as ((request: Item) => Item) | undefined,
  authorization = undefined as Promise<boolean> | undefined,
} = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'duplex-gateway-test-'))
  const omni = new WebSocketServer({ host, port: 0 })
  await once(omni, 'listening')
  const messages: Item[] = []
  const traces: Item[] = []
  const peers: WebSocket[] = []
  const ingress: Item[] = []
  const held = Promise.withResolvers<void>()
  const backend = createServer(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const request = { path: req.url, ...JSON.parse(Buffer.concat(chunks).toString()) }
    ingress.push(request)
    if (req.url === '/authorize') {
      res.end(JSON.stringify({ authorized: await authorization }))
      return
    }
    if (req.url === '/kairos/api/esp32/run') {
      res.end(JSON.stringify(runResult?.(request) ?? { ok: true, status: 'started', summary: '已开始' }))
      return
    }
    if (req.url === '/kairos/api/esp32/lookup') {
      if (req.headers['x-kairos-token'] !== token) res.statusCode = 401
      res.end(JSON.stringify(lookupResult ?? { ok: false }))
      return
    }
    await held.promise
    res.end(JSON.stringify(req.url === '/kairos/api/esp32/harness' && harnessResult ? harnessResult : { ok: true }))
  })
  backend.listen(0, host)
  await once(backend, 'listening')
  omni.on('connection', socket => {
    peers.push(socket)
    control(socket, 'session.created', { session: { id: 'my-session', model: 'simulated' } })
    socket.on('message', data => {
      const m = JSON.parse(data.toString())
      messages.push(m)
      if (m.type === 'session.update') control(socket, 'session.updated', { session: m.session })
    })
  })
  const gateway = await createDeviceGateway({
    host, token, dataDir, port: 0, wsPort: 0, log: (_: string, data: string) => traces.push(JSON.parse(data)), standalone, videoDisabled,
    tts: async () => { throw new Error('Unexpected fallback synthesis') },
    tls, expectedTransport, expectedDeviceId: expectedTransport === 'auto' ? undefined : 'test-board',
    observationAuthorizationUrl: authorization && 'http://127.0.0.1:' + (backend.address() as { port: number }).port + '/authorize',
    utteranceUrl: 'http://127.0.0.1:' + (backend.address() as any).port + '/kairos/api/esp32/utterance',
    omniRealtime: { url: 'ws://127.0.0.1:' + (omni.address() as any).port, apiKey: 'test-only',
      vision: { url: 'https://service.invalid/v1', model: 'mock', apiKey: 'test-only' } },
  })
  const codec = new OpusScript(16_000, 1, OpusScript.Application.VOIP)
  const socketUrl = (tls ? 'wss' : 'ws') + '://127.0.0.1:' + gateway.deviceAddress.port + '/device'
  const open = async (credential = token) => {
    const sock = new WebSocket(socketUrl, { ca: tls?.cert, headers: { authorization: 'Bearer ' + credential } })
    await once(sock, 'open')
    return sock
  }
  const http = (path: string, body?: Item, headers = {}) =>
    fetch('http://127.0.0.1:' + gateway.localAddress.port + path, body ? {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    } : {})
  const health = async () => (await http('/health')).json() as Promise<Item>
  const board = await open()
  const commands: Item[] = []
  const boot = performance.now() - 100
  const clock = () => Math.floor(performance.now() - boot)
  let downlink = 0
  board.on('message', (bytes, binary) => {
    if (binary) { downlink++; return }
    const command = JSON.parse(bytes.toString())
    commands.push(command)
    if (command.type === 'play') control(board, 'play.started', { id: command.id, generation: 1, clockMs: clock() })
    if (command.type === 'cancel') control(board, 'play.done', { id: command.id, status: 'interrupted', samples: 320 })
    if (command.type === 'play.end' && holdFirstReceipt && commands.find(c => c.type === 'play.end') === command) return
    if (command.type === 'play.end') control(board, 'play.done', receiptError
      ? { id: command.id, status: 'failed', error: receiptError }
      : { id: command.id, status: 'played', samples: command.samples, clockMs: clock(), generation: 1 })
    if (command.type === 'clock.ping') control(board, 'clock.pong', { id: command.id, clockMs: clock(),
      dmaLargest: 5000, internalFree: 10000, wsStackLeft: 676, audioOverruns: 0, framesSent: 15, framesDropped: 1, other: 3,
      maxAudioSendMs: -1, playbackStalls: 1.5, wifiRssiDbm: -128,
      ...(videoChunks && { audioEncodeErrors: 2, audioSendErrors: 3, videoAckTimeouts: 4, videoAcks: 5, videoPreempted: 6, maxVideoSendMs: 7 }) })
  })
  const hello = { deviceId: 'test-board', bootId: 'initial-boot', display: true }
  control(board, 'hello', { ...hello, version: 2, autonomous: true, opus: true, audioStream: true, transport,
    frameClock: true, videoSocket: !singleSocket, videoStream: true, videoChunks, privacy: true, resetReason: 3,
    firmware: videoChunks ? 'duplex-4' : singleSocket ? 'duplex-3' : 'duplex-1', build: '1234abcd', clockMs: clock() })
  await expect.poll(async () => (await health()).omniReady).toBe(true)
  const ack = commands.find(c => c.type === 'hello.ack')!
  const separate = !singleSocket && !videoDisabled && !videoChunks
  expect(ack).toMatchObject({ frameClock: true, videoSocket: separate, videoChunks: videoChunks && !videoDisabled, audioStream: true, opus: true })
  const video = separate ? await open() : board
  if (separate) {
    const ready = once(video, 'message')
    control(video, 'video.hello', { ...hello, epoch: ack.epoch })
    expect(JSON.parse((await ready)[0].toString()).type).toEqual('video.ack')
  }
  let seq = 0
  function mic(target = board, pcm = Buffer.alloc(640)) { media(target, 9, ++seq, codec.encode(pcm, 320)) }
  const currentPeer = () => peers.findLast(peer => peer.readyState === WebSocket.OPEN)!
  function startTurn(id: number, playbackId?: number) {
    control(board, 'speech.start', { id, playbackId, sampleSeq: seq * 320 })
    mic()
    control(currentPeer(), 'input_audio_buffer.speech_started', { item_id: 'i' + id })
  }
  function commit(id: number, transcript: string) {
    const peer = currentPeer()
    control(board, 'speech.end', { id, status: 'ok' })
    control(peer, 'input_audio_buffer.speech_stopped', { item_id: 'i' + id })
    control(peer, 'input_audio_buffer.committed', { item_id: 'i' + id })
    control(peer, 'conversation.item.input_audio_transcription.completed', { item_id: 'i' + id, transcript })
    control(peer, 'response.created', { response: { id: 'r' + id } })
  }
  function reply(id: number, text: string, complete = true) {
    const peer = currentPeer()
    const response_id = 'r' + id
    control(peer, 'response.audio_transcript.delta', { response_id, delta: text })
    control(peer, 'response.audio.delta', { response_id, delta: Buffer.alloc(9_600, 1).toString('base64') })
    if (complete) control(peer, 'response.done', { response: { id: response_id, status: 'completed' } })
  }
  return {
    startTurn, commit, reply, mic, board, video, ack, open, health, http, commands, messages, peers, held, ingress, clock, traces,
    audioFrames: () => downlink,
    async close() {
      held.resolve()
      codec.delete()
      await gateway.close()
      await new Promise<void>(resolve => omni.close(() => resolve()))
      await new Promise<void>(resolve => { backend.close(() => resolve()); backend.closeAllConnections() })
      await rm(dataDir, { recursive: true, force: true })
    },
  }
}

test('explicit Wi-Fi mode refuses plaintext and invalid bindings before listening', async () => {
  const args = { host, token, dataDir: tmpdir(), port: 0, wsPort: 0 }
  await expect(createDeviceGateway({ ...args, expectedTransport: 'wifi' })).rejects.toThrow(/TLS/)
  await expect(createDeviceGateway({ ...args, expectedTransport: 'unknown' })).rejects.toThrow(/transport/)
  await expect(createDeviceGateway({ ...args, expectedDeviceId: 'bad id' })).rejects.toThrow(/device ID/)
  await expect(createDeviceGateway({ ...args, expectedDeviceId: 'camera', overviewDevice: 'camera' })).rejects.toThrow(/device ID/)
})

test('gateway CLI binds WSS to the selected board and filters Wi-Fi diagnostics', async ({ skip }) => {
  const tls = loopbackTls()
  if (!tls) return skip('OpenSSL or Git for Windows is needed for the WSS fixture')
  const root = await mkdtemp(join(tmpdir(), 'kairos-gateway-cli-'))
  try {
    const cert = join(root, 'cert.pem')
    const key = join(root, 'key.pem')
    await Promise.all([writeFile(cert, tls.cert), writeFile(key, tls.key, { mode: 0o600 })])
    const gateway = spawn(process.execPath, [resolve('scripts/esp32-device-gateway.mjs'),
      '--host', host, '--ws-port', '0', '--port', '0', '--data-dir', root,
      '--tls-cert-file', cert, '--tls-key-file', key, '--device-transport', 'wifi', '--device-id', 'cli-board'],
      { windowsHide: true, env: { KAIROS_DEVICE_GATEWAY_TOKEN: token } })
    const closed = once(gateway, 'close')
    let board: WebSocket | undefined
    try {
      const [line] = await Promise.race([once(gateway.stdout, 'data', { signal: AbortSignal.timeout(8000) }), closed])
      const urls = String(line).match(/device=(wss:\/\/127\.0\.0\.1:\d+\/device) local=(http:\/\/127\.0\.0\.1:\d+)/)
      if (!urls) throw new Error('CLI did not publish both loopback endpoints')
      const health = async () => (await fetch(urls[2] + '/health')).json() as Promise<Item>
      expect(await health()).toMatchObject({ expectedTransport: 'wifi', expectedDeviceId: 'cli-board', deviceTls: true })
      board = new WebSocket(urls[1]!, { ca: tls.cert, headers: { authorization: 'Bearer ' + token } })
      await once(board, 'open')
      board.on('message', data => {
        const command = JSON.parse(data.toString())
        if (command.type === 'clock.ping') control(board!, 'clock.pong', { id: command.id, clockMs: 8,
          maxAudioSendMs: 14, playbackStalls: 2, wifiRssiDbm: -64, other: 123 })
      })
      control(board, 'hello', { version: 2, deviceId: 'cli-board', bootId: 'boot', transport: 'wifi',
        autonomous: false, display: true, frameClock: true })
      await expect.poll(async () => (await health()).deviceStats).toEqual({ maxAudioSendMs: 14, playbackStalls: 2, wifiRssiDbm: -64 })
    } finally {
      board?.terminate()
      gateway.kill()
      await closed
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('explicit USB mode accepts its relay and rejects a wireless replacement', async () => {
  const a = await setup(true, true, { transport: 'usb', expectedTransport: 'usb' })
  try {
    const other = await a.open()
    const closed = once(other, 'close')
    control(other, 'hello', { deviceId: 'test-board', version: 2, bootId: 'other', autonomous: true, transport: 'wifi' })
    expect((await closed)[0]).toBe(1008)
    expect(await a.health()).toMatchObject({ expectedTransport: 'usb', transport: 'usb', bootId: 'initial-boot', omniReady: true })
  } finally { await a.close() }
})

test('WSS keeps Opus, video fragments and barge-in on one authenticated, bound device connection', async ({ skip }) => {
  const tls = loopbackTls()
  if (!tls) return skip('OpenSSL or Git for Windows is needed for the WSS fixture')
  const a = await setup(true, true, { videoChunks: true, transport: 'wifi', expectedTransport: 'wifi', tls })
  try {
    expect(await a.health()).toMatchObject({ deviceTls: true, expectedDeviceId: 'test-board', expectedTransport: 'wifi',
      transport: 'wifi', audioStream: true, videoChunks: true, videoConnected: false, audioInvalid: 0 })
    await expect(a.open('invalid')).rejects.toThrow(/401/)
    for (const fields of [{ transport: 'usb' }, {}, { transport: 'wifi', deviceId: 'other-board' }]) {
      const other = await a.open()
      const closed = once(other, 'close')
      control(other, 'hello', { version: 2, deviceId: 'test-board', bootId: 'other', autonomous: true, ...fields })
      const [code, reason] = await closed
      expect([code, reason.toString()]).toEqual([1008, 'device binding mismatch'])
    }
    expect(a.peers).toHaveLength(1)
    a.startTurn(1)
    await expect.poll(() => a.messages.some(c => c.type === 'input_audio_buffer.append')).toBe(true)
    a.commit(1, '第一轮')
    a.reply(1, '第一轮回复', false)
    await expect.poll(a.audioFrames).toBeGreaterThan(0)
    const id = a.commands.find(c => c.type === 'play')!.id
    const clock = a.clock()
    const image = Buffer.concat([Buffer.from([255, 216]), Buffer.alloc(2200), Buffer.from([255, 217])])
    for (let offset = 0; offset < image.length; offset += 1024) {
      a.board.send(piece(13, clock, image.length, offset, image.subarray(offset, offset + 1024)))
      a.mic()
    }
    await expect.poll(async () => (await a.health()).audioDuringPlay).toBe(3)
    await expect.poll(() => a.commands.filter(c => c.type === 'video.ack').map(c => c.id)).toEqual([13])
    const stats = await a.health()
    expect(stats).toMatchObject({ bootId: 'initial-boot', frameSequence: 13, audioSeq: 4, audioFrames: 4,
      audioGaps: 0, audioInvalid: 0, audioAgeMs: expect.any(Number) })
    expect(stats.maxAudioGapMs).toBeGreaterThan(0)
    a.startTurn(2, id)
    await expect.poll(() => a.commands.some(c => c.type === 'cancel' && c.id === id)).toBe(true)
    a.commit(2, '插话')
    a.reply(1, '迟到内容')
    a.reply(2, '新的回复')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(1)
    expect((await a.health()).duplex.interrupted).toBe(1)
    expect(a.commands.filter(c => c.type === 'play')).toHaveLength(2)
    // A malformed packet and a skipped sequence must be visible separately.
    media(a.board, 9, 7, Buffer.alloc(1276))
    await expect.poll(async () => (await a.health()).audioInvalid).toBe(1)
    expect(await a.health()).toMatchObject({ audioGaps: 1, audioFrames: 5 })
    // A link loss during a JPEG must release the decoder and partial frame
    // even if the same ESP32 reconnects without rebooting.
    a.board.send(piece(14, clock, image.length, 0, image.subarray(0, 1024)))
    a.board.ping()
    await once(a.board, 'pong')
    a.board.terminate()
    await expect.poll(async () => (await a.health()).connected).toBe(false)
    const rejoined = await a.open()
    control(rejoined, 'hello', { version: 2, deviceId: 'test-board', bootId: 'initial-boot', transport: 'wifi',
      autonomous: true, display: true, opus: true, audioStream: true, videoChunks: true, videoStream: true,
      frameClock: true, clockMs: a.clock() })
    await expect.poll(async () => (await a.health()).omniReady).toBe(true)
    rejoined.send(piece(14, clock, image.length, 1024, image.subarray(1024, 2048)))
    rejoined.send(piece(14, clock, image.length, 2048, image.subarray(2048)))
    a.mic(rejoined)
    await expect.poll(async () => (await a.health()).audioFrames).toBe(1)
    expect(await a.health()).toMatchObject({ videoReceived: 0, audioGaps: 0, audioInvalid: 0, maxAudioGapMs: 0 })
    rejoined.send(piece(1, a.clock(), jpegBytes.length, 0, jpegBytes))
    await expect.poll(async () => (await a.health()).frameSequence).toBe(1)
  } finally { await a.close() }
})

test.each([false, undefined])('a duplex controller with display=%s stays off despite subsequent ON and speech events', async display => {
  const a = await setup(true, true)
  const replacement = await a.open()
  const down: Item[] = []
  replacement.on('message', (raw, binary) => { if (!binary) down.push(JSON.parse(raw.toString())) })
  try {
    control(replacement, 'hello', { deviceId: 'test-board', bootId: 'failed-display', version: 2, firmware: 'duplex-4',
      autonomous: true, display, opus: true, audioStream: true, camera: true, videoStream: true, privacy: true })
    await expect.poll(async () => (await a.health()).bootId).toBe('failed-display')
    control(replacement, 'state', { autonomous: true })
    control(replacement, 'speech.start', { id: 37 })
    media(replacement, 7, 1, jpegBytes)
    await new Promise(done => setTimeout(done, 50))
    expect(await a.health()).toMatchObject({ connected: true, autonomous: false, displayBlocked: true,
      videoStreaming: false, videoReceived: 0, audioStream: false, omniReady: false })
    expect(down.map(c => c.type)).not.toContain('video.start')
    expect(a.peers).toHaveLength(1)
  } finally { replacement.terminate(); await a.close() }
})

type Lab = Awaited<ReturnType<typeof setup>>

async function background(a: Lab, id: string) {
  const previous = a.messages.filter(m => m.item?.type === 'message').length
  const delivery = a.http('/say/autonomous', { id, text: '休息一下肩膀吧。' })
  await expect.poll(() => a.messages.filter(m => m.item?.type === 'message').length).toBe(previous + 1)
  const narrator = a.peers.at(-1)!
  return { delivery, ready() {
    control(narrator, 'response.created', { response: { id } })
    control(narrator, 'response.audio.delta', { response_id: id, delta: Buffer.alloc(9600).toString('base64') })
    control(narrator, 'response.done', { response: { id, status: 'completed' } })
  } }
}

async function expectBusy(request: Promise<Response>) {
  const response = await request
  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({ ok: false, status: 'busy', retryable: true })
}

test.each(['synthesis', 'authorization'])('a local speech marker during %s defers an unsent delivery', async stage => {
  const auth = Promise.withResolvers<boolean>()
  const a = await setup(false, true, { authorization: auth.promise })
  try {
    const first = await background(a, 'run-pending')
    await expectBusy(a.http('/say/autonomous', { id: 'run-competing', text: '另一条' }))
    if (stage === 'authorization') {
      first.ready()
      await expect.poll(() => a.ingress.some(m => m.path === '/authorize')).toBe(true)
    }
    control(a.board, 'speech.start', { id: 45 })
    await expect.poll(async () => (await a.health()).foregroundBusy).toBe(true)
    auth.resolve(true)
    await expectBusy(first.delivery)
    if (stage === 'synthesis') expect(a.ingress.some(m => m.path === '/authorize')).toBe(false)
    expect(a.commands.some(c => c.type === 'play')).toBe(false)
    expect(a.traces.find(t => t.event === 'duplex.start')).toMatchObject({ duringPlayback: false, source: 'device' })
    control(a.board, 'speech.end', { id: 45 })
    await expect.poll(async () => (await a.health()).foregroundBusy, { timeout: 4500 }).toBe(false)
    const retry = await background(a, 'run-pending')
    retry.ready()
    expect(await (await retry.delivery).json()).toMatchObject({ status: 'played' })
    expect(a.commands.filter(c => c.type === 'play')).toHaveLength(1)
  } finally {
    auth.resolve(false)
    await a.close()
  }
})

test('a device reporting speaker busy after dispatch is not a retryable pre-play conflict', async () => {
  const a = await setup(false, true, { receiptError: 'speaker busy' })
  try {
    const first = await background(a, 'run-sent')
    first.ready()
    for (const response of [await first.delivery, await a.http('/say/autonomous', { id: 'run-sent', text: '重试' })]) {
      expect(response.status).toBe(502)
      expect(await response.json()).toMatchObject({ status: 'failed', retryable: false, error: 'speaker busy' })
    }
    expect(a.commands.filter(c => c.type === 'play')).toHaveLength(1)
    expect(a.traces.some(t => t.event === 'play.deferred')).toBe(false)
  } finally {
    await a.close()
  }
})

test.each([true, false])('continuous Opus preceding VAD delays only background dispatch, cloud speech confirmed=%s', async confirmed => {
  const a = await setup(false, true)
  try {
    a.held.resolve()
    const first = await background(a, 'run-candidate')
    const audio = Buffer.alloc(640)
    for (let i = 0; i < 320; i++) audio.writeInt16LE(Math.round(3200 * Math.sin(i / 8)), i * 2)
    for (let i = 0; i < 3; i++) a.mic(a.board, audio)
    await expect.poll(() => a.messages.filter(m => m.type === 'input_audio_buffer.append').length).toBe(3)
    first.ready()
    await expect.poll(() => a.traces.some(t => t.event === 'play.micCandidate')).toBe(true)
    expect(a.commands.some(c => c.type === 'play')).toBe(false)
    if (!confirmed) {
      expect(await (await first.delivery).json()).toMatchObject({ status: 'played' })
      expect(a.commands.filter(c => c.type === 'play')).toHaveLength(1)
      expect(a.commands.some(c => c.type === 'cancel')).toBe(false)
      return
    }
    control(a.peers[0]!, 'input_audio_buffer.speech_started', { item_id: 'i1' })
    await expectBusy(first.delivery)
    expect(a.commands.some(c => c.type === 'play')).toBe(false)
    await expectBusy(a.http('/say', { id: 'unbound', text: '普通后台播报' }))
    a.commit(1, '这题怎么想')
    a.reply(1, '你先看看个位。')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(1)
    expect((await a.health()).foregroundBusy).toBe(true)
    await expectBusy(a.http('/say/autonomous', { id: 'run-candidate', text: '不能紧跟着插话' }))
    a.startTurn(2)
    a.commit(2, '然后呢')
    a.reply(2, '下一步看十位。')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(2)
    await expect.poll(async () => (await a.health()).foregroundBusy, { timeout: 3500 }).toBe(false)
    expect(a.commands.filter(c => c.type === 'play')).toHaveLength(2)
  } finally {
    await a.close()
  }
})

test('continuous uplink and fresh video survive foreground speech; barge-in discards stale audio despite a blocked Host', async () => {
  const a = await setup()
  try {
    expect(a.commands.some(c => c.type === 'video.start')).toBe(true)
    expect(a.messages[0]?.session.turn_detection.type).toBe('semantic_vad_ec')
    a.startTurn(1)
    await expect.poll(() => a.messages.some(c => c.type === 'input_audio_buffer.append')).toBe(true)
    media(a.video, 8, 1, jpegBytes, a.clock())
    await expect.poll(() => a.messages.some(c => c.type === 'input_image_buffer.append')).toBe(true)
    a.commit(1, '第一轮')
    a.reply(1, '这里有', false)
    await expect.poll(a.audioFrames).toBeGreaterThanOrEqual(1)
    const id = a.commands.find(c => c.type === 'play')!.id
    a.mic()
    const frame = await a.http('/camera/frame', { requireAutonomous: true })
    expect(await frame.json()).toMatchObject({ sequence: 1, timestampSource: 'device', base64: jpegBytes.toString('base64') })
    expect(await a.health()).toMatchObject({ foregroundBusy: true, audioDuringPlay: 1, videoConnected: true })
    expect(a.ingress[0]).toMatchObject({ text: '第一轮', frontHandled: true, frontPending: true })
    a.startTurn(2, id)
    await expect.poll(() => a.commands.some(c => c.type === 'cancel' && c.id === id)).toBe(true)
    media(a.video, 8, 2, jpegBytes, a.clock())
    await expect.poll(() => a.messages.filter(c => c.type === 'input_image_buffer.append').length).toBe(2)
    a.commit(2, '第二轮')
    a.reply(1, '上一轮迟到内容')
    a.reply(2, '第二轮有效')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(1)
    expect(a.commands.filter(c => c.type === 'play')).toHaveLength(2)
    expect(a.messages.some(c => ['input_audio_buffer.commit', 'response.create'].includes(c.type))).toBe(false)
    expect((await a.health()).duplex.interrupted).toBe(1)
    a.held.resolve()
    await expect.poll(() => a.ingress.filter(entry => entry.frontStatus).length).toBe(2)
    expect(a.ingress.find(entry => entry.frontStatus === 'played')).toMatchObject({ text: '第二轮', frontReply: '第二轮有效' })
    expect(a.ingress.find(entry => entry.frontStatus === 'interrupted')?.frontReply).toBeUndefined()
  } finally {
    await a.close()
  }
})

test('cloud-confirmed speech alone cancels the current device playback and ignores late provider packets', async () => {
  const a = await setup()
  try {
    a.held.resolve()
    a.startTurn(1)
    a.commit(1, '第一问')
    a.reply(1, '第一段', false)
    await expect.poll(a.audioFrames).toBeGreaterThan(0)
    const { id } = a.commands.find(c => c.type === 'play')!
    const peer = a.peers.at(-1)!
    a.mic()
    control(peer, 'input_audio_buffer.speech_started', { item_id: 'i2' })
    await expect.poll(() => a.commands.filter(c => c.type === 'cancel' && c.id === id).length).toBe(1)
    await expect.poll(() => a.messages.filter(m => m.type === 'response.cancel').length).toBe(1)
    a.commit(2, '直接插话')
    a.reply(1, '过期文本')
    a.reply(2, '当前回复')
    await expect.poll(() => a.ingress.filter(e => e.frontStatus).length).toBe(2)
    expect(a.ingress.find(e => e.frontStatus === 'played')).toMatchObject({
      duringPlayback: true, text: '直接插话', frontReply: '当前回复',
    })
    expect(a.ingress.find(e => e.frontStatus === 'interrupted')).toMatchObject({ text: '第一问' })
    expect(a.commands.filter(c => c.type === 'play')).toHaveLength(2)
  } finally {
    await a.close()
  }
})

test('requires a cloud turn to attach auto-VAD video, preserving a single utterance across local VAD splits', async () => {
  const a = await setup()
  try {
    a.held.resolve()
    control(a.board, 'speech.start', { id: 11 })
    a.mic()
    await expect.poll(() => a.messages.some(c => c.type === 'input_audio_buffer.append')).toBe(true)
    media(a.video, 8, 55, jpegBytes, a.clock())
    await expect.poll(async () => (await a.health()).frameSequence).toBe(55)
    expect(a.messages.some(c => c.type === 'input_image_buffer.append')).toBe(false)
    control(a.peers.at(-1)!, 'input_audio_buffer.speech_started', { item_id: 'i11' })
    await expect.poll(() => a.messages.some(c => c.type === 'input_image_buffer.append')).toBe(true)
    control(a.board, 'speech.end', { id: 11, status: 'ok' })
    control(a.board, 'speech.start', { id: 12 })
    a.mic()
    await expect.poll(() => a.messages.filter(c => c.type === 'input_audio_buffer.append').length).toBe(2)
    a.commit(11, '连续一句话')
    a.reply(11, '完整回答')
    await expect.poll(() => a.ingress.find(e => e.frontStatus === 'played')).toMatchObject({
      text: '连续一句话', frontReply: '完整回答',
    })
    expect(a.commands.filter(c => c.type === 'play')).toHaveLength(1)
  } finally {
    await a.close()
  }
})

test.each([
  ['usb', 'playback buffer full', 'playback buffer full', 'usb'],
  ['USB', 'disallowed diagnostic text', 'unknown', 'wifi'],
])('realtime telemetry uses fixed errors, local timing and strict %s transport selection', async (transport, receiptError, error, expected) => {
  const a = await setup(true, true, { receiptError, transport })
  try {
    expect((await a.health()).transport).toBe(expected)
    a.startTurn(8)
    a.commit(8, '转录内容不得记录')
    a.reply(8, '回答内容不得记录')
    await expect.poll(async () => (await a.health()).duplex.failed).toBe(1)
    const receipt = a.traces.find(t => t.event === 'duplex.receipt')
    expect(receipt).toMatchObject({ status: 'failed', error, endSent: true, sentFrames: 10, sentSamples: 3200,
      audioMs: 200, sendMs: expect.any(Number), maxSendMs: expect.any(Number), maxFrameGapMs: expect.any(Number),
      receiptMs: expect.any(Number), endAckMs: expect.any(Number) })
    expect(receipt).not.toHaveProperty('durationMs')
    expect(a.traces.find(t => t.event === 'play.sent')).toMatchObject({ wireId: receipt?.wireId, endSent: true })
    expect(JSON.stringify(a.traces)).not.toMatch(/disallowed diagnostic text|内容不得记录/)
  } finally {
    await a.close()
  }
})

test('duplex-4 accepts BE fragments interleaved with Opus, acknowledges only completed transfers and drops obsolete frames', async () => {
  const a = await setup(false, true, { videoChunks: true })
  try {
    a.held.resolve()
    const image = Buffer.concat([Buffer.from([255, 216]), Buffer.alloc(2222, 3), Buffer.from([255, 217])])
    const meta = await a.health()
    expect(meta).toMatchObject({ firmware: 'duplex-4', videoChunks: true, videoDisabled: false, videoSocket: false,
      deviceStats: { audioEncodeErrors: 2, audioSendErrors: 3, videoAckTimeouts: 4, videoAcks: 5, videoPreempted: 6, maxVideoSendMs: 7 } })
    a.startTurn(8)
    await expect.poll(() => a.messages.some(c => c.type === 'input_audio_buffer.append')).toBe(true)
    const stamp = a.clock()
    a.board.send(piece(6, stamp, image.length, 0, image.subarray(0, 1024)))
    a.board.send(piece(7, stamp, image.length, 0, image.subarray(0, 1024)))
    a.mic()
    a.board.send(piece(6, stamp, image.length, 1024, image.subarray(1024, 2048)))
    a.board.send(piece(7, stamp, image.length, 1024, image.subarray(1024, 2048)))
    a.mic()
    await expect.poll(async () => (await a.health()).audioSeq).toBe(3)
    expect((await a.health()).frameSequence).toBeUndefined()
    const acks = () => a.commands.filter(m => m.type === 'video.ack').map(m => m.id)
    expect(acks()).toEqual([])
    a.board.send(piece(7, stamp, image.length, 2048, image.subarray(2048)))
    await expect.poll(acks).toEqual([7])
    const camera = await a.http('/camera/frame', { requireAutonomous: true })
    expect(await camera.json()).toMatchObject({ base64: image.toString('base64'), sequence: 7, timestampSource: 'device' })
    expect(a.messages.find(m => m.type === 'input_image_buffer.append')?.image).toBe(image.toString('base64'))
    a.board.send(piece(8, (stamp - 2000) >>> 0, jpegBytes.length, 0, jpegBytes))
    await expect.poll(acks).toEqual([7, 8])
    expect(await a.health()).toMatchObject({ incompleteFrames: 1, videoDropped: 1, audioGaps: 0, frameSequence: 7 })
    a.commit(8, '看看现在的图片')
    a.reply(8, '我收到了')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(1)
  } finally {
    await a.close()
  }
})

test('fragment boundaries reject oversized packets, gaps, changed timestamps and partial frames across reset', () => {
  const parser = createVideoAssembler()
  const part = Buffer.alloc(1024)
  expect(parser.accept(piece(1, 50, 1025, 0, Buffer.alloc(1025)))).toBeUndefined()
  expect(parser.accept(piece(2, 50, 24577, 0, part))).toBeUndefined()
  expect(parser.accept(piece(3, 50, 2048, 0, part))).toBeUndefined()
  expect(parser.accept(piece(3, 50, 2048, 1025, part.subarray(1)))).toBeUndefined()
  expect(parser.accept(piece(4, 50, 2048, 0, part))).toBeUndefined()
  expect(parser.accept(piece(4, 55, 2048, 1024, part))).toBeUndefined()
  expect(parser.accept(piece(5, 50, 2048, 0, part))).toBeUndefined()
  parser.reset()
  expect(parser.accept(piece(5, 50, 2048, 1024, part))).toBeUndefined()
  for (let offset = 0; offset < 24576; offset += 1024) {
    const complete = parser.accept(piece(0xffffffff, 100, 24576, offset, part))
    if (offset < 23552) expect(complete).toBeUndefined()
    else expect(complete?.bytes.length).toBe(24576)
  }
  expect(parser.accept(piece(1, 101, 1024, 0, part))?.bytes.length).toBe(1024)
})

test('audio-only override refuses preview and sensors, removes visual tools and retains all audio controls', async () => {
  const a = await setup(true, false, { videoChunks: true, videoDisabled: true })
  try {
    expect(a.commands.some(c => c.type === 'video.start')).toBe(false)
    expect(a.messages[0]?.session.tools.some((t: Item) => t.function.name === 'inspect_view')).toBe(false)
    for (const path of ['/camera/stream', '/camera/frame', '/camera/snapshot', '/sense']) {
      const res = await a.http(path, path.endsWith('/stream') ? undefined : {})
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ status: 'disabled' })
    }
    const enrollment = await a.http('/person-enrollment', { deviceId: 'test-board', modality: 'face' }, { authorization: 'Bearer ' + token })
    expect(enrollment.status).toBe(409)
    a.startTurn(9)
    media(a.board, 8, 2, jpegBytes, a.clock())
    a.board.send(piece(3, a.clock(), jpegBytes.length, 0, jpegBytes))
    a.commit(9, '测一下声音')
    a.reply(9, '声音测试')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(1)
    expect(await a.health()).toMatchObject({ videoDisabled: true, videoStreaming: false, videoReceived: 0, videoChunks: false })
    expect(a.messages.some(c => c.type === 'input_image_buffer.append')).toBe(false)
  } finally {
    await a.close()
  }
})

test('duplex-3 multiplexes timed video and continuous Opus on one connection and limits device diagnostics', async () => {
  const a = await setup(false, true)
  try {
    a.held.resolve()
    const diagnostics = await a.health()
    expect(diagnostics).toMatchObject({ resetReason: 3, firmware: 'duplex-3', audioStream: true, videoSocket: false })
    expect(diagnostics.deviceStats).toEqual({
      dmaLargest: 5000, internalFree: 10000, wsStackLeft: 676, audioOverruns: 0, framesSent: 15, framesDropped: 1,
    })
    a.startTurn(7)
    await expect.poll(() => a.messages.some(c => c.type === 'input_audio_buffer.append')).toBe(true)
    media(a.board, 8, 1, jpegBytes, a.clock())
    await expect.poll(() => a.messages.some(c => c.type === 'input_image_buffer.append')).toBe(true)
    a.commit(7, '前台对话')
    a.reply(7, '开始播放', false)
    await expect.poll(a.audioFrames).toBeGreaterThan(0)
    a.mic()
    media(a.board, 8, 2, jpegBytes, a.clock())
    a.mic()
    await expect.poll(async () => (await a.health()).audioDuringPlay).toBe(2)
    const snap = await a.http('/camera/frame', { requireAutonomous: true })
    expect(await snap.json()).toMatchObject({ sequence: 2, timestampSource: 'device' })
    control(a.peers.at(-1)!, 'response.done', { response: { id: 'r7', status: 'completed' } })
    await expect.poll(async () => (await a.health()).duplex.played).toBe(1)
    expect((await a.health()).audioGaps).toBe(0)
  } finally {
    await a.close()
  }
})

test('legacy version 2 board: OFF denies all sensors, ON supports type 6 Opus and type 7 JPEG with Manual commit', async () => {
  const a = await setup(true)
  const codec = new OpusScript(16_000, 1, OpusScript.Application.VOIP)
  try {
    const old = await a.open()
    const commands: Item[] = []
    const frames: number[] = []
    old.on('message', (data, binary) => {
      if (binary) { frames.push((data as Buffer)[0]!); return }
      const message = JSON.parse(data.toString())
      commands.push(message)
      if (message.type === 'play') control(old, 'play.started', { id: message.id })
      if (message.type === 'play.end') control(old, 'play.done', { id: message.id, status: 'played', samples: message.samples })
    })
    control(old, 'hello', { version: 2, deviceId: 'test-board', bootId: 'legacy', autonomous: false,
      opus: true, camera: true, audio: true, videoStream: true, personEnrollment: true })
    await expect.poll(() => commands[0]).toMatchObject({ type: 'hello.ack', audioStream: false, videoSocket: false, opus: true })
    const checkOff = async () => {
      expect((await a.http('/camera/stream')).status).toBe(409)
      for (const path of ['/camera/frame', '/camera/snapshot', '/sense']) expect((await a.http(path, {})).status).toBe(409)
      expect((await a.http('/person-enrollment', { deviceId: 'test-board', modality: 'voice' }, { authorization: 'Bearer ' + token })).status).toBe(409)
      expect(commands.some(c => ['sense', 'enroll.request'].includes(c.type))).toBe(false)
      expect((await a.health()).omniReady).toBe(false)
    }
    await checkOff()
    control(old, 'state', { autonomous: true })
    await expect.poll(async () => (await a.health()).omniReady).toBe(true)
    expect(a.messages.findLast(m => m.type === 'session.update')?.session.turn_detection).toBeNull()
    expect(commands.some(c => c.type === 'video.start')).toBe(true)
    control(old, 'speech.start', { id: 98 })
    media(old, 6, 98, codec.encode(Buffer.alloc(640), 320))
    media(old, 7, 1, jpegBytes)
    control(old, 'speech.end', { id: 98, status: 'ok' })
    await expect.poll(() => a.messages.some(m => m.type === 'input_audio_buffer.commit')).toBe(true)
    expect(a.messages.slice(-3).map(m => m.type)).toEqual(['input_audio_buffer.append', 'input_image_buffer.append', 'input_audio_buffer.commit'])
    const peer = a.peers.at(-1)!
    control(peer, 'input_audio_buffer.committed', { item_id: 'i98' })
    await expect.poll(() => a.messages.at(-1)?.type).toBe('response.create')
    control(peer, 'conversation.item.input_audio_transcription.completed', { item_id: 'i98', transcript: '这是什么' })
    control(peer, 'response.created', { response: { id: 'r98' } })
    a.reply(98, '已收到')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(1)
    expect(new Set(frames)).toEqual(new Set([5]))
    const preview = await a.http('/camera/stream')
    control(old, 'state', { autonomous: false })
    await expect.poll(async () => (await a.health()).videoViewers).toBe(0)
    await preview.arrayBuffer()
    expect(commands.at(-1)?.type).toBe('video.stop')
    await checkOff()
    expect(a.ingress).toEqual([])
  } finally {
    codec.delete()
    await a.close()
  }
})

test('authenticated switching keeps the device link up and standalone never invokes Host', async () => {
  const a = await setup(true)
  try {
    expect(a.messages[0]?.session.tools.some((t: Item) => t.function.name === 'control_run')).toBe(false)
    expect(a.messages[0]?.session.tools.some((t: Item) => t.function.name === 'ask_harness')).toBe(false)
    expect(a.messages[0]?.session.tools.some((t: Item) => t.function.name === 'quick_lookup')).toBe(false)
    expect(a.messages[0]?.session.instructions).toContain('本次不能委托后台')
    expect(a.messages[0]?.session.instructions).toContain('90秒')
    a.startTurn(1)
    a.commit(1, '独立测试')
    a.reply(1, '独立回复')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(1)
    expect(a.ingress).toEqual([])
    expect((await a.http('/duplex/mode', { standalone: false })).status).toBe(401)
    const change = await a.http('/duplex/mode', { standalone: false }, { 'x-kairos-token': token })
    expect(await change.json()).toMatchObject({ ok: true, standalone: false })
    await expect.poll(async () => (await a.health()).omniReady).toBe(true)
    expect(a.peers).toHaveLength(2)
    expect(a.commands.filter(c => c.type === 'hello.ack')).toHaveLength(1)
    expect(a.messages.findLast(m => m.type === 'session.update')?.session.tools.some((t: Item) => t.function.name === 'control_run')).toBe(true)
    expect(a.messages.findLast(m => m.type === 'session.update')?.session.instructions).toContain('600个字符、240秒')
    control(a.board, 'state', { autonomous: false })
    await expect.poll(async () => (await a.health()).omniReady).toBe(false)
    expect((await a.http('/camera/frame', {})).status).toBe(409)
    expect((await a.health()).frameSequence).toBeUndefined()
  } finally {
    await a.close()
  }
})

test('control tools consume the real transcript, deduplicate calls, and continue the original response', async () => {
  const a = await setup(false, true)
  try {
    a.startTurn(5)
    await expect.poll(() => a.messages.some(c => c.type === 'input_audio_buffer.append')).toBe(true)
    a.commit(5, '现在开始')
    const peer = a.peers.at(-1)!
    const call = { response_id: 'r5', name: 'control_run', arguments: '{"operation":"start"}', call_id: 'c5' }
    control(peer, 'response.function_call_arguments.done', call)
    control(peer, 'response.function_call_arguments.done', call)
    control(peer, 'response.done', { response: { id: 'r5', status: 'completed', output: [{ type: 'function_call', ...call }] } })
    await expect.poll(() => a.messages.some(m => m.type === 'response.create')).toBe(true)
    expect(a.messages.filter(m => m.item?.type === 'function_call_output').map(m => m.item.call_id)).toEqual(['c5'])
    const requests = a.ingress.filter(m => m.path.endsWith('/run'))
    expect(requests).toHaveLength(1)
    expect(a.commands.some(c => c.type === 'play')).toBe(false)
    expect(requests[0]).toMatchObject({ operation: 'start', text: '现在开始', deviceId: 'test-board' })
    control(peer, 'response.created', { response: { id: 'r6' } })
    a.reply(6, '已开始')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(1)
    a.held.resolve()
    await expect.poll(() => a.ingress.find(m => m.frontStatus === 'played')).toMatchObject({
      requestId: requests[0]!.requestId, frontReply: '已开始',
    })
    expect(a.messages.filter(m => m.type === 'response.create')).toHaveLength(1)
    expect(a.commands.filter(c => c.type === 'play')).toHaveLength(1)
  } finally {
    await a.close()
  }
})

test('a pending run guides a later voice follow-up to read live status without repeating start', async () => {
  const a = await setup(false, true, {
    runResult: ({ operation }) => operation === 'start'
      ? { ok: false, status: 'pending', summary: '正在核对', runId: 'not-for-omni' }
      : { ok: true, status: 'status', summary: '正在进行，已用时两分钟。', runId: 'not-for-omni' },
  })
  try {
    a.held.resolve()
    const peer = a.peers.at(-1)!
    const ask = async (id: number, text: string, operation: string) => {
      const audioCount = () => a.messages.filter(m => m.type === 'input_audio_buffer.append').length
      const previous = audioCount()
      a.startTurn(id)
      await expect.poll(audioCount).toBeGreaterThan(previous)
      a.commit(id, text)
      const call = { type: 'function_call', name: 'control_run', arguments: JSON.stringify({ operation }), call_id: 'c' + id }
      control(peer, 'response.done', { response: { id: 'r' + id, status: 'completed', output: [call] } })
      await expect.poll(() => a.messages.some(m => m.item?.call_id === call.call_id)).toBe(true)
      return JSON.parse(a.messages.find(m => m.item?.call_id === call.call_id)!.item.output)
    }
    const pending = await ask(1, '开始专注', 'start')
    expect(pending).toMatchObject({ ok: false, accepted: true, status: 'pending', followUp: 'status' })
    expect(pending.summary).toContain('已受理')
    expect(pending).not.toHaveProperty('runId')
    const { instructions, tools } = a.messages[0]!.session
    expect(instructions).toMatch(/现在呢.*control_run.*status/)
    expect(tools.find((t: Item) => t.function.name === 'control_run').function.description).toMatch(/追问.*status/)
    expect(a.traces.find(t => t.event === 'duplex.control')).toMatchObject({ operation: 'start', status: 'pending' })
    control(peer, 'response.created', { response: { id: 'r2' } })
    a.reply(2, '我正在核对。')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(1)
    expect(await ask(3, '现在呢', 'status')).toEqual({ ok: true, status: 'status', summary: '正在进行，已用时两分钟。' })
    expect(a.ingress.filter(m => m.path.endsWith('/run')).map(m => m.operation)).toEqual(['start', 'status'])
    control(peer, 'response.created', { response: { id: 'r4' } })
    a.reply(4, '已经开始两分钟了。')
    await expect.poll(async () => (await a.health()).duplex.played).toBe(2)
  } finally {
    await a.close()
  }
})

test('weather acknowledges while the network is blocked and reports failure without claiming success', async () => {
  const query = Promise.withResolvers<Response>()
  const fetch = globalThis.fetch
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
    String(url).includes('open-meteo.com/') ? query.promise : fetch(url, init))
  const a = await setup(false, true)
  try {
    a.held.resolve()
    a.startTurn(1)
    await expect.poll(() => a.messages.some(m => m.type === 'input_audio_buffer.append')).toBe(true)
    a.commit(1, '苏州天气怎么样')
    a.reply(1, '我帮你查查苏州的天气。', false)
    const peer = a.peers.at(-1)!
    const call = { type: 'function_call', name: 'get_weather', arguments: '{"place":"苏州","timeRange":"now"}', call_id: 'weather' }
    control(peer, 'response.done', { response: { id: 'r1', status: 'completed', output: [call] } })
    await expect.poll(() => a.traces.find(t => t.event === 'duplex.toolAck')).toMatchObject({
      name: 'get_weather', source: 'omni', status: 'played',
    })
    expect(a.ingress.some(m => m.frontStatus)).toBe(false)
    expect(a.messages.some(m => m.type === 'response.create')).toBe(false)
    query.resolve(new Response(null, { status: 503 }))
    await expect.poll(() => a.messages.some(m => m.type === 'response.create')).toBe(true)
    const output = a.messages.find(m => m.item?.call_id === 'weather')!.item.output
    expect(JSON.parse(output).ok).toBe(false)
    control(peer, 'response.created', { response: { id: 'r2' } })
    a.reply(2, '这次没查到苏州的天气。')
    await expect.poll(() => a.ingress.find(m => m.frontStatus)?.frontReply).toBe('这次没查到苏州的天气。')
    const starts = a.traces.filter(t => t.event === 'play.started')
    expect(starts).toHaveLength(2)
    expect(starts[0]?.firstMs).toEqual(expect.any(Number))
    expect(starts.filter(t => typeof t.firstMs === 'number')).toHaveLength(1)
    expect(starts[1]?.answerMs).toEqual(expect.any(Number))
  } finally {
    mock.mockRestore()
    await a.close()
  }
})

function harnessWithAcknowledgement(harnessResult: Item) {
  return setup(false, true, { harnessResult, holdFirstReceipt: true })
}

test('Omni looks up a public fact in the live turn without creating an activity or a background task', async () => {
  const fact = { ok: true, answer: '样例产品上周售出 126 台。', sources: ['https://example.invalid/week'] }
  const a = await setup(false, true, { lookupResult: { ...fact, internal: '不得转发' } })
  try {
    const { tools, instructions } = a.messages[0]!.session
    const lookup = tools.find((t: Item) => t.function.name === 'quick_lookup')?.function
    expect(lookup?.parameters.properties.kind.enum).toEqual(['search', 'recall'])
    expect(instructions).toContain('quick_lookup')
    expect(instructions).toContain('recall')
    a.held.resolve()
    a.startTurn(1)
    await expect.poll(() => a.messages.some(m => m.type === 'input_audio_buffer.append')).toBe(true)
    const query = '样例产品上周销量是多少'
    a.commit(1, query)
    const peer = a.peers[0]!
    const call = { type: 'function_call', name: 'quick_lookup', call_id: 'q1',
      arguments: JSON.stringify({ query, kind: 'search', deviceId: 'other', observationEpoch: 'other' }) }
    control(peer, 'response.done', { response: { id: 'r1', status: 'completed', output: [call] } })
    await expect.poll(() => a.messages.some(m => m.type === 'response.create')).toBe(true)
    const lookupRequest = a.ingress.find(m => m.path.endsWith('/lookup'))!
    expect(lookupRequest).toEqual({
      path: '/kairos/api/esp32/lookup', query, kind: 'search', deviceId: 'test-board',
      turnId: expect.any(String), requestId: lookupRequest.turnId + ':q1',
      at: expect.any(String), observationEpoch: (await a.health()).observationEpoch,
    })
    expect(JSON.parse(a.messages.find(m => m.item?.call_id === 'q1')!.item.output)).toEqual(fact)
    control(peer, 'response.created', { response: { id: 'r2' } })
    a.reply(2, fact.answer)
    await expect.poll(() => a.ingress.find(m => m.frontStatus)?.frontReply).toBe(fact.answer)
    expect(a.ingress.some(m => /\/(harness|run)$/.test(m.path))).toBe(false)
    expect(JSON.stringify(a.traces)).not.toMatch(/样例产品|不得转发|example\.invalid/)
  } finally { await a.close() }
})

test('after interrupting a separate narrator for weather, recall retrieves the original sales result on demand', async () => {
  const fetch = globalThis.fetch
  const location = { name: '样例城', feature_code: 'PPLC', timezone: 'UTC', latitude: 30, longitude: 103 }
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetch(url, init)
    if (String(url).includes('geocoding-api.open-meteo.com/')) return Response.json({ results: [location] })
    if (String(url).includes('api.open-meteo.com/')) return Response.json({
      ...location, utc_offset_seconds: 0, current_units: { temperature_2m: '°C' },
      current: { time: new Date().toISOString().slice(0, 16), weather_code: 0, temperature_2m: 20 },
    })
    throw new Error('Unexpected external call')
  })
  const result = { ok: true, query: '查一下上月销量', answer: '上月售出 320 台。', playback: 'interrupted', sources: ['样例月报'] }
  const a = await setup(false, true, { holdFirstReceipt: true, lookupResult: result })
  try {
    a.held.resolve()
    const live = a.peers[0]!
    const delivery = a.http('/say', { id: 'sales-1', text: '销量已查到。' + result.answer })
    await expect.poll(() => a.messages.some(m => m.item?.type === 'message')).toBe(true)
    const narrator = a.peers[1]!
    const closed = once(narrator, 'close')
    const narration = a.messages.findLast(m => m.type === 'session.update')!.session
    expect(narration.tools).toBeUndefined()
    expect(narration.instructions).toContain('严禁把“你”改成“我”')
    expect(a.messages.find(m => m.item?.type === 'message')!.item.content[0].text)
      .toContain('<tts>销量已查到。上月售出 320 台。</tts>')
    control(narrator, 'response.created', { response: { id: 'r10' } })
    a.reply(10, result.answer)
    await closed
    await expect.poll(() => a.commands.some(c => c.type === 'play.end')).toBe(true)
    a.startTurn(1, a.commands.find(c => c.type === 'play')!.id)
    expect(await (await delivery).json()).toMatchObject({ status: 'interrupted' })
    a.commit(1, '样例城天气怎么样')
    const weather = { type: 'function_call', name: 'get_weather', call_id: 'w', arguments: '{"place":"样例城","timeRange":"now"}' }
    control(live, 'response.done', { response: { id: 'r1', status: 'completed', output: [weather] } })
    await expect.poll(() => a.messages.some(m => m.item?.call_id === 'w')).toBe(true)
    expect(JSON.parse(a.messages.find(m => m.item?.call_id === 'w')!.item.output)).toMatchObject({ ok: true, temperature: 20 })
    control(live, 'response.created', { response: { id: 'r2' } })
    a.reply(2, '现在晴，20 度。')
    await expect.poll(() => a.ingress.some(m => m.frontReply === '现在晴，20 度。')).toBe(true)
    expect(a.ingress.some(m => m.path.endsWith('/lookup'))).toBe(false)
    expect(a.messages.filter(m => m.type === 'session.update').some(m => m.session.instructions.includes('320 台'))).toBe(false)

    a.startTurn(3)
    a.commit(3, '刚才的销量是多少')
    const recall = { type: 'function_call', name: 'quick_lookup', call_id: 'q',
      arguments: JSON.stringify({ kind: 'recall', query: '上月销量' }) }
    control(live, 'response.done', { response: { id: 'r3', status: 'completed', output: [recall] } })
    await expect.poll(() => a.messages.some(m => m.item?.call_id === 'q')).toBe(true)
    expect(JSON.parse(a.messages.find(m => m.item?.call_id === 'q')!.item.output)).toEqual(result)
    expect(a.ingress.filter(m => m.path.endsWith('/lookup'))).toMatchObject([{ kind: 'recall', query: '上月销量' }])
    control(live, 'response.created', { response: { id: 'r4' } })
    a.reply(4, result.answer)
    await expect.poll(() => a.ingress.some(m => m.frontReply === result.answer)).toBe(true)
    expect(a.ingress.some(m => m.path.endsWith('/harness'))).toBe(false)
  } finally {
    mock.mockRestore()
    await a.close()
  }
})

async function startHarnessCall(a: Awaited<ReturnType<typeof setup>>, preamble = '', task = '查一下最新科技新闻') {
  a.startTurn(1)
  await expect.poll(() => a.messages.some(m => m.type === 'input_audio_buffer.append')).toBe(true)
  a.commit(1, task)
  if (preamble) a.reply(1, preamble, false)
  const peer = a.peers.at(-1)!
  const call = { response_id: 'r1', name: 'ask_harness', arguments: JSON.stringify({ task }), call_id: 'c1' }
  control(peer, 'response.function_call_arguments.done', call)
  control(peer, 'response.done', { response: { id: 'r1', status: 'completed', output: [{ type: 'function_call', ...call }] } })
  await expect.poll(() => a.ingress.filter(m => m.path.endsWith('/harness'))).toHaveLength(1)
}

test('Omni can delegate a one-off task to authorized tools without starting an activity', async () => {
  const a = await setup(false, true, { harnessResult: { ok: true, status: 'running' } })
  try {
    const { instructions, tools } = a.messages[0]!.session
    const delegate = tools.find((t: Item) => t.function.name === 'ask_harness')?.function
    expect(instructions).toMatch(/ask_harness.*无需.*活动/)
    expect(delegate?.description).toMatch(/一次性.*已授权.*工具/)
    const task = '把今天的会议纪要整理成文档'
    await startHarnessCall(a, '', task)
    expect(a.ingress.find(m => m.path.endsWith('/harness'))).toMatchObject({ task })
    expect(a.ingress.some(m => m.path.endsWith('/run'))).toBe(false)
  } finally { await a.close() }
})

async function pendingAcknowledgement(a: Awaited<ReturnType<typeof setup>>) {
  await startHarnessCall(a, '我帮你查查新闻。')
  await expect.poll(() => a.commands.find(m => m.type === 'play.end')?.samples).toBe(3200)
  return a.commands.find(m => m.type === 'play.end')!
}

test('a running DSH task starts during the acknowledgement and needs no second spoken promise', async () => {
  const a = await harnessWithAcknowledgement({ ok: true, status: 'running' })
  try {
    // Neither the HTTP response nor a device playback receipt is available yet.
    const { id, samples } = await pendingAcknowledgement(a)
    expect((await a.health()).foregroundBusy).toBe(true)
    a.held.resolve()
    await expect.poll(() => a.traces.some(t => t.event === 'duplex.harness' && t.status === 'running')).toBe(true)
    control(a.board, 'play.done', { id, samples, status: 'played' })
    await expect.poll(() => a.ingress.find(m => m.frontStatus)?.frontStatus).toBe('silent')
    expect(a.ingress.find(m => m.frontStatus)?.frontReply).toBeUndefined()
    expect(a.messages.filter(m => m.item?.type === 'function_call_output').map(m => m.item.call_id)).toEqual(['c1'])
    expect(a.messages.some(m => m.type === 'response.create')).toBe(false)
    expect(a.commands.filter(m => m.type === 'play')).toHaveLength(1)
    expect(a.traces.find(t => t.event === 'duplex.toolAck')).toMatchObject({ name: 'ask_harness', source: 'omni', status: 'played' })
    expect((await a.health()).duplex).toMatchObject({ turns: 1, played: 0, silent: 1 })
  } finally { await a.close() }
})

test('a failed acknowledgement leaves Omni responsible for telling the user that DSH is working', async () => {
  const a = await harnessWithAcknowledgement({ ok: true, status: 'running' })
  try {
    a.held.resolve()
    const { id } = await pendingAcknowledgement(a)
    control(a.board, 'play.done', { id, status: 'failed' })
    await expect.poll(() => a.messages.some(m => m.type === 'response.create')).toBe(true)
    control(a.peers.at(-1)!, 'response.created', { response: { id: 'r2' } })
    a.reply(2, '我查好就告诉你。')
    await expect.poll(() => a.ingress.find(m => m.frontStatus)).toMatchObject({ frontStatus: 'played', frontReply: '我查好就告诉你。' })
    expect(a.commands.filter(m => m.type === 'play')).toHaveLength(2)
  } finally { await a.close() }
})

test('a running DSH task without an Omni preamble requests one natural acknowledgement', async () => {
  const a = await setup(false, true, { harnessResult: { ok: true, status: 'running' } })
  try {
    a.held.resolve()
    await startHarnessCall(a)
    await expect.poll(() => a.messages.some(m => m.type === 'response.create')).toBe(true)
    expect(a.commands.some(m => m.type === 'play')).toBe(false)
    control(a.peers.at(-1)!, 'response.created', { response: { id: 'r2' } })
    a.reply(2, '我正在查新闻，查好了就告诉你。')
    await expect.poll(() => a.ingress.find(m => m.frontStatus)).toMatchObject({
      frontStatus: 'played', frontReply: '我正在查新闻，查好了就告诉你。',
    })
    expect(a.messages.filter(m => m.type === 'response.create')).toHaveLength(1)
    expect(a.commands.filter(m => m.type === 'play')).toHaveLength(1)
  } finally { await a.close() }
})

test('an early DSH answer can generate during the acknowledgement but only plays after its receipt', async () => {
  const a = await harnessWithAcknowledgement({ ok: true, status: 'completed', answer: '查到了三条新闻。' })
  try {
    a.held.resolve()
    const { id, samples } = await pendingAcknowledgement(a)
    await expect.poll(() => a.messages.some(m => m.type === 'response.create')).toBe(true)
    const peer = a.peers.at(-1)!
    control(peer, 'response.created', { response: { id: 'r2' } })
    a.reply(2, '查到了三条新闻。')
    // Drain the provider and device sockets before checking their relative ordering.
    peer.ping()
    await once(peer, 'pong')
    a.board.ping()
    await once(a.board, 'pong')
    expect(a.commands.filter(m => m.type === 'play')).toHaveLength(1)
    expect(a.ingress.some(m => m.frontStatus)).toBe(false)
    control(a.board, 'play.done', { id, samples, status: 'played' })
    await expect.poll(() => a.ingress.find(m => m.frontStatus)).toMatchObject({ frontStatus: 'played', frontReply: '查到了三条新闻。' })
    const plays = a.commands.filter(m => m.type === 'play')
    expect(plays).toHaveLength(2)
    expect(plays[1]!.id).not.toBe(id)
    expect(a.commands.filter(m => m.type === 'play.end').map(m => m.samples)).toEqual([3200, 3200])
    expect((await a.health()).duplex).toMatchObject({ turns: 1, played: 1 })
  } finally { await a.close() }
})

test.each(['pending', 'buffered'])('barge-in during Omni acknowledgement discards a %s result', async state => {
  const a = await harnessWithAcknowledgement({ ok: true, status: 'completed', answer: '过期结果' })
  try {
    const { id } = await pendingAcknowledgement(a)
    if (state === 'buffered') {
      a.held.resolve()
      await expect.poll(() => a.messages.some(m => m.type === 'response.create')).toBe(true)
      const peer = a.peers.at(-1)!
      control(peer, 'response.created', { response: { id: 'r3' } })
      a.reply(3, '过期结果')
      peer.ping()
      await once(peer, 'pong')
    }
    a.startTurn(2, id)
    await expect.poll(() => a.commands.some(m => m.type === 'cancel' && m.id === id)).toBe(true)
    a.held.resolve()
    a.commit(2, '换个话题')
    a.reply(2, '好呀，聊点什么？')
    await expect.poll(() => a.ingress.filter(m => m.frontStatus)).toHaveLength(2)
    expect(a.ingress.find(m => m.frontStatus === 'interrupted')).toMatchObject({ text: '查一下最新科技新闻' })
    expect(a.ingress.filter(m => m.frontReply).map(m => m.frontReply)).toEqual(['好呀，聊点什么？'])
    expect(a.messages.filter(m => m.type === 'response.create')).toHaveLength(state === 'buffered' ? 1 : 0)
    expect(a.commands.filter(m => m.type === 'play')).toHaveLength(2)
  } finally { await a.close() }
})

test('isolates stale video links and never turns an old JPEG or a previous boot into a new observation', async () => {
  const a = await setup()
  try {
    const stale = await a.open()
    const disconnected = once(stale, 'close')
    control(stale, 'video.hello', { deviceId: 'test-board', bootId: 'initial-boot', epoch: 'other-epoch' })
    expect((await disconnected)[0]).toBe(1008)
    expect((await a.health()).videoConnected).toBe(true)
    media(a.video, 8, 20, jpegBytes, a.clock())
    await expect.poll(async () => (await a.health()).frameSequence).toBe(20)
    const fresh = await a.http('/camera/frame', { requireAutonomous: true })
    expect(await fresh.json()).toMatchObject({ sequence: 20 })
    media(a.video, 8, 19, jpegBytes, a.clock())
    const pending = a.http('/camera/frame', { requireAutonomous: true })
    await expect.poll(async () => (await a.health()).frameSequence).toBe(20)
    control(a.board, 'state', { autonomous: false })
    expect((await pending).status).toBe(409)
    expect((await a.health()).frameAt).toBeUndefined()
  } finally {
    await a.close()
  }
})

test('clock mapping wraps at 2^32 milliseconds; subscribers never reuse retired samples', async () => {
  let now = 10_000
  const clock = createDeviceMedia({ clockMs: 0xfffffff0, now: () => now })
  now = 10_070
  expect(clock.stamp(0x10)).toBe(10_032)
  clock.ping(42)
  now = 10_090
  clock.pong({ id: 42, clockMs: 0x40 })
  expect(clock.uncertaintyMs).toBe(10)
  expect(clock.stamp(0x42)).toBe(10_082)
  const first = clock.push(jpegBytes, 17, 0x40)
  expect(clock.push(jpegBytes, 17, 0x41)).toBeUndefined()
  expect(await clock.read()).toBe(first)
  now = 12_001
  expect(clock.push(jpegBytes, 18, 0x41)).toBeUndefined()
  const controller = new AbortController()
  const waiting = clock.read({ after: first.time + 1, signal: controller.signal })
  controller.abort()
  expect(await waiting).toBeUndefined()
  const retired = clock.read()
  clock.reset()
  expect(await retired).toBeUndefined()
  expect(clock.latest).toBeUndefined()
})

test('view inspection keeps full resolution, supports a selected quadrilateral and fails closed without a new frame', async () => {
  const image = jpeg.encode({ width: 120, height: 96, data: Buffer.alloc(120 * 96 * 4, 220) }, 90).data
  const corners = [0.1, 0.1, 0.9, 0.2, 0.95, 0.8, 0.15, 0.85]
  const crop = jpeg.decode(rectifyJpeg(image, corners))
  expect(crop.width).toBe(96)
  expect(crop.height).toBe(72)
  expect(rectifyJpeg(image, Array(8).fill(0))).toBeUndefined()
  const fetcher = vi.fn(async (_endpoint: string, options: Item) => {
    const content = JSON.parse(options.body).messages[1].content
    expect(content).toHaveLength(3)
    expect(content[0].image_url.url).toBe('data:image/jpeg;base64,' + image.toString('base64'))
    return Response.json({ choices: [{ message: { content: '可见条件' } }] })
  })
  const vision = { url: 'https://service.invalid/v1', model: 'example', apiKey: 'test', fetcher }
  const args = { question: '请核对这里的条件', corners }
  const signal = new AbortController().signal
  expect((await inspectView(vision, undefined, args, signal)).ok).toBe(false)
  expect(fetcher).not.toHaveBeenCalled()
  const frame = { bytes: image, capturedAt: '2026-01-01T01:00:00Z' }
  expect(await inspectView(vision, frame, args, signal)).toMatchObject({ ok: true, observation: '可见条件' })
  expect(fetcher).toHaveBeenCalledOnce()
})

test('weather uses the place time zone, validates units and freshness, and will not guess an unknown city', async () => {
  const now = () => Date.parse('2026-12-24T23:45:00Z')
  const response = {
    latitude: 30, longitude: 103, utc_offset_seconds: 28800,
    current_units: { temperature_2m: '°C' },
    current: { time: '2026-12-25T07:30', weather_code: 2, temperature_2m: 13 },
    daily_units: { temperature_2m_min: '°C', temperature_2m_max: '°C' },
    daily: { time: ['2026-12-25', '2026-12-26'], weather_code: [1, 65], temperature_2m_min: [7, 8], temperature_2m_max: [14, 18] },
  }
  const fetcher = vi.fn(async (url: URL) => {
    if (url.pathname.includes('/search')) {
      if (url.searchParams.get('name') !== '目标') return Response.json({})
      return Response.json({ results: [{
        name: '目标', feature_code: 'PPLC', timezone: 'Asia/Shanghai', latitude: 30, longitude: 103, country: '本地',
      }] })
    }
    expect(url.searchParams.get('latitude')).toBe('30')
    expect(url.searchParams.get('longitude')).toBe('103')
    expect(url.searchParams.get('timezone')).toBe('Asia/Shanghai')
    return Response.json(response)
  })
  const weather = createWeatherQuery({ fetcher, now })
  expect(await weather({ place: '目标市' })).toMatchObject({ ok: true, temperature: 13, condition: '局部多云', timezone: 'Asia/Shanghai' })
  expect(await weather({ place: '目标', dayOffset: 1, timeRange: 'daily' })).toMatchObject({ ok: true, max: 18, condition: '大雨' })
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect((await weather({ place: '未知' })).ok).toBe(false)
  expect((await weather({ place: '' })).ok).toBe(false)
  response.current.time = '2026-12-20T07:30'
  expect((await weather({ place: '目标' })).ok).toBe(false)
  response.current.time = '2026-12-25T07:30'
  response.current_units.temperature_2m = '°F'
  expect((await weather({ place: '目标' })).ok).toBe(false)
})

test('weather resolves major international cities via English fallback and still flags same-scale homonyms', async () => {
  const now = () => Date.parse('2026-12-24T12:00:00Z')
  const byQuery: Record<string, Item[]> = {
    伦敦: [{ id: 6058560, name: '伦敦', country: '加拿大', admin1: '安大略省', country_code: 'CA',
      feature_code: 'PPL', population: 422324, timezone: 'America/Toronto', latitude: 42.98, longitude: -81.23 }],
    London: [
      { id: 2643743, name: '倫敦', country: '英国', admin1: '英格兰', country_code: 'GB',
        feature_code: 'PPLC', population: 8961989, timezone: 'Europe/London', latitude: 51.51, longitude: -0.13 },
      { id: 6058560, name: '伦敦', country: '加拿大', admin1: '安大略省', country_code: 'CA',
        feature_code: 'PPL', population: 422324, timezone: 'America/Toronto', latitude: 42.98, longitude: -81.23 },
    ],
    纽约: [],
    'New York': [{ id: 5128581, name: '紐約市', country: '美国', admin1: '纽约州', country_code: 'US',
      feature_code: 'PPL', population: 8804190, timezone: 'America/New_York', latitude: 40.71, longitude: -74.01 }],
    东京: [{ id: 1001, name: '东京', country: '中国', admin1: '江苏省', country_code: 'CN',
      feature_code: 'PPL', population: 3200, timezone: 'Asia/Shanghai', latitude: 32.1, longitude: 119.4 }],
    Tokyo: [{ id: 1850147, name: '東京', country: '日本', admin1: '东京都', country_code: 'JP',
      feature_code: 'PPLC', population: 9733276, timezone: 'Asia/Tokyo', latitude: 35.69, longitude: 139.69 }],
    新都: [],
    'Custom City': [{ id: 9001, name: '新都', country: '虚拟国', admin1: '中州', country_code: 'XX',
      feature_code: 'PPLC', population: 2000000, timezone: 'UTC', latitude: 10, longitude: 20 }],
    春田: [
      { id: 7001, name: '春田', country: '甲国', admin1: '东省', country_code: 'AA',
        feature_code: 'PPL', population: 120000, timezone: 'UTC', latitude: 11, longitude: 21 },
      { id: 7002, name: '春田', country: '乙国', admin1: '西省', country_code: 'BB',
        feature_code: 'PPL', population: 100000, timezone: 'UTC', latitude: 12, longitude: 22 },
    ],
  }
  const offsets: Record<string, [number, string]> = {
    'Europe/London': [0, '2026-12-24T11:45'],
    'America/Toronto': [-18000, '2026-12-24T06:45'],
    'America/New_York': [-18000, '2026-12-24T06:45'],
    'Asia/Tokyo': [32400, '2026-12-24T20:45'],
    UTC: [0, '2026-12-24T11:45'],
  }
  const fetcher = vi.fn(async (url: URL) => {
    if (url.pathname.includes('/search')) return Response.json({ results: byQuery[url.searchParams.get('name') ?? ''] ?? [] })
    const tz = url.searchParams.get('timezone') ?? 'UTC'
    const [utc_offset_seconds, time] = offsets[tz] ?? [0, '2026-12-24T11:45']
    return Response.json({
      latitude: Number(url.searchParams.get('latitude')), longitude: Number(url.searchParams.get('longitude')),
      utc_offset_seconds, current_units: { temperature_2m: '°C' },
      current: { time, weather_code: 1, temperature_2m: 9 },
    })
  })
  const weather = createWeatherQuery({ fetcher, now })
  expect(await weather({ place: '伦敦' })).toMatchObject({ ok: true, timezone: 'Europe/London', place: '英国 英格兰 倫敦' })
  expect(await weather({ place: '伦敦', region: '加拿大' })).toMatchObject({ ok: true, timezone: 'America/Toronto', place: '加拿大 安大略省 伦敦' })
  expect(await weather({ place: '纽约' })).toMatchObject({ ok: true, timezone: 'America/New_York', place: '美国 纽约州 紐約市' })
  expect(await weather({ place: '东京' })).toMatchObject({ ok: true, timezone: 'Asia/Tokyo', place: '日本 东京都 東京' })
  expect(await weather({ place: '新都', englishPlace: 'Custom City' })).toMatchObject({ ok: true, timezone: 'UTC', place: '虚拟国 中州 新都' })
  const ambiguous = await weather({ place: '春田' })
  expect(ambiguous.ok).toBe(false)
  expect(ambiguous.error).toContain('重名地点')
  expect((await weather({ place: '伦敦', englishPlace: 'x'.repeat(81) })).ok).toBe(false)
})

test('weather falls back to Chinese city suffix for prefecture-level cities with PPL homonyms', async () => {
  const now = () => Date.parse('2026-12-24T12:00:00Z')
  const byQuery: Record<string, Item[]> = {
    东莞: [
      { id: 1812546, name: '东莞', country: '中国', admin1: '山东省', country_code: 'CN',
        feature_code: 'PPL', timezone: 'Asia/Shanghai', latitude: 35.8, longitude: 118.9 },
      { id: 1812547, name: '东莞', country: '中国', admin1: '江苏省', country_code: 'CN',
        feature_code: 'PPL', timezone: 'Asia/Shanghai', latitude: 32.1, longitude: 120.1 },
    ],
    东莞市: [
      { id: 1812545, name: '东莞市', country: '中国', admin1: '广东', country_code: 'CN',
        feature_code: 'PPLA2', population: 9644871, timezone: 'Asia/Shanghai', latitude: 23.02, longitude: 113.75 },
    ],
  }
  const fetcher = vi.fn(async (url: URL) => {
    if (url.pathname.includes('/search')) return Response.json({ results: byQuery[url.searchParams.get('name') ?? ''] ?? [] })
    return Response.json({
      latitude: Number(url.searchParams.get('latitude')), longitude: Number(url.searchParams.get('longitude')),
      utc_offset_seconds: 28800, current_units: { temperature_2m: '°C' },
      current: { time: '2026-12-24T19:45', weather_code: 0, temperature_2m: 20 },
    })
  })
  const weather = createWeatherQuery({ fetcher, now })
  expect(await weather({ place: '东莞' })).toMatchObject({
    ok: true, place: '中国 广东 东莞市', timezone: 'Asia/Shanghai', temperature: 20, condition: '晴',
  })
})

test('an interrupted tool request cannot launch a replacement run', async () => {
  const ctrl = new AbortController()
  const asr = Promise.withResolvers<string>()
  const canControl = vi.fn(() => true)
  const execute = createDuplexToolRunner({ runUrl: 'http://127.0.0.1:0', token, canControl, trace: vi.fn() })
  const result = execute('control_run', { operation: 'pause' }, { context: {}, signal: ctrl.signal, transcriptPromise: asr.promise })
  ctrl.abort()
  asr.resolve('暂停')
  await expect(result).rejects.toThrow()
  expect(canControl).not.toHaveBeenCalled()
})

test('control drops late status details after the foreground device loses authorization', async () => {
  let authorized = true
  const fetcher = vi.fn(async () => {
    authorized = false
    return Response.json({ ok: true, status: 'status', summary: '上次授权下的进度' })
  })
  const execute = createDuplexToolRunner({
    runUrl: 'http://localhost.invalid/kairos/api/esp32/run', token, fetcher, trace: vi.fn(), canControl: () => authorized,
  })
  const context = { deviceId: 'board', turnId: 't1', observationEpoch: 'epoch', at: new Date().toISOString() }
  const meta = { context, signal: new AbortController().signal, transcriptPromise: Promise.resolve('现在呢') }
  const output = await execute('control_run', { operation: 'status' }, meta)
  expect(fetcher).toHaveBeenCalledOnce()
  expect(output.ok).toBe(false)
  expect(JSON.stringify(output)).not.toContain('上次授权下的进度')
})

test('lookup checks authorization before and after the request and drops late or unrelated data', async () => {
  const response = Promise.withResolvers<Response>()
  const fetcher = vi.fn(() => response.promise)
  let authorized = false
  const execute = createDuplexToolRunner({
    harnessUrl: 'http://localhost.invalid/kairos/api/esp32/harness', token, fetcher, trace: vi.fn(),
    canControl: () => authorized,
  })
  const context = { deviceId: 'board', turnId: 't1', observationEpoch: 'epoch', at: new Date().toISOString() }
  const meta = { context, signal: new AbortController().signal, callId: 'q1' }
  const recall = { kind: 'recall', query: '原来查的销量' }
  expect(await execute('quick_lookup', recall, meta)).toMatchObject({ ok: false })
  authorized = true
  for (const args of [{ ...recall, query: '字'.repeat(501) }, { ...recall, kind: 'private' }]) {
    expect(await execute('quick_lookup', args, meta)).toMatchObject({ ok: false })
  }
  expect(fetcher).not.toHaveBeenCalled()
  const pending = execute('quick_lookup', recall, meta)
  expect(fetcher).toHaveBeenCalledOnce()
  authorized = false
  response.resolve(Response.json({ ok: true, answer: '上一个设备的结果' }))
  const result = await pending
  expect(result.ok).toBe(false)
  expect(JSON.stringify(result)).not.toContain('上一个设备')
})

test('recall distinguishes a pending job from a missing result and never returns unverified answers', async () => {
  const fetcher = vi.fn()
  const execute = createDuplexToolRunner({
    harnessUrl: 'http://localhost.invalid/kairos/api/esp32/harness', token, fetcher, trace: vi.fn(),
    canControl: () => true,
  })
  const context = { deviceId: 'board', turnId: 't1', observationEpoch: 'epoch', at: new Date().toISOString() }
  const meta = { context, signal: new AbortController().signal, callId: 'q1' }
  for (const status of ['running', 'missing', 'denied']) {
    fetcher.mockResolvedValueOnce(Response.json({ ok: false, status, answer: '不可外传', error: '不可外传' }))
    const result = await execute('quick_lookup', { kind: 'recall', query: '销量' }, meta)
    expect(result).toMatchObject({ ok: false, status })
    expect(JSON.stringify(result)).not.toContain('不可外传')
  }
  fetcher.mockResolvedValueOnce(Response.json({ ok: true, status: 'completed', answer: '无来源的数字' }))
  expect(await execute('quick_lookup', { kind: 'search', query: '销量' }, meta)).toMatchObject({ ok: false })
})

test('ask_harness delegates arbitrary tasks to DSH Host with gateway token and traces outcome', async () => {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('http://127.0.0.1:3193/kairos/api/esp32/harness')
    expect((init.headers as Record<string, string>)['x-kairos-token']).toBe(token)
    const body = JSON.parse(String(init.body))
    expect(body).toMatchObject({ task: '查今天最新科技新闻并总结', deviceId: 'lckfb-szpi', turnId: 't1', requestId: 't1:c1' })
    return Response.json({ ok: true, status: 'completed', answer: '这是由 DSH 主系统检索并整理的结果。' })
  })
  const trace = vi.fn()
  const execute = createDuplexToolRunner({
    harnessUrl: 'http://127.0.0.1:3193/kairos/api/esp32/harness',
    token,
    trace,
    fetcher,
  })
  const result = await execute('ask_harness', { task: '查今天最新科技新闻并总结' }, {
    context: { deviceId: 'lckfb-szpi', turnId: 't1', at: '2026-12-25T04:00:00.000Z' },
    signal: new AbortController().signal,
    callId: 'c1',
  })
  expect(result).toEqual({ ok: true, status: 'completed', answer: '这是由 DSH 主系统检索并整理的结果。' })
  expect(trace).toHaveBeenCalledWith('duplex.harness', expect.objectContaining({ callId: 'c1', turnId: 't1', ok: true, status: 'completed' }))
})
