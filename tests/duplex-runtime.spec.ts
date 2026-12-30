import { RunPlanner } from './legacy-planner.ts'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Effects } from '@upstream/app/effects.ts'
import { Outbox } from '@upstream/app/outbox.ts'
import { Store } from '@upstream/app/store.ts'
import { Commands } from '@upstream/infra/commands.ts'
import { HealthBoard } from '@upstream/infra/health.ts'
import { SettingsSchema } from '@upstream/policy.ts'
import { SourceRegistry } from '@upstream/sources/registry.ts'
import { DuplexRuntime } from '../src/duplex-runtime.ts'
import { registerDeviceApi, type DeviceApiHost } from '../src/device-api.ts'
import type { RuntimeLike } from '../src/contracts.ts'
import { ESP32_KIND, esp32Kind } from '../src/esp32-kind.ts'
import { INBOX_KIND, inboxKind } from '../src/inbox-kind.ts'
import { runSnapshot } from '../src/run-panel.ts'

const token = 'isolated-device'
const device = 'board'
const owner = 'ou_owner'
const chat = 'oc_test'
const group = { source: 'feishu', conversation: chat, sender: owner, appId: 'app', tenantKey: 'tenant',
  id: 'om_one', groupNickname: '指挥', groupNicknameSource: 'fixture', text: '排练至少一刻钟' }
const create = { kind: 'create', definition: { title: '排练', startWhen: '宣布开始', durationSeconds: 900, feedback: 'requester' } }
const begin = { kind: 'control', operation: 'start', target: 'A1' }
type Route = Parameters<DeviceApiHost['register']>[0]
const headers = { 'content-type': 'application/json', 'x-kairos-token': token }

