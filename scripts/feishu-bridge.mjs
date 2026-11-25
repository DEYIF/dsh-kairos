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
 */
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { isoTime, writeInboxMessage } from './inbox-file.mjs'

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

const larkCli = process.env.LARK_CLI || 'lark-cli'
const args = ['event', 'consume', 'im.message.receive_v1', '--as', 'bot']
let child
let stopping = false
let queue = Promise.resolve()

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
  return {
    id,
    conversation: event.chat_id ?? '',
    sender: event.sender_id ?? '',
    at: isoTime(event.create_time ?? event.timestamp),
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

function start() {
  if (stopping) return
  // Keep stdin open: `lark-cli event consume` treats stdin EOF as a shutdown signal.
  child = spawn(larkCli, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
    shell: process.platform === 'win32',
  })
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
  setTimeout(() => process.exit(0), 200)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
start()
