import { describe, expect, it, vi } from 'vitest'
import { handleDeviceEvent, registerDeviceApi } from '../src/device-api.ts'
import type { DeviceApiHost } from '../src/device-api.ts'
import type { RuntimeLike } from '../src/contracts.ts'

function webServer() {
  const routes: Array<{ path: string }> = []
  const host = {
    register(route: { kind: 'exact'; path: string }) {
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
