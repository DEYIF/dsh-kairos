import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import WebSocket from 'ws'
import { createDeviceGateway } from '../scripts/esp32-device-gateway.mjs'

const token = 'localhost-test-heartbeat'

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'esp32-heartbeat-'))
  const events: Record<string, unknown>[] = []
  // Advance only the gateway's periodic check. WS traffic uses real loopback sockets.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const gateway = await createDeviceGateway({
    host: '127.0.0.1', port: 0, wsPort: 0, token, dataDir,
    log: (_: string, line: string) => events.push(JSON.parse(line)),
  })
  async function connect(bootId = 'synthetic') {
    const device = new WebSocket('ws://127.0.0.1:' + gateway.deviceAddress.port + '/device', {
      autoPong: false, headers: { authorization: 'Bearer ' + token },
    })
    await once(device, 'open')
    device.send(JSON.stringify({ type: 'hello', version: 2, deviceId: 'local-board', bootId, autonomous: false }))
    await once(device, 'message')
    return device
  }
  async function close() {
    await gateway.close()
    vi.useRealTimers()
    await rm(dataDir, { force: true, recursive: true })
  }
  return { events, close, connect }
}

async function tick(device: WebSocket) {
  const controller = new AbortController()
  const next = Promise.race(['ping', 'close'].map(event =>
    once(device, event, { signal: controller.signal }).then(() => event)))
  vi.advanceTimersByTime(10_000)
  return next.finally(() => controller.abort())
}

test('one delayed pong gets a second probe, then a recovered connection can still expire', async () => {
  const { connect, close, events } = await fixture()
  try {
    const device = await connect()
    expect(await tick(device)).toBe('ping')
    expect(await tick(device)).toBe('ping')
    device.pong()
    // The echo of this later control frame proves the previous pong reached the server.
    device.ping()
    await once(device, 'pong')
    expect(await tick(device)).toBe('ping')
    expect(await tick(device)).toBe('ping')
    expect(await tick(device)).toBe('close')
    expect(events).toContainEqual(expect.objectContaining({ event: 'device.pong_recovered' }))
    await expect.poll(() => events).toContainEqual(expect.objectContaining({
      event: 'device.disconnected', reason: 'pong_timeout', missedPongs: 2,
    }))
  } finally { await close() }
})

test('device pings and application traffic cannot mask a missing round trip', async () => {
  const { connect, close, events } = await fixture()
  try {
    const device = await connect()
    for (let i = 0; i < 2; i++) {
      expect(await tick(device)).toBe('ping')
      device.send(JSON.stringify({ type: 'state', autonomous: false }))
      device.ping()
      await once(device, 'pong')
    }
    expect(await tick(device)).toBe('close')
    await expect.poll(() => events).toContainEqual(expect.objectContaining({
      event: 'device.disconnected', reason: 'pong_timeout', lastPongAgoMs: null,
    }))
  } finally { await close() }
})

test('logs replacement, normal closure and transport loss with redacted connection context', async () => {
  const { connect, close, events } = await fixture()
  try {
    const first = await connect()
    const replaced = once(first, 'close')
    const second = await connect()
    await replaced
    second.close(1000, token)
    await once(second, 'close')
    await expect.poll(() => events).toContainEqual(expect.objectContaining({
      event: 'device.disconnected', reason: 'peer_close', code: 1000,
    }))
    const third = await connect()
    third.terminate()
    await expect.poll(() => events).toContainEqual(expect.objectContaining({
      event: 'device.disconnected', reason: 'transport_lost', code: 1006,
    }))
    const links = events.filter(e => e.event === 'device.connected')
    expect(links.map(e => e.reason)).toEqual(['initial', 'replacement', 'reconnect'])
    expect(events).toContainEqual(expect.objectContaining({
      event: 'device.disconnected', reason: 'replaced', linkId: links[0]!.linkId,
    }))
    expect(new Set(links.map(e => e.linkId)).size).toBe(3)
    expect(new Set(links.map(e => e.bootTag)).size).toBe(1)
    expect(events.every(e => Number.isFinite(Date.parse(String(e.at))) && e.peer === 'loopback')).toBe(true)
    expect(JSON.stringify(events)).not.toMatch(/localhost-test-heartbeat|127\.0\.0\.1|synthetic|local-board/)
  } finally { await close() }
})
