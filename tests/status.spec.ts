import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { buildArchitectureSnapshot } from '../scripts/status/architecture/introspect.mjs'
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

  it('serves the architecture view assets and returns a gracefully degraded introspected snapshot', async () => {
    const server = createStatusServer({
      supervisorPort: 3083,
      runSupervisor: async () => '{}',
      readArchitecture: () => buildArchitectureSnapshot({
        repoDir: resolve(process.cwd()),
        serverPort: 59991,
        bridgePort: 59992,
        esp32BridgePort: 59993,
        memoRsiPort: 59994,
      }),
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const monitor = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const html = await fetch(monitor + '/architecture')
      expect(html.status).toBe(200)
      expect(html.headers.get('content-security-policy')).toContain("default-src 'self'")
      const htmlText = await html.text()
      expect(htmlText).toContain('Kairos × MemoProAgent × RSI')
      expect(htmlText).toContain('记忆与双世界上下文')

      expect((await fetch(monitor + '/architecture/app.js')).status).toBe(200)
      expect((await fetch(monitor + '/architecture/style.css')).status).toBe(200)

      const api = await fetch(monitor + '/api/architecture')
      expect(api.status).toBe(200)
      const body = await api.json() as {
        code: {
          typescript: { files: Array<{ name: string }>; tools: string[]; frameDeltaThreshold: number }
          python: { files: Array<{ name: string }>; routes: string[] }
          firmware: { constants: Record<string, unknown> }
        }
        live: {
          memoRsi: { online: boolean }
          esp32: { online: boolean }
          stateCounts: { events: number; units: number; facts: number; observations: number; observationDirs: number }
          memoryGraph: { indexVersion: number; hotCount: number; coldCount: number }
          operationalSample: { events: unknown[]; facts: unknown[]; observations: unknown[] }
        }
      }
      expect(body.code.typescript.files.some(f => f.name === 'src/ambient-observer.ts')).toBe(true)
      expect(body.code.typescript.tools).toContain('kairos_feedback_record')
      expect(body.code.typescript.frameDeltaThreshold).toBe(0.04)
      expect(body.code.python.files.some(f => f.name.endsWith('memory_engine.py'))).toBe(true)
      expect(body.code.python.routes).toContain('POST /observe')
      expect(body.code.firmware.constants.PLAYBACK_AEC_WARMUP_MS).toBe(500)
      expect(body.live.memoRsi.online).toBe(false)
      expect(body.live.esp32.online).toBe(false)
      expect(body.live.stateCounts.units).toBe(0)
      expect(body.live.memoryGraph.indexVersion).toBe(0)
      expect(body.live.operationalSample.events).toEqual([])
      expect(JSON.stringify(body)).not.toContain('KAIROS_WIFI_PASSWORD')
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
