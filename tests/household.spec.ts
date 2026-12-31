import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startRuntime } from '@upstream-fixtures/host.ts'
import { openArchive } from '../scripts/home/archive.mjs'
import { startHome } from '../scripts/home/server.mjs'
import type { DuplexRuntime } from '../src/duplex-runtime.ts'
import type { HomeController } from '../src/home-chat.ts'
import { homeAgreements } from '../src/home-agreements.ts'
import { HomeDevice } from '../src/home-device.ts'
import { GlobalMemory } from '../src/global-memory.ts'
import { Household } from '../src/household.ts'
import { RunDelivery } from '../src/run-delivery.ts'
import { definition, setup } from './run-fixture.ts'

const create = { action: 'create', definition: {
  title: '排练习惯', subject: '现场练习者', startWhen: '宣布排练开始', durationSeconds: 1200,
  goals: [{ label: '离开琴凳', condition: '人离开琴凳', notify: false, reminder: '可以接着练了' }],
} }

async function fixture() {
  const h = setup({}, true)
  const archive = openArchive(h.root, { now: () => h.now })
  const dsh = await startRuntime()
  const agent = {
    id: '', status: 'idle' as const, inbox: { nextTurn: [], nextStep: [] },
    ctx: { tools: { restrict: vi.fn(), guard: vi.fn() }, systemPrompt: { section: vi.fn() } },
  }
  const homeController: HomeController = {
    create: vi.fn(), prompt: vi.fn(),
    async resolveAgent(id) { agent.id = id; return { agent } },
    async *follow({ address }) { yield { type: 'snapshot', header: { id: address.sessionId }, records: [] } },
  }
  const health = { connected: true, autonomous: true, deviceId: h.grant.device, observationEpoch: 'current' }
  const device = new HomeDevice(h.control, () => health, () => archive, '', new AbortController().signal)
  const announceHome = vi.spyOn(device, 'announce')
  const notify = vi.fn()
  const delivery = new RunDelivery(h.control, dsh.runtime, notify, () => true, () => device.session())
  const rt = { opts: { host: dsh.runtime, root: h.root, homeController }, control: h.control, store: h.store,
    companion: {}, homeDevice: device, memory: new GlobalMemory(h.store, join(h.root, 'memo-rsi'), () => h.now),
  } as unknown as DuplexRuntime
  const app = new Household(rt, '家庭准则', () => archive, () => true)
  Object.assign(rt, { household: app })
  const stop = app.install(dsh.ctx as never)
  onTestFinished(async () => { stop(); archive.close(); await dsh.stop() })
  const master = dsh.runtime.masterId
  const session = dsh.agents.get(master)!
  const send = (text: string) => app.chat(h.grant.epoch, { text })
  const read = async () => (await app.chat(h.grant.epoch)).messages!
  const packet = () => {
    const policy = dsh.systemPrompts.get(master)!.find(s => s.name === 'dsh-superagent-policy')!.text({})
    return JSON.parse(policy.split('\n').at(-1)!)
  }
  const invoke = async (args: object, id = packet().id) => {
    const result = await dsh.tools.get(master)!.get('kairos_home')!.execute({ id, ...args },
      { agent: session, signal: AbortSignal.timeout(10000) } as never)
    if (!['search', 'expand'].includes((args as any).action)) {
      dsh.ctx.emit('session/event', session.session as never, { type: 'turn/end' } as never)
      session.status = 'idle'
    }
    return result
  }
  const serviceData = () => homeAgreements(rt, h.grant.epoch) as Promise<any>
  const voice = (text: string) => archive.turn({ deviceId: h.grant.device, turnId: 't' + h.now,
    at: new Date(h.now).toISOString(), text, answer: '收到', playback: 'played' })
  return { h, app, memory: rt.memory, archive, send, read, invoke, packet, voice, serviceData, homeController, announceHome, health, notify, delivery }
}

