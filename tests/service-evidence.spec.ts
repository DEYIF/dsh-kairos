import { expect, it } from 'vitest'
import type { Source } from '../src/agreements.ts'
import type { RuntimeLike } from '../src/contracts.ts'
import { DuplexRuntime } from '../src/duplex-runtime.ts'
import { serviceContexts } from '../src/home-service-context.ts'
import { RunPlanner } from './legacy-planner.ts'
import { setup } from './run-fixture.ts'

type Fixture = ReturnType<typeof setup>
const create = { kind: 'create', definition: {
  title: '排练', subject: '现场', durationSeconds: 900, startWhen: '宣布排练开始',
} }

async function parse(h: Fixture, source: Source, draft: unknown) {
  const calls: { recent: { ref?: string; text: string }[]; current: { ref?: string } }[] = []
  const planner = new RunPlanner({
    model: 'fixture', visionModel: 'fixture', url: 'https://localhost.invalid', key: 'fixture',
    fetcher: async (_url, options) => {
      const body = JSON.parse(String(options?.body))
      calls.push(JSON.parse(body.messages[1].content))
      return Response.json({ choices: [{ message: { content: JSON.stringify(draft) } }] })
    },
  })
  const plan = await planner.plan(source, {
    grant: h.control.grant, recent: h.store.plannerContext(h.control.grant, source),
    agreements: h.control.waiting(), runs: h.control.open(),
  }, new AbortController().signal)
  expect(calls).toHaveLength(1)
  return { plan, input: calls[0]! }
}

function prior(h: Fixture, text: string, extra: Partial<Source> = {}) {
  const origin = h.store.save('origin', h.source('feishu', text, extra))
  h.advance(1000)
  return origin
}

it('binds only explicitly selected exact passages in a single planning call, without copying their text', async () => {
  const h = setup({}, true)
  const a = prior(h, '🎻下次排练，带上谱子。', { actor: 'first-member' })
  const b = prior(h, '时间就定十五分钟吧。', { actor: 'second-member' })
  const irrelevant = prior(h, '下周有空')
  const s = prior(h, '就按刚才说的帮忙计时')
  const { plan, input } = await parse(h, s, {
    ...create, evidence: [
      { ref: 'M1', quote: '下次排练', reason: 'discard' },
      { ref: 'M1', quote: '带上谱子' },
      { ref: 'M2', quote: '十五分钟' },
      { ref: irrelevant.id, quote: '下周有空' },
    ],
  })
  expect(input.current.ref).toBeUndefined()
  expect(input.recent.map(i => i.ref)).toEqual(['M1', 'M2', 'M3'])
  expect(JSON.stringify(input)).not.toContain(a.id)
  expect(h.control.apply(s, plan).status).toBe('installed')
  h.restart()
  const origin = h.store.get('origin', s.id)!
  expect(origin.formation).toEqual({
    kind: 'create', apply: 'future', evidence: [
      { sourceId: a.id, start: 2, end: 6 },
      { sourceId: b.id, start: 4, end: 8 },
    ],
  })
  expect(JSON.stringify(origin)).not.toMatch(/下次排练|十五分钟|discard|fingerprint/)
  expect(h.store.get('origin', a.id)?.formation).toBeUndefined()
  h.store.expire(b.at + 1)
  expect(h.store.get('origin', a.id)).toBeUndefined()
  expect(h.store.get('origin', b.id)).toBeUndefined()
  expect(h.store.get('origin', s.id)?.formation).toEqual(origin.formation)
})

it('keeps a valid plan when suggested evidence is malformed, invented, invisible or unrelated', async () => {
  const h = setup()
  prior(h, '练习十五分钟' + '字'.repeat(1800) + '隐藏')
  const s = h.source('feishu', '请安排排练计时')
  const { plan } = await parse(h, s, { ...create, evidence: [
    null, 'M1', { ref: 'M1', quote: '练习分钟' }, { ref: 'M1', quote: '隐藏' },
    { ref: 'M1', quote: '字'.repeat(121) }, { ref: 'M2', quote: '练习' },
  ] })
  expect(plan.evidence).toBeUndefined()
  expect(h.control.apply(s, plan).status).toBe('installed')
  expect(h.store.get('origin', s.id)?.formation?.evidence).toEqual([])
  const next = h.source('feishu', '另约一场排练')
  const another = await parse(h, next, { ...create, evidence: { ref: 'M1', quote: '分钟' } })
  expect(another.plan.evidence).toBeUndefined()
  expect(h.control.apply(next, another.plan).status).toBe('installed')
})

