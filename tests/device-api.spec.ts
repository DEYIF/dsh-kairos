import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { registerDeviceApi } from '../src/device-api.ts'
import type { DeviceApiHost } from '../src/device-api.ts'
import type { RuntimeLike } from '../src/contracts.ts'

function webServer() {
  const routes: Parameters<DeviceApiHost['register']>[0][] = []
  const host = {
    register(route: Parameters<DeviceApiHost['register']>[0]) {
      routes.push(route)
      return () => {}
    },
  } satisfies DeviceApiHost
  return { host, routes }
}

function runtime(prompt = vi.fn().mockResolvedValue(undefined)) {
  return {
    masterId: 'master',
    sessions: { prompt },
  } as unknown as RuntimeLike
}

describe('ESP32 device event API', () => {
  it('registers only active utterance and barge-in routes when callbacks are provided', () => {
    const { host, routes } = webServer()
    registerDeviceApi(host, runtime(), {
      utterance: vi.fn(),
      bargeIn: vi.fn(),
    })
    expect(routes.map(r => r.path)).toEqual(['/kairos/api/esp32/barge-in', '/kairos/api/esp32/utterance'])
  })

  it('accepts utterances only from the authenticated device gateway', async () => {
    const { host, routes } = webServer()
    const utterance = vi.fn().mockResolvedValue({ status: 'accepted', observationId: 'observation-1' })
    registerDeviceApi(host, runtime(), { gatewayToken: 'gateway-secret', utterance })
    const route = routes.find(item => item.path === '/kairos/api/esp32/utterance')!
    const body = { deviceId: 'board-1', requestId: 'turn-1', text: '你好' }
    const request = (token: string, payload: unknown) => Object.assign(
      Readable.from([JSON.stringify(payload)]),
      { method: 'POST', headers: { 'x-kairos-token': token } },
    ) as unknown as IncomingMessage
    const response = { writeHead: vi.fn(), end: vi.fn() }
    await route.handler(request('wrong-token', body), response as unknown as ServerResponse)
    expect(response.writeHead).toHaveBeenLastCalledWith(401, expect.any(Object))
    expect(utterance).not.toHaveBeenCalled()
    await route.handler(request('gateway-secret', { ...body, text: '' }), response as unknown as ServerResponse)
    expect(response.writeHead).toHaveBeenLastCalledWith(400, expect.any(Object))
    expect(utterance).not.toHaveBeenCalled()
    await route.handler(request('gateway-secret', body), response as unknown as ServerResponse)
    expect(response.writeHead).toHaveBeenLastCalledWith(200, expect.any(Object))
    expect(utterance).toHaveBeenCalledWith(body)
  })

  it('accepts barge-in signals only from the authenticated device gateway', async () => {
    const { host, routes } = webServer()
    const bargeIn = vi.fn()
    registerDeviceApi(host, runtime(), { gatewayToken: 'gateway-secret', bargeIn })
    const route = routes.find(item => item.path === '/kairos/api/esp32/barge-in')
    expect(route).toBeDefined()
    const call = async (token: string, payload: unknown) => {
      const req = Object.assign(Readable.from([JSON.stringify(payload)]),
        { method: 'POST', headers: { 'x-kairos-token': token } }) as unknown as IncomingMessage
      const res = { writeHead: vi.fn(), end: vi.fn() }
      await route!.handler(req, res as unknown as ServerResponse)
      return [res.writeHead.mock.calls[0]?.[0], JSON.parse(String(res.end.mock.calls[0]?.[0]))]
    }
    const payload = { deviceId: 'board-1', playbackId: 'play-1', reason: 'user_voice' }
    expect((await call('wrong-token', payload))[0]).toBe(401)
    expect(await call('gateway-secret', payload)).toEqual([200, { ok: true }])
    expect(bargeIn).toHaveBeenCalledWith(payload)
  })
})