it('sends an immediate Home announcement once, then resolves its receipt for chat and the next Router turn', async () => {
  const { h, send, read, packet, invoke, announceHome, notify, delivery } = await fixture()
  await send('用 ESP32 提醒大家去吃饭')
  expect(packet().packet.deviceVoice).toContain('可现场播报')
  const userId = packet().id
  const decision = { action: 'announce', text: '大家来吃饭啦。' }
  expect(await invoke(decision)).toEqual({ ok: true })
  expect(await invoke(decision, userId)).toMatchObject({ ok: false })
  expect(announceHome).toHaveBeenCalledExactlyOnceWith(h.grant.epoch, userId, decision.text, 'current')
  expect(h.store.get('home', userId)).toMatchObject({ role: 'user' })
  const [action] = h.store.pending(h.grant.epoch)
  expect(h.store.get('home', 'reply:' + userId)?.announcementId).toBe(action!.id)
  expect((await read()).at(-1)?.text).toContain('已排队')
  delivery.tick(true)
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: action!.id, text: decision.text }))
  delivery.receipt(action!.id, 'sent')
  expect((await read()).at(-1)?.text).toContain('等待 ESP32 播放回执')
  delivery.receipt(action!.id, 'played')
  const chat = await read()
  expect(chat.at(-1)?.text).toContain('已播完')
  expect(chat).toHaveLength(2)
  expect(JSON.stringify(chat)).not.toContain(action!.id)
  h.advance(500)
  await send('刚才提醒了吗？')
  expect(packet().packet.history.at(-1).text).toContain('已播完')
  await invoke({ action: 'reply', text: '设备确认播完了。' })
  expect(h.control.waiting()).toEqual([])
  expect(h.control.open()).toEqual([])
})

it('accepts an explicit spoken follow-up, reports an offline device and never saves an immediate preset', async () => {
  const { h, send, read, invoke, announceHome, health } = await fixture()
  await send('提醒大家休息')
  await invoke({ action: 'reply', text: '现在吗？' })
  h.advance(1000)
  await send('现在就喊一声吧')
  health.connected = false
  await invoke({ action: 'announce', text: '休息一下吧。' })
  expect(announceHome).toHaveBeenCalledOnce()
  expect((await read()).at(-1)?.text).toContain('离线')
  h.advance(1000)
  await send('现在就再提醒一下')
  await invoke({ ...create, definition: { ...create.definition, startWhen: '现在' } })
  expect(h.control.waiting()).toHaveLength(0)
  expect((await read()).at(-1)?.text).toContain('没有发声')
  h.advance(1000)
  await send('请 ESP32 提醒大家休息')
  await invoke({ action: 'reply', text: '已通过 ESP32 提醒大家。' })
  expect((await read()).at(-1)?.text).toContain('没有向 ESP32 下发')
  expect(h.store.pending(h.grant.epoch)).toEqual([])
})

it('does not use a review, unrelated chat, deferred request, old evidence or stale grant to authorize speech', async () => {
  const { h, send, app, voice, packet, read, invoke, announceHome } = await fixture()
  const decision = { action: 'announce', text: '来吃饭。' }
  app.tick()
  h.advance(1000)
  voice('请提醒大家去吃饭')
  h.advance(31 * 60_000)
  app.tick()
  await vi.waitFor(() => expect(app.router.active).toBe(true))
  expect(packet().packet.mode).toBe('review')
  expect(packet().packet.deviceVoice).toBeUndefined()
  await invoke(decision)
  expect(await read()).toEqual([])
  for (const text of ['最近发生了什么？', '以后每次排练都提醒我', '不要再喊了', '刚才提醒了吗？', '播报功能有什么用？']) {
    h.advance(1000)
    await send(text)
    await invoke(decision)
  }
  await send('请播报')
  await invoke({ ...decision, references: ['S1'] })
  await send('请播报')
  await invoke({ action: 'search', text: '吃饭' })
  await invoke(decision)
  await send('现在播报')
  const id = packet().id
  h.control.setGrant({ ...h.grant })
  expect(await invoke(decision, id)).toMatchObject({ ok: false })
  expect(announceHome).not.toHaveBeenCalled()
})

it('does not send a delayed Router announcement after leaving and reentering autonomous mode', async () => {
  const { h, send, read, invoke, health } = await fixture()
  await send('请叫大家来吃饭')
  health.observationEpoch = 'second'
  await invoke({ action: 'announce', text: '吃饭啦。' })
  expect((await read()).at(-1)?.text).toContain('已变化')
  expect(h.store.pending(h.grant.epoch)).toEqual([])
})