it('scopes aliases by grant, time, channel, group, app and tenant even under a wildcard grant', async () => {
  const h = setup({ chat: '*' })
  prior(h, '过期')
  h.advance(7 * 86400_000)
  for (const extra of [
    { chat: 'other' }, { appId: 'other' }, { tenantKey: 'other' }, { epoch: h.grant.epoch - 1 },
    { at: h.grant.since - 1 }, { channel: 'voice' as const }, { at: h.now + 90_000 },
    { received: h.now + 60_000 },
  ]) prior(h, '其他内容', extra)
  prior(h, '相关内容')
  const s = h.source('feishu', '请计时')
  const { input } = await parse(h, s, create)
  expect(input.recent.filter(i => i.ref).map(i => i.text)).toEqual(['相关内容'])
})

it('keeps processed requests as context but reserves citation aliases for eligible premises', async () => {
  const h = setup()
  prior(h, '开始排练', { run: 'other' })
  prior(h, '改一下约定', { outcome: { ok: true, status: 'updated', summary: '', agreementId: 'other' } })
  prior(h, '停止', { outcome: { ok: true, status: 'stopped', summary: '' } })
  const a = prior(h, '时长十五分钟', { outcome: { ok: true, status: 'ignored', summary: '' } })
  const s = h.source('feishu', '就按这个来')
  const { input, plan } = await parse(h, s, { ...create, evidence: [{ ref: 'M1', quote: '十五分钟' }] })
  expect(input.recent.map(i => i.text)).toEqual(['开始排练', '改一下约定', '停止', '时长十五分钟'])
  expect(input.recent.map(i => i.ref)).toEqual([undefined, undefined, undefined, 'M1'])
  expect(plan.evidence?.[0]?.sourceId).toBe(a.id)
  h.store.save('origin', { ...a, run: 'now-linked' })
  expect(h.control.apply(s, plan).status).toBe('installed')
  expect(h.store.get('origin', s.id)?.formation?.evidence).toEqual([])
})

it('keeps same-group context through a busy inbox and drops explicit private messages before storage', async () => {
  const h = setup({ chat: '*' }, true)
  h.at(Date.now() - 90_000)
  h.store.save('grant', { ...h.grant, since: h.now })
  const inputs: { recent: { text: string; ref?: string }[] }[] = []
  const rt = new DuplexRuntime({
    root: h.root, owner: h.grant.owner, host: {} as RuntimeLike, notify() {}, port: 0, html: '', token: '',
    intent: new RunPlanner({ key: 'fixture', model: 'fixture', visionModel: 'fixture', url: 'https://localhost.invalid',
      fetcher: async (_url, options) => {
        inputs.push(JSON.parse(JSON.parse(String(options?.body)).messages[1].content))
        const draft = { ...create, evidence: [{ ref: 'M1', quote: '十五分钟' }] }
        return Response.json({ choices: [{ message: { content: JSON.stringify(draft) } }] })
      } }),
  })
  // Exercise the production inbox and planning queue without starting listeners or sensors.
  Object.assign(rt, { active: true, modeKnown: true })
  try {
    const premise = prior(h, '就定十五分钟', { outcome: { ok: true, status: 'ignored', summary: '' } })
    for (let i = 0; i < 40; i++) {
      if (i % 2) h.store.save('origin', h.source('voice', '现场语音'))
      else prior(h, '无关群聊', { chat: 'another' })
    }
    const message = {
      source: 'feishu', sender: premise.actor, conversation: premise.chat!, appId: premise.appId,
      tenantKey: premise.tenantKey, at: new Date(h.now).toISOString(), text: '请帮我计时',
    }
    await rt.inbox({ ...message, id: 'direct', chatType: 'p2p' })
    expect(rt.store.get('origin', 'feishu:direct:1')).toBeUndefined()
    await rt.inbox({ ...message, id: 'group', chatType: 'group' })
    await expect.poll(() => rt.control.waiting()).toHaveLength(1)
    expect(inputs).toHaveLength(1)
    expect(inputs[0]?.recent).toMatchObject([{ ref: 'M1', text: premise.text }])
    const contexts = serviceContexts(rt.store, rt.control.grant, Date.now())
    expect(contexts.cluesByAgreement[rt.control.waiting()[0]!.id]).toMatchObject([
      { kind: 'premise', excerpt: '十五分钟' }, { kind: 'created', text: message.text },
    ])
  } finally { rt.store.close() }
})

