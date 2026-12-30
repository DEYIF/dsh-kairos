import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import jpeg from 'jpeg-js'
import OpusScript from 'opusscript'
import WebSocket, { WebSocketServer } from 'ws'
import { expect, test } from 'vitest'
import { createDeviceGateway } from '../scripts/esp32-device-gateway.mjs'
import { createDeviceOffer } from './helpers/device-peer.ts'

const host = '127.0.0.1'
const token = 'ephemeral-duplex-lab-credential'
const deviceId = 'test-board'
const poll = { timeout: 4000, interval: 15 }
type Item = Record<string, any>

function send(socket: { send(data: string): unknown }, type: string, fields: Item = {}) {
  socket.send(JSON.stringify({ type, ...fields }))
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

test('WebRTC requires TLS signaling and a primary device binding', async () => {
  const config = { host, token, port: 0, wsPort: 0, expectedTransport: 'webrtc', standalone: true }
  await expect(createDeviceGateway({ ...config, expectedDeviceId: deviceId })).rejects.toThrow(/TLS/)
  await expect(createDeviceGateway({ ...config, tls: {} })).rejects.toThrow(/bound primary device/)
  const bound = { ...config, tls: {}, expectedDeviceId: deviceId }
  await expect(createDeviceGateway(bound)).rejects.toThrow(/continuous Omni audio/)
  await expect(createDeviceGateway({ ...bound, omniRealtime: { apiKey: 'test-only', vad: 'manual' } }))
    .rejects.toThrow(/disable manual VAD/)
})

test.for([
  { standalone: true, scenario: 'authenticated WebRTC carries overlapping Opus, JPEG, barge-in and playback receipts without a WSS media fallback' },
  { standalone: false, scenario: 'WebRTC DSH narration lets Omni interrupt from microphone audio alone without a device speech marker' },
])('$scenario',
  { timeout: 25_000 }, async ({ standalone }, { skip, onTestFinished }) => {
    const tls = loopbackTls()
    if (!tls) return skip('OpenSSL or Git for Windows is needed for the WSS fixture')
    const dataDir = await mkdtemp(join(tmpdir(), 'rtc-device-gateway-'))
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }))
    const omni = new WebSocketServer({ host, port: 0 })
    await once(omni, 'listening')
    onTestFinished(async () => {
      for (const client of omni.clients) client.terminate()
      await new Promise<void>(resolve => omni.close(() => resolve()))
    })
    const messages: Item[] = []
    const peers: WebSocket[] = []
    omni.on('connection', socket => {
      peers.push(socket)
      send(socket, 'session.created', { session: { id: 'test-session', model: 'simulated' } })
      socket.on('message', bytes => {
        const msg = JSON.parse(bytes.toString())
        if (socket === peers[0]) messages.push(msg)
        if (msg.type === 'session.update') send(socket, 'session.updated', { session: msg.session })
        if (!standalone && socket !== peers[0] && msg.type === 'response.create') {
          // Keep the narrator open until the cloud VAD cancels its playback.
          send(socket, 'response.created', { response: { id: 'narration' } })
          send(socket, 'response.audio.delta', { response_id: 'narration', delta: Buffer.alloc(48_000, 3).toString('base64') })
        }
      })
    })
    const traces: Item[] = []
    const gateway = await createDeviceGateway({
      host, token, tls, dataDir, port: 0, wsPort: 0, expectedTransport: 'webrtc', expectedDeviceId: deviceId,
      standalone, log: (_: string, data: string) => traces.push(JSON.parse(data)),
      utteranceUrl: 'http://127.0.0.1:' + (omni.address() as any).port + '/mock',
      omniRealtime: { url: 'ws://127.0.0.1:' + (omni.address() as any).port, apiKey: 'test-only' },
    })
    onTestFinished(() => gateway.close())
    const base = 'http://127.0.0.1:' + gateway.localAddress.port
    const health = async () => (await fetch(base + '/health')).json() as Promise<Item>
    const open = async (credential = token) => {
      const socket = new WebSocket('wss://127.0.0.1:' + gateway.deviceAddress.port + '/device', {
        ca: tls.cert, headers: { authorization: 'Bearer ' + credential },
      })
      await once(socket, 'open')
      onTestFinished(() => socket.terminate())
      return socket
    }
    await expect(open('invalid')).rejects.toThrow(/401/)

    const device = await createDeviceOffer()
    onTestFinished(() => device.close())
    const offer = { version: 1, deviceId, sdp: device.sdp }
    const hello = {
      version: 2, transport: 'webrtc', deviceId, bootId: 'test-boot', firmware: 'duplex-webrtc',
      autonomous: false, privacy: true, display: true, camera: true, audio: true, opus: true, audioStream: true,
      frameClock: true, videoSocket: false, videoChunks: true, videoStream: true,
    }
    const signal = await open()
    const signaling: boolean[] = []
    signal.on('message', (_, binary) => signaling.push(binary))
    const answer = once(signal, 'message', { signal: AbortSignal.timeout(8000) })
    send(signal, 'rtc.offer', offer)
    const [sdp, binary] = await answer
    expect(binary).toBe(false)
    expect(sdp.toString().startsWith('v=0\r\n')).toBe(true)
    await device.accept(sdp.toString())
    expect((await health()).connected).toBe(false)

    const control = device.channels.get('kairos-control')!
    const video = device.channels.get('kairos-video')!
    const boot = performance.now() - 100
    const clock = () => Math.floor(performance.now() - boot)
    const commands: Item[] = []
    control.onMessage.subscribe(data => {
      const command = JSON.parse(data.toString())
      commands.push(command)
      if (command.type === 'clock.ping') send(control, 'clock.pong', {
        id: command.id, clockMs: clock(), rtcRx: 0, rtcLost: 0, rtcLate: 0, rtcTxDropped: 0,
      })
      if (command.type === 'cancel') send(control, 'play.done', { id: command.id, status: 'interrupted', samples: 320 })
    })
    const command = (type: string, n = 0) => commands.filter(m => m.type === type)[n]
    send(control, 'hello', { ...hello, clockMs: clock() })
    await expect.poll(() => command('hello.ack'), poll).toMatchObject({
      opus: true, audioStream: true, videoSocket: false, videoChunks: true, frameClock: true,
    })
    await expect.poll(health, poll).toMatchObject({
      connected: true, deviceId, transport: 'webrtc', deviceTls: true, autonomous: false, omniReady: false,
      deviceStats: { rtcRx: 0, rtcLost: 0, rtcLate: 0, rtcTxDropped: 0 },
      rtcStats: { rtpIn: 0, rtpOut: 0, rtpLost: 0, rtpLate: 0 },
    })
    expect(peers).toHaveLength(0)
    expect(traces.find(t => t.event === 'device.metrics')).toMatchObject({
      rtcRx: 0, rtcStats: { rtpIn: 0, rtpOut: 0, rtpLost: 0, rtpLate: 0 },
    })
    send(control, 'state', { autonomous: true })
    await expect.poll(health, poll).toMatchObject({ autonomous: true, omniReady: true, videoStreaming: true })

    // Neither a forged transport label nor an unbound offer can replace a live peer.
    for (const message of [
      { type: 'hello', ...hello }, { type: 'hello', ...hello, transport: 'wifi' },
      { type: 'rtc.offer', ...offer, deviceId: 'other-board' },
    ]) {
      const other = await open()
      const closed = once(other, 'close')
      other.send(JSON.stringify(message))
      expect((await closed)[0]).toBe(1008)
    }
    expect(peers).toHaveLength(1)
    const cloud = peers[0]
    const codec = new OpusScript(16_000, 1, OpusScript.Application.VOIP)
    onTestFinished(() => codec.delete())
    if (!standalone) {
      const say = async () => (await fetch(base + '/say/autonomous', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId, id: 'run-lab-answer', text: '这是后台查询返回的结果。' }),
      })).json() as Promise<Item>
      const pending = say().catch(error => error)
      await expect.poll(() => command('play'), poll).toMatchObject({ rtpTimestamp: expect.any(Number) })
      const { id } = command('play')
      send(control, 'play.ready', { id })
      await expect.poll(() => device.packets.length, poll).toBeGreaterThan(1)
      send(control, 'play.started', { id, generation: 1, clockMs: clock() })
      await expect.poll(() => traces.some(t => t.event === 'play.started'), poll).toBe(true)
      const micMessages = () => messages.filter(m => m.type === 'input_audio_buffer.append')
      expect(micMessages()).toHaveLength(0)
      // SRTP carries the microphone. No speech.start or interrupt on SCTP.
      const pcm = Buffer.alloc(640)
      for (let i = 0; i < 320; i++) pcm.writeInt16LE(Math.round(5000 * Math.sin(i / 8)), i * 2)
      const packets = Array.from({ length: 3 }, () => codec.encode(pcm, 320))
      for (const packet of packets) await device.sendOpus(packet)
      await expect.poll(health, poll).toMatchObject({ audioDuringPlay: 3, rtcStats: { rtpIn: 3 } })
      await expect.poll(() => micMessages().length, poll).toBe(packets.length)
      expect(micMessages().map(m => m.audio)).toEqual(packets.map(packet => codec.decode(packet).toString('base64')))
      expect(command('cancel')).toBeUndefined()
      send(cloud, 'input_audio_buffer.speech_started', { item_id: 'barge' })
      await expect.poll(() => command('cancel'), poll).toMatchObject({ id })
      const result = await pending
      expect(result).toMatchObject({ status: 'interrupted', samples: 320 })
      expect(result.systemCancelled).not.toBe(true)
      expect(traces.find(t => t.event === 'play.receipt')).toMatchObject({
        status: 'interrupted', wireId: id, uplinkFrames: packets.length, omniInputFrames: packets.length,
      })
      expect(await say()).toEqual(result)
      await expect.poll(() => peers[1]?.readyState, poll).toBe(WebSocket.CLOSED)
      expect(cloud.readyState).toBe(WebSocket.OPEN)
      expect(traces.find(t => t.event === 'duplex.start')).toMatchObject({ source: 'cloud', duringPlayback: true })
      expect(commands.filter(m => m.type === 'play')).toHaveLength(1)
      expect(command('play.end')).toBeUndefined()
      return
    }
    const mic = () => device.sendOpus(codec.encode(Buffer.alloc(640), 320))
    async function startTurn(id: number, playbackId?: number) {
      send(control, 'speech.start', { id, playbackId })
      await mic()
      send(cloud, 'input_audio_buffer.speech_started', { item_id: 'i' + id })
    }
    function reply(id: number, complete: boolean) {
      const item_id = 'i' + id
      const response_id = 'r' + id
      send(control, 'speech.end', { id, status: 'ok' })
      send(cloud, 'input_audio_buffer.speech_stopped', { item_id })
      send(cloud, 'input_audio_buffer.committed', { item_id })
      send(cloud, 'conversation.item.input_audio_transcription.completed', { item_id, transcript: '第' + id + '轮' })
      send(cloud, 'response.created', { response: { id: response_id } })
      send(cloud, 'response.audio_transcript.delta', { response_id, delta: '回复' + id })
      send(cloud, 'response.audio.delta', { response_id, delta: Buffer.alloc(9600, 1).toString('base64') })
      if (complete) send(cloud, 'response.done', { response: { id: response_id, status: 'completed' } })
    }

    await startTurn(1)
    await expect.poll(() => messages.some(m => m.type === 'input_audio_buffer.append'), poll).toBe(true)
    reply(1, false)
    await expect.poll(() => command('play'), poll).toMatchObject({ rtpTimestamp: expect.any(Number) })
    const first = command('play')
    expect(device.packets).toHaveLength(0)
    send(control, 'play.ready', { id: first.id })
    await expect.poll(() => device.packets.length, poll).toBeGreaterThanOrEqual(2)
    send(control, 'play.started', { id: first.id, generation: 1, clockMs: clock() })
    const [one, two] = device.packets
    expect(one.header).toMatchObject({ payloadType: 111, timestamp: first.rtpTimestamp })
    expect(two.header.timestamp).toBe((first.rtpTimestamp + 960) >>> 0)
    expect(codec.decode(one.payload)).toHaveLength(640)

    // A single JPEG spans multiple SCTP messages while RTP crosses a sequence wrap.
    const image = jpeg.encode({ width: 16, height: 16, data: Buffer.alloc(16 * 16 * 4, 255) }).data
    const stamp = clock()
    // Legacy WSS microphone frames must never bypass SRTP sequencing, and each
    // data channel must ignore messages intended for the other channel.
    const legacyMic = Buffer.concat([Buffer.from([9, 0, 0, 0, 99]), codec.encode(Buffer.alloc(640), 320)])
    control.send(legacyMic)
    video.send(legacyMic)
    control.send(piece(12, stamp, image.length, 0, image))
    send(video, 'state', { autonomous: false })
    let micFrames = 0
    for (let offset = 0; offset < image.length; offset += 256) {
      video.send(piece(13, stamp, image.length, offset, image.subarray(offset, offset + 256)))
      await mic()
      micFrames++
    }
    await expect.poll(() => command('video.ack'), poll).toMatchObject({ id: 13 })
    await expect.poll(health, poll).toMatchObject({
      frameSequence: 13, videoReceived: 1, audioDuringPlay: micFrames, audioFrames: micFrames + 1,
      audioInvalid: 0, audioGaps: 0, rtcStats: { rtpIn: micFrames + 1, rtpLost: 0, rtpLate: 0 },
    })
    await startTurn(2, first.id)
    await expect.poll(() => command('cancel'), poll).toMatchObject({ id: first.id })
    await expect.poll(() => traces.filter(t => t.event === 'duplex.cloudSpeech').length, poll).toBe(2)
    video.send(piece(14, clock(), image.length, 0, image))
    await expect.poll(() => messages.some(m =>
      m.type === 'input_image_buffer.append' && m.image === image.toString('base64')), poll).toBe(true)
    reply(2, true)
    await expect.poll(() => command('play', 1), poll).toMatchObject({ rtpTimestamp: expect.any(Number) })
    const second = command('play', 1)
    const before = device.packets.length
    send(control, 'play.ready', { id: second.id })
    await expect.poll(() => device.packets[before]?.header.timestamp, poll).toBe(second.rtpTimestamp)
    send(control, 'play.started', { id: second.id, generation: 2, clockMs: clock() })
    await expect.poll(() => command('play.end'), poll).toMatchObject({ id: second.id })
    const samples = command('play.end').samples
    await expect.poll(() => (device.packets.length - before) * 320, poll).toBe(samples)
    expect((await health()).duplex.played).toBe(0)
    send(control, 'play.done', { id: second.id, generation: 2, status: 'played', samples, clockMs: clock() })
    await expect.poll(health, poll).toMatchObject({
      duplex: { played: 1, interrupted: 1 }, rtcStats: { rtpOut: device.packets.length },
    })
    expect(signaling).toEqual([false])
    expect(JSON.stringify(traces)).not.toMatch(/a=ice-pwd:|a=fingerprint:|a=candidate:/)

    // Signaling is single-use. Injecting media on WSS must also close the peer and clear its frame.
    const disconnected = once(signal, 'close')
    signal.send(piece(15, clock(), image.length, 0, image))
    expect((await disconnected)[0]).toBe(1008)
    await expect.poll(health, poll).toMatchObject({ connected: false, omniReady: false, audioFrames: 0 })
    expect((await health()).frameSequence).toBeUndefined()
    await expect.poll(() => cloud.readyState, poll).toBe(WebSocket.CLOSED)
  })
