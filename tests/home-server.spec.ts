import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { openArchive } from '../scripts/home/archive.mjs'
import { readHomePreference } from '../scripts/home/preference.mjs'
import { startHome } from '../scripts/home/server.mjs'
import type { DuplexRuntime } from '../src/duplex-runtime.ts'
import { startRunPanel } from '../src/run-panel.ts'
import { RunPlanner } from './legacy-planner.ts'
import { definition, setup } from './run-fixture.ts'

// Real loopback H5 and panel servers + temporary SQLite, with no device, external
// model, user profile or recipients. The controller only records private prompts.
async function app() {
  const h = setup({}, true)
  const { root, control, store } = h
  const auth = 'isolated-credential-for-local-home-test'
  writeFileSync(join(root, 'home.internal'), auth)
  vi.stubEnv('KAIROS_HOME_ROOT', root)
  onTestFinished(() => vi.unstubAllEnvs())
  const plans: unknown[] = []
  const prompts: { text: string; context: string }[] = []
  const planner = new RunPlanner({ key: 'test', url: 'http://127.0.0.1', model: 'test', visionModel: 'test',
    fetcher: async () => Response.json({ choices: [{ message: { content: JSON.stringify(plans.shift()) } }] }) })
  const homeController = {
    create: async (input: unknown) => input,
    resolveAgent: async (id: string) => ({ agent: {
      id, status: 'idle', inbox: { nextStep: [], nextTurn: [] },
      ctx: { tools: { restrict() {}, guard() {} }, systemPrompt: { section() {} } },
    } }),
    prompt: async ({ content }: { content: { text: string }[] }) => {
      prompts.push(JSON.parse(content[0]!.text))
      return { accepted: true }
    },
  }
  const panel = startRunPanel({ opts: { root, port: 0, homeController }, control, store, planner, chats: [],
    health: { connected: true, autonomous: true }, vision: { stats: {} }, companion: { stats: {} },
  } as unknown as DuplexRuntime)
  onTestFinished(() => { panel.close(); panel.closeAllConnections() })
  await once(panel, 'listening')
  const port = (panel.address() as { port: number }).port
  const archive = openArchive(root, { now: () => h.now })
  const server = await startHome({ root, port: 0, panel: port, archive })
  onTestFinished(() => server.close())
  const base = 'http://127.0.0.1:' + server.port
  let cookie = ''
  const get = (path: string, headers = {}) => fetch(base + '/api/' + path, { headers: { cookie, ...headers } })
  const post = (path: string, data: unknown, headers = {}) => fetch(base + '/api/' + path, {
    method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(data),
  })
  async function pair() {
    const res = await post('pair', {})
    expect(res.status).toBe(200)
    const raw = res.headers.get('set-cookie')!
    expect(raw).toMatch(/HttpOnly; SameSite=Strict/)
    cookie = raw.split(';')[0]!
    await res.json()
  }
  return { h, base, get, post, pair, plans, prompts, archive, panelUrl: 'http://127.0.0.1:' + port }
}

