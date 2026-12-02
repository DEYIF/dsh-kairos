import { execFile, spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const host = '127.0.0.1'
const csrfHeader = 'x-kairos-csrf'
const staticFiles = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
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

export function createStatusServer({ supervisorPort, runSupervisor, target, errors = publicErrors }) {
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
      () => finish(errors[action]),
    )
  }

  async function handle(request, response) {
    const { method, url } = request
    const serverHost = `${host}:${server.address().port}`
    const origin = request.headers.origin
    const trustedOrigin = origin === `http://${serverHost}` || origin === profileOrigin || origin === profileLocalhostOrigin
    const apiRequest = url?.startsWith('/api/')
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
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
    if (method === 'GET' && url === '/health') {
      json(response, 200, { service: 'kairos-status', version: 1, ...(target && { target }) })
      return
    }
    if (method === 'GET' && Object.hasOwn(staticFiles, url)) {
      const [file, type] = staticFiles[url]
      const content = await readFile(new URL(file, import.meta.url))
      response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` })
      response.end(content)
      return
    }
    if (method === 'GET' && url === '/api/status') {
      const status = await readStatus()
      json(response, 200, { ...status, csrfToken })
      return
    }
    if (method === 'POST' && ['/api/start', '/api/stop', '/api/open-kairos'].includes(url)) {
      const supplied = Buffer.from(request.headers[csrfHeader] ?? '')
      if (!trustedOrigin || supplied.length !== csrfBytes.length || !timingSafeEqual(supplied, csrfBytes)) {
        json(response, 403, { error: '控制请求验证失败，请刷新状态后重试。' })
        return
      }
      if (url === '/api/open-kairos') {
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
      begin(url === '/api/start' ? 'start' : 'stop')
      json(response, 202, { operation })
      return
    }
    json(response, 404, { error: '页面不存在。' })
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => json(response, 503, { error: errors.status }))
  })
  return server
}

const devErrors = {
  status: '无法读取 Kairos Dev 状态，请运行 kairos-dev.ps1 -Action Status 检查。',
  start: 'Kairos Dev 启动失败，请检查此开发实例 run 目录内的 server.err.log。',
  stop: 'Kairos Dev 停止失败，请运行 kairos-dev.ps1 -Action Status 检查。',
}

async function main(args) {
  let config
  let target
  let supervisorScript
  let actionArguments
  if (args.length) {
    const [mode, port, statusPort, runtimeName, powershellExe] = args
    const reserved = [3080, 3083, 3084, 8788, 8790, 8791]
    const validPort = value => /^\d+$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535
    if (args.length !== 5 || mode !== '--dev' || !validPort(port) || !validPort(statusPort) ||
      Number(port) === Number(statusPort) || reserved.includes(Number(port)) || reserved.includes(Number(statusPort)) ||
      !/^(?:-|[a-z][a-z0-9-]*)$/.test(runtimeName)) {
      throw new Error('Invalid development status monitor configuration.')
    }
    config = { serverPort: Number(port), statusPort: Number(statusPort), powershellExe }
    const runtime = runtimeName === '-' ? null : runtimeName
    target = { profile: 'kairos-dev', runtime, port: config.serverPort }
    supervisorScript = fileURLToPath(new URL('../kairos-dev.ps1', import.meta.url))
    const actions = { 'status-json': 'StatusJson', 'profile-url': 'ProfileUrl', start: 'Start', stop: 'Stop' }
    actionArguments = action => [
      '-Action', actions[action], '-Port', String(config.serverPort), '-StatusPort', String(config.statusPort),
      ...(runtime ? ['-RuntimeName', runtime] : []),
    ]
  } else {
    config = JSON.parse(await readFile(new URL('../kairos.config.json', import.meta.url), 'utf8'))
    supervisorScript = fileURLToPath(new URL('../kairos.ps1', import.meta.url))
    actionArguments = action => ['-Action', action, '-SkipStatusUi']
  }
  const runSupervisor = async (action) => {
    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', supervisorScript,
      ...actionArguments(action),
    ]
    const options = { windowsHide: true, timeout: action === 'start' ? 110_000 : 40_000 }
    if (action === 'start' || action === 'stop') {
      // A persistent Windows child can keep capture pipes open after its supervisor command exits.
      const child = spawn(config.powershellExe, args, { ...options, stdio: 'ignore' })
      const [code] = await once(child, 'exit')
      if (code !== 0) throw new Error('Kairos supervisor command failed.')
      return ''
    }
    const { stdout } = await execute(config.powershellExe, args, options)
    return stdout
  }
  const statusPort = config.statusPort ?? 3084
  const server = createStatusServer({ supervisorPort: config.serverPort, runSupervisor, target, errors: target && devErrors })
  server.on('error', error => { console.error(`Kairos status UI failed: ${error.code ?? 'listen failure'}`); process.exitCode = 1 })
  server.listen(statusPort, host, () => console.log(`Kairos status UI listening on http://${host}:${statusPort}/`))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
