import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import WebSocket from 'ws'
import { createDeviceGateway } from '../scripts/esp32-device-gateway.mjs'
import { ConversationMemory } from '../src/conversation-memory.ts'
import { JsonState } from '../src/data.ts'
import type { DeviceApiHost } from '../src/device-api.ts'
import { capturePersonEnrollment } from '../src/esp32-kind.ts'
import { registerPeoplePanelApi } from '../src/people-panel-api.ts'
import { createPersonEnrollment, personEnrollmentPath, registerPersonEnrollmentApi } from '../src/person-enrollment-api.ts'

const token = 'local-test-gateway-enrollment-token'
const deviceId = 'lckfb-szpi'

function sendMedia(board: WebSocket, kind: number, id: number, bytes: Buffer) {
  const header = Buffer.alloc(5)
  header[0] = kind
  header.writeUInt32BE(id, 1)
  board.send(Buffer.concat([header, bytes]))
}

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-gateway-enrollment-'))
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0, log: () => {}, tts: async () => Buffer.alloc(640),
  })
  const board = new WebSocket('ws://127.0.0.1:' + gateway.deviceAddress.port + '/device', {
    headers: { Authorization: 'Bearer ' + token },
  })
  const acknowledged = once(board, 'message')
  await once(board, 'open')
  board.send(JSON.stringify({
    type: 'hello', version: 2, deviceId, bootId: 'enrollment-test', autonomous: false,
    audio: true, camera: true, display: true, personEnrollment: true,
  }))
  await acknowledged
  const request = (modality: string, secret = token, signal?: AbortSignal) =>
    fetch('http://127.0.0.1:' + gateway.localAddress.port + '/person-enrollment', {
      method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, modality, displayName: '林岚' }),
      signal,
    })
  return { dir, gateway, board, request, close: async () => {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  } }
}

it('returns only voice sampled after confirmation on the paired board and keeps the sample in memory', async () => {
  const { dir, board, request, close } = await harness()
  try {
    const before = await readdir(dir, { recursive: true })
    const enrollment = once(board, 'message')
    const response = request('voice')
    const [raw] = await Promise.race([enrollment, response.then(result => {
      throw new Error('The enrollment request finished before board confirmation with HTTP ' + result.status)
    })])
    const command = JSON.parse(raw.toString())
    expect(command).toMatchObject({ type: 'enroll.request', modality: 'voice', id: expect.any(Number) })
    sendMedia(board, 2, command.id, Buffer.alloc(100, 33))
    board.send(JSON.stringify({ type: 'enroll.confirm', id: command.id, status: 'ok' }))
    const pcm = Buffer.alloc(4 * 16000 * 2, 45)
    sendMedia(board, 2, command.id, pcm)
    board.send(JSON.stringify({ type: 'sense.done', id: command.id, status: 'ok' }))
    const result = await response
    expect(result.status).toBe(200)
    const body = await result.json()
    expect(body).toMatchObject({ ok: true, status: 'ok', sample: { contentType: 'audio/wav', base64: expect.any(String) } })
    const wav = Buffer.from(body.sample.base64, 'base64')
    expect(wav.subarray(0, 4).toString()).toBe('RIFF')
    expect(wav.subarray(44).equals(pcm)).toBe(true)
    expect(await readdir(dir, { recursive: true })).toEqual(before)
  } finally {
    await close()
  }
})

it('captures one face frame only after board confirmation and keeps it off disk', async () => {
  const { dir, board, request, close } = await harness()
  try {
    const before = await readdir(dir, { recursive: true })
    const enrollment = once(board, 'message')
    const response = request('face')
    const [raw] = await Promise.race([enrollment, response.then(result => {
      throw new Error('The enrollment request finished before board confirmation with HTTP ' + result.status)
    })])
    const command = JSON.parse(raw.toString())
    expect(command).toMatchObject({ type: 'enroll.request', modality: 'face', id: expect.any(Number) })
    sendMedia(board, 3, command.id, Buffer.from([0xff, 0xd8, 11, 0xff, 0xd9]))
    board.send(JSON.stringify({ type: 'enroll.confirm', id: command.id, status: 'ok' }))
    const jpeg = Buffer.from([0xff, 0xd8, 12, 0xff, 0xd9])
    sendMedia(board, 3, command.id, jpeg)
    board.send(JSON.stringify({ type: 'sense.done', id: command.id, status: 'ok' }))
    const result = await response
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ ok: true, sample: { contentType: 'image/jpeg', base64: jpeg.toString('base64') } })
    expect(await readdir(dir, { recursive: true })).toEqual(before)
  } finally {
    await close()
  }
})