it('exposes a captured photo only to the paired app with an active observation grant', async () => {
  const { h, send, read, packet, invoke } = await fixture()
  h.store.save('home', { id: 'capture', epoch: h.grant.epoch, role: 'assistant', at: h.now,
    text: '已拍一张', imageId: 'snapshot-only-in-app' })
  expect((await read()).at(-1)).toMatchObject({ imageId: 'snapshot-only-in-app' })
  h.advance(500)
  await send('这是什么时候的照片？')
  expect(JSON.stringify(packet())).not.toContain('snapshot-only-in-app')
  await invoke({ action: 'reply', text: '刚才的。' })
  h.store.save('grant', { ...h.grant, observe: false })
  expect(JSON.stringify(await read())).not.toContain('snapshot-only-in-app')
})

it('keeps earlier search evidence, joins a visible activity, and rechecks referenced turns on each replay', async () => {
  const { h, send, invoke, packet, voice, serviceData } = await fixture()
  const run = h.start()
  h.advance(500)
  voice('演奏时又走神了')
  h.advance(500)
  h.close(run)
  h.advance(500)
  for (let i = 0; i < 22; i++) {
    h.store.save('home', { id: 'e' + i, at: h.now, epoch: h.grant.epoch, role: 'user', text: i ? '别的事情' : '排练分心' })
    h.advance(1)
  }
  await send('帮我留意排练情况')
  expect(await invoke({ action: 'search', queries: ['分心', '注意力不集中'] })).toEqual({ ok: true })
  const first = packet().packet.memory
  const scene = first.scene.find((i: any) => i.text === '演奏时又走神了')
  expect(scene.ref).toMatch(/^S/)
  expect(first.parents[0].text).toBe('排练分心')
  expect(JSON.stringify(first)).not.toContain(run)
  await invoke({ action: 'expand', relatedTo: scene.ref })
  const related = packet().packet.memory
  expect(related.scene).toContainEqual(expect.objectContaining({ kind: 'report' }))
  expect(related.links).toContainEqual(expect.objectContaining({ from: scene.ref, relation: 'activity' }))
  const report = related.scene.find((i: any) => i.kind === 'report')
  await invoke({ ...create, references: [first.parents[0].ref, scene.ref, report.ref, 'S999'] })
  const a = h.control.waiting().find(a => a.channel === 'home')!
  const source = h.store.get('origin', a.sourceId)!
  expect(JSON.stringify(source.sceneEvidence)).not.toContain('走神')
  const clues = async () => (await serviceData()).cluesByAgreement[a.id]
  expect(await clues()).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'parent', text: '排练分心' }),
    expect.objectContaining({ source: 'voice', id: expect.any(String), turnId: expect.any(String), runId: run, text: expect.stringContaining('走神') }),
    expect.objectContaining({ source: 'report', runId: run, text: expect.stringContaining('本次摘要') }),
  ]))
  h.store.log(h.grant.epoch, h.now, 'unshare', run)
  expect(JSON.stringify(await clues())).not.toMatch(/走神|本次摘要/)
})

it('references only previously disclosed group evidence and the visible version of a service', async () => {
  const { h, send, invoke, packet, serviceData } = await fixture()
  const group = h.create(definition({ quote: '唱歌时留意站姿' })).agreementId!
  h.store.save('origin', h.source('feishu', '唱歌时无关闲聊'))
  h.advance(1000)
  await send('另外帮我留意坐姿')
  await invoke({ action: 'expand', relatedTo: 'A1' })
  const scene = packet().packet.memory.scene
  expect(scene).toContainEqual(expect.objectContaining({ kind: 'feishu', text: '唱歌时留意站姿' }))
  expect(scene).toContainEqual(expect.objectContaining({ kind: 'service' }))
  expect(JSON.stringify(scene)).not.toMatch(/无关闲聊|tenant|oc_|ou_/)
  await invoke({ ...create, references: scene.map((s: any) => s.ref) })
  const id = h.control.waiting().find(a => a.channel === 'home')!.id
  const clues = async () => (await serviceData()).cluesByAgreement[id]
  expect(await clues()).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'feishu', agreementId: group, text: '唱歌时留意站姿', nickname: '排练者' }),
    expect.objectContaining({ source: 'service', agreementId: group }),
  ]))
  h.store.save('agreement', { ...h.store.get('agreement', group)!, state: 'disabled' })
  expect(await clues()).toHaveLength(1)
})