describe('mobile Home to loopback Host', () => {
  it('serves the timeline and service modules as JavaScript before pairing', async () => {
    const { base } = await app()
    for (const path of ['/timeline.js', '/services.js', '/feishu.js']) {
      const result = await fetch(base + path)
      expect(result.status).toBe(200)
      expect(result.headers.get('content-type')).toContain('text/javascript')
      expect((await result.text()).length).toBeGreaterThan(0)
    }
  })

  it('recovers older study text only from the matching authorized group event', async () => {
    const { h, pair, get } = await app()
    const folder = join(h.root, 'data', 'kairos-inbox', 'feishu')
    mkdirSync(folder, { recursive: true })
    const legacy = (id: string, extra = {}) => {
      const s = h.source('feishu', '', { id: 'feishu:' + id + ':v1', revision: 'v1', study: 'special' })
      h.store.save('origin', s)
      writeFileSync(join(folder, id + '.json'), JSON.stringify({ id, source: 'feishu', revision: 'v1',
        sender: s.actor, appId: s.appId, tenantKey: s.tenantKey, conversation: s.chat, text: '收到 ' + id,
        capturedAt: new Date(s.at).toISOString(), chat_type: 'group', message_type: 'text', ...extra }))
    }
    legacy('om_matched')
    legacy('om_private', { chat_type: 'p2p' })
    legacy('om_revision', { revision: 'v2' })
    legacy('om_sender', { sender: 'not-the-sender' })
    legacy('om_chat', { conversation: 'elsewhere' })
    legacy('om_tenant', { tenantKey: 'elsewhere' })
    await pair()
    const response = await get('feishu')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const data = await response.json()
    expect(data.groups).toMatchObject([{ count: 1 }])
    expect(data.messages).toMatchObject([{ sender: '排练者', text: '收到 [已隐藏]' }])
    expect(JSON.stringify(data)).not.toMatch(/om_|oc_|ou_|cli_|special/)
    h.advance(86400_000 + 1)
    vi.stubEnv('KAIROS_HOME_DAYS', '1')
    expect((await (await get('feishu')).json()).messages).toHaveLength(0)
  })

  it('sends opaque change notifications only to paired clients and closes the stream on a binding change', async () => {
    const { h, get, pair, archive } = await app()
    expect((await get('changes')).status).toBe(401)
    await pair()
    expect((await get('changes', { origin: 'https://not-home.invalid' })).status).toBe(403)
    const response = await get('changes')
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const read = async () => decoder.decode((await reader.read()).value)
    expect(await read()).toBe(': connected\n\n')
    archive.turn({ deviceId: 'board', turnId: 'opaque-id', at: new Date(h.now).toISOString(), text: 'fixture' })
    expect(await read()).toBe('data: update\n\n')
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000)
    try {
      expect(await read()).toBe(': keepalive\n\n')
      h.control.setGrant({ ...h.grant })
      expect((await reader.read()).done).toBe(true)
      expect((await get('changes')).status).toBe(401)
    } finally { time.mockRestore() }
  })

  it('removes disconnected listeners and rechecks session expiration on open streams', async () => {
    const { pair, get, archive } = await app()
    await pair()
    const poll = vi.spyOn(archive, 'changeKey')
    const first = await get('changes')
    await first.body!.cancel()
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect(poll).toHaveBeenCalledTimes(1)
    const reader = (await get('changes')).body!.getReader()
    await reader.read()
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 86400_000)
    try {
      expect((await reader.read()).done).toBe(true)
      expect((await get('changes')).status).toBe(401)
    } finally { time.mockRestore() }
  })

  it('checks pairing, origin, panel authorization, request bounds, and binding changes', async () => {
    const { h, pair, get, post, panelUrl } = await app()
    const other = { origin: 'https://not-home.invalid' }
    expect((await get('home')).status).toBe(401)
    expect((await post('pair', {}, other)).status).toBe(403)
    expect((await fetch(panelUrl + '/api/home/agreements?epoch=1')).status).toBe(403)
    await pair()
    expect((await get('home', other)).status).toBe(403)
    expect((await post('chat', { text: 'hi' }, other)).status).toBe(403)
    expect((await post('chat', { text: 'hi' }, { 'content-type': 'text/plain' })).status).toBe(415)
    expect((await post('chat', { text: 'a'.repeat(5000) })).status).toBe(413)
    expect((await get('gallery?limit=101')).status).toBe(400)
    expect((await get('state')).status).toBe(404)
    expect((await post('code', {})).status).toBe(409)
    const home = await get('home')
    expect(home.headers.get('cache-control')).toBe('no-store')
    expect(await home.json()).toMatchObject({ local: true, lan: false, device: 'board', health: { connected: true } })
    h.control.setGrant({ ...h.grant })
    expect((await get('home')).status).toBe(401)
    await pair()
    h.control.setGrant({ ...h.grant, active: false })
    expect((await get('home')).status).toBe(403)
    expect((await post('pair', {})).status).toBe(403)
  })

  it('reads both image types, references authorized history via DSH and removes unshared material', async () => {
    const { h, pair, get, post, archive, prompts } = await app()
    const run = h.start()
    h.advance(1000)
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    const at = new Date(h.now).toISOString()
    const event = { at, deviceId: 'board', turnId: 'turn' }
    archive.turn({ ...event, text: '应该从哪一行开始？', answer: '第二行', playback: 'played' })
    archive.image({ ...event, kind: 'question', bytes, capturedAt: at })
    archive.image({ deviceId: 'board', kind: 'observation', bytes, capturedAt: at, runs: [run] })
    h.store.save('origin', h.source('feishu', 'hidden group text'))
    await pair()
    const data = await (await get('home')).json()
    expect(data).toMatchObject({ runs: [{ id: run, imageCount: 2 }], imageCount: 2 })
    expect(JSON.stringify(data)).not.toMatch(/hidden group text|home\.internal|ou_|oc_|tenant/)
    const link = data.turns[0]
    expect(link).toMatchObject({ device: 'board', text: '应该从哪一行开始？', imageCount: 1 })
    const gallery = await (await get('gallery?kind=interaction&turnId=' + link.id)).json()
    expect(gallery.images).toMatchObject([{ id: link.imageId, kind: 'question' }])
    for (const image of data.images) {
      const response = await get('picture/' + image.id)
      expect(response.headers.get('content-type')).toBe('image/jpeg')
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
    }
    const input = { text: '再看看这个问题', run, turnId: link.id, epoch: 999, context: 'forged' }
    expect((await post('chat', input)).status).toBe(200)
    expect(prompts).toHaveLength(1)
    const context = JSON.parse(prompts[0]!.context)
    expect(context.引用的互动).toContain('应该从哪一行开始？')
    expect(context.引用的活动).toContain('排练')
    expect(prompts[0]!.context).not.toMatch(/forged|hidden group text|ou_|oc_/)
    h.command('unshare', 'voice', run)
    expect((await post('chat', input)).status).toBe(409)
    expect(prompts).toHaveLength(1)
    expect((await get('picture/' + link.imageId)).status).toBe(404)
    expect(await (await get('gallery')).json()).toMatchObject({ imageCount: 0 })
  })

  it('previews a future-only change, confirms once, and keeps the live activity and external delivery untouched', async () => {
    const { h, pair, plans, get, post } = await app()
    const group = h.create(definition({ title: 'other group' }))
    const registered = h.create(definition({ feedback: 'local' }), 'voice', true)
    expect(registered.ok).toBe(true)
    h.advance(1000)
    await pair()
    const list = async () => {
      const result = await (await get('agreements')).json()
      expect(result.agreements).toHaveLength(2)
      expect(result.agreements).toContainEqual(expect.objectContaining({
        id: group.agreementId, group: true, revision: 1, title: 'other group', seconds: 2700,
      }))
      return result.agreements.filter((a: { group: boolean }) => !a.group)
    }
    expect(await list()).toMatchObject([{ id: registered.agreementId, title: '排练', seconds: 2700 }])
    const preview = async () => {
      plans.push({ kind: 'revise', target: 'A1', apply: 'both', startNow: true,
        definition: { durationSeconds: 1200, feedback: 'requester' } })
      return (await post('agreements', { action: 'preview', text: '以后每次排练20分钟' })).json()
    }
    const first = await preview()
    expect(first).toMatchObject({ seconds: 1200, ok: true })
    expect((await list())[0].seconds).toBe(2700)
    h.advance(120001)
    expect((await post('agreements', { action: 'confirm', id: first.id })).ok).toBe(false)
    const { id } = await preview()
    const confirm = () => post('agreements', { action: 'confirm', id })
    expect(await (await confirm()).json()).toMatchObject({ ok: true, status: 'updated' })
    expect((await confirm()).ok).toBe(false)
    expect(await list()).toMatchObject([{ seconds: 1200 }])
    expect(h.control.open().map(r => r.definition.durationSeconds)).toEqual([2700])
    expect(h.store.get('agreement', registered.agreementId)?.definition.feedback).toBe('local')
    expect(h.store.pending(h.grant.epoch)).toEqual([])
    expect(JSON.stringify(await (await get('home')).json())).not.toContain('以后每次排练20分钟')
  })

  it('persists scoped interaction preferences and invalidates them when the device is rebound', async () => {
    const { h, pair, get, post } = await app()
    await pair()
    const text = '先听我说完再回答'
    expect((await post('agreements', { action: 'preference', text })).ok).toBe(true)
    expect(await (await get('agreements')).json()).toMatchObject({ preference: text })
    expect(readHomePreference(h.root, 'board')).toBe(text)
    expect(readHomePreference(h.root, 'other')).toBe('')
    h.control.setGrant({ ...h.grant })
    expect(readHomePreference(h.root, 'board')).toBe('')
    await pair()
    expect(await (await get('agreements')).json()).toMatchObject({ preference: '' })
  })

  it('uses the active family persona and summarizes agreements without their identifiers or raw requirements', async () => {
    const { h, pair, get, post, prompts } = await app()
    await pair()
    const registration = h.create(definition(), 'voice')
    const ask = async () => {
      expect((await post('chat', { text: '我们的约定是什么？' })).ok).toBe(true)
      return JSON.parse(prompts.at(-1)!.context)
    }
    const initial = await ask()
    const defaults = await (await get('agreements')).json()
    expect(initial.家庭人设).toBe(defaults.defaultPersona)
    const persona = '像一个有耐心的同伴' + '呀'.repeat(550)
    expect((await post('agreements', { action: 'persona', text: '呀'.repeat(801) })).status).toBe(400)
    expect((await post('agreements', { action: 'persona', text: persona })).ok).toBe(true)
    expect((await post('agreements', { action: 'preference', text: '先让我讲完' })).ok).toBe(true)
    const context = await ask()
    expect(context).toMatchObject({ 家庭人设: persona, 已确认的交流偏好: '先让我讲完' })
    expect(context.已确认的约定).toEqual([{
      title: '排练', startWhen: '宣布排练开始', seconds: 2700, clock: 'elapsed',
      active: false, goals: ['白板入镜'], recurring: true,
    }])
    expect(prompts.at(-1)!.context).not.toContain(registration.agreementId)
    expect(prompts.at(-1)!.context).not.toMatch(/requirements|请调整机位|revision/)
    await post('agreements', { action: 'persona', text: '' })
    expect(await ask()).toMatchObject({ 家庭人设: defaults.defaultPersona, 已确认的交流偏好: '先让我讲完' })
  })

  it('limits observation context to the six newest authorized events for the cited run and strips identifiers', async () => {
    const { h, pair, post, archive, prompts } = await app()
    const run = h.start()
    h.observe(run, { '1.0': 'yes' }, new Date(h.now).toISOString())
    h.advance(1000)
    h.observe(run, { '1.0': 'yes' }, new Date(h.now).toISOString())
    const reminder = h.actions(run).find(a => a.purpose === 'reminder')!
    h.store.save('action', { ...reminder, result: 'played', phase: 'confirmed' })
    archive.image({ kind: 'observation', capturedAt: new Date(h.now).toISOString(), deviceId: 'board',
      bytes: Buffer.from('hidden fixture'), runs: [run] })
    const data = archive.feed()
    const observation = data.events.find(e => e.kind === 'observation')!
    if (observation.kind !== 'observation') throw new Error('Missing example event')
    expect(observation.imageId).toBeTruthy()
    const history = Array.from({ length: 7 }, (_, index) => ({ ...observation,
      at: observation.at - index * 100, reason: '理由' + index + '呀'.repeat(200), uncertain: index === 0,
    }))
    vi.spyOn(archive, 'feed').mockReturnValue({ ...data, events: [
      { ...observation, device: 'another', label: 'foreign device' },
      { ...observation, run: 'another', label: 'foreign run' },
      ...history,
    ] })
    await pair()
    const ask = async (ref?: string) => {
      expect((await post('chat', { text: '刚刚观察到了什么？', run: ref })).ok).toBe(true)
      const context = prompts.at(-1)!.context
      expect(context.length).toBeLessThanOrEqual(12000)
      expect(context).not.toContain(observation.imageId!)
      expect(context).not.toContain(observation.id)
      expect(context).not.toContain(run)
      expect(context).not.toMatch(/hidden fixture|foreign device|foreign run|理由6/)
      return JSON.parse(context).引用活动的近期观察
    }
    expect(await ask()).toBeUndefined()
    const recent = await ask(run)
    expect(recent).toHaveLength(6)
    expect(recent[0]).toEqual({
      at: expect.any(String), label: '白板入镜', reason: '理由0' + '呀'.repeat(157), uncertain: true, playback: 'played',
    })
    h.store.save('grant', { ...h.grant, observe: false })
    expect(await ask(run)).toBeUndefined()
  })

  it('forwards exact edit and disable selections without letting unconfirmed changes apply', async () => {
    const { h, pair, get, post } = await app()
    await pair()
    h.create(definition(), 'voice')
    const list = async () => (await (await get('agreements')).json()).agreements
    const [{ id, revision }] = await list()
    const edit = { action: 'edit', target: id, revision }
    expect((await post('agreements', edit)).status).toBe(400)
    expect((await post('agreements', { ...edit, seconds: 86401 })).status).toBe(400)
    const preview = await (await post('agreements', { ...edit, seconds: 1234 })).json()
    expect(preview).toMatchObject({ operation: 'edit', seconds: 1234 })
    expect(await list()).toMatchObject([{ seconds: 2700 }])
    expect((await post('agreements', { action: 'confirm', id: preview.id })).ok).toBe(true)
    expect(await list()).toMatchObject([{ seconds: 1234, revision: revision + 1 }])
    const disable = { action: 'disable', target: id }
    expect((await post('agreements', disable)).status).toBe(400)
    const stop = await (await post('agreements', { ...disable, revision: revision + 1 })).json()
    expect(stop.operation).toBe('disable')
    expect(await list()).toHaveLength(1)
    expect((await post('agreements', { action: 'confirm', id: stop.id })).ok).toBe(true)
    expect(await list()).toEqual([])
  })
})