it('drops individually expired, modified and out-of-scope premises at commit time', async () => {
  const h = setup({ chat: '*' })
  const a = prior(h, '第一条')
  const b = prior(h, '第二条')
  const c = prior(h, '第三条')
  const d = prior(h, '第四条')
  const s = h.source('feishu', '请计时')
  const { plan } = await parse(h, s, { ...create, evidence: [a, b, c, d].map((i, n) => ({
    ref: 'M' + (n + 1), quote: i.text,
  })) })
  expect(plan.evidence).toHaveLength(4)
  h.store.expire(a.at + 1)
  h.store.save('origin', { ...b, text: '第二条已经变了' })
  h.store.save('origin', { ...c, chat: 'other' })
  h.store.save('origin', { ...d, outcome: { ok: true, status: 'ignored', summary: '' } })
  expect(h.control.apply(s, plan).status).toBe('installed')
  expect(h.store.get('origin', s.id)?.formation?.evidence).toEqual([{ sourceId: d.id, start: 0, end: 3 }])
})

it.each(['future', 'current', 'both'])('records actual %s revisions on the successful group origin', async apply => {
  const h = setup()
  h.start()
  const a = prior(h, '新的时长是十五分钟')
  const s = h.source('feishu', '按新时长调整排练')
  const { plan } = await parse(h, s, {
    kind: 'revise', target: 'A1', apply, definition: { durationSeconds: 900 },
    evidence: [{ ref: 'M1', quote: '十五分钟' }],
  })
  expect(h.control.apply(s, plan).status).toBe('updated')
  expect(h.store.get('origin', s.id)?.formation).toEqual({
    kind: 'revise', apply, evidence: [{ sourceId: a.id, start: 5, end: 9 }],
  })
})

it('records immediate one-off and recurring starts according to their effective scope', async () => {
  const h = setup()
  for (const recurring of [true, false]) {
    const s = h.source('feishu', recurring ? '每次排练都计时，现在开始' : '这次排练现在开始计时')
    const { plan } = await parse(h, s, { ...create, startNow: true, definition: { ...create.definition, recurring } })
    expect(h.control.apply(s, plan).status).toBe('started')
    expect(h.store.get('origin', s.id)?.formation).toEqual({
      kind: 'create', apply: recurring ? 'both' : 'current', evidence: [],
    })
  }
})

it('leaves declined changes, repeated requests, controls and non-group messages without formation', async () => {
  const h = setup()
  const s = prior(h, '约一次排练计时')
  const { plan } = await parse(h, s, create)
  expect(h.control.apply(s, plan).status).toBe('installed')
  const invalid = h.source('feishu', '只改本次')
  const edit = await parse(h, invalid, {
    kind: 'revise', target: 'A1', apply: 'current', definition: { durationSeconds: 600 },
  })
  expect(h.control.apply(invalid, edit.plan).ok).toBe(false)
  const duplicate = h.source('feishu', s.text)
  expect(h.control.apply(duplicate, { ...plan, startNow: true }).status).toBe('started')
  const control = h.source('feishu', '暂停计时')
  const pause = await parse(h, control, { kind: 'control', operation: 'pause', target: 'R1' })
  expect(h.control.apply(control, pause.plan).status).toBe('updated')
  expect(h.control.open()[0]?.state).toBe('paused')
  const voice = h.source('voice', '请帮忙计时')
  const local = await parse(h, voice, { ...create, evidence: [{ ref: 'M1', quote: '约一次' }] })
  expect(h.control.apply(voice, local.plan).status).toBe('installed')
  for (const item of [invalid, duplicate, control, voice])
    expect(h.store.get('origin', item.id)?.formation).toBeUndefined()
})
