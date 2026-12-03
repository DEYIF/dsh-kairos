import { once } from 'node:events'
import { mkdtemp, readdir, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import WebSocket from 'ws'
import { createDeviceGateway } from '../scripts/esp32-device-gateway.mjs'
import { createEsp32NoticeTransport, ESP32_NOTICE_CHANNEL } from '../src/memory-v2/terminal-esp32.ts'
import type { playOnEsp32 } from '../src/esp32-kind.ts'
import type { NoticeAction } from '../src/memory-v2/runtime.ts'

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