it('sends paired chat through the native master, retrieves Omni history and forms an editable service with actual parent premises', async () => {
  const { h, send, read, invoke, packet, serviceData, voice, homeController } = await fixture()
  voice('怎么调琴弦')
  await send('最近排练时他总坐不住')
  expect(packet().packet.memory.scene).toContainEqual(expect.objectContaining({ text: '怎么调琴弦', answer: '收到' }))
  await invoke({ action: 'search', text: '琴弦' })
  expect(packet().packet.memory.scene[0].text).toBe('怎么调琴弦')
  await invoke({ action: 'reply', text: '我记下你的担心了。' })
  expect(h.control.waiting()).toEqual([])
  h.advance(1000)
  await send('每次排练20分钟，帮我多留意一下离开琴凳的情况。')
  expect(packet().packet.history[0]).toMatchObject({ ref: 'P1', role: 'user' })
  expect(await invoke({ ...create, references: ['P1','P500'] })).toEqual({ ok: true })
  const a = h.control.waiting()[0]!
  expect(a).toMatchObject({ channel: 'home', origin: { homeIntent: 'request' }, definition: { feedback: 'local' } })
  expect((await read()).at(-1)).toMatchObject({ serviceId: a.id, role: 'assistant', text: expect.stringContaining('已添加') })
  expect((await serviceData()).cluesByAgreement[a.id]).toMatchObject([
    { kind: 'premise', text: '最近排练时他总坐不住' }, { kind: 'created', homeIntent: 'request' },
  ])
  expect(h.control.open()).toHaveLength(0)
  expect(homeController.prompt).not.toHaveBeenCalled()
  h.advance(1000)
  const run = h.command('start','voice',a.id).runId!
  await send('以后改成三十分钟')
  await invoke({ action: 'revise', target: 'A1', definition: { durationSeconds: 1800 } })
  expect(h.run(run).definition.durationSeconds).toBe(1200)
  expect(h.control.waiting()[0]!.definition).toMatchObject({ durationSeconds: 1800, goals: create.definition.goals })
  expect(h.store.pending(h.grant.epoch).filter(a => a.channel === 'private')).toEqual([])
})

it('keeps a new observation silent by default and accepts explicit reminders', async () => {
  const { h, send, invoke } = await fixture()
  const { notify: _notify, ...goal } = create.definition.goals[0]!
  await send('帮我留意排练时他有没有离开琴凳')
  await invoke({ ...create, definition: { ...create.definition, goals: [goal] } })
  expect(h.control.waiting()[0]!.definition.goals[0]!.notify).toBe(false)
  h.advance(1000)
  await send('要是离开琴凳就提醒他')
  await invoke({ action: 'revise', target: 'A1', definition: { goals: [{ ...goal, notify: true }] } })
  expect(h.control.waiting()[0]!.definition.goals[0]!.notify).toBe(true)
})

it('rejects stale changes, duplicate services and callbacks after a rebind', async () => {
  const { h, send, invoke, read, packet } = await fixture()
  await send('帮我观察')
  await invoke(create)
  await send('帮我观察')
  await invoke(create)
  expect(h.control.waiting()).toHaveLength(1)
  await send('调到一个小时')
  const old = h.control.waiting()[0]!
  h.store.save('agreement', { ...old, revision: 4 })
  await invoke({ action: 'revise', target: 'A1', definition: { durationSeconds: 3600 } })
  expect(h.control.waiting()[0]!.definition.durationSeconds).toBe(1200)
  expect((await read()).at(-1)!.text).toContain('没有修改')
  await send('再调整一次')
  const id = packet().id
  h.control.setGrant({ ...h.grant })
  expect(await invoke(create, id)).toEqual({ ok: false, error: expect.any(String) })
  expect(h.control.waiting()).toHaveLength(0)
})

