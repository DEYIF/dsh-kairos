import { execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildArchitectureSnapshot } from './architecture/introspect.mjs'
import { buildMemoryGraph } from './architecture/graph.mjs'
import { readStoryState, storySnapshot } from './story/snapshot.mjs'

const execute = promisify(execFile)
const host = '127.0.0.1'
const csrfHeader = 'x-kairos-csrf'
const staticFiles = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/story': ['story/index.html', 'text/html'],
  '/story/app.js': ['story/app.js', 'text/javascript'],
  '/story/style.css': ['story/style.css', 'text/css'],
  '/architecture': ['architecture/index.html', 'text/html'],
  '/architecture/app.js': ['architecture/app.js', 'text/javascript'],
  '/architecture/graph-canvas.js': ['architecture/graph-canvas.js', 'text/javascript'],
  '/architecture/style.css': ['architecture/style.css', 'text/css'],
}
const publicErrors = {
  status: '无法读取 Kairos Supervisor 状态，请运行 kairos.cmd status。',
  start: 'Kairos 启动失败，请运行 kairos.cmd status 和 kairos.cmd logs 检查原因。',
  stop: 'Kairos 停止失败，请运行 kairos.cmd status 和 kairos.cmd logs 检查原因。',
}

function json(response, code, body) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

