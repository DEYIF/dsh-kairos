import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { z } from 'zod'
import type { DuplexRuntime } from './duplex-runtime.ts'
import { coverage } from './episodes.ts'
import { elapsedMs } from './agreements.ts'
import { chatInput, homeChat } from './home-chat.ts'
import { homeAgreements } from './home-agreements.ts'
import { homeFeishu } from './home-feishu.ts'

function authorizedHome(runtimeRoot: string, supplied: string | string[] | undefined) {
  const root = process.env.KAIROS_HOME_ROOT
  if (!root || relative(root, runtimeRoot) || typeof supplied !== 'string' || supplied.length < 32) return false
  try {
    const expected = Buffer.from(readFileSync(join(root, 'home.internal'), 'utf8').trim())
    const actual = Buffer.from(supplied)
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  } catch { return false }
}

export function runSnapshot(rt: DuplexRuntime) {
  const { store, control } = rt
  const { owner, appId: _app, tenantKey: _tenant, ...grant } = control.grant
  const now = control.now()
  const runs = store.list('run', grant.epoch, 10).map(({ recipient: _recipient, ...r }) => ({
    ...r, elapsedSeconds: Math.floor(elapsedMs(r, now) / 1000),
    coverage: r.tracks.map(t => ({ id: t.id, ...coverage(r, t, store.measurements(r.id,t.id), now) })),
  }))
  const fields = ['connected','autonomous','deviceId','standalone','omniReady','omniRealtime','omniVad','omniModel','firmware',
    'firmwareBuild','display','displayBlocked','videoDisabled','videoChunks','videoReceived','videoDropped','deviceStats','foregroundBusy','videoConnected','audioStream','audioSeq','audioGaps','audioDuringPlay','frameAt',
    'frameSequence','duplex','observationIsolated']
  return {
    study: rt.study?.status(), homePort: rt.opts.homePort ?? 3195,
    now, health: Object.fromEntries(Object.entries(rt.health).filter(([k]) => fields.includes(k))),
    household: rt.household ? { routerReady: rt.household.router.ready, busy: rt.household.router.active } : undefined,
    lookup: { ready: rt.searchAvailable, last: rt.lastLookup },
    bridge: rt.bridge, grant: { ...grant, ownerBound: !!owner }, chats: rt.chats,
    agreements: store.list('agreement', grant.epoch, 60).map(({ creator: _creator, ...a }) => a),
    runs, actions: store.list('action', grant.epoch, 60).map(({ recipient: _recipient, ...a }) =>
      a.purpose === 'study' ? { ...a, content: '家庭伴学 · ' + a.track } : a),
    sources: store.list('origin', grant.epoch, 40).filter(s => !s.study).map(({ actor, tenantKey: _t, appId: _a, ...s }) => ({
      ...s, actor: s.groupNickname || (s.channel === 'home' ? '家庭应用' : actor === owner ? '已绑定本人' : s.channel === 'voice' ? '现场' : '群成员'),
    })),
    events: store.events(grant.epoch).map(({ at, event, ref, detail }) => ({ at, event, ref, detail })),
    vision: rt.vision.stats, companion: rt.companion.stats,
    scenarios: rt.scenarios?.snapshot() ?? [],
    kairosRouter: rt.kairosRouter?.snapshot(),
    version: 'duplex-study-1.4',
  }
}