it('waits for new evidence, supports quiet decisions, deduplicates reviews and never delegates on its own', async () => {
  const { h, app, read, voice, packet, invoke } = await fixture()
  const delegate = vi.spyOn(app.worker, 'submit')
  app.tick()
  h.advance(31 * 60000)
  app.tick()
  expect(app.router.active).toBe(false)
  voice('还在练习')
  h.advance(91000)
  app.tick()
  await vi.waitFor(() => expect(app.router.active).toBe(true))
  expect(packet().packet.mode).toBe('review')
  await invoke({ action: 'quiet' })
  expect(await read()).toEqual([])
  h.advance(31 * 60000)
  app.tick()
  expect(app.router.active).toBe(false)
  voice('再试一次')
  h.advance(91000)
  app.tick()
  await vi.waitFor(() => expect(app.router.active).toBe(true))
  await invoke({ action: 'delegate' })
  expect(delegate).not.toHaveBeenCalled()
  h.advance(1000)
  voice('需要练习分段')
  h.advance(31 * 60000)
  app.tick()
  await vi.waitFor(() => expect(app.router.active).toBe(true))
  await invoke({ action: 'suggest', text: '建议把排练分成两段。' })
  expect(await read()).toMatchObject([{ proactive: true, suggestion: '建议把排练分成两段。' }])
  h.advance(1000)
  voice('还想学新的曲目')
  h.advance(31 * 60000)
  app.tick()
  expect(app.router.active).toBe(false)
  h.advance(3 * 3600_000)
  app.tick()
  await vi.waitFor(() => expect(app.router.active).toBe(true))
  await invoke({ action: 'suggest', text: '建议每周试一首新曲。' })
  expect((await read()).map(m => m.suggestion)).toEqual(['建议把排练分成两段。', '建议每周试一首新曲。'])
  h.advance(1000)
  voice('新的现场问题')
  h.advance(4 * 3600_000)
  app.tick()
  expect(app.router.active).toBe(false)
})

it('reviews an interrupted task using its exact question before the periodic review, without reacting to normal speech', async () => {
  const { h, app, archive, packet, invoke, read } = await fixture()
  const device = h.grant.device
  const at = () => new Date(h.now).toISOString()
  app.tick()
  h.advance(1000)
  archive.turn({ deviceId: device, at: at(), kind: 'say', turnId: 'unrelated', answer: '无关播报', playback: 'interrupted' })
  h.advance(100_000)
  app.tick()
  expect(app.router.active).toBe(false)
  const start = h.now
  archive.turn({ deviceId: device, at: at(), turnId: 'internal-turn', text: '查一下白天有多长' })
  h.advance(500)
  archive.turn({ deviceId: device, at: at(), kind: 'say', turnId: 'internal-result', answer: '约十二小时', playback: 'interrupted' })
  h.advance(1000)
  archive.turn({ deviceId: device, at: at(), turnId: 'internal-recall', text: '上次查的结果是多少？' })
  h.store.save('voice_task', { id: 'job', turnId: 'internal-turn', actionId: 'internal-result',
    followups: ['internal-recall', 'unavailable-turn'],
    epoch: h.grant.epoch, at: start, device, query: 'internal-request', status: 'completed', completedAt: h.now })
  h.advance(100_000)
  app.tick()
  await vi.waitFor(() => expect(app.router.active).toBe(true))
  expect(packet().packet.trigger).toBe('interrupted_task')
  const answer = packet().packet.memory.scene.find((s: any) => s.text === '约十二小时')
  await invoke({ action: 'expand', relatedTo: answer.ref })
  const found = packet().packet.memory
  expect(found.links).toContainEqual(expect.objectContaining({ relation: 'task' }))
  expect(found.scene.map((s: any) => s.text)).toEqual(['上次查的结果是多少？', '查一下白天有多长'])
  expect(JSON.stringify(found)).not.toContain('internal-')
  await invoke({ ...create, text: '需要我整理一下吗？', references: [answer.ref, found.scene[0].ref] })
  expect(h.control.waiting()).toHaveLength(0)
  expect((await read()).at(-1)?.suggestion).toBe('需要我整理一下吗？')
})

it('reviews new reports and repeated parent input promptly and carries the previous suggestion and response forward', async () => {
  const { h, app, packet, send, invoke } = await fixture()
  app.tick()
  const run = h.start()
  h.advance(10_000)
  h.close(run)
  h.advance(100_000)
  app.tick()
  await vi.waitFor(() => expect(app.router.active).toBe(true))
  expect(packet().packet.trigger).toBe('activity_report')
  await invoke({ action: 'suggest', text: '是否缩短练习？' })
  for (const text of ['保持原时长就好', '以后别再建议缩短了']) {
    h.advance(1000)
    await send(text)
    await invoke({ action: 'reply', text: '知道了。' })
  }
  h.advance(100_000)
  app.tick()
  expect(app.router.active).toBe(false)
  h.advance(3 * 3600_000)
  app.tick()
  await vi.waitFor(() => expect(app.router.active).toBe(true))
  expect(packet().packet.trigger).toBe('parent_discussion')
  expect(packet().packet.feedback[0]).toMatchObject({ suggestion: '是否缩短练习？', followUp: '保持原时长就好' })
  await invoke({ action: 'quiet' })
})

