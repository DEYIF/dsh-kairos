import { once } from 'node:events'
import { mkdtemp, readdir, rm, rmdir } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, test, vi } from 'vitest'
import WebSocket from 'ws'
import { createDeviceGateway } from '../scripts/esp32-device-gateway.mjs'
import type { RuntimeLike, SourceKindLike } from '../src/contracts.ts'
import type { DeviceApiHost } from '../src/device-api.ts'
import { NOTICE_KIND } from '../src/memory-v2/channel.ts'
import { startMemoryHost } from '../src/memory-v2/host.ts'
import { createEsp32NoticeTransport, ESP32_NOTICE_CHANNEL } from '../src/memory-v2/terminal-esp32.ts'
import type { playOnEsp32 } from '../src/esp32-kind.ts'
import { MemoryRuntime, type NoticeAction } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { TerminalRoutes } from '../src/memory-v2/terminal-routes.ts'

const token = 'gateway-fixture-esp32-token'
const deviceId = 'lckfb-szpi'

function notice(fields: Partial<NoticeAction> = {}): NoticeAction {
  return {
    id: 'kairos-v2:' + 'a'.repeat(64),
    scopeId: 'home',
    intentId: 'complete-homework',
    recipientId: 'child',
    revision: 1,
    channel: ESP32_NOTICE_CHANNEL,
    text: '先把作业做完。',
    ...fields,
  }
}

async function gatewayFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-v2-esp32-'))
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', token, dataDir: dir, port: 0, wsPort: 0,
    tts: async () => Buffer.alloc(640, 0x24), log: () => {},
  })
  const socket = new WebSocket(`ws://127.0.0.1:${gateway.deviceAddress.port}/device`, {
    headers: { authorization: `Bearer ${token}` },
  })
  const messages: Array<{ type: string; id: number; samples?: number }> = []
  socket.on('message', (raw, binary) => { if (!binary) messages.push(JSON.parse(raw.toString())) })
  await once(socket, 'open')
  socket.send(JSON.stringify({ type: 'hello', version: 2, deviceId, bootId: 'fixture-1', autonomous: false }))
  await vi.waitFor(() => expect(messages.some(item => item.type === 'hello.ack')).toBe(true))
  return {
    socket, messages, bridgeUrl: `http://127.0.0.1:${gateway.localAddress.port}/say`,
    async close() {
      socket.terminate()
      await gateway.close()
      const ledger = join(dir, 'esp32-delivery')
      for (const file of await readdir(ledger)) await rm(join(ledger, file))
      await rmdir(ledger)
      await rmdir(join(dir, 'voice', 'esp32'))
      await rmdir(join(dir, 'voice'))
      await rmdir(dir)
    },
  }
}

test('keeps the exact route, action ID and earlier deadline on the gateway call', async () => {
  const at = Date.now()
  const play = vi.fn<typeof playOnEsp32>().mockResolvedValue({ status: 'played' })
  const route = { deviceId, bridgeUrl: 'http://127.0.0.1:8790/say', token }
  const transport = createEsp32NoticeTransport({
    resolveRoute: action => action.scopeId === 'home' && action.recipientId === 'child' ? route : undefined,
    play, now: () => at,
  })
  const action = notice({ expiresAt: at + 1_000 })
  expect(await transport(action)).toBe('sent')
  expect(play).toHaveBeenCalledExactlyOnceWith({
    id: action.id, device: deviceId, text: action.text, expiresAt: new Date(at + 1_000).toISOString(),
  }, { bridgeUrl: route.bridgeUrl, token })
  expect(await transport(notice({ recipientId: 'guest' }))).toBe('gone')
  expect(await transport(notice({ expiresAt: at }))).toBe('gone')
  expect(await transport(notice({ channel: 'local-file' }))).toBe('gone')
  expect(play).toHaveBeenCalledOnce()
  const alias = createEsp32NoticeTransport({ resolveRoute: () => ({ deviceId: 'local' }), play })
  expect(await alias(action)).toBe('gone')
  expect(play).toHaveBeenCalledOnce()
  expect(await transport(notice())).toBe('sent')
  expect(play.mock.lastCall?.[0].expiresAt).toBe(new Date(at + 90_000).toISOString())

  const audienceBound = createEsp32NoticeTransport({
    resolveRoute: () => ({ ...route, expiresAt: at + 800 }), play, now: () => at,
  })
  expect(await audienceBound(action)).toBe('sent')
  expect(play.mock.lastCall?.[0].expiresAt).toBe(new Date(at + 800).toISOString())
  const expiredAudience = createEsp32NoticeTransport({
    resolveRoute: () => ({ ...route, expiresAt: at }), play, now: () => at,
  })
  expect(await expiredAudience(action)).toBe('gone')
  expect(play).toHaveBeenCalledTimes(3)
})

