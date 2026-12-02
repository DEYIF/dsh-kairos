import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { createStatusServer } from '../scripts/status/server.mjs'

describe('Kairos status monitor', () => {
  it('reads supervisor state, verifies the origin and token, and serializes start and stop', async () => {
    let finish: () => void = () => {}
    const supervisor = vi.fn(async (action: string) => {
      if (action === 'status-json') return JSON.stringify({ profile: 'kairos', services: {}, canStart: true })
      if (action === 'profile-url') return 'http://127.0.0.1:3083/?token=test-credential'
      if (action === 'stop') throw new Error('private command output')
      await new Promise<void>(resolve => { finish = resolve })
      return ''
    })
    const server = createStatusServer({ supervisorPort: 3083, runSupervisor: supervisor })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const monitor = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const origin = 'http://127.0.0.1:3083'
    const status = async () => await (await fetch(monitor + '/api/status')).json()
    try {
      const preflight = await fetch(monitor + '/api/start', {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'X-Kairos-CSRF',
        },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe(origin)
      const localhost = await fetch(monitor + '/api/status', { headers: { Origin: 'http://localhost:3083' } })
      expect(localhost.headers.get('access-control-allow-origin')).toBe('http://localhost:3083')
      const initial = await status()
      expect(initial).toMatchObject({ profile: 'kairos', operation: null, canStart: true })
      expect(initial.url).toBeUndefined()
      const post = (action: string, headers: Record<string, string>) =>
        fetch(`${monitor}/api/${action}`, { method: 'POST', headers })
      const authorized = { Origin: origin, 'X-Kairos-CSRF': initial.csrfToken }
      expect((await post('start', { ...authorized, Origin: 'https://other.invalid' })).status).toBe(403)
      expect((await post('start', { ...authorized, 'X-Kairos-CSRF': 'missing-token' })).status).toBe(403)
      expect((await post('start', { 'X-Kairos-CSRF': initial.csrfToken })).status).toBe(403)
      expect(supervisor.mock.calls).toEqual([['status-json'], ['status-json']])

      const start = await post('start', authorized)
      expect(start.status).toBe(202)
      expect(await start.json()).toMatchObject({ operation: { action: 'start', state: 'running' } })
      expect((await post('stop', authorized)).status).toBe(409)
      finish()
      expect(await status()).toMatchObject({ operation: { action: 'start', state: 'succeeded' } })
      expect((await post('stop', authorized)).status).toBe(202)
      const failed = await status()
      expect(failed).toMatchObject({ operation: { action: 'stop', state: 'failed' } })
      expect(failed.operation.error).not.toContain('private command output')
      expect(await (await post('open-kairos', authorized)).json()).toEqual({
        url: 'http://127.0.0.1:3083/?token=test-credential',
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('refreshes a status read that overlaps a completed stop', async () => {
    const stop = Promise.withResolvers<string>()
    const probeStarted = Promise.withResolvers<void>()
    const staleProbe = Promise.withResolvers<string>()
    let probes = 0
    const supervisor = async (action: string) => {
      if (action === 'stop') return stop.promise
      probes += 1
      if (probes === 1) return JSON.stringify({ canStart: false, services: { server: { ready: true } } })
      if (probes === 2) {
        probeStarted.resolve()
        return staleProbe.promise
      }
      return JSON.stringify({ canStart: true, services: { server: { ready: false } } })
    }
    const server = createStatusServer({ supervisorPort: 3083, runSupervisor: supervisor })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const monitor = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const status = async () => await (await fetch(monitor + '/api/status')).json()
    try {
      const initial = await status()
      const request = await fetch(monitor + '/api/stop', {
        method: 'POST',
        headers: { Origin: monitor, 'X-Kairos-CSRF': initial.csrfToken },
      })
      expect(request.status).toBe(202)
      const overlappingRead = status()
      await probeStarted.promise
      stop.resolve('')
      await stop.promise
      const laterRead = status()
      staleProbe.resolve(JSON.stringify({ canStart: false, services: { server: { ready: false } } }))
      const expected = {
        canStart: true,
        services: { server: { ready: false } },
        operation: { action: 'stop', state: 'succeeded', finishedAt: expect.any(String) },
      }
      expect(await overlappingRead).toMatchObject(expected)
      expect(await laterRead).toMatchObject(expected)
    } finally {
      staleProbe.resolve('')
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('restricts a development monitor to the selected profile origin', async () => {
    const target = { profile: 'kairos-dev', runtime: 'status-lab', port: 3194 }
    const supervisor = vi.fn(async (action: string) => action === 'profile-url'
      ? 'http://127.0.0.1:3083/?token=other-profile'
      : JSON.stringify({ profile: target.profile, canOpenKairos: true }))
    const server = createStatusServer({ supervisorPort: target.port, runSupervisor: supervisor, target })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const monitor = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    const devOrigin = 'http://127.0.0.1:' + target.port
    try {
      expect(await (await fetch(monitor + '/health')).json()).toMatchObject({ target })
      const productionRead = await fetch(monitor + '/api/status', { headers: { Origin: 'http://127.0.0.1:3083' } })
      expect(productionRead.status).toBe(403)
      expect(productionRead.headers.get('access-control-allow-origin')).toBeNull()
      expect(supervisor).not.toHaveBeenCalled()

      const devStatus = await fetch(monitor + '/api/status', { headers: { Origin: devOrigin } })
      expect(devStatus.headers.get('access-control-allow-origin')).toBe(devOrigin)
      const { csrfToken } = await devStatus.json()
      const open = await fetch(monitor + '/api/open-kairos', {
        method: 'POST',
        headers: { Origin: devOrigin, 'X-Kairos-CSRF': csrfToken },
      })
      expect(open.status).toBe(409)
      expect(await open.json()).not.toHaveProperty('url')
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