it('links a discovered service to distinct parent messages and keeps it waiting, local and silent', async () => {
  const { h, app, send, read, packet, invoke, serviceData } = await fixture()
  expect(app.router.ready).toBe(true)
  app.tick()
  const premises = ['最近排练的时候他坐不住', '今天练琴又离开琴凳好多次']
  for (const text of premises) {
    h.advance(1000)
    await send(text)
    await invoke({ action: 'reply', text: '我知道了。' })
  }
  h.advance(31 * 60000)
  app.tick()
  await vi.waitFor(() => expect(app.router.active).toBe(true))
  expect(packet().packet.mode).toBe('review')
  await invoke({ ...create, references: ['P1', 'P2'], definition: { ...create.definition,
    goals: create.definition.goals.map(goal => ({ ...goal, notify: true })) } })
  const [a] = h.control.waiting()
  expect(a).toMatchObject({ channel: 'home', origin: { homeIntent: 'discovery' },
    definition: { feedback: 'local', goals: [{ notify: false }] } })
  expect(h.control.open()).toHaveLength(0)
  expect(h.store.pending(h.grant.epoch)).toHaveLength(0)
  expect((await read()).at(-1)).toMatchObject({ proactive: true, serviceId: a!.id })
  expect((await serviceData()).cluesByAgreement[a!.id]).toMatchObject([
    ...premises.map(text => ({ kind: 'premise', text })), { kind: 'created', homeIntent: 'discovery' },
  ])
})

it('passes only the current explicit text to the Worker channel after the private turn ends', async () => {
  const { h, app, send, invoke, voice } = await fixture()
  const delegate = vi.spyOn(app.worker, 'submit').mockResolvedValue(true)
  voice('与数字任务无关的私密对话')
  await send('请调研乐器的历史')
  await invoke({ action: 'delegate', text: '模型额外添加的内容' })
  expect(delegate).toHaveBeenCalledExactlyOnceWith(expect.any(String), '请调研乐器的历史', h.now)
})

it('connects explicit private notes to earlier notes and an archived voice turn through the real master tool', async () => {
  const { h, memory, send, read, invoke, packet, voice } = await fixture()
  await send('记住：乐谱放在左手边的书架 #四重奏')
  h.advance(10)
  await send('记住：排练室改到三楼 #四重奏')
  expect(memory.list(h.grant)).toHaveLength(2)
  h.advance(10)
  voice('今天练习四重奏的第二段')
  h.advance(10)
  await send('以前的乐谱在哪儿？')
  expect(JSON.stringify(packet())).not.toContain('左手边')
  expect(await invoke({ action: 'search', queries: ['乐谱'] })).toEqual({ ok: true })
  const hit = packet().packet.memory.global.items[0]
  expect(hit).toMatchObject({ ref: 'M1', source: 'note', entities: ['四重奏'] })
  expect(hit.text).toContain('左手边')
  expect(hit).not.toHaveProperty('id')
  expect(await invoke({ action: 'expand', relatedTo: hit.ref })).toEqual({ ok: true })
  const related = packet().packet.memory
  expect(related.global.items[0].text).toContain('三楼')
  const turn = related.scene.find((r: any) => r.text?.includes('第二段'))
  expect(related.links).toEqual(expect.arrayContaining([
    { from: 'M1', to: 'M2', relation: 'entity', entity: '四重奏' },
    { from: 'M1', to: turn.ref, relation: 'entity', entity: '四重奏' },
  ]))
  await invoke({ action: 'reply', text: '乐谱在左手边。' })
  expect((await read()).some(r => r.text === '乐谱在左手边。')).toBe(true)
  await send('忘记：乐谱放在左手边的书架 #四重奏')
  expect(JSON.stringify(await read())).not.toContain('左手边')
  await send('再看一下第二段')
  expect(JSON.stringify(packet())).not.toContain('左手边')
  const scene = packet().packet.memory.scene.find((r: any) => r.text?.includes('第二段'))
  await invoke({ action: 'expand', relatedTo: scene.ref })
  expect(packet().packet.memory.global.items).toHaveLength(1)
  expect(packet().packet.memory.global.items[0].text).toContain('三楼')
  await invoke({ action: 'reply', text: '查过了。' })
})

