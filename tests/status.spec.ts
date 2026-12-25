import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { buildMemoryGraph, parseNpyFloat32, projectPca2d } from '../scripts/status/architecture/graph.mjs'
import { buildArchitectureSnapshot } from '../scripts/status/architecture/introspect.mjs'
import { createStatusServer } from '../scripts/status/server.mjs'

function makeNpyFloat32(rows: number[][]): Buffer {
  const r = rows.length
  const c = rows[0]?.length ?? 0
  const hdrText = `{'descr': '<f4', 'fortran_order': False, 'shape': (${r}, ${c}), }\n`
  const pad = (16 - ((10 + hdrText.length) % 16)) % 16
  const hdr = Buffer.from(hdrText.slice(0, -1) + ' '.repeat(pad) + '\n', 'latin1')
  const buf = Buffer.alloc(10 + hdr.length + r * c * 4)
  buf[0] = 0x93
  buf.write('NUMPY', 1, 'latin1')
  buf[6] = 1
  buf[7] = 0
  buf.writeUInt16LE(hdr.length, 8)
  hdr.copy(buf, 10)
  let off = 10 + hdr.length
  for (const row of rows) {
    for (const v of row) {
      buf.writeFloatLE(v, off)
      off += 4
    }
  }
  return buf
}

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
      expect(htmlText).toContain('记忆图谱与语义点云')

      expect((await fetch(monitor + '/architecture/app.js')).status).toBe(200)
      expect((await fetch(monitor + '/architecture/graph-canvas.js')).status).toBe(200)
      expect((await fetch(monitor + '/architecture/style.css')).status).toBe(200)

      const api = await fetch(monitor + '/api/architecture')
      expect(api.status).toBe(200)
      const body = await api.json() as {
        code: {
          typescript: { files: Array<{ name: string }>; tools: string[]; frameDeltaThreshold: number }
          python: { files: Array<{ name: string }>; routes: string[] }
          firmware: { constants: Record<string, unknown>; frameMs: number }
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
      expect(body.code.firmware.constants).toMatchObject({ RATE: 16_000, CHUNK: 320, PLAYBACK_VOICE_MS: 96 })
      expect(body.code.firmware.constants).not.toHaveProperty('PLAYBACK_AEC_WARMUP_MS')
      expect(body.code.firmware.frameMs).toBe(20)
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

  it('parses .npy matrices, projects orthogonal clusters via 2D PCA, and serves /api/architecture/graph without revoked items', async () => {
    const vectors = [
      Float32Array.from([1, 0, 0, 0]),
      Float32Array.from([0.9, 0.1, 0, 0]),
      Float32Array.from([0, 0, 1, 0]),
      Float32Array.from([0, 0, 0.9, 0.1]),
    ]
    const npyBuf = makeNpyFloat32(vectors.map(v => [...v]))
    const parsed = parseNpyFloat32(npyBuf)
    expect(parsed).toMatchObject({ rows: 4, cols: 4 })
    const coords = projectPca2d(parsed!.vectors)
    expect(coords).toHaveLength(4)
    for (const [x, y] of coords) {
      expect(Number.isFinite(x)).toBe(true)
      expect(Number.isFinite(y)).toBe(true)
      expect(Math.abs(x)).toBeLessThanOrEqual(1)
      expect(Math.abs(y)).toBeLessThanOrEqual(1)
    }
    const distSame = Math.hypot(coords[0]![0] - coords[1]![0], coords[0]![1] - coords[1]![1])
    const distDiff = Math.hypot(coords[0]![0] - coords[2]![0], coords[0]![1] - coords[2]![1])
    expect(distSame).toBeLessThan(distDiff)

    const dir = await mkdtemp(join(tmpdir(), 'kairos-arch-graph-'))
    try {
      const idxDir = join(dir, 'memo-rsi', 'memory', 'indexes', 'index-v1')
      await mkdir(idxDir, { recursive: true })
      await writeFile(join(dir, 'memo-rsi', 'memory', 'ledger.json'), JSON.stringify({
        indexVersion: 1,
        activeIndexDir: 'index-v1',
        hotIds: ['voice:hot_1'],
        coldSourceIds: ['feishu:om_1', 'feishu:revoked_1'],
        revoked: { 'feishu:revoked_1': { reason: 'forgotten' } },
        sources: {
          'feishu:om_1': { modality: 'feishu', actor: 'ou_alice', occurredAt: '2026-12-10T08:00:00Z', revision: '1', text: '带门禁卡' },
          'feishu:revoked_1': { modality: 'feishu', actor: 'ou_bob', occurredAt: '2026-12-10T07:00:00Z', revision: '1', text: '不该出现' },
          'voice:hot_1': { modality: 'voice', actor: 'lckfb-szpi', occurredAt: '2026-12-11T09:00:00Z', revision: '1', text: '桌上有耳机' },
        },
        cache: {
          'voice:hot_1@1': { rewrite: '桌上有耳机', entities: ['耳机'], embedding: [0.1, 0.9, 0, 0] },
        },
      }))
      await writeFile(join(idxDir, 'kairos_owner.manifest.json'), JSON.stringify({ embedding_signature: 'qwen:test-emb' }))
      await writeFile(join(idxDir, 'kairos_owner.entity_list.json'), JSON.stringify(['门禁卡', '评审会']))
      await writeFile(join(idxDir, 'kairos_owner.episodic.json'), JSON.stringify({
        events: [
          { idx: 0, episode_id: 'feishu:om_1', title: 'feishu', day: '2026-12-10', start: '08:00:00', rewrite: '评审会记得带门禁卡', triples: [['门禁卡', '用于', '评审会']] },
          { idx: 1, episode_id: 'feishu:revoked_1', title: 'feishu', day: '2026-12-10', start: '07:00:00', rewrite: '已遗忘记忆', triples: [['旧秘密', '属于', '测试']] },
        ],
      }))
      await writeFile(join(idxDir, 'kairos_owner.semantic.json'), JSON.stringify({
        triples: [['lckfb-szpi', '提醒偏好', '出门时提醒带门禁卡']],
      }))
      await writeFile(join(idxDir, 'kairos_owner.passages_emb.npy'), makeNpyFloat32([[1, 0, 0, 0], [0, 1, 0, 0]]))
      await writeFile(join(idxDir, 'kairos_owner.entity_emb.npy'), makeNpyFloat32([[0.9, 0.1, 0, 0], [0.8, 0.2, 0, 0]]))
      await writeFile(join(idxDir, 'kairos_owner.semantic_emb.npy'), makeNpyFloat32([[0, 0, 1, 0]]))

      const server = createStatusServer({
        supervisorPort: 3083,
        runSupervisor: async () => '{}',
        readArchitecture: () => buildArchitectureSnapshot({ repoDir: resolve(process.cwd()), dataDir: dir }),
        readArchitectureGraph: () => buildMemoryGraph({ dataDir: dir }),
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const monitor = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      try {
        const res = await fetch(monitor + '/api/architecture/graph')
        expect(res.status).toBe(200)
        const graph = await res.json() as {
          ready: boolean
          indexVersion: number
          embeddingSignature: string
          nodes: Array<{ id: string; sourceId?: string; pcaX: number; pcaY: number }>
          edges: Array<{ source: string; target: string; kind: string }>
          stats: { hasEmbeddings: boolean }
        }
        expect(graph.ready).toBe(true)
        expect(graph.indexVersion).toBe(1)
        expect(graph.embeddingSignature).toBe('qwen:test-emb')
        expect(graph.stats.hasEmbeddings).toBe(true)
        const ids = graph.nodes.map(n => n.id)
        expect(ids).toContain('p:feishu:om_1')
        expect(ids).toContain('p:voice:hot_1')
        expect(ids).toContain('sem:0')
        expect(ids).toContain('e:门禁卡')
        expect(ids).not.toContain('p:feishu:revoked_1')
        for (const n of graph.nodes) {
          expect(Number.isFinite(n.pcaX)).toBe(true)
          expect(Number.isFinite(n.pcaY)).toBe(true)
        }
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('proxies ESP32 MJPEG stream and returns 503 when upstream gateway is offline', async () => {
    const upstream = createServer((req, res) => {
      if (req.url?.startsWith('/camera/stream')) {
        res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=kairos-frame' })
        res.end('--kairos-frame\r\nContent-Type: image/jpeg\r\n\r\nframe-bytes\r\n')
        return
      }
      res.writeHead(404).end()
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    const upstreamPort = (upstream.address() as AddressInfo).port

    const server = createStatusServer({
      supervisorPort: 3083,
      esp32BridgePort: upstreamPort,
      runSupervisor: async () => '{}',
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const monitor = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      const ok = await fetch(monitor + '/api/esp32/stream?fps=12')
      expect(ok.status).toBe(200)
      expect(ok.headers.get('content-type')).toContain('multipart/x-mixed-replace')
      expect(await ok.text()).toContain('frame-bytes')

      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections() })
      const down = await fetch(monitor + '/api/esp32/stream')
      expect(down.status).toBe(503)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      upstream.close()
    }
  })
})
