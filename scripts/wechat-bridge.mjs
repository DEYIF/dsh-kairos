#!/usr/bin/env node
/**
 * WeChat -> Kairos inbox bridge.
 *
 * Personal WeChat has no supported server-side message API. This script is the stable contract instead: a Wechaty,
 * WeCom, or other adapter POSTs one JSON message here, and this process writes it under `<inbox>/wechat/`. The inbox
 * Source then wakes the Router; this bridge never talks to the fact store or the model.
 *
 * Usage:
 *   node scripts/wechat-bridge.mjs --inbox C:\Users\me\.dsh\state\kairos\kairos-inbox --port 8787
 *
 * Adapter request:
 *   POST /message
 *   {"id":"wx-001","conversation":"家庭群","sender":"妈妈","at":"2026-11-26T01:00:00Z","text":"周末回家吃饭吗"}
 */
import { createServer } from 'node:http'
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
const port = Number(option('--port') ?? process.env.WECHAT_BRIDGE_PORT ?? 8787)
const host = option('--host') ?? process.env.WECHAT_BRIDGE_HOST ?? '127.0.0.1'
const token = option('--token') ?? process.env.WECHAT_BRIDGE_TOKEN ?? ''

function normalize(body) {
  const id = body.id ?? body.message_id ?? body.msgid
  const text = body.text ?? body.content ?? body.body
  if (typeof id !== 'string' || id.trim() === '' || typeof text !== 'string' || text.trim() === '') return undefined
  const capturedAt = Object.hasOwn(body, 'capturedAt') ? body.capturedAt : body.at ?? body.create_time ?? body.timestamp
  const chatType = body.chat_type === 'p2p' || body.chat_type === 'group' ? body.chat_type : undefined
  return {
    id,
    conversation: String(body.conversation ?? body.chat_id ?? body.room ?? ''),
    sender: String(body.sender ?? body.from ?? body.sender_id ?? ''),
    capturedAt: isoTime(capturedAt) ?? null,
    ...(chatType && { chat_type: chatType }),
    text: text.trim(),
    message_type: body.message_type ?? 'text',
  }
}

function send(response, status, payload) {
  const data = `${JSON.stringify(payload)}\n`
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data) })
  response.end(data)
}

const server = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    send(response, 200, { ok: true, inbox })
    return
  }
  if (request.method !== 'POST' || (request.url !== '/message' && request.url !== '/')) {
    send(response, 404, { ok: false, error: 'POST /message' })
    return
  }
  if (token && request.headers['x-kairos-token'] !== token) {
    send(response, 401, { ok: false, error: 'unauthorized' })
    return
  }
  let raw = ''
  try {
    for await (const chunk of request) {
      raw += chunk
      if (raw.length > 1_000_000) {
        send(response, 413, { ok: false, error: 'body too large' })
        request.destroy()
        return
      }
    }
    const body = JSON.parse(raw)
    const message = normalize(body)
    if (!message) {
      send(response, 400, { ok: false, error: '需要 id 和 text' })
      return
    }
    const { file, created } = await writeInboxMessage(inbox, 'wechat', message)
    console.log(`[wechat-bridge] ${created ? '写入' : '已存在'} ${message.id} -> ${file}`)
    send(response, 200, { ok: true, duplicate: !created, id: message.id })
  } catch (error) {
    send(response, 400, { ok: false, error: String(error) })
  }
})

server.listen(port, host, () => {
  console.log(`[wechat-bridge] 监听 http://${host}:${server.address().port}/message，收件箱 ${inbox}`)
  if (!token) console.log('[wechat-bridge] 未设置 WECHAT_BRIDGE_TOKEN；仅绑定回环地址时风险较低，跨机部署请设置 token。')
})