it.each(['announce', 'delegate', 'create', 'preference'])('keeps a private memory read from authorizing %s', async action => {
  const { h, send, invoke, read, announceHome, memory } = await fixture()
  memory.remember(h.grant, '只在本地使用的线索', ['线索'], h.now)
  await send('请现在告诉现场。')
  await invoke({ action: 'search', text: '线索' })
  await invoke({ ...create, action, text: '只在本地使用的线索' })
  expect(announceHome).not.toHaveBeenCalled()
  expect(h.control.waiting()).toHaveLength(0)
  expect(h.store.list('home', h.grant.epoch).some(r => r.worker)).toBe(false)
  expect(JSON.stringify(await read())).not.toContain('只在本地使用的线索')
})

it('invalidates a claimed master turn if the note is forgotten before its reply', async () => {
  const { h, send, invoke, packet, read, memory } = await fixture()
  const id = memory.remember(h.grant, '密封的测试材料', [], h.now)
  await send('材料在哪？')
  const job = packet().id
  await invoke({ action: 'search', text: '材料' })
  expect(packet().packet.memory.global.items[0].text).toBe('密封的测试材料')
  expect(memory.forget(h.grant, id, h.now)).toBe(true)
  expect(await invoke({ action: 'reply', text: '密封的测试材料' }, job)).toMatchObject({ ok: false })
  expect(JSON.stringify(await read())).not.toContain('密封的测试材料')
})

it('allows only current bound Memo-RSI evidence into the real master and rechecks it on reply', async () => {
  const { h, send, invoke, packet, read } = await fixture()
  const dir = join(h.root, 'memo-rsi', 'memory')
  mkdirSync(dir, { recursive: true })
  const occurredAt = new Date(h.now).toISOString()
  const source = { sourceId: 'device-1', revision: '1', modality: 'voice', actor: h.grant.device, occurredAt,
    metadata: { kairosEpoch: h.grant.epoch }, text: '不向 Router 提供原始记录' }
  const previous = { ...source, sourceId: 'device-0', occurredAt: new Date(h.grant.since - 1).toISOString() }
  const item = { sourceId: 'device-1', decision: 'write', revision: '1', rewrite: '提琴放在器材架上', entities: ['提琴'] }
  const ledger = { formationVersion: 2, sources: { 'device-1': source, 'device-0': previous },
    cache: { 'device-1@1': item, 'device-0@1': { ...item, sourceId: 'device-0', rewrite: '提琴原在旧楼' } } }
  const save = (revoked: object) => writeFileSync(join(dir, 'ledger.json'), JSON.stringify({ ...ledger, revoked }))
  save({})
  await send('提琴在哪里？')
  const job = packet().id
  await invoke({ action: 'search', queries: ['提琴'] })
  expect(packet().packet.memory.global.items).toMatchObject([{ ref: 'M1', text: item.rewrite, source: 'voice' }])
  expect(JSON.stringify(packet())).not.toMatch(/原始记录|旧楼|device-[01]/)
  save({ 'device-1': {} })
  expect(await invoke({ action: 'reply', text: item.rewrite }, job)).toMatchObject({ ok: false })
  expect(JSON.stringify(await read())).not.toContain('器材架')
})

it.skipIf(!process.env.KAIROS_STUDY_BROWSER)('lets the paired App save and forget notes consecutively without echoing private commands', async () => {
  const { h, app, memory } = await fixture()
  const { chromium } = createRequire(import.meta.url)(process.env.KAIROS_STUDY_BROWSER!)
  const fetcher = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (path === '/api/state') return Response.json({ health: {}, vision: {} })
    if (path === '/api/home/agreements') return Response.json({ agreements: [], runs: [] })
    if (path === '/api/home/study') return Response.json({ installed: false, runs: [] })
    if (path !== '/api/home/chat') return Response.json({}, { status: 404 })
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    return Response.json(await app.chat(h.grant.epoch, body))
  }
  const server = await startHome({ root: h.root, port: 0, panel: 0, auth: 'x'.repeat(32), fetcher })
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 810 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(5000)
    await page.goto('http://127.0.0.1:' + server.port)
    for (const [command, reply, count] of [['记住', '已存入当前家庭', 1], ['忘记', '已删除这条长期记忆', 0]] as const) {
      await page.fill('#message', command + '：演出服放在蓝盒子里 #排练')
      await page.click('#send')
      await page.getByText(reply, { exact: false }).waitFor()
      expect(memory.list(h.grant)).toHaveLength(count)
      expect(await page.locator('main').innerText()).not.toMatch(/正在思考|演出服/)
    }
  } finally { await browser.close(); server.close() }
}, 25000)