export function createStatusServer({ supervisorPort, esp32BridgePort = 8790, runSupervisor, readArchitecture, readArchitectureGraph, readStory }) {
  const profileOrigin = `http://${host}:${supervisorPort}`
  const profileLocalhostOrigin = `http://localhost:${supervisorPort}`
  const csrfToken = randomBytes(32).toString('hex')
  const csrfBytes = Buffer.from(csrfToken)
  let operation = null
  let statusRead

  async function readStatus() {
    while (true) {
      const observedOperation = operation
      if (!statusRead || statusRead.operation !== observedOperation) {
        const result = runSupervisor('status-json')
          .then(output => JSON.parse(output))
          .finally(() => { if (statusRead?.result === result) statusRead = undefined })
        statusRead = { operation: observedOperation, result }
      }
      const status = await statusRead.result
      if (operation === observedOperation) return { ...status, operation: observedOperation }
    }
  }

  function begin(action) {
    const started = { action, state: 'running', startedAt: new Date().toISOString() }
    operation = started
    const finish = error => {
      operation = {
        ...started,
        state: error ? 'failed' : 'succeeded',
        finishedAt: new Date().toISOString(),
        ...(error ? { error } : {}),
      }
    }
    void runSupervisor(action).then(
      () => finish(),
      () => finish(publicErrors[action]),
    )
  }

  async function handle(request, response) {
    const { method, url } = request
    const parsedUrl = new URL(url ?? '/', `http://${host}`)
    const pathname = parsedUrl.pathname
    const serverHost = `${host}:${server.address().port}`
    const origin = request.headers.origin
    const trustedOrigin = origin === `http://${serverHost}` || origin === profileOrigin || origin === profileLocalhostOrigin
    const apiRequest = pathname.startsWith('/api/')
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    const images = pathname === '/story' ? "; img-src 'self' data:" : ''
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" + images)
    if (request.headers.host !== serverHost || (apiRequest && origin !== undefined && !trustedOrigin)) {
      json(response, 403, { error: '请求来源不受信任。' })
      return
    }
    if (apiRequest && trustedOrigin) {
      response.setHeader('Access-Control-Allow-Origin', origin)
      response.setHeader('Vary', 'Origin')
    }
    if (method === 'OPTIONS' && apiRequest && trustedOrigin) {
      response.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST',
        'Access-Control-Allow-Headers': 'Content-Type, X-Kairos-CSRF',
      })
      response.end()
      return
    }
    if (method === 'GET' && pathname === '/health') {
      json(response, 200, { service: 'kairos-status', version: 1 })
      return
    }
    if (method === 'GET' && Object.hasOwn(staticFiles, pathname)) {
      const [file, type] = staticFiles[pathname]
      const content = await readFile(new URL(file, import.meta.url))
      response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` })
      response.end(content)
      return
    }
    if (method === 'GET' && pathname === '/api/esp32/stream') {
      const upstream = httpRequest({
        host: '127.0.0.1',
        port: esp32BridgePort,
        path: `/camera/stream${parsedUrl.search}`,
        method: 'GET',
      }, upstreamRes => {
        if (response.destroyed || response.writableEnded) {
          upstreamRes.destroy()
          return
        }
        const headers = {
          'Content-Type': upstreamRes.headers['content-type'] ?? 'application/octet-stream',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        }
        response.writeHead(upstreamRes.statusCode ?? 502, headers)
        upstreamRes.pipe(response)
      })
      const abortUpstream = () => {
        if (!upstream.destroyed) upstream.destroy()
      }
      request.once('close', abortUpstream)
      response.once('close', abortUpstream)
      upstream.on('error', () => {
        if (!response.headersSent && !response.destroyed && !response.writableEnded) {
          json(response, 503, { error: 'ESP32 设备网关未就绪或设备离线。' })
        } else if (!response.destroyed) {
          response.end()
        }
      })
      upstream.end()
      return
    }
    if (method === 'GET' && pathname === '/api/status') {
      const status = await readStatus()
      json(response, 200, { ...status, csrfToken })
      return
    }
    if (method === 'GET' && pathname === '/api/story') {
      const since = parsedUrl.searchParams.get('since')
      if (!/^\d{1,15}$/.test(since ?? '')) {
        json(response, 400, { error: '缺少有效的时间范围。' })
        return
      }
      try {
        const state = await readStory()
        const excerpts = request.headers['x-kairos-story'] === 'excerpts' && (!origin || origin === 'http://' + serverHost)
        json(response, 200, storySnapshot(state, Number(since), excerpts))
      } catch {
        json(response, 503, { error: '未能读取 Kairos 的本地记录。' })
      }
      return
    }
    if (method === 'GET' && pathname === '/api/architecture') {
      if (typeof readArchitecture !== 'function') {
        json(response, 503, { error: '架构视图数据源未配置。' })
        return
      }
      const snapshot = await readArchitecture()
      json(response, 200, snapshot)
      return
    }
    if (method === 'GET' && pathname === '/api/architecture/graph') {
      if (typeof readArchitectureGraph !== 'function') {
        json(response, 503, { error: '记忆图谱数据源未配置。' })
        return
      }
      const graph = await readArchitectureGraph()
      json(response, 200, graph)
      return
    }
    if (method === 'POST' && ['/api/start', '/api/stop', '/api/open-kairos'].includes(pathname)) {
      const supplied = Buffer.from(request.headers[csrfHeader] ?? '')
      if (!trustedOrigin || supplied.length !== csrfBytes.length || !timingSafeEqual(supplied, csrfBytes)) {
        json(response, 403, { error: '控制请求验证失败，请刷新状态后重试。' })
        return
      }
      if (pathname === '/api/open-kairos') {
        const raw = (await runSupervisor('profile-url')).trim()
        const profileUrl = URL.canParse(raw) ? new URL(raw) : undefined
        if (profileUrl?.origin !== profileOrigin || profileUrl.pathname !== '/' || !profileUrl.searchParams.get('token')) {
          json(response, 409, { error: 'Kairos 工作台尚未就绪。' })
          return
        }
        json(response, 200, { url: profileUrl.href })
        return
      }
      if (operation?.state === 'running') {
        json(response, 409, { error: '已有启停操作正在执行。', operation })
        return
      }
      begin(pathname === '/api/start' ? 'start' : 'stop')
      json(response, 202, { operation })
      return
    }
    json(response, 404, { error: '页面不存在。' })
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => json(response, 503, { error: publicErrors.status }))
  })
  return server
}

async function main() {
  const configFilePath = process.argv[2] || process.env.KAIROS_CONFIG_PATH || fileURLToPath(new URL('../kairos.config.json', import.meta.url))
  const config = JSON.parse(await readFile(configFilePath, 'utf8'))
  const statusPort = config.statusPort ?? 3084
  const supervisorScript = fileURLToPath(new URL('../kairos.ps1', import.meta.url))
  const runSupervisor = async (action) => {
    const { stdout } = await execute(config.powershellExe, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', supervisorScript,
      '-Action', action, '-ConfigPath', configFilePath, '-SkipStatusUi',
    ], {
      windowsHide: true,
      timeout: action === 'start' ? 110_000 : 40_000,
    })
    return stdout
  }
  const server = createStatusServer({
    supervisorPort: config.serverPort,
    esp32BridgePort: config.esp32BridgePort ?? 8790,
    runSupervisor,
    readArchitecture: () => buildArchitectureSnapshot(config),
    readArchitectureGraph: () => buildMemoryGraph(config),
    readStory: () => readStoryState(config.dataDir),
  })
  server.on('error', error => { console.error(`Kairos status UI failed: ${error.code ?? 'listen failure'}`); process.exitCode = 1 })
  server.listen(statusPort, host, () => console.log(`Kairos status UI listening on http://${host}:${statusPort}/`))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
