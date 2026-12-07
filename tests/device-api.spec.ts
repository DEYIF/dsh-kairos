import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { handleDeviceEvent, registerDeviceApi } from '../src/device-api.ts'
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
  it('registers a POST-capable handler route', () => {
    const { host, routes } = webServer()
    registerDeviceApi(host, runtime())
    expect(routes).toHaveLength(1)
    expect(routes[0]!.path).toBe('/kairos/api/esp32/event')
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

  it('authorizes an observation delivery only for the authenticated gateway and current device', async () => {
    const { host, routes } = webServer()
    const authorizeObservation = (id: string, deviceId: string) => id === 'delivery-1' && deviceId === 'board-1'
    registerDeviceApi(host, runtime(), { gatewayToken: 'gateway-secret', authorizeObservation })
    const route = routes.find(item => item.path === '/kairos/api/esp32/observation-authorize')
    expect(route).toBeDefined()
    const call = async (token: string, payload: unknown) => {
      const req = Object.assign(Readable.from([JSON.stringify(payload)]),
        { method: 'POST', headers: { 'x-kairos-token': token } }) as unknown as IncomingMessage
      const res = { writeHead: vi.fn(), end: vi.fn() }
      await route!.handler(req, res as unknown as ServerResponse)
      return [res.writeHead.mock.calls[0]?.[0], JSON.parse(String(res.end.mock.calls[0]?.[0]))]
    }
    const delivery = { id: 'delivery-1', deviceId: 'board-1' }
    expect((await call('wrong-token', delivery))[0]).toBe(401)
    expect(await call('gateway-secret', delivery)).toEqual([200, { authorized: true }])
    expect(await call('gateway-secret', { ...delivery, deviceId: 'board-2' })).toEqual([200, { authorized: false }])
  })

  it('prompts the Router with a fixed prompt for a sense action', async () => {
    const prompt = vi.fn().mockResolvedValue(undefined)
    const response = await handleDeviceEvent({ action: 'sense' }, runtime(prompt))
    expect(response.status).toBe(200)
    expect(prompt).toHaveBeenCalledWith('master', expect.stringMatching(/^esp32-sense-/), expect.stringContaining('ESP32'), 'queue')
    const promptText = prompt.mock.calls[0]![2] as string
    expect(promptText).not.toContain('user text')
  })

  it('captures a Sense window before prompting the Router', async () => {
    const prompt = vi.fn().mockResolvedValue(undefined)
    const sense = vi.fn(async () => ({
      sessionId: 'sense-1',
      status: 'ok',
      observations: [{ id: 'obs-1', modality: 'audio', summary: '下午三点开会', transcript: '下午三点开会' }],
      message: 'Sense 完成',
    }))
    const response = await handleDeviceEvent({ action: 'sense' }, runtime(prompt), { sense })
    expect(response.status).toBe(200)
    expect(sense).toHaveBeenCalledTimes(1)
    expect(prompt).toHaveBeenCalledTimes(1)
    const promptText = prompt.mock.calls[0]![2] as string
    expect(promptText).toContain('sense-1')
    expect(promptText).toContain('obs-1')
    expect(promptText).toContain('下午三点开会')
    await expect(response.json()).resolves.toMatchObject({ ok: true, action: 'sense', sessionId: 'sense-1', status: 'ok' })
  })

  it('accepts the proactive action', async () => {
    const prompt = vi.fn().mockResolvedValue(undefined)
    const response = await handleDeviceEvent({ action: 'proactive' }, runtime(prompt))
    expect(response.status).toBe(200)
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('rejects unsupported actions without prompting the Router', async () => {
    const prompt = vi.fn().mockResolvedValue(undefined)
    const response = await handleDeviceEvent({ action: 'delete-memory' }, runtime(prompt))
    expect(response.status).toBe(400)
    expect(prompt).not.toHaveBeenCalled()
  })
})
