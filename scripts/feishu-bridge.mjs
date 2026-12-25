#!/usr/bin/env node
/** Local authenticated Feishu bridge. Group intake requires a selected and allowlisted chat.
 * Outbound delivery is private and rechecks the live recipient file before each part. */
import { spawn } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { safeFile, writeInboxMessage } from './inbox-file.mjs'
import { digest, enrichMessage, feishuPolicy, normalize } from './feishu-input.mjs'
import { createDeliveries } from './feishu-delivery.mjs'

function option(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const inboxArg = option('--inbox') ?? process.env.KAIROS_INBOX
if (!inboxArg) {
  console.error('缺少收件箱路径：--inbox <dir> 或环境变量 KAIROS_INBOX。')
  process.exit(2)
}
const inbox = resolve(inboxArg)
const filesRoot = resolve(option('--files-root') ?? process.env.KAIROS_FEISHU_FILES_ROOT ?? join(inbox, '..', 'work'))
const ATTACHMENT_EXTENSIONS = new Set(['.md', '.txt', '.csv', '.html', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.png', '.jpg', '.jpeg', '.webp', '.gif'])
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024


const env = process.env
const split = v => (v ?? '').split(',').map(s => s.trim()).filter(Boolean)
const policy = feishuPolicy(env, new Set(split(option('--chats') ?? env.KAIROS_FEISHU_CHATS)))
const profiles = ['', ...split(env.KAIROS_FEISHU_NICKNAME_PROFILES)]
const sendPort = Number(option('--send-port') ?? env.KAIROS_FEISHU_SEND_PORT ?? 8788)
const token = (env.KAIROS_FEISHU_SEND_TOKEN ?? option('--send-token') ?? '').trim()
if (!Number.isInteger(sendPort) || sendPort < 1 || sendPort > 65535 || !token) {
  console.error('[feishu-bridge] 需要合法端口和 KAIROS_FEISHU_SEND_TOKEN。')
  process.exit(2)
}
const binary = join(env.APPDATA ?? '', 'npm', 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli.exe')
function launch(args, cwd, streaming = false) {
  // Do not pass message text through cmd.exe, including when the npm shim is on PATH.
  const executable = env.LARK_CLI_ENTRY ? process.execPath : env.LARK_CLI || (existsSync(binary) ? binary : 'lark-cli')
  const params = env.LARK_CLI_ENTRY ? [env.LARK_CLI_ENTRY, ...args] : args
  return spawn(executable, params, { cwd, windowsHide: true, shell: false, timeout: streaming ? 0 : 12_000,
    stdio: [streaming ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
}

const REJECTED_API_CODES = new Set([230001, 230002, 230006, 230013, 230027, 230028, 230072, 99991668, 99991672])

function cli(args, cwd) {
  return new Promise((resolveResult, reject) => {
    const process = launch(args, cwd)
    let out = ''
    let err = ''
    process.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
    process.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
    process.once('error', () => reject(Object.assign(new Error('CLI unavailable'), { rejected: true })))
    process.once('close', code => {
      let result
      try { result = JSON.parse(out || err) } catch { /* A timeout or incomplete response needs reconciliation. */ }
      if (!result || code !== 0 || result.ok === false) {
        const errorCode = Number(result?.error?.code)
        const rejected = ['validation', 'auth', 'permission'].includes(result?.error?.type)
          || REJECTED_API_CODES.has(errorCode)
        if (args[0] === 'im' && args[1] === '+messages-send') {
          console.error(`[feishu-bridge] 私信发送失败: type=${result?.error?.type ?? 'unknown'} code=${Number.isFinite(errorCode) ? errorCode : 'none'} rejected=${rejected}`)
        }
        reject(Object.assign(new Error('CLI failed'), { rejected, code: Number.isFinite(errorCode) ? errorCode : undefined }))
        return
      }
      resolveResult(result)
    })
  })
}

/** Windows extended-length paths are valid for fs.stat but not for fs.realpath; normalize before resolving. */
function plainPath(file) {
  if (file.startsWith('\\\\?\\UNC\\')) return `\\\\${file.slice(8)}`
  if (file.startsWith('\\\\?\\')) return file.slice(4)
  return file
}

/** Resolves a Worker deliverable and proves it is a regular file under the configured stateDir/work root. */
function attachmentArg(file) {
  if (typeof file !== 'string' || file.trim() === '') throw new Error('attachment path is empty')
  let root
  try {
    root = realpathSync(filesRoot)
  } catch {
    throw new Error(`files root does not exist: ${filesRoot}`)
  }
  let real
  try {
    real = realpathSync(plainPath(resolve(file)))
  } catch {
    throw new Error(`attachment does not exist: ${file}`)
  }
  const rel = relative(root, real)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`attachment is outside files root: ${file}`)
  }
  const info = statSync(real)
  if (!info.isFile()) throw new Error(`attachment is not a regular file: ${file}`)
  if (info.size > MAX_ATTACHMENT_BYTES) throw new Error(`attachment is larger than 20 MB: ${file}`)
  if (!ATTACHMENT_EXTENSIONS.has(extname(real).toLowerCase())) throw new Error(`unsupported attachment type: ${file}`)
  return { cwd: dirname(real), name: basename(real), hash: digest(readFileSync(real)) }
}

function sendJson(response, code, value) {
  const body = JSON.stringify(value)
  response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(body)
}


const identity = await cli(['auth', 'status', '--json']).catch(() => undefined)
if (!identity?.appId || !identity.identities?.bot?.available || (env.KAIROS_FEISHU_APP_ID && identity.appId !== env.KAIROS_FEISHU_APP_ID)) {
  console.error('[feishu-bridge] 当前应用机器人未配置或与绑定应用不一致。')
  process.exit(2)
}
const appId = identity.appId
mkdirSync(inbox, { recursive: true })
const deliveries = createDeliveries({ path: join(inbox, '..', 'feishu-receipts.sqlite'), appId, cli,
  policy, attachment: attachmentArg, privateUser: env.KAIROS_FEISHU_PRIVATE_USER_ID, privateChat: env.KAIROS_FEISHU_PRIVATE_CHAT_ID })
let subscriber
let stopping = false
let ready = false
let incoming = Promise.resolve()
const metrics = { received: 0, nicknames: 0, dropped: 0, failed: 0 }
async function receive(message) {
  if (!policy.accepts(message)) return
  if (existsSync(join(inbox, 'feishu', safeFile(message.id)))) return
  for (const wait of [0, 500, 2000]) {
    if (wait) await new Promise(resolve => setTimeout(resolve, wait))
    if (stopping || !policy.accepts(message)) return
    try {
      const data = await enrichMessage({ ...message }, { cli, profiles, nicknamesFile: env.KAIROS_FEISHU_NICKNAMES_FILE })
      if (!data || !policy.accepts(data)) return
      if (data.chat_type === 'p2p') {
        await deliveries.recordInbound(data)
        return // A direct reply is receipt evidence only. Do not retain private conversation text in the inbox.
      }
      if (!policy.accepts(data)) return
      const { created } = await writeInboxMessage(inbox, 'feishu', data)
      if (created) {
        metrics.received++
        if (data.groupNickname) metrics.nicknames++
      }
      return
    } catch { /* Retry a transient detail lookup, without logging sender IDs or content. */ }
  }
  metrics.failed++
  console.error('[feishu-bridge] 消息身份校验或写入失败。')
}

function subscribe() {
  if (stopping) return
  subscriber = launch(['event', 'consume', 'im.message.receive_v1', '--as', 'bot'], undefined, true)
  subscriber.on('error', () => { ready = false })
  subscriber.on('spawn', () => { ready = true })
  subscriber.stderr.on('data', chunk => {
    if (/drop|error|failed/i.test(String(chunk))) metrics.dropped++
  })
  createInterface({ input: subscriber.stdout, crlfDelay: Infinity }).on('line', line => {
    try {
      const message = normalize(JSON.parse(line), appId)
      if (message && policy.accepts(message)) incoming = incoming.then(() => receive(message)).catch(() => { metrics.failed++ })
    } catch { metrics.dropped++ }
  })
  subscriber.on('close', () => {
    ready = false
    if (!stopping) setTimeout(subscribe, 5000).unref()
  })
}

const server = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    sendJson(response, 200, { ok: true, event: ready, selected: !!policy.selected(), build: env.KAIROS_BUILD_ID ?? 'duplex', ...metrics })
    return
  }
  if (request.method !== 'POST' || !['/send', '/receipt'].includes(request.url)) return sendJson(response, 404, { ok: false })
  const provided = request.headers['x-kairos-token']
  if (typeof provided !== 'string' || !timingSafeEqual(Buffer.from(digest(provided)), Buffer.from(digest(token)))) {
    return sendJson(response, 401, { ok: false })
  }
  let payload
  try {
    request.setEncoding('utf8')
    let body = ''
    for await (const chunk of request) {
      body += chunk
      if (body.length > 65536) throw new Error('body too large')
    }
    payload = JSON.parse(body)
    if (typeof payload?.id !== 'string' || !payload.id) throw new Error('invalid id')
  } catch { return sendJson(response, 400, { ok: false }) }
  try {
    const receipt = request.url === '/receipt' ? await deliveries.status(payload.id) : await deliveries.deliver(payload)
    const code = ({ revoked: 403, invalid: 400, conflict: 409, failed: 503, unknown: 202, partial: 202 })[receipt.status] ?? 200
    sendJson(response, code, { ok: code === 200, ...receipt })
  } catch { sendJson(response, 502, { ok: false, status: 'unknown' }) }
})
server.once('error', () => { console.error('[feishu-bridge] 端口不可用。'); process.exitCode = 1 })
server.listen(sendPort, '127.0.0.1', () => {
  console.log('[feishu-bridge] 已启用白名单私信和单群接收。')
  subscribe()
})

function stop() {
  stopping = true
  subscriber?.stdin.end()
  server.close()
  setTimeout(() => { subscriber?.kill(); process.exit(0) }, 1500).unref()
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
