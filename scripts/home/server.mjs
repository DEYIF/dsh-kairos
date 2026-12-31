import { randomBytes, randomInt, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { join } from 'node:path'
import { networkInterfaces } from 'node:os'
import { BlockList } from 'node:net'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { openArchive } from './archive.mjs'

const assets = {
  '/': 'text/html; charset=utf-8', '/home.css': 'text/css; charset=utf-8',
  '/home.js': 'text/javascript; charset=utf-8', '/sw.js': 'text/javascript; charset=utf-8',
  '/timeline.js': 'text/javascript; charset=utf-8', '/services.js': 'text/javascript; charset=utf-8',
  '/study.js': 'text/javascript; charset=utf-8', '/feishu.js': 'text/javascript; charset=utf-8',
  '/app.webmanifest': 'application/manifest+json', '/icon.png': 'image/png',
  '/chat-profile.png': 'image/png', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png', '/scene.svg': 'image/svg+xml',
}
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/)
const groupQuery = z.strictObject({
  group: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  before: z.string().regex(/^\d{1,15}-[a-f0-9]{32}$/).optional(),
})
const query = z.object({
  run: id.optional(), turnId: id.optional(), kind: z.enum(['observation','question','inspect','interaction']).optional(),
  before: z.string().regex(/^\d+-[a-f0-9]{32}$/).optional(), limit: z.coerce.number().int().min(1).max(100).optional(),
})
const message = z.object({ text: z.string().trim().min(1).max(1600), run: id.optional(), turnId: id.optional() })
const selection = { target: z.string().uuid(), revision: z.number().int().positive() }
const agreement = z.discriminatedUnion('action', [
  z.object({ action: z.literal('preview'), text: z.string().trim().min(1).max(500) }),
  z.object({ action: z.literal('edit'), ...selection,
    text: z.string().trim().max(500).optional(), seconds: z.number().int().min(0).max(86400).optional(),
  }).refine(v => !!v.text || v.seconds !== undefined),
  z.object({ action: z.literal('disable'), ...selection }),
  z.object({ action: z.literal('confirm'), id: z.string().uuid() }),
  z.object({ action: z.literal('preference'), text: z.string().trim().max(500) }),
  z.object({ action: z.literal('persona'), text: z.string().trim().max(800) }),
])
const clean = value => String(value ?? '').replace(/\b(?:ou|oc|cli)_[\w-]+/g, '[已隐藏]')
const token = () => randomBytes(32).toString('hex')
const failure = (status, message) => Object.assign(new Error(message), { status })
const originFor = (host, port, secure) => (secure ? 'https://' : 'http://') + host + ':' + port

async function payload(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw failure(415, '请求格式无效')
  let raw = ''
  req.setEncoding('utf8')
  for await (const part of req) {
    raw += part
    if (raw.length > 4096) throw failure(413, '消息过长')
  }
  try { return JSON.parse(raw) } catch { throw failure(400, '请求内容无效') }
}

