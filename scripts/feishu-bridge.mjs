#!/usr/bin/env node
/**
 * Feishu -> Kairos inbox bridge.
 *
 * It keeps one `lark-cli event consume im.message.receive_v1 --as bot` process alive and writes every human message as
 * JSON under `<inbox>/feishu/`. It does not write the fact store and does not call the model: the inbox Source wakes the
 * Router, and the Router decides what is worth remembering.
 *
 * Usage:
 *   node scripts/feishu-bridge.mjs --inbox C:\Users\me\.dsh\state\kairos\kairos-inbox
 *   KAIROS_INBOX=... LARK_CLI=lark-cli node scripts/feishu-bridge.mjs
 *   --lark-profile or KAIROS_FEISHU_LARK_PROFILE selects the CLI app for both receive and send.
 *   --users or KAIROS_FEISHU_USERS limits private sends to a comma-separated list of open IDs.
 *   --group-only restricts sends to the configured --chats and disables private sends.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { isoTime, writeInboxMessage } from './inbox-file.mjs'

function option(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function isolationOption(name, environment) {
  const index = process.argv.indexOf(name)
  return index < 0 ? process.env[environment] : process.argv[index + 1] ?? ''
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
const MAX_ATTACHMENTS = 5

const larkCli = process.env.LARK_CLI || 'lark-cli'
const larkProfile = isolationOption('--lark-profile', 'KAIROS_FEISHU_LARK_PROFILE')
const listOption = (value) => (value ?? '').split(',').map(item => item.trim()).filter(Boolean)
const allowedChats = new Set(listOption(option('--chats') ?? process.env.KAIROS_FEISHU_CHATS))
const groupOnly = process.argv.includes('--group-only')
const userList = isolationOption('--users', 'KAIROS_FEISHU_USERS')
const allowedUsers = userList === undefined ? undefined : new Set(listOption(userList))
const allowedTypes = new Set(listOption(option('--types') ?? process.env.KAIROS_FEISHU_TYPES ?? 'text'))
const sendPort = Number(option('--send-port') ?? process.env.KAIROS_FEISHU_SEND_PORT ?? 8788)
const sendToken = option('--send-token') ?? process.env.KAIROS_FEISHU_SEND_TOKEN
if (larkProfile !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(larkProfile)) {
  console.error('无效的 --lark-profile；请填写已经登记的 CLI profile 名。')
  process.exit(2)
}
if (allowedUsers && (!allowedUsers.size || [...allowedUsers].some(user => !/^ou_[A-Za-z0-9_-]+$/u.test(user)))) {
  console.error('无效的 --users；请填写以逗号分隔的飞书收件人 OpenID。')
  process.exit(2)
}
if (groupOnly && (larkProfile === undefined || !allowedChats.size
  || [...allowedChats].some(chat => !/^oc_[A-Za-z0-9_-]+$/u.test(chat)))) {
  console.error('--group-only 需要明确的 --lark-profile 和有效的 --chats 群会话白名单。')
  process.exit(2)
}
if (!Number.isInteger(sendPort) || sendPort < 1 || sendPort > 65_535) {
  console.error('无效的 --send-port；需要 1–65535 的整数。')
  process.exit(2)
}
let child
let stopping = false
let queue = Promise.resolve()
let sendServer

function messageText(content) {
  if (typeof content !== 'string') return ''
  const raw = content.trim()
  // Feishu event payloads carry `content` as a JSON string such as {"text":"..."}.
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed.text === 'string') return parsed.text.trim()
    } catch {
      // fall through: some adapters already send plain text
    }
  }
  return raw
}

function normalize(event) {
  const id = event.message_id || event.id
  const text = messageText(event.content)
  if (!id || !text) return undefined
  if (event.sender_type === 'bot') return undefined
  const conversation = event.chat_id ?? ''
  if (allowedChats.size > 0 && !allowedChats.has(conversation)) {
    console.error(`[feishu-bridge] 跳过未列入 --chats 的会话 ${conversation || '(empty)'}`)
    return undefined
  }
  const messageType = event.message_type ?? 'text'
  if (!allowedTypes.has(messageType)) {
    console.error(`[feishu-bridge] 跳过未列入 --types 的消息类型 ${messageType}`)
    return undefined
  }
  return {
    id,
    conversation,
    sender: event.sender_id ?? '',
    capturedAt: isoTime(event.create_time) ?? null,
    text,
    chat_type: event.chat_type,
    message_type: event.message_type,
    thread_id: event.thread_id,
    reply_to: event.reply_to,
  }
}

function handleLine(line) {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    console.error(`[feishu-bridge] 跳过非 JSON 输出：${line.slice(0, 160)}`)
    return
  }
  const message = normalize(event)
  if (!message) return
  queue = queue.then(async () => {
    const { file, created } = await writeInboxMessage(inbox, 'feishu', message)
    console.log(`[feishu-bridge] ${created ? '写入' : '已存在'} ${message.id} -> ${file}`)
  }).catch(error => {
    console.error(`[feishu-bridge] 写入失败：${String(error)}`)
  })
}

function larkEntry() {
  const explicit = process.env.LARK_CLI_ENTRY
  if (explicit && existsSync(explicit)) return explicit
  if (process.env.APPDATA) {
    const candidate = join(process.env.APPDATA, 'npm', 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function spawnLark(args, options, entry) {
  const argv = larkProfile === undefined ? args : ['--profile', larkProfile, ...args]
  return entry
    ? spawn(process.execPath, [entry, ...argv], { ...options, windowsHide: true })
    : spawn(larkCli, argv, { ...options, windowsHide: true, shell: process.platform === 'win32' })
}

function runLark(args, cwd) {
  return new Promise((resolvePromise, reject) => {
    const child = spawnLark(args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }, larkEntry())
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `lark-cli exited with ${code}`))
        return
      }
      resolvePromise(stdout)
    })
  })
}

function messageIdOf(stdout) {
  let payload
  try { payload = JSON.parse(stdout) } catch { payload = undefined }
  return payload?.data?.message_id ?? payload?.message_id ?? payload?.data?.message?.message_id ?? null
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
  return { cwd: dirname(real), name: basename(real) }
}

async function sendReply({ chatId, userId, text, id, files = [] }) {
  const key = createHash('sha1').update(id).digest('hex').slice(0, 40)
  const target = userId ? ['--user-id', userId] : ['--chat-id', chatId]
  let messageId = null
  if (text) {
    const stdout = await runLark([
      'im', '+messages-send',
      ...target,
      '--text', text,
      '--as', 'bot',
      '--idempotency-key', key,
      '--format', 'json',
    ])
    messageId = messageIdOf(stdout)
  }
  const sentFiles = []
  for (const [index, file] of files.entries()) {
    const attachment = attachmentArg(file)
    const stdout = await runLark([
      'im', '+messages-send',
      ...target,
      '--file', attachment.name,
      '--as', 'bot',
      '--idempotency-key', `${key}-${index}`,
      '--format', 'json',
    ], attachment.cwd)
    sentFiles.push({ messageId: messageIdOf(stdout) })
  }
  return { messageId, files: sentFiles }
}

function sendJson(response, code, value) {
  const body = JSON.stringify(value)
  response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(body)
}

function startSendServer() {
  sendServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${sendPort}`)
    if (request.method === 'GET' && url.pathname === '/health') {
      sendJson(response, 200, { ok: true, event: Boolean(child), allowedChats: [...allowedChats], filesRoot })
      return
    }
    if (request.method !== 'POST' || url.pathname !== '/send') {
      sendJson(response, 404, { ok: false, error: 'not found' })
      return
    }
    if (sendToken && request.headers['x-kairos-token'] !== sendToken) {
      sendJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
    let body = ''
    try {
      for await (const chunk of request) {
        body += chunk
        if (body.length > 64 * 1024) throw new Error('body too large')
      }
      const payload = JSON.parse(body)
      if (groupOnly && Object.hasOwn(payload, 'userId')) {
        sendJson(response, 403, { ok: false, error: 'private delivery is disabled by --group-only' })
        return
      }
      const chatId = typeof payload.chatId === 'string' ? payload.chatId : ''
      const userId = typeof payload.userId === 'string' ? payload.userId : ''
      const text = typeof payload.text === 'string' ? payload.text : ''
      const id = typeof payload.id === 'string' ? payload.id : ''
      const files = Array.isArray(payload.files)
        ? payload.files.filter(item => typeof item === 'string').slice(0, MAX_ATTACHMENTS)
        : []
      if ((!chatId && !userId) || !id || (!text && files.length === 0)) {
        sendJson(response, 400, { ok: false, error: 'chatId or userId, id and at least one of text/files are required' })
        return
      }
      if (chatId && allowedChats.size > 0 && !allowedChats.has(chatId)) {
        sendJson(response, 403, { ok: false, error: 'chat is not in --chats' })
        return
      }
      if (userId && allowedUsers && !allowedUsers.has(userId)) {
        sendJson(response, 403, { ok: false, error: 'user is not in --users' })
        return
      }
      const result = await sendReply({ chatId, userId, text, id, files })
      console.log(`[feishu-bridge] 发送到 ${userId || chatId}：${result.messageId ?? '(no message_id)'}${files.length === 0 ? '' : `，附件 ${files.length} 个`}`)
      sendJson(response, 200, { ok: true, ...result })
    } catch (error) {
      console.error(`[feishu-bridge] 发送失败：${String(error)}`)
      sendJson(response, 502, { ok: false, error: String(error) })
    }
  })
  sendServer.on('error', error => {
    console.error(`[feishu-bridge] 发送端口 ${sendPort} 监听失败：${String(error)}`)
    process.exitCode = 1
  })
  sendServer.listen(sendPort, '127.0.0.1', () => {
    console.log(`[feishu-bridge] 发送接口 http://127.0.0.1:${sendPort}/send（支持群聊和 ou_ 私聊；允许群会话 ${allowedChats.size > 0 ? [...allowedChats].join(',') : '全部'}；附件根 ${filesRoot}）`)
  })
}

function start() {
  if (stopping) return
  const args = ['event', 'consume', 'im.message.receive_v1', '--as', 'bot']
  const explicitEntry = process.env.LARK_CLI_ENTRY
  // Keep stdin open: `lark-cli event consume` treats stdin EOF as a shutdown signal.
  child = spawnLark(args, { stdio: ['pipe', 'pipe', 'inherit'] },
    explicitEntry && existsSync(explicitEntry) ? explicitEntry : undefined)
  console.log(`[feishu-bridge] 启动 ${larkCli} ${args.join(' ')}`)
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) handleLine(line)
    }
  })
  child.on('error', error => {
    console.error(`[feishu-bridge] 无法启动 lark-cli：${String(error)}`)
  })
  child.on('close', code => {
    if (stopping) return
    console.error(`[feishu-bridge] lark-cli 退出（code ${code}），5 秒后重连。请确认 bot 已在目标会话、且控制台启用 im.message.receive_v1。`)
    setTimeout(start, 5_000)
  })
}

function shutdown() {
  stopping = true
  child?.kill()
  sendServer?.close()
  setTimeout(() => process.exit(0), 200)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
startSendServer()
start()