it('rejects unauthenticated enrollment and cancels an unconfirmed request when the Host disconnects', async () => {
  const { dir, gateway, board, request, close } = await harness()
  try {
    const before = await readdir(dir, { recursive: true })
    expect((await request('voice', 'invalid')).status).toBe(401)
    const enrollment = once(board, 'message')
    const abort = new AbortController()
    const response = request('voice', token, abort.signal).catch(error => error)
    const [raw] = await enrollment
    const command = JSON.parse(raw.toString())
    expect(command.type).toBe('enroll.request')
    const cancelled = once(board, 'message')
    abort.abort()
    expect(await response).toMatchObject({ name: 'AbortError' })
    const [cancel] = await cancelled
    expect(JSON.parse(cancel.toString())).toEqual({ type: 'cancel', id: command.id })
    board.send(JSON.stringify({ type: 'enroll.confirm', id: command.id, status: 'ok' }))
    sendMedia(board, 2, command.id, Buffer.alloc(4 * 16000 * 2, 54))
    board.send(JSON.stringify({ type: 'sense.done', id: command.id, status: 'ok' }))
    const health = await fetch('http://127.0.0.1:' + gateway.localAddress.port + '/health').then(response => response.json())
    expect(health.foregroundBusy).toBe(false)
    expect(await readdir(dir, { recursive: true })).toEqual(before)
  } finally {
    await close()
  }
})

it('keeps ordinary playbacks and captures out of an active enrollment', async () => {
  const { gateway, board, request, close } = await harness()
  try {
    const enrollment = once(board, 'message')
    const abort = new AbortController()
    const response = request('voice', token, abort.signal).catch(error => error)
    const [raw] = await enrollment
    expect(JSON.parse(raw.toString()).type).toBe('enroll.request')
    const speak = fetch('http://127.0.0.1:' + gateway.localAddress.port + '/say', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '请记得关窗', id: 'independent-reminder' }),
      signal: AbortSignal.timeout(1200),
    }).catch(error => error)
    const unexpectedPlayback = once(board, 'message').then(([message]) => ({ command: JSON.parse(message.toString()).type }))
    const result = await Promise.race([speak, unexpectedPlayback])
    expect(result).toMatchObject({ status: 503 })
    const sense = await fetch('http://127.0.0.1:' + gateway.localAddress.port + '/sense', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })
    expect(sense.status).toBe(503)
    abort.abort()
    expect(await response).toMatchObject({ name: 'AbortError' })
  } finally {
    await close()
  }
})

it('shows the binding on the workbench only after a board-confirmed sample reaches the local extractor', async () => {
  const { dir, gateway, board, close } = await harness()
  const state = new JsonState(join(dir, 'state.json'))
  const memory = new ConversationMemory(state)
  const conversation = 'oc_household'
  const person = memory.upsertPerson(conversation, { name: '林岚' }, 'workbench-1')!
  let extracted: Buffer | undefined
  const pcm = Buffer.alloc(4 * 16000 * 2, 67)
  const authorizedConversation = () => conversation
  const service = createPersonEnrollment({
    state, memory, authorizedConversation,
    async capture(request, signal) {
      const sample = await capturePersonEnrollment({ deviceId, displayName: request.name, modality: request.modality },
        { bridgeUrl: 'http://127.0.0.1:' + gateway.localAddress.port + '/say', token }, signal)
      return { sample, release: async () => { sample.fill(0) } }
    },
    async extract(modality, sample) {
      if (modality !== 'voice' || !Buffer.isBuffer(sample) || !sample.subarray(44).equals(pcm)) {
        throw new Error('Local extractor received unexpected media')
      }
      extracted = sample
      return { model: 'voice-fixture', vectors: [[1, 0]] }
    },
  })
  const routes = new Map<string, Parameters<DeviceApiHost['register']>[0]>()
  const workbench = createServer((req, res) => {
    const route = routes.get(req.url ?? '')
    if (route !== undefined) void route.handler(req, res)
    else res.writeHead(404).end()
  })
  workbench.listen(0, '127.0.0.1')
  await once(workbench, 'listening')
  try {
    const address = workbench.address()
    if (!address || typeof address === 'string') throw new Error('The test workbench is not listening')
    const host = {
      host: address.address, port: address.port,
      register(route: Parameters<DeviceApiHost['register']>[0]) {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    }
    registerPersonEnrollmentApi(host, service)
    registerPeoplePanelApi(host, memory, authorizedConversation, undefined, service)
    const origin = 'http://127.0.0.1:' + address.port
    const headers = { 'X-Kairos-Request': '1' }
    const bindings = async () => {
      const response = await fetch(origin + '/kairos/api/people', { headers })
      return (await response.json()).people.find((item: { id: string }) => item.id === person.id).bindings
    }
    const boardRequest = once(board, 'message')
    const start = await fetch(origin + personEnrollmentPath, {
      method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'start', personId: person.id, modality: 'voice' }),
    })
    expect(start.status).toBe(202)
    expect(await start.json()).toMatchObject({ enrollment: { status: 'awaiting_confirmation' } })
    const [raw] = await boardRequest
    const command = JSON.parse(raw.toString())
    expect(command).toMatchObject({ type: 'enroll.request', modality: 'voice' })
    expect(await bindings()).toEqual({ voice: false, face: false })
    expect(extracted).toBeUndefined()
    board.send(JSON.stringify({ type: 'enroll.confirm', id: command.id, status: 'ok' }))
    sendMedia(board, 2, command.id, pcm)
    board.send(JSON.stringify({ type: 'sense.done', id: command.id, status: 'ok' }))
    await expect.poll(bindings).toEqual({ voice: true, face: false })
    expect(extracted?.every(byte => byte === 0)).toBe(true)
    expect(await readdir(dir, { recursive: true })).not.toContain('sample.wav')
  } finally {
    service.dispose()
    await new Promise<void>(resolve => { workbench.close(() => resolve()); workbench.closeAllConnections() })
    await close()
  }
})