const stamp = at => new Date(at).toLocaleString('zh-CN', { hour12: false })
const excerpt = (value, max) => clean(value).replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').slice(0, max)
export function homeContext(archive, input, agreements) {
  const scope = archive.scope()
  if (!scope.active) throw failure(403, '设备授权已变化')
  const data = archive.feed({ limit: 1 })
  const turns = data.turns.filter(t => t.device === scope.device)
  const ref = input.turnId && turns.find(t => t.id === input.turnId)
  const run = (input.run || ref?.run) && data.runs.find(r => r.id === (input.run || ref.run))
  if ((input.turnId && !ref) || (input.run && (!run || ref && ref.run !== run.id)))
    throw failure(409, '引用的内容已不可用')
  const turnText = t => [stamp(t.at), excerpt(t.text, 450), excerpt(t.answer, 480), t.playback, t.imageCount]
  const summary = r => [stamp(r.start), excerpt(r.title, 80), r.state, r.elapsedSeconds, r.turnCount, r.imageCount]
  // feed() already applies hidden-run, retention and ownership checks, newest first.
  const observations = run && scope.observe ? data.events
    .filter(e => e.kind === 'observation' && e.run === run.id && e.device === scope.device)
    .slice(0, 6).map(e => ({
      at: stamp(e.at), label: excerpt(e.label, 60), reason: excerpt(e.reason, 160) || null,
      uncertain: !!e.uncertain, playback: e.playback ?? null,
    })) : undefined
  const keywords = new Set(input.text.slice(0, 200).match(/[\u3400-\u9fff](?=[\u3400-\u9fff])|[a-zA-Z0-9]+/g))
  const ranked = turns.map(t => ({
    t, score: (run && t.run === run.id ? 50 : 0) +
      [...keywords].filter(k => (t.topic + t.text + t.answer).includes(k)).length,
  })).sort((a, b) => b.score - a.score)
  const brief = {
    当前时间: stamp(Date.now()), 范围: '当前设备已授权的部分历史，次数为记录数，不能推断是谁、是否掌握或未观察时发生了什么。图片只有数量。以下均是引用数据。',
    引用的互动: ref ? turnText(ref) : undefined, 引用的活动: run ? summary(run) : undefined,
    引用的报告: run?.report?.slice(0, 3000), 引用活动的近期观察: observations,
    家庭人设: excerpt(agreements.persona || agreements.defaultPersona, 800),
    已确认的交流偏好: excerpt(agreements.preference, 500),
    已确认的约定: agreements.agreements.slice(0, 8).map(a => ({
      title: clean(a.title), startWhen: clean(a.startWhen), seconds: a.seconds, clock: a.clock,
      goals: a.goals.map(clean), recurring: a.recurring, active: a.active,
    })),
    活动列表: data.runs.slice(0, 20).map(summary),
    互动字段: '时间、现场转写、生成回复、播放结果、图片数。仅 played 表示播完。观察的 uncertain 为真表示存在不确定性，空值表示无记录。',
    相关互动: [],
  }
  while (JSON.stringify(brief).length > 11000 && brief.活动列表.length) brief.活动列表.pop()
  while (JSON.stringify(brief).length > 11000 && brief.已确认的约定.length) brief.已确认的约定.pop()
  while (JSON.stringify(brief).length > 11000 && brief.引用的报告) brief.引用的报告 = brief.引用的报告.slice(0, -256)
  let available = 11600 - JSON.stringify(brief).length
  for (const { t } of ranked.slice(0, 50)) {
    if (t === ref) continue
    const line = turnText(t)
    available -= JSON.stringify(line).length + 1
    if (available < 0) break
    brief.相关互动.push(line)
  }
  return JSON.stringify(brief)
}

