import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { Grant } from '../src/agreements.ts'
import type { DuplexRuntime } from '../src/duplex-runtime.ts'
import { homeChat, secureHomeAgent, type HomeController } from '../src/home-chat.ts'
import { startRunPanel } from '../src/run-panel.ts'

function fixture() {
  const grant: Grant = {
    device: 'fixture-device', epoch: 7, since: 1, active: true, observe: true, share: false, shareTopics: false,
  }
  const records: { type: 'event'; event: { type: string; time: number; data: unknown } }[] = []
  const append = (type: string, data: unknown = {}) => {
    records.push({ type: 'event', event: { type, data, time: 1000 + records.length } })
  }
  const agent = {
    id: '', status: 'idle' as 'idle' | 'running', inbox: { nextTurn: [], nextStep: [] },
    ctx: {
      tools: { restrict: vi.fn(), guard: vi.fn() },
      systemPrompt: { section: vi.fn() },
    },
  }
  const create = vi.fn(async ({ sessionId }: { sessionId: string }) => {
    agent.id = sessionId
    return { sessionId }
  })
  const prompt = vi.fn<HomeController['prompt']>(async ({ requestId, content }) => {
    append('turn/start')
    append('user/message', { role: 'user', source: { kind: 'user', rpcId: requestId }, content })
    agent.status = 'running'
    return { accepted: true }
  })
  const closed = vi.fn()
  const controller: HomeController = {
    create, prompt,
    async resolveAgent(id) { return id === agent.id ? { agent } : { error: { code: 'session/not-found' } } },
    async *follow({ address }) {
      try {
        yield { type: 'snapshot', header: { id: address.sessionId }, records }
      } finally { closed() }
    },
  }
  const history = () => homeChat(controller, () => grant, grant.epoch)
  const ask = (text: string, context?: string) => homeChat(controller, () => grant, grant.epoch, { epoch: grant.epoch, text, context })
  function finish(text: string) {
    append('assistant/message', { message: { content: [{ type: 'thinking', text: 'hidden' }, { type: 'text', text }] } })
    append('turn/end', { reason: { kind: 'completed' } })
    agent.status = 'idle'
  }
  return { grant, controller, agent, append, history, ask, finish, closed, create, prompt }
}

it('recovers a single DSH conversation, hiding the context envelope, reasoning, and unrelated prompts', async () => {
  const f = fixture()
  f.append('turn/start')
  f.append('user/message', { source: { kind: 'user', rpcId: 'desktop' }, content: [{ type: 'text', text: 'desktop-only' }] })
  f.finish('desktop-only')
  expect(await f.ask('今天的问题是什么？', '原始引用 #8')).toEqual({ ok: true, accepted: true })
  const request = f.prompt.mock.calls[0]![0]
  expect(request.mode).toBe('queue')
  expect(JSON.parse(request.content[0]!.text)).toEqual({ text: '今天的问题是什么？', context: '原始引用 #8' })
  const query = { role: 'user', text: '今天的问题是什么？', at: 1005 }
  expect(await f.history()).toEqual({ messages: [query], busy: true })
  f.append('user/message', { source: { kind: 'context' }, content: [{ type: 'text', text: 'private notice' }] })
  f.append('tool/result', { text: 'tool details' })
  f.finish(JSON.stringify({ text: '今天问了分数加法。' }))
  const result = { messages: [query, { role: 'assistant', text: '今天问了分数加法。', at: 1008 }], busy: false }
  expect(await f.history()).toEqual(result)
  expect(await f.history()).toEqual(result)
  expect(f.closed).toHaveBeenCalledTimes(3)
  expect(f.create).toHaveBeenCalledExactlyOnceWith({ sessionId: request.sessionId })
  expect(f.agent.ctx.tools.restrict).toHaveBeenCalledExactlyOnceWith({ allow: [] })
  expect(f.agent.ctx.tools.guard.mock.calls[0]![0]({ name: 'send_message' })).toBeTruthy()
  expect(f.agent.ctx.systemPrompt.section).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ complete: true }))
  expect(f.prompt).toHaveBeenCalledTimes(1)
})

it('proposes an editable future agreement without executing it, and hides failed replies', async () => {
  const f = fixture()
  await f.ask('下次练习改成40分钟')
  f.finish(JSON.stringify({ text: '已经设置。', proposal: '今后每次练习40分钟' }))
  await f.ask('还有别的建议吗？')
  f.append('assistant/message', { interrupted: true, message: { content: [{ type: 'text', text: 'incomplete' }] } })
  f.append('turn/end', { reason: { kind: 'error', error: { message: 'private diagnostics' } } })
  f.agent.status = 'idle'
  expect(await f.history()).toEqual({ busy: false, messages: [
    { role: 'user', text: '下次练习改成40分钟', at: 1001 },
    { role: 'assistant', text: '我拟了一条约定，确认后才会生效。', at: 1002, proposal: '今后每次练习40分钟' },
    { role: 'user', text: '还有别的建议吗？', at: 1005 },
    { role: 'assistant', text: '这次没有收到完整回复，请再试一次。', at: 1007 },
  ] })
  expect(f.prompt).toHaveBeenCalledTimes(2)
})