test('distinguishes unavailable hardware from uncertain playback', async () => {
  const play = vi.fn<typeof playOnEsp32>()
  const transport = createEsp32NoticeTransport({ resolveRoute: () => ({ deviceId }), play })
  play.mockResolvedValueOnce({ status: 'offline', retryable: true })
  expect(await transport(notice())).toBe('gone')
  play.mockResolvedValueOnce({ status: 'offline', retryable: false })
  expect(await transport(notice())).toBe('unknown')
  play.mockResolvedValueOnce({ status: 'interrupted' })
  expect(await transport(notice())).toBe('unknown')
  play.mockRejectedValueOnce(new Error('HTTP failure'))
  expect(await transport(notice())).toBe('unknown')
})

test('rechecks a dedicated ESP32 route during playback and keeps another recipient authorized', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kairos-v2-esp32-rebind-'))
  const registered = new Map<string, SourceKindLike>()
  const apis = new Map<string, Parameters<DeviceApiHost['register']>[0]>()
  const ready = Promise.withResolvers<void>()
  const host = { context: () => ({ ready: ready.promise }), sources: { register(source: SourceKindLike) {
    registered.set(source.kind, source)
    return () => { registered.delete(source.kind) }
  } } } as unknown as RuntimeLike
  const web = { register(route: Parameters<DeviceApiHost['register']>[0]) {
    apis.set(route.path, route)
    return () => { apis.delete(route.path) }
  } } as DeviceApiHost
  const bridgeUrl = 'http://127.0.0.1:18790/say'
  const memoryHost = startMemoryHost(host, web, { dataDir, mode: 'active', esp32: { url: bridgeUrl, token } })
  const store = new MemoryStore(join(dataDir, 'memory-v2', 'kairos.sqlite'))
  const releaseGateway = Promise.withResolvers<void>()
  let first: Promise<unknown> | undefined
  try {
    const now = Date.now()
    const scopeId = 'household'
    const channel = ESP32_NOTICE_CHANNEL
    const purpose = 'member-notices'
    const oldBoard = 'original-board'
    const secondBoard = 'second-board'
    const routes = new TerminalRoutes(store, [channel])
    const runtime = new MemoryRuntime(store, 'active', undefined, routes)
    store.putScope({ id: scopeId, kind: 'household', timeZone: 'Asia/Hong_Kong' })
    store.appendEvidence({ scopeId, id: 'consent', kind: 'confirmation', sourceKey: 'setup', externalId: 'setup', receivedAt: now })
    for (const [recipientId, destination] of [['first', oldBoard], ['second', secondBoard]] as const) {
      store.putPerson({ scopeId, id: recipientId })
      const route = routes.bind({ scopeId, recipientId, channel, destination })
      store.putGrant({ scopeId, id: recipientId + '-deliver', purpose, grantedByPersonId: recipientId, subjectPersonId: recipientId,
        granteeRef: 'kairos', operation: 'deliver', confirmationEvidenceId: 'consent', validFrom: now,
        restrictions: { channels: [channel], routeIds: [route.id] },
      })
      runtime.putIntent({ rule: { scope_id: scopeId, id: recipientId + '-reminder', source: 'explicit_request', due_at: now },
        recipientId, purpose, channel, text: 'Scheduled reminder.', basisEvidenceId: 'consent', revision: 1, state: 'active',
      })
    }
    runtime.evaluateDue(now)
    for (let count = 0; count < 2; count++) expect(await runtime.dispatchNext(() => 'submitted', now)).toBe(true)
    const [oldAction, otherAction] = runtime.listActions(scopeId).map(row => row.action)
    const verify = async (id: string, device: string, proof: string) => {
      let status = 0
      const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({ id, deviceId: device, proof }))]), {
        method: 'POST', headers: { 'x-kairos-token': token },
      })
      await apis.get('/kairos/api/memory-v2/esp32-playback-check')!.handler(request as unknown as IncomingMessage,
        { writeHead: (code: number) => { status = code; return { end() {} } } } as unknown as ServerResponse)
      return status
    }
    const checks: Array<{ device: string; status: number }> = []
    const bridge = vi.fn<typeof fetch>(async (_url, request) => {
      const { id, device, roomPlaybackCheck } = JSON.parse(String(request?.body)) as { id: string; device: string; roomPlaybackCheck: string }
      const status = await verify(id, device, roomPlaybackCheck)
      checks.push({ device, status })
      if (device !== oldBoard) return Response.json({ status: 'played' })
      await releaseGateway.promise
      checks.push({ device, status: await verify(id, device, roomPlaybackCheck) })
      return Response.json({ status: 'interrupted' })
    })
    vi.stubGlobal('fetch', bridge)
    const relay = registered.get(NOTICE_KIND)!.channel!
    const send = (action: NoticeAction) => relay.send({ commands: undefined }, { id: action.id, kind: 'notice', text: action.text,
      channel: { source: NOTICE_KIND, thread: action.id, address: { routeId: action.id } },
    })
    first = send(oldAction!)
    await vi.waitFor(() => expect(checks).toEqual([{ device: oldBoard, status: 204 }]))
    routes.bind({ scopeId, recipientId: 'first', channel, destination: 'replacement-board' })
    expect(await send(otherAction!)).toBe('sent')
    releaseGateway.resolve()
    expect(await first).toBe('gone')
    expect(checks).toEqual([{ device: oldBoard, status: 204 }, { device: secondBoard, status: 204 }, { device: oldBoard, status: 403 }])
    expect(runtime.listActions(scopeId).map(row => row.status)).toEqual(['unknown', 'sent'])
  } finally {
    releaseGateway.resolve()
    await first
    vi.unstubAllGlobals()
    memoryHost.dispose()
    ready.resolve()
    store.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('waits for playback from the bound gateway device and reuses its durable receipt', async () => {
  const fixture = await gatewayFixture()
  try {
    const resolveRoute = () => ({ deviceId, bridgeUrl: fixture.bridgeUrl, token })
    const transport = createEsp32NoticeTransport({ resolveRoute })
    const action = notice({ expiresAt: Date.now() + 30_000 })
    const wrongBoard = createEsp32NoticeTransport({
      resolveRoute: () => ({ ...resolveRoute(), deviceId: 'different-board' }),
    })
    expect(await wrongBoard(action)).toBe('gone')
    expect(fixture.messages.filter(item => item.type === 'play')).toEqual([])

    const onSettled = vi.fn()
    const playback = transport(action).then(result => { onSettled(result); return result })
    await vi.waitFor(() => expect(fixture.messages.some(item => item.type === 'play.end')).toBe(true))
    const first = fixture.messages.find(item => item.type === 'play.end')!
    expect(onSettled).not.toHaveBeenCalled()
    fixture.socket.send(JSON.stringify({ type: 'play.done', id: first.id, status: 'played', samples: first.samples }))
    expect(await playback).toBe('sent')
    expect(await transport(action)).toBe('sent')
    expect(fixture.messages.filter(item => item.type === 'play')).toHaveLength(1)

    const interrupted = transport(notice({ id: 'kairos-v2:' + 'b'.repeat(64) }))
    await vi.waitFor(() => expect(fixture.messages.filter(item => item.type === 'play.end')).toHaveLength(2))
    const second = fixture.messages.filter(item => item.type === 'play.end')[1]!
    fixture.socket.send(JSON.stringify({ type: 'play.done', id: second.id, status: 'interrupted' }))
    expect(await interrupted).toBe('unknown')
  } finally {
    await fixture.close()
  }
})