// This test uses the production DSH Outbox and HTTP channels with isolated, local
// endpoints. Neither a physical device nor an external chat is contacted.
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'kairos-rt-'))
  writeFileSync(join(root, 'chats.json'), JSON.stringify([{ id: chat, label: 'test' }]))
  const gateway = { connected: true, autonomous: true, deviceId: device, standalone: true, observationEpoch: 'current' }
  const routes = new Map<string, Route>()
  const delivered: Record<string, string>[] = []
  const voice: Record<string, string>[] = []
  const inputs: Record<string, unknown>[] = []
  const plans: unknown[] = []
  const server = createServer(async (req, res) => {
    const path = req.url!
    const route = routes.get(path)
    if (route) return route.handler(req, res)
    res.setHeader('content-type', 'application/json')
    if (path === '/health') return res.end(JSON.stringify({ ...gateway, event: true }))
    const parts = []
    for await (const part of req) parts.push(part)
    const value = JSON.parse(Buffer.concat(parts).toString())
    if (path === '/duplex/mode') {
      gateway.standalone = value.standalone
      return res.end('{}')
    }
    if (path === '/say/autonomous' && req.headers['x-kairos-token'] === token) {
      const check = await post('observation-authorize', { id: value.id, deviceId: value.device })
      if (!check.authorized) return res.end('{"status":"disabled"}')
      voice.push(value)
      return res.end('{"status":"played"}')
    }
    if (path === '/send' && req.headers['x-kairos-token'] === 'isolated-bridge') {
      delivered.push(value)
      return res.end('{"status":"sent","messageId":"om_delivered"}')
    }
    if (path === '/receipt') return res.end('{"status":"absent"}')
    res.writeHead(404).end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  async function post(path: string, value: unknown) {
    const res = await fetch(base + '/kairos/api/esp32/' + path, { method: 'POST', headers, body: JSON.stringify(value) })
    return await res.json() as any
  }
  vi.stubEnv('KAIROS_PRIMARY_DEVICE', device)
  vi.stubEnv('KAIROS_ESP32_BRIDGE_URL', base + '/say')
  vi.stubEnv('KAIROS_FEISHU_SEND_URL', base + '/send')
  vi.stubEnv('KAIROS_DEVICE_GATEWAY_TOKEN', token)
  vi.stubEnv('KAIROS_FEISHU_SEND_TOKEN', 'isolated-bridge')
  const store = new Store(join(root, 'outbox.sqlite'))
  const health = new HealthBoard()
  const effects = new Effects(store, health)
  const commands = new Commands(() => ({ stateDir: root }) as never, {}, new AbortController().signal)
  const sources = new SourceRegistry(() => store.settings(), health)
  store.saveSettings(SettingsSchema.parse({ sources: {
    [ESP32_KIND]: { enabled: true, config: { bridgeUrl: base + '/say' } },
    [INBOX_KIND]: { enabled: true, config: { dir: root } },
  } }))
  const outbox = new Outbox({ store, effects, commands, sources, paused: () => false,
    onSettled: ({ messageId, status }) => rt.delivery.receipt(messageId, status) })
  const host = { outbox } as unknown as RuntimeLike
  const receivedTriggers: unknown[] = []
  const rt = new DuplexRuntime({ root, host, token, owner, port: 0, html: 'config/duplex.html',
    notify: m => outbox.send(m),
    receive: t => { receivedTriggers.push(t); return 'stored' as const },
    intent: new RunPlanner({ url: base, model: 'isolated', visionModel: 'isolated', key: 'test',
      fetcher: async (_url, init) => {
        const request = JSON.parse(String(init?.body))
        inputs.push(JSON.parse(request.messages.at(-1).content))
        return Response.json({ choices: [{ message: { content: JSON.stringify(await plans.shift()) } }] })
      } }) })
  sources.register(rt.delivery.wrap(esp32Kind) as never)
  sources.register(rt.delivery.wrap(inboxKind) as never)
  const remove = registerDeviceApi({ register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } }, host, { gatewayToken: token, utterance: i => rt.utterance(i), run: i => rt.run(i),
    lookup: (i, signal) => rt.lookupVoice(i, signal),
    permit: (id, device) => rt.delivery.permit(id, device) })
  const stop = rt.start()
  onTestFinished(async () => {
    await effects.drain()
    stop()
    remove()
    store.close()
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
  await expect.poll(() => rt.health.connected).toBe(true)
  rt.configure({ epoch: rt.control.grant.epoch, chat, subject: '乐手', active: true, observe: true, share: true, shareTopics: true })
  const epoch = rt.control.grant.epoch
  await rt.switchMode(false)
  const words = (id: string, text: string) => ({ turnId: id, requestId: id, text, at: new Date().toISOString(),
    observationEpoch: gateway.observationEpoch, deviceId: device })
  const grantFile = (name: string) => readFileSync(join(root, name), 'utf8')
  return { base, rt, gateway, outbox, effects, plans, words, post, voice, delivered, inputs, epoch, grantFile, receivedTriggers }
}

it('routes one real outbox entry per local action from an isolated group, ASR and control request', async () => {
  const f = await fixture()
  const { rt, plans, post, words } = f
  f.effects.start()
  plans.push(create, begin, { kind: 'question', target: 'R1', detail: '节拍偏差' })
  const m = { ...group, at: new Date().toISOString() }
  await rt.inbox(m)
  await rt.inbox(m)
  await expect.poll(() => rt.control.waiting()).toHaveLength(1)
  expect(f.inputs[0]).toMatchObject({ current: { senderNickname: '指挥', text: group.text } })
  const start = words('turn1', '开始排练')
  const [ack, result] = await Promise.all([post('utterance', { ...start, frontPending: true }),
    post('run', { ...start, operation: 'start' })])
  expect(ack.status).toBe('accepted')
  expect(result.status).toBe('started')
  expect(rt.control.open()).toHaveLength(1)
  const run = result.runId
  const q = words('turn2', '这段节拍为什么不齐')
  await post('utterance', { ...q, frontPending: true })
  await post('utterance', { ...q, frontPending: false, frontStatus: 'played', frontReply: '请分拍检查' })
  await expect.poll(() => rt.store.get('origin', 'voice:board:turn2')?.topic).toBe('节拍偏差')
  expect((await post('run', { ...words('turn3', '结束排练'), operation: 'finish' })).status).toBe('finished')
  await expect.poll(() => f.delivered.length, { timeout: 6000 }).toBe(1)
  await f.outbox.sent()
  expect(f.delivered[0]).toMatchObject({ userId: owner, text: expect.stringContaining('节拍偏差') })
  expect(f.delivered[0]).not.toHaveProperty('chatId')
  const all = rt.store.related('action', run)
  expect(all.filter(a => a.purpose === 'response').every(a => a.result === 'foreground_ack')).toBe(true)
  const actions = all.filter(a => a.phase !== 'cancelled')
  expect(actions.filter(a => a.channel === 'private')).toMatchObject([{ phase: 'confirmed', messageId: 'om_delivered' }])
  expect(actions.filter(a => a.channel === 'voice')).toMatchObject([{ result: 'played', purpose: 'end' }])
  expect(f.voice).toHaveLength(1)
  expect(actions.every(a => f.outbox.status(a.id) === 'sent')).toBe(true)
  expect(JSON.stringify(runSnapshot(rt))).not.toContain(owner)
  expect(f.inputs).toHaveLength(3)
}, 12000)

it('cancels an active run, blocked outbox entries and delayed model output when switching off proactive service', async () => {
  const f = await fixture()
  const { rt, epoch } = f
  const late = Promise.withResolvers<unknown>()
  f.plans.push({ ...create, startNow: true }, late.promise)
  await rt.inbox({ ...group, at: new Date().toISOString() })
  await expect.poll(() => rt.control.open()).toHaveLength(1)
  const run = rt.control.open()[0]!.id
  const id = rt.control.queue({ run, purpose: 'response', content: '待播' })
  rt.delivery.tick(true)
  expect(rt.delivery.permit(id, device)).toBe(true)
  await rt.inbox({ ...group, id: 'om_late', text: '新任务', at: new Date().toISOString() })
  await expect.poll(() => f.inputs.length).toBe(2)
  await rt.switchMode(true)
  expect(f.grantFile('selected-chat')).toBe('')
  expect(f.grantFile('allowed-users')).toBe('')
  expect(rt.delivery.permit(id, device)).toBe(false)
  expect(rt.control.open()).toHaveLength(0)
  expect(rt.store.pending(epoch)).toEqual([])
  expect(f.outbox.status(id)).toBeUndefined()
  await rt.switchMode(false)
  late.resolve({ ...create, startNow: true })
  await new Promise(done => setTimeout(done, 60))
  expect(rt.control.open()).toHaveLength(0)
  expect(rt.control.waiting()).toHaveLength(1)
  expect(rt.store.get('origin','feishu:om_late:1')?.outcome?.ok).toBe(false)
})

it('revoking and restoring private sharing during the report delay cannot release the previous report', async () => {
  const f = await fixture()
  f.plans.push({ ...create, startNow: true })
  await f.rt.inbox({ ...group, at: new Date().toISOString() })
  await expect.poll(() => f.rt.control.open()).toHaveLength(1)
  await f.post('run', { ...f.words('done', '排练完毕'), operation: 'finish' })
  f.rt.share({ epoch: f.epoch, share: false, shareTopics: false })
  f.rt.share({ epoch: f.epoch, share: true, shareTopics: true })
  const run = f.rt.store.list('run', f.epoch)[0]!
  expect(run.state).toBe('closed')
  expect(run.share).toBe(false)
})

it('keeps a slow Omni tool turn out of activity classification, including the periodic retry sweep', async () => {
  const f = await fixture()
  const turn = { ...f.words('sales', '帮我查一下今年手机的销量'), frontHandled: true }
  const pending = { ...turn, frontPending: true }
  expect(await f.post('utterance', pending)).toMatchObject({ status: 'accepted', releaseTurn: false })
  const origin = () => f.rt.store.get('origin', 'voice:board:sales')
  expect(origin()?.text).toBe(turn.text)
  // The gateway still owns this turn when the five-second sweep runs.
  const scheduler = f.rt as unknown as { lastPoll: number; tick(): void }
  scheduler.lastPoll = 0
  scheduler.tick()
  await new Promise(resolve => setTimeout(resolve, 350))
  expect(f.inputs).toEqual([])
  const result = await f.rt.harness({ ...turn, requestId: 'sales:c1', task: turn.text })
  expect(result.status).toBe('running')
  await f.post('utterance', { ...turn, frontStatus: 'silent' })
  expect(origin()).toMatchObject({ playback: 'silent', outcome: { status: 'delegated' } })
  expect(f.receivedTriggers).toMatchObject([{ source: ESP32_KIND, text: expect.stringContaining('一次性') }])
  expect(f.inputs).toEqual([])
  expect(f.rt.control.open()).toHaveLength(0)
})

it('waits for the private Router turn to end and rechecks the device grant before dispatch', async () => {
  const f = await fixture()
  const gate = Promise.withResolvers<void>()
  const wait = vi.spyOn(f.rt.router, 'whenUnrestricted').mockReturnValue(gate.promise)
  const turn = f.words('occupied', '查一下这个展馆的开放时间')
  const answer = f.rt.harness({ ...turn, requestId: 'occupied:c1', task: turn.text })
  await new Promise(resolve => setImmediate(resolve))
  expect(wait).toHaveBeenCalledOnce()
  expect(f.receivedTriggers).toEqual([])
  f.rt.control.setGrant({ ...f.rt.control.grant, active: false })
  gate.resolve()
  expect(await answer).toMatchObject({ ok: false })
  expect(f.receivedTriggers).toEqual([])
})

it('preserves the transcript when ask_harness arrives before the ASR result', async () => {
  const f = await fixture()
  const turn = { ...f.words('early-tool', '帮我查下票价'), frontHandled: true }
  await f.rt.harness({ ...turn, requestId: 'early-tool:c1', task: turn.text })
  await f.post('utterance', { ...turn, frontPending: true })
  await f.post('utterance', { ...turn, frontStatus: 'played', frontReply: '我查下票价' })
  expect(f.rt.store.get('origin', 'voice:board:early-tool')).toMatchObject({
    text: turn.text, answer: '我查下票价', outcome: { status: 'delegated' },
  })
  expect(f.inputs).toEqual([])
  expect(f.receivedTriggers).toHaveLength(1)
})

it('suppresses stray planner clarify actions when harness() claims the same turn while plan() is in flight', async () => {
  const f = await fixture()
  const inFlight = Promise.withResolvers<unknown>()
  f.plans.push(inFlight.promise)
  const turn = f.words('turn-race', '调研 DeepSeek Harness 的实现方案并发送到飞书')
  await f.post('utterance', { ...turn, frontPending: true })
  await expect.poll(() => f.inputs.length).toBe(1)

  const delegated = await f.rt.harness({
    task: turn.text,
    deviceId: device,
    turnId: turn.turnId,
    requestId: `${turn.turnId}:c1`,
    at: turn.at,
  })
  expect(delegated).toMatchObject({ ok: true, status: 'running' })
  expect(f.receivedTriggers).toHaveLength(1)

  inFlight.resolve({ kind: 'clarify', question: '希望我在什么时候、留意什么情况？' })
  await expect.poll(() => f.rt.store.get('origin', `voice:${device}:${turn.turnId}`)?.outcome?.status).toBe('delegated')
  expect(f.rt.store.list('action', f.epoch).filter(a => a.purpose === 'response')).toHaveLength(0)
})

it('handles an unambiguous live tool exactly once without re-parsing ASR, even if a Router turn is in flight', async () => {
  const f = await fixture()
  const late = Promise.withResolvers<unknown>()
  f.plans.push({ ...create, startNow: true }, late.promise)
  await f.rt.inbox({ ...group, at: new Date().toISOString() })
  await expect.poll(() => f.rt.control.open()).toHaveLength(1)
  const turn = f.words('pause', '暂停一下排练')
  await f.post('utterance', { ...turn, frontPending: true })
  await expect.poll(() => f.inputs.length).toBe(2)
  expect((await f.post('run', { ...turn, operation: 'pause' })).ok).toBe(true)
  late.resolve({ kind: 'control', operation: 'finish', target: 'R1' })
  const resume = f.words('resume', '继续排练吧')
  await f.post('utterance', { ...resume, frontPending: true })
  expect((await f.post('run', { ...resume, operation: 'resume' })).ok).toBe(true)
  await new Promise(done => setTimeout(done, 350))
  expect(f.rt.control.open()).toMatchObject([{ state: 'running', pauses: [{ end: expect.any(Number) }] }])
  expect(f.inputs).toHaveLength(2)
  expect(f.rt.store.pending(f.epoch).filter(a => a.purpose === 'response')).toHaveLength(0)
})

it('hands late confirmation back to Outbox before the gateway deadline', async () => {
  const f = await fixture()
  const slow = Promise.withResolvers<unknown>()
  f.plans.push(create, slow.promise)
  await f.rt.inbox({ ...group, at: new Date().toISOString() })
  await expect.poll(() => f.rt.control.waiting()).toHaveLength(1)
  const cmd = { ...f.words('slow-start', '现在开始排练'), operation: 'start' }
  const answer = await f.post('run', cmd)
  expect(answer).toMatchObject({ ok: false, status: 'pending' })
  expect(f.rt.control.open()).toHaveLength(0)
  expect(await f.post('run', { ...f.words('checking', '现在呢'), operation: 'status' })).toMatchObject({ status: 'pending' })
  slow.resolve(begin)
  await expect.poll(() => f.rt.control.open()).toHaveLength(1)
  expect(await f.post('run', { ...f.words('check-again', '现在呢'), operation: 'status' }))
    .toMatchObject({ status: 'status', summary: expect.stringContaining('排练') })
  expect(f.inputs).toHaveLength(2)
  const replies = () => f.rt.store.list('action', f.epoch).filter(a => a.purpose === 'response')
  expect(replies()).toHaveLength(1)
  await f.post('utterance', { ...f.words('slow-start', cmd.text), frontStatus: 'played' })
  expect(replies()).toHaveLength(1)
})

it('takes a direct Home announcement through the native Outbox, final authorization and device receipt once', async () => {
  const f = await fixture()
  f.effects.start()
  expect(await f.rt.homeDevice.shortcut(f.epoch, '/喊话 要出门啦')).toBe(true)
  const reply = f.rt.store.list('home', f.epoch)[0]!
  const id = reply.announcementId!
  expect(reply.text).toContain('已排队')
  await expect.poll(() => f.rt.store.get('action', id)?.result, { timeout: 5000 }).toBe('played')
  await f.outbox.sent()
  expect(f.rt.homeDevice.receipt(f.epoch, id)).toBe('ESP32 已播完「要出门啦」')
  expect(f.voice).toMatchObject([{ id, text: '要出门啦' }])
  expect(f.outbox.status(id)).toBe('sent')
  expect(f.rt.control.waiting()).toEqual([])
  expect(f.inputs).toEqual([])
})

it('keeps status read-only without an open activity and does not redispatch late ASR', async () => {
  const f = await fixture()
  const turn = f.words('empty-status', '现在怎么样')
  const answer = await f.post('run', { ...turn, operation: 'status' })
  expect(answer.summary).toContain('没有进行中的活动')
  await f.post('utterance', { ...turn, frontStatus: 'played' })
  expect(f.inputs).toEqual([])
  expect(f.rt.store.pending(f.epoch)).toEqual([])
})

it('discards a late Router decision from a previous device observation epoch', async () => {
  const f = await fixture()
  const slow = Promise.withResolvers<unknown>()
  f.plans.push(slow.promise)
  const turn = f.words('previous', '请帮我开始排练')
  await f.post('utterance', { ...turn, frontPending: true })
  await expect.poll(() => f.inputs.length).toBe(1)
  f.gateway.observationEpoch = 'next'
  f.rt.health.observationEpoch = 'next'
  slow.resolve({ ...create, startNow: true })
  await expect.poll(() => f.rt.store.get('origin', 'voice:board:previous')?.outcome?.status).toBe('denied')
  expect(f.rt.control.open()).toHaveLength(0)
  expect(f.rt.control.waiting()).toHaveLength(0)
})

it('authenticates fast lookup and rejoins a result locally without starting a run or ticket', async () => {
  const f = await fixture()
  const search = vi.fn(async () => ({ sources: [{ url: 'https://example.test/sport', snippet: '主队以 2 比 1 获胜' }] }))
  f.rt.opts.toolContext = { get: () => ({ search }) } as never
  const { text, ...turn } = f.words('score', '昨天的决赛结果')
  const body = { ...turn, kind: 'search' as const, query: text, requestId: 'score:c1' }
  const denied = await fetch(f.base + '/kairos/api/esp32/lookup', { method: 'POST', body: JSON.stringify(body) })
  expect(denied.status).toBe(401)
  for (const patch of [{ deviceId: 'other' }, { requestId: 'other:c1' }, { observationEpoch: 'stale' }, { at: 'invalid' }]) {
    expect((await f.post('lookup', { ...body, ...patch })).ok).toBe(false)
  }
  expect(search).not.toHaveBeenCalled()
  expect(await f.post('lookup', body)).toMatchObject({ ok: true, sources: ['example.test'] })
  await f.rt.utterance({ ...turn, text, frontHandled: true, frontStatus: 'interrupted' })
  const recall = { ...body, kind: 'recall', turnId: 'again', requestId: 'again:c2', query: '刚才决赛' }
  const result = await f.post('lookup', recall)
  expect(result).toMatchObject({ ok: true, query: text, playback: 'interrupted' })
  expect(result.answer).toContain('主队以 2 比 1 获胜')
  expect(f.rt.store.list('voice_task', f.epoch)[0]?.followups).toEqual(['again'])
  expect(search).toHaveBeenCalledTimes(1)
  expect(f.receivedTriggers).toEqual([])
  expect(f.inputs).toEqual([])
  expect(f.rt.control.open()).toEqual([])
  const abort = new AbortController()
  abort.abort()
  expect((await f.rt.lookupVoice(body, abort.signal)).ok).toBe(false)
})
