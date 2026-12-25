import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { DuplexRuntime } from './duplex-runtime.ts'
import { coverage } from './episodes.ts'
import { elapsedMs } from './agreements.ts'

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
    now, health: Object.fromEntries(Object.entries(rt.health).filter(([k]) => fields.includes(k))),
    bridge: rt.bridge, grant: { ...grant, ownerBound: !!owner }, chats: rt.chats,
    agreements: store.list('agreement', grant.epoch, 60).map(({ creator: _creator, ...a }) => a),
    runs, actions: store.list('action', grant.epoch, 60).map(({ recipient: _recipient, ...a }) => a),
    sources: store.list('origin', grant.epoch, 40).map(({ actor, tenantKey: _t, appId: _a, ...s }) => ({
      ...s, actor: s.groupNickname || (actor === owner ? '已绑定本人' : s.channel === 'voice' ? '现场' : '群成员'),
    })),
    events: store.events(grant.epoch).map(({ at, event, ref, detail }) => ({ at, event, ref, detail })),
    vision: rt.vision.stats, companion: rt.companion.stats, version: 'duplex-1',
  }
}

export function startRunPanel(rt: DuplexRuntime) {
  const authority = '127.0.0.1:' + rt.opts.port
  const server = createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    const fail = (status: number, error: string) => {
      res.statusCode = status
      res.end(JSON.stringify({ ok: false, error }))
    }
    if (req.headers.host !== authority || req.headers['sec-fetch-site'] === 'cross-site') return fail(403, '仅限本机访问')
    try {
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
      if (req.method !== 'POST') return fail(404, '页面不存在')
      if (req.headers.origin !== 'http://' + authority || !req.headers['content-type']?.startsWith('application/json')) return fail(403, '请求来源无效')
      let text = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        text += chunk
        if (text.length > 4096) return fail(413, '内容过长')
      }
      const payload = JSON.parse(text)
      if (req.url === '/api/grant') rt.configure(payload)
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
