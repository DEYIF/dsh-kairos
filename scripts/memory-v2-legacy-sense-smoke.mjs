import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

assert.equal(process.argv.length, 2, 'Usage: node scripts/memory-v2-legacy-sense-smoke.mjs')
const runtime = 'legacy-sense-' + randomUUID().slice(0, 8)
const dir = join('.tmp-dsh', runtime)
const port = 3187
const gatewayPort = 19080
const wssPort = 19081
const boardId = 'lckfb-szpi'
const [wav, jpeg] = await Promise.all([
  readFile('tests/fixtures/fused-media/agreement.wav'), readFile('tests/fixtures/fused-media/desk.jpg'),
])

function pcmPayload(wav) {
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  for (let offset = 12; offset + 8 < wav.length;) {
    const kind = wav.toString('ascii', offset, offset + 4)
    const size = wav.readUInt32LE(offset + 4)
    const from = offset + 8
    assert(from + size <= wav.length)
    if (kind === 'fmt ') {
      assert.deepEqual([wav.readUInt16LE(from), wav.readUInt16LE(from + 2), wav.readUInt32LE(from + 4), wav.readUInt16LE(from + 14)],
        [1, 1, 16_000, 16])
    }
    if (kind === 'data') return wav.subarray(from, from + size)
    offset = from + size + (size % 2)
  }
  assert.fail('Missing fixture PCM')
}

const pcm = Buffer.alloc(5 * 32_000)
pcmPayload(wav).copy(pcm)
const modelConfig = {
  KAIROS_DEV_ASR_URL: 'http://127.0.0.1:19097/v1', KAIROS_DEV_ASR_NAME: 'whisper-base', KAIROS_DEV_ASR_API_KEY: '',
  KAIROS_DEV_VLM_URL: 'http://127.0.0.1:19096/v1', KAIROS_DEV_VLM_NAME: 'smolvlm-kairos-household', KAIROS_DEV_VLM_API_KEY: '',
  KAIROS_DEV_MODEL_URL: 'http://127.0.0.1:19095/v1', KAIROS_DEV_MODEL_NAME: 'qwen3-4b-instruct-2507-q4-k-m', KAIROS_DEV_MODEL_API_KEY: '',
}

async function launch(action) {
  const args = ['-NoProfile', '-File', 'scripts/kairos-dev.ps1', '-Action', action, '-RuntimeName', runtime, '-Port', String(port)]
  if (action === 'Start') args.push('-DeviceGateway', '-DevicePerception', '-RealModel', '-MemoryV2Mode', 'active',
    '-GatewayHttpPort', String(gatewayPort), '-GatewayWssPort', String(wssPort))
  const child = spawn('pwsh.exe', args, { windowsHide: true, stdio: 'inherit', env: { ...process.env, ...modelConfig } })
  assert.equal((await once(child, 'exit'))[0], 0, 'Isolated DSH ' + action)
}

function sendMedia(socket, modality, id, bytes) {
  const header = Buffer.alloc(5)
  header[0] = modality
  header.writeUInt32BE(id, 1)
  socket.send(Buffer.concat([header, bytes]))
}

let started = false
let socket
let boardError
let capture
try {
  await launch('Start')
  started = true
  const pairing = join(dir, 'data', 'device-gateway', '127.0.0.1')
  const [token, ca] = await Promise.all([readFile(join(pairing, 'device.token'), 'utf8'), readFile(join(pairing, 'server.cert.pem'))])
  socket = new WebSocket(`wss://127.0.0.1:${wssPort}/device`, { ca, headers: { authorization: 'Bearer ' + token.trim() } })
  socket.on('error', error => { boardError = error })
  socket.on('message', (payload, binary) => {
    if (binary) return
    const message = JSON.parse(payload.toString())
    if (message.type !== 'sense') return
    try {
      assert.equal(capture, undefined, 'A single manual Sense should capture once')
      assert.equal(message.frames, 5)
      assert.equal(message.seconds, 5)
      capture = (async () => {
        for (let frame = 0; frame < message.frames; frame++) {
          sendMedia(socket, 3, message.id, jpeg)
          await delay(15)
        }
        for (let offset = 0; offset < pcm.length; offset += 640) sendMedia(socket, 2, message.id, pcm.subarray(offset, offset + 640))
        socket.send(JSON.stringify({ type: 'sense.done', id: message.id, status: 'ok' }))
      })().catch(error => { boardError = error })
    } catch (error) { boardError = error }
  })
  await once(socket, 'open')
  const hello = once(socket, 'message')
  socket.send(JSON.stringify({ type: 'hello', version: 2, deviceId: boardId, bootId: runtime, autonomous: false, camera: true, audio: true }))
  assert.equal(JSON.parse((await hello)[0]).type, 'hello.ack')

  const response = await fetch(`http://127.0.0.1:${port}/kairos/api/esp32/event`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'sense' }), signal: AbortSignal.timeout(70_000),
  })
  const result = await response.json()
  await capture
  if (boardError) throw boardError
  assert.equal(response.status, 200, JSON.stringify(result))
  assert.equal(result.ok, true)
  assert.equal(result.status, 'ok')
  const state = JSON.parse(await readFile(join(dir, 'data', 'state.json'), 'utf8'))
  const session = state['kairos-memory:perception-session:' + result.sessionId]
  const observations = result.observationIds.map(id => state['kairos-memory:observation:' + id])
  assert.deepEqual(session.observationIds, result.observationIds)
  assert.equal(session.device, boardId)
  assert.equal(session.frames.length, 5)
  assert.equal(session.audio.durationMs, 5_000)
  assert.deepEqual(observations.map(record => record.modality), ['image', 'audio'])
  assert(observations.every(record => record.sessionId === session.id && record.captureTimeKnown === true && record.summary.length))
  assert(observations[1].transcript.length > 0)
  console.log(JSON.stringify({ runtime, sessionId: session.id, frames: session.frames.length,
    audioMs: session.audio.durationMs, observations: observations.map(({ id, modality, model }) => ({ id, modality, model })), routerQueued: true }))
} finally {
  socket?.terminate()
  if (started) await launch('Stop')
}