export function startRunPanel(rt: DuplexRuntime) {
  const server = createServer(async (req, res) => {
    const authority = '127.0.0.1:' + req.socket.localPort
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    const fail = (status: number, error: string) => {
      res.statusCode = status
      res.end(JSON.stringify({ ok: false, error }))
    }
    if (req.headers.host !== authority || req.headers['sec-fetch-site'] === 'cross-site') return fail(403, '仅限本机访问')
    try {
      if (req.url?.startsWith('/api/home/')) {
        const authorized = () => authorizedHome(rt.opts.root, req.headers['x-kairos-home'])
        if (!authorized() || (req.headers.origin && req.headers.origin !== 'http://' + authority))
          return fail(403, '家庭访问未获授权')
        const { pathname, searchParams } = new URL(req.url, 'http://' + authority)
        if (!['/api/home/chat','/api/home/agreements','/api/home/study','/api/home/feishu'].includes(pathname)) return fail(404, '页面不存在')
        if (pathname === '/api/home/feishu' && req.method !== 'GET') return fail(405, '群聊记录只供查看')
        if (req.method !== 'GET' && req.method !== 'POST') return fail(405, '不支持该操作')
        let payload: unknown
        let epoch: number
        if (req.method === 'POST') {
          if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') return fail(415, '请求格式无效')
          let body = ''
          req.setEncoding('utf8')
          for await (const chunk of req) {
            body += chunk
            if (body.length > 32_768) return fail(413, '内容过长')
          }
          payload = JSON.parse(body)
          epoch = z.object({ epoch: z.number().int().positive() }).parse(payload).epoch
        } else {
          epoch = z.coerce.number().int().positive().parse(searchParams.get('epoch'))
        }
        const allowed = () => {
          const grant = rt.control.grant
          return grant.active && grant.epoch === epoch
        }
        if (!allowed()) return fail(403, '家庭授权已变更')
        let response: unknown
        if (pathname === '/api/home/feishu') {
          const group = searchParams.get('group') ?? undefined
          const before = searchParams.get('before') ?? undefined
          if ((group !== undefined && !/^[a-f0-9]{32}$/.test(group)) ||
            (before !== undefined && !/^\d{1,15}-[a-f0-9]{32}$/.test(before))) return fail(400, '群聊参数无效')
          response = await homeFeishu(rt, group, before)
        } else if (pathname === '/api/home/study') {
          if (!rt.study) return fail(503, '家庭伴学未启用')
          response = req.method === 'GET' ? rt.study.view() : await rt.study.command(payload)
        } else if (pathname === '/api/home/agreements') {
          response = req.method === 'GET' ? await homeAgreements(rt, epoch) : await homeAgreements(rt, epoch, payload)
        } else {
          if (!rt.opts.homeController) return fail(503, '家庭对话未启用')
          const input = req.method === 'POST' ? chatInput.parse(payload) : undefined
          try {
            response = rt.household && input && await rt.homeDevice.shortcut(epoch, input.text)
              ? { ok: true, accepted: true }
              : rt.household ? await rt.household.chat(epoch, input)
              : input && await rt.study?.home(epoch, input.text) ? { ok: true, accepted: true }
              : await homeChat(rt.opts.homeController, () => rt.control.grant, epoch, input)
          } catch {
            return allowed() ? fail(503, '家庭对话暂时不可用') : fail(403, '家庭授权已变更')
          }
        }
        if (!allowed() || !authorized()) return fail(403, '家庭授权已变更')
        res.end(JSON.stringify(response))
        return
      }
      if (req.method === 'GET' && req.url === '/memory') {
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.end(readFileSync(join(dirname(rt.opts.html), 'memory.html')))
        return
      }
      if (req.method === 'GET' && req.url === '/architecture') {
        const html = readFileSync(join(dirname(rt.opts.html), 'architecture.html'))
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.end(html)
        return
      }
      if (req.method === 'GET' && req.url === '/') {
        const html = readFileSync(rt.opts.html)
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.end(html)
        return
      }
      if (req.method === 'GET' && req.url === '/api/state') {
        res.end(JSON.stringify(runSnapshot(rt)))
        return
      }
      if (req.method === 'GET' && req.url === '/api/study-evidence' && rt.study && rt.control.grant.active) {
        res.setHeader('content-disposition', 'attachment; filename="study-' + rt.study.scope().dataset + '-' + Date.now() + '.json"')
        res.end(JSON.stringify(rt.study.evidence(), null, 2))
        return
      }
      if (req.method !== 'POST') return fail(404, '页面不存在')
      if (req.headers.origin !== 'http://' + authority || !req.headers['content-type']?.startsWith('application/json')) return fail(403, '请求来源无效')
      let text = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        text += chunk
        if (text.length > 4096) return fail(413, '内容过长')
      }
      const payload = JSON.parse(text)
      if (req.url === '/api/memory') {
        const g = rt.control.grant
        if (payload.action === 'distill') {
          if (!g.active) return fail(409, '家庭授权已变化')
          const result = await rt.distiller?.flush(g)
          res.end(JSON.stringify({ ...rt.memory.view(g), events: rt.store.listEvents(g.epoch, 60), distilled: result }))
          return
        }
        if (payload.action !== 'view') {
          const op = z.discriminatedUnion('action', [
            z.strictObject({ action: z.literal('remember'), epoch: z.number().int(), text: z.string().trim().min(1).max(1000),
              tags: z.array(z.string().trim().min(2).max(48)).max(12) }),
            z.strictObject({ action: z.literal('forget'), epoch: z.number().int(), id: z.string().min(1).max(80) }),
          ]).parse(payload)
          if (!g.active || op.epoch !== g.epoch) return fail(409, '家庭授权已变化')
          if (op.action === 'remember') rt.memory.remember(g, op.text, op.tags, rt.control.now())
          else if (!rt.memory.forget(g, op.id, rt.control.now())) return fail(409, '这条记忆已不可用')
        }
        res.end(JSON.stringify({ ...rt.memory.view(g), events: rt.store.listEvents(g.epoch, 60) }))
        return
      }
      if (req.url === '/api/grant') rt.configure(payload)
      else if (req.url === '/api/study-scope' && rt.study) {
        const selection = z.strictObject({ dataset: z.enum(['special','A','B','home']), group: z.string().min(1).max(100).optional(),
          epoch: z.number().int().positive() }).parse(payload)
        if (selection.epoch !== rt.control.grant.epoch) return fail(409, '家庭授权已变化')
        const matches = rt.chats.filter(c => c.label === selection.group)
        if (selection.group && matches.length !== 1) return fail(400, '指定家庭群不存在或重名')
        rt.study.select(selection.dataset, matches[0]?.id)
      }
      else if (req.url === '/api/scenarios' && rt.scenarios) {
        const toggle = z.strictObject({ id: z.string().min(1).max(80), enabled: z.boolean() }).parse(payload)
        if (!rt.scenarios.setEnabled(toggle.id, toggle.enabled)) return fail(404, '未找到对应场景包')
        res.end(JSON.stringify({ ok: true, scenarios: rt.scenarios.snapshot() }))
        return
      }
      else if (req.url === '/api/share') rt.share(payload)
      else if (req.url === '/api/mode') await rt.switchMode(z.boolean().parse(payload.standalone))
      else return fail(404, '不支持该操作')
      res.end('{"ok":true}')
    } catch (e) {
      fail(400, e instanceof Error && /^[\u4e00-\u9fff]/.test(e.message) ? e.message : '无法执行，请检查设备与授权状态')
    }
  })
  server.on('error', err => console.error('Kairos duplex panel failed:', (err as NodeJS.ErrnoException).code))
  server.listen(rt.opts.port, '127.0.0.1')
  return server
}