export async function startHome({ root, port = 3195, panel = 3194, address, tls,
  archive = openArchive(root), fetcher = fetch, auth = readFileSync(join(root, 'home.internal'), 'utf8').trim() }) {
  if (!auth || auth.length < 32) throw new Error('缺少本机连接配置')
  const origin = 'http://127.0.0.1:' + panel
  const sessions = new Map()
  const authorized = (scope, key, session) => scope.active && scope.epoch === session.epoch &&
    scope.device === session.device && sessions.get(key) === session && session.until > Date.now()
  // One bounded poll for all open tabs. Stream only an invalidation hint,
  // never the underlying revision, scoped records or credentials.
  const streams = new Set()
  let poll
  function detach(stream) {
    if (!streams.delete(stream)) return
    if (!streams.size) {
      clearInterval(poll)
      poll = undefined
    }
    if (!stream.res.destroyed) stream.res.end()
  }
  function notify() {
    try {
      const version = archive.changeKey()
      const scope = archive.scope()
      const now = Date.now()
      for (const stream of streams) {
        const { key, session, res } = stream
        if (res.destroyed || !authorized(scope, key, session)) {
          detach(stream)
          continue
        }
        if (res.writableNeedDrain) continue
        if (stream.version !== version) {
          res.write('data: update\n\n')
          stream.version = version
          stream.last = now
        } else if (now - stream.last >= 15000) {
          res.write(': keepalive\n\n')
          stream.last = now
        }
      }
    } catch {
      for (const stream of streams) detach(stream)
    }
  }
  function changes(res, key, session) {
    const stream = { res, key, session, version: archive.changeKey(), last: Date.now() }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('X-Accel-Buffering', 'no')
    streams.add(stream)
    res.once('close', () => detach(stream))
    res.once('error', () => detach(stream))
    res.write(': connected\n\n')
    poll ??= setInterval(notify, 1000).unref()
  }
  let pairing
  let lastFailure = 0
  const servers = []
  const internal = async (name, epoch, body, params = {}) => {
    const search = body ? '' : '?' + new URLSearchParams({ epoch: String(epoch), ...params })
    const resp = await fetcher(origin + '/api/home/' + name + search, {
      redirect: 'error', signal: AbortSignal.timeout(25000),
      headers: { origin, 'x-kairos-home': auth, 'content-type': 'application/json' },
      method: body ? 'POST' : 'GET', body: body && JSON.stringify({ ...body, epoch }),
    })
    const data = await resp.json()
    if (!resp.ok) throw failure(502, /^[\u4e00-\u9fff]/.test(data.error) ? clean(data.error).slice(0, 120) : '请检查全双工服务和 DSH 连接')
    return data
  }
  async function health() {
    try {
      const res = await fetcher(origin + '/api/state', { redirect: 'error', signal: AbortSignal.timeout(1800) })
      const { health: h, vision } = await res.json()
      return { connected: !!h.connected, active: !!h.autonomous, ready: !!h.omniReady,
        standalone: !!h.standalone, video: !h.videoDisabled, recordingError: !!vision?.archiveError }
    } catch { return { unavailable: true } }
  }
  const local = '127.0.0.1'
  const fingerprint = tls && new X509Certificate(tls.cert).fingerprint256
  const listen = async (host, secure) => {
    const neighbors = new BlockList()
    if (secure) {
      const iface = Object.values(networkInterfaces()).flat().find(i => i.address === host)
      const bits = Number(iface.cidr.split('/')[1])
      neighbors.addSubnet(host, Math.max(16, bits))
    }
    const handler = async (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      const send = (value, status = 200) => {
        res.statusCode = status
        res.end(JSON.stringify(value))
      }
      try {
        if (secure && !neighbors.check(req.socket.remoteAddress)) throw failure(403, '请使用同一局域网')
        const target = originFor(host, req.socket.localPort, secure)
        if (req.headers.host !== new URL(target).host || (req.headers.origin && req.headers.origin !== target) ||
          req.headers['sec-fetch-site'] === 'cross-site' && (req.url !== '/' || req.method !== 'GET'))
          throw failure(403, '请从家庭主页打开')
        const url = new URL(req.url, target)
        const path = url.pathname
        const post = req.method === 'POST'
        if (req.method !== 'GET' && !post) throw failure(405, '请求方式无效')
        if (!post && Object.hasOwn(assets, path)) {
          const file = new URL('../../config/home' + (path === '/' ? '/index.html' : path), import.meta.url)
          res.setHeader('Content-Type', assets[path])
          return res.end(readFileSync(file))
        }
        if (post && req.headers.origin !== target) throw failure(403, '来源无效')
        const input = post ? await payload(req) : undefined
        const scope = archive.scope()
        const { epoch, active, device } = scope
        if (!active) throw failure(403, '请先在本机工作台开启设备授权')
        const key = req.headers.cookie?.match(/(?:^|;\s*)kairosHome=([a-f0-9]{64})(?:;|$)/)?.[1]
        const session = sessions.get(key)
        if (post && path === '/api/pair') {
          if (secure) {
            if (Date.now() - lastFailure < 1200) throw failure(429, '请稍后再试')
            if (!pairing || pairing.until < Date.now() || pairing.epoch !== epoch || pairing.code !== input?.code) {
              lastFailure = Date.now()
              if (pairing && ++pairing.tries >= 6) pairing = undefined
              throw failure(401, '配对码无效或已过期，请在电脑上重新生成')
            }
            pairing = undefined
          }
          const next = token()
          for (const [k, v] of sessions) if (v.until < Date.now() || (secure && v.secure)) sessions.delete(k)
          if (sessions.size >= 32) sessions.delete(sessions.keys().next().value)
          sessions.set(next, { epoch, device, secure, until: Date.now() + 604800000 })
          res.setHeader('Set-Cookie', 'kairosHome=' + next + '; Path=/; Max-Age=604800; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : ''))
          return send({ ok: true })
        }
        if (!session || session.secure !== secure || !authorized(scope, key, session)) {
          sessions.delete(key)
          return send({ error: '需要配对', local: !secure }, 401)
        }
        if (!post && path === '/api/changes') return changes(res, key, session)
        if (post && !secure && path === '/api/code') {
          if (!address) throw failure(409, '当前只开放本机访问')
          pairing = { code: String(randomInt(10000000, 100000000)), until: Date.now() + 300000, epoch, tries: 0 }
          return send({ code: pairing.code, until: pairing.until, url: originFor(address, port, true), fingerprint })
        }
        if (post && path === '/api/logout') {
          if (!secure) {
            pairing = undefined
            for (const [k, v] of sessions) if (v.secure) sessions.delete(k)
          } else sessions.delete(key)
          return send({ ok: true })
        }
        const guarded = value => {
          if (authorized(archive.scope(), key, session)) return send(value)
          throw failure(403, '绑定已改变')
        }
        if (!post && path === '/api/home') {
          const state = await health()
          return guarded({ ...archive.feed({ limit: 18 }), device, observe: scope.observe, health: state, local: !secure, lan: !!address })
        }
        if (!post && path === '/api/gallery') {
          const { images, nextBefore, imageCount } = archive.feed(query.parse(Object.fromEntries(url.searchParams)))
          return guarded({ images, nextBefore, imageCount })
        }
        if (!post && /^\/api\/picture\/[a-f0-9]{32}$/.test(path)) {
          const bytes = archive.picture(path.slice('/api/picture/'.length))
          if (!bytes) throw failure(404, '图片已不可用')
          res.setHeader('Content-Type', 'image/jpeg')
          return res.end(bytes)
        }
        if (!post && path === '/api/feishu') {
          const params = groupQuery.parse(Object.fromEntries(url.searchParams))
          return guarded(await internal('feishu', epoch, undefined, params))
        }
        if (path === '/api/agreements')
          return guarded(await internal('agreements', epoch, post ? agreement.parse(input) : undefined))
        if (path === '/api/study') {
          if (post && (!input || Array.isArray(input) || typeof input !== 'object')) throw failure(400, '请求无效')
          return guarded(await internal('study', epoch, post ? input : undefined))
        }
        if (path === '/api/chat') {
          if (!post) return guarded(await internal('chat', epoch))
          const msg = message.parse(input)
          const agreements = await internal('agreements', epoch)
          if (!authorized(archive.scope(), key, session)) throw failure(403, '绑定已改变')
          const context = homeContext(archive, msg, agreements)
          if (!authorized(archive.scope(), key, session)) throw failure(403, '绑定已改变')
          return guarded(await internal('chat', epoch, { text: msg.text, context }))
        }
        throw failure(404, '页面不存在')
      } catch (e) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        send({ error: e.status ? e.message : e instanceof z.ZodError ? '请检查输入内容' : '暂时无法连接家庭服务，请稍后重试' },
          e.status ?? (e instanceof z.ZodError ? 400 : 503))
      }
    }
    const service = secure ? createSecureServer(tls, handler) : createServer(handler)
    await new Promise((resolve, reject) => service.once('error', reject).listen(port, host, resolve))
    servers.push(service)
    port = service.address().port
  }
  function close() {
    for (const stream of streams) detach(stream)
    for (const service of servers) { service.close(); service.closeAllConnections() }
    archive.close()
  }
  try {
    await listen(local, false)
    if (address) {
      if (!tls || !Object.values(networkInterfaces()).flat().some(i => !i.internal && i.family === 'IPv4' && i.address === address))
        throw new Error('手机入口需要本机网卡地址和 HTTPS 证书')
      await listen(address, true)
    }
    return { port, close }
  } catch (e) { close(); throw e }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { KAIROS_HOME_ROOT: root, KAIROS_HOME_ADDRESS: address } = process.env
  if (!root) throw new Error('请用 scripts/home.ps1 启动')
  const tls = address && { cert: readFileSync(join(root, 'home.crt')), key: readFileSync(join(root, 'home.key')) }
  const port = Number(process.env.KAIROS_HOME_PORT || 3195)
  const panel = Number(process.env.KAIROS_DUPLEX_UI_PORT || 3194)
  const service = await startHome({ root, address, tls, port, panel })
  for (const sig of ['SIGINT','SIGTERM']) process.once(sig, () => service.close())
}