it('changes private session identity on rebind and rechecks authorization after async operations', async () => {
  const f = fixture()
  await f.history()
  f.grant.epoch++
  await f.history()
  expect(f.create.mock.calls[0]![0].sessionId).not.toBe(f.create.mock.calls[1]![0].sessionId)
  f.controller.resolveAgent = async () => {
    f.grant.epoch++
    return { agent: f.agent }
  }
  await expect(f.ask('不应入队')).rejects.toThrow('家庭授权已变更')
  expect(f.prompt).not.toHaveBeenCalled()
  f.grant.active = false
  await expect(f.history()).rejects.toThrow('家庭授权已变更')
})

it('fails closed if DSH cannot enforce a chat-only tool policy or returns the wrong session', async () => {
  const f = fixture()
  f.agent.ctx.tools.guard.mockImplementationOnce(() => { throw new Error('no guard') })
  await expect(f.ask('不应入队')).rejects.toThrow('no guard')
  f.agent.id = ''
  f.controller.create = async () => ({ sessionId: 'another-session' })
  await expect(f.ask('不应入队')).rejects.toThrow('不可用')
  expect(f.prompt).not.toHaveBeenCalled()
})

it('secures a restored private agent at creation, leaving Router agents untouched', async () => {
  const f = fixture()
  f.agent.id = 'orchestrator'
  secureHomeAgent(f.agent)
  expect(f.agent.ctx.tools.guard).not.toHaveBeenCalled()
  f.agent.id = 'kairos-home-' + '1'.repeat(32)
  secureHomeAgent(f.agent)
  secureHomeAgent(f.agent)
  expect(f.agent.ctx.tools.guard).toHaveBeenCalledTimes(1)
})

it('coalesces concurrent opens and never creates an alternate conversation on DSH errors', async () => {
  const f = fixture()
  await Promise.all([f.history(), f.history(), f.history()])
  expect(f.create).toHaveBeenCalledTimes(1)
  f.controller.resolveAgent = async () => ({ error: { code: 'gateway/internal' } })
  await expect(f.history()).rejects.toThrow('不可用')
  expect(f.create).toHaveBeenCalledTimes(1)
})

async function panelFixture() {
  const f = fixture()
  const root = mkdtempSync(join(tmpdir(), 'kairos-chat-test-'))
  const internal = join(root, 'home.internal')
  const headers = { 'x-kairos-home': 'local-fixture-for-isolated-home-panel', 'content-type': 'application/json' }
  const rt = {
    opts: { port: 0, root, homeController: f.controller },
    control: { grant: f.grant, waiting: () => [], open: () => [], now: () => 1000 },
    store: { unshared: () => new Set(), pending: () => [], list: () => [], events: () => [] },
  } as unknown as DuplexRuntime
  const panel = startRunPanel(rt)
  onTestFinished(() => {
    panel.close()
    vi.unstubAllEnvs()
    rmSync(root, { force: true, recursive: true })
  })
  await once(panel, 'listening')
  const origin = 'http://127.0.0.1:' + (panel.address() as { port: number }).port
  const get = (url: string, extra = {}) => fetch(origin + '/api/home/' + url, { headers: { ...headers, ...extra } })
  const post = (url: string, input: unknown) => fetch(origin + '/api/home/' + url, {
    method: 'POST', headers, body: JSON.stringify(input),
  })
  return { ...f, root, internal, origin, get, post }
}

it('gates both loopback Home routes with a separate rotating credential and the current epoch', async () => {
  const f = await panelFixture()
  vi.stubEnv('KAIROS_HOME_ROOT', '')
  expect((await f.get('chat?epoch=7')).status).toBe(403)
  vi.stubEnv('KAIROS_HOME_ROOT', f.root)
  expect((await f.get('chat?epoch=7')).status).toBe(403)
  writeFileSync(f.internal, 'local-fixture-for-isolated-home-panel\n')
  expect((await f.get('chat?epoch=7', { 'x-kairos-home': 'wrong' })).status).toBe(403)
  expect((await f.get('agreements?epoch=7', { origin: 'https://foreign.invalid' })).status).toBe(403)
  expect((await f.get('chat?epoch=6')).status).toBe(403)
  expect((await f.post('chat', { epoch: 7, text: 'hello', sessionId: 'chosen-by-caller' })).status).toBe(400)
  expect((await f.post('chat', { epoch: 7, text: 'hello', context: '1'.repeat(35000) })).status).toBe(413)
  expect((await f.post('agreements', { epoch: 6, action: 'preference', text: 'wrong' })).status).toBe(403)
  expect(f.create).not.toHaveBeenCalled()
  expect(await (await f.get('agreements?epoch=7')).json()).toMatchObject({ agreements: [], preference: '', persona: '', services: [] })
  expect(await (await f.post('chat', { epoch: 7, text: 'hello', context: '活动摘要' })).json()).toEqual({ ok: true, accepted: true })
  f.finish('你好')
  expect(await (await f.get('chat?epoch=7')).json()).toEqual({ busy: false, messages: [
    { role: 'user', text: 'hello', at: 1001 }, { role: 'assistant', text: '你好', at: 1002 },
  ] })
  f.controller.resolveAgent = async () => { throw new Error('上游私密诊断') }
  const failure = await f.get('chat?epoch=7')
  expect(failure.status).toBe(503)
  expect(await failure.text()).not.toContain('诊断')
  writeFileSync(f.internal, 'other-fixture-for-isolated-home-panel')
  expect((await f.get('chat?epoch=7')).status).toBe(403)
  expect((await f.get('agreements?epoch=7')).status).toBe(403)
})
