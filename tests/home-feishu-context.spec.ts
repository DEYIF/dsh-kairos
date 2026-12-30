import { expect, it, onTestFinished, vi } from 'vitest'
import { evidenceFingerprint, planSchema, type Grant, type Plan, type Source } from '../src/agreements.ts'
import { serviceContexts } from '../src/home-service-context.ts'
import { definition, setup } from './run-fixture.ts'

function fixture(grant: Partial<Grant> = {}) {
  const h = setup(grant)
  const current = () => serviceContexts(h.store, h.control.grant, h.now)
  const agreement = (id: string) => h.store.get('agreement', id)!
  const register = (s: Source, target?: string, options: Partial<Plan> = {}) => {
    const plan = planSchema.parse({ kind: target ? 'revise' : 'create', target, definition: definition({ quote: s.text }) })
    const result = h.control.apply(s, { ...plan, ...options }, false)
    expect(result.ok).toBe(true)
    return result.agreementId!
  }
  return { h, current, agreement, register }
}

it('follows the actual legacy group revisions across authors and activities, without inferring nearby messages', () => {
  const { h, register, current, agreement } = fixture()
  const member = { actor: h.grant.owner + '-member', groupNickname: '阿青' }
  const first = h.source('feishu', '排练时留意白板', member)
  const id = register(first, undefined, { startNow: true })
  expect(current().eligibleGroup(agreement(id))).toBe(false)
  expect(current().cluesByAgreement).toEqual({})
  h.advance(1000)
  h.close(h.control.open()[0]!.id)
  h.control.apply(h.source('feishu', '无关聊天'), planSchema.parse({ kind: 'ignore' }), false)
  const edits = [
    h.source('feishu', '目标改为半小时'),
    h.source('feishu', '改为四十分钟', member),
    h.source('feishu', '重新定为四十五分钟'),
  ]
  for (const s of edits) register(s, id)
  for (const s of [first, ...edits]) h.store.save('origin', { ...s, formation: undefined })
  h.advance(1000)
  const run = h.command('start', 'voice', id).runId!
  h.command('pause', 'feishu', run)
  h.command('resume', 'feishu', run)
  h.command('start', 'feishu', id)
  const ctx = current()
  expect(ctx.eligibleGroup(agreement(id))).toBe(true)
  expect(Object.keys(ctx.runContexts)).toEqual([run])
  expect(ctx.cluesByAgreement[id]).toEqual([first, ...edits].map((s, i) => ({
    kind: i ? 'edited' : 'created', at: s.at, channel: 'feishu', nickname: s.groupNickname, text: s.text,
  })))
  expect(ctx.runContexts[run]!.context).toMatchObject([{ kind: 'started', channel: 'voice' }])
})

it('projects only explicit group premises, with full message, exact UTF-16 excerpt and no internal identifiers', () => {
  const { h, register, current } = fixture()
  const prior = h.source('feishu', '📚排练在下午，白板在左边。', { groupNickname: '小青' })
  h.control.apply(prior, planSchema.parse({ kind: 'ignore' }), false)
  h.advance(1000)
  const source = h.source('feishu', '那就按上面说的安排一下。', { groupNickname: undefined })
  const start = prior.text.indexOf('白板')
  const evidence = [{ sourceId: prior.id, start, end: start + 5, fingerprint: evidenceFingerprint(prior) }]
  const id = register(source, undefined, { evidence })
  h.advance(1000)
  const revised = h.source('feishu', '以后改为四十分钟')
  register(revised, id, { evidence })
  expect(current().cluesByAgreement[id]).toEqual([
    { kind: 'premise', channel: 'feishu', at: prior.at, nickname: '小青', text: prior.text, excerpt: '白板在左边' },
    { kind: 'created', channel: 'feishu', at: source.at, text: source.text },
    { kind: 'edited', channel: 'feishu', at: revised.at, nickname: revised.groupNickname, text: revised.text },
  ])
  h.store.save('origin', { ...source, formation: undefined })
  h.store.save('origin', { ...revised, formation: undefined })
  expect(current().cluesByAgreement[id]?.map(c => c.kind)).toEqual(['created', 'edited'])
})

it('excludes run-only group requests from future preset clues, even when the same person also changes both', () => {
  const { h, register, current, agreement } = fixture()
  const initial = h.source('feishu', '现在开始排练')
  const id = register(initial, undefined, { startNow: true })
  const run = h.control.open()[0]!.id
  h.advance(1000)
  register(h.source('feishu', '仅本次改为十五分钟'), id, { apply: 'current' })
  h.advance(1000)
  const both = h.source('feishu', '以后和本次都改为二十分钟')
  register(both, id, { apply: 'both' })
  expect(current().eligibleGroup(agreement(id))).toBe(true)
  expect(current().cluesByAgreement[id]?.map(c => c.text)).toEqual([initial.text, both.text])
  h.command('unshare', 'voice', run)
  expect(current().cluesByAgreement).toEqual({})
})

it('validates the premise again when reading, including scope, message role and offsets', () => {
  const { h, register, current } = fixture({ chat: '*' })
  const prior = h.source('feishu', '📚排练在下午，白板在左边。')
  const source = h.source('feishu', '安排一下')
  const id = register(source)
  const span = { sourceId: prior.id, start: 0, end: prior.text.length }
  const cite = (evidence = span) => h.store.save('origin', {
    ...source, formation: { kind: 'create', apply: 'future', evidence: [evidence] },
  })
  const kinds = () => current().cluesByAgreement[id]?.map(c => c.kind)
  cite()
  expect(kinds()).toEqual(['created'])
  h.store.save('origin', prior)
  expect(kinds()).toEqual(['premise', 'created'])
  for (const extra of [
    { chat: prior.chat + '-elsewhere' }, { tenantKey: 'another' }, { appId: 'another' },
    { epoch: h.grant.epoch + 1 }, { at: h.now - 1 }, { at: h.now + 1 }, { received: h.now + 1 },
    { chat_type: 'p2p' }, { channel: 'voice' as const }, { run: 'hidden' },
    { outcome: { ok: true, status: 'started', runId: 'hidden', agreementId: id, summary: '' } },
    { outcome: { ok: true, status: 'stopped', agreementId: id, summary: '' } },
  ]) {
    h.store.save('origin', { ...prior, ...extra })
    expect(kinds()).toEqual(['created'])
  }
  h.store.save('origin', prior)
  for (const extra of [{ sourceId: source.id }, { start: -1 }, { start: 1 }, { end: 0 }, { end: 1.1 }, { end: prior.text.length + 1 }]) {
    cite({ ...span, ...extra })
    expect(kinds()).toEqual(['created'])
  }
})

it('allows never-started waiting group presets only with a complete authorized chain, including wildcard selection', () => {
  const { h, current, agreement, register } = fixture({ chat: '*' })
  const source = h.source('feishu', '开始信号后陪我排练')
  const id = register(source)
  const revision = h.source('feishu', '以后留意白板')
  register(revision, id)
  const allowed = () => current().eligibleGroup(agreement(id))
  expect(allowed()).toBe(true)
  for (const change of [
    { epoch: h.grant.epoch + 1 }, { chat: source.chat + '-other' }, { chat: undefined }, { chat_type: 'p2p' },
    { tenantKey: undefined }, { appId: undefined }, { appId: 'elsewhere' }, { outcome: undefined },
  ]) {
    h.store.save('origin', { ...source, ...change })
    expect(allowed()).toBe(false)
    expect(current().cluesByAgreement).toEqual({})
  }
  h.store.save('origin', source)
  expect(allowed()).toBe(true)
  const foreign = h.source('feishu', '启动', { actor: 'another-member' })
  const run = h.control.apply(foreign, planSchema.parse({ kind: 'control', operation: 'start', target: id }), false)
  h.close(run.runId!)
  expect(allowed()).toBe(false)
  expect(current().cluesByAgreement).toEqual({})
  const local = h.command('start', 'voice', id).runId!
  expect(allowed()).toBe(true)
  h.command('unshare', 'voice', local)
  expect(allowed()).toBe(false)
  expect(current().cluesByAgreement).toEqual({})
})

it('does not grant access to expired or rebound sources, and retains authorized one-off service clues', () => {
  vi.stubEnv('KAIROS_HOME_DAYS', '1')
  onTestFinished(() => vi.unstubAllEnvs())
  const { h, current, agreement } = fixture()
  const first = h.create(definition({ recurring: false }), 'feishu', true)
  h.close(first.runId!)
  expect(current().eligibleGroup(agreement(first.agreementId!))).toBe(false)
  expect(current().cluesByAgreement[first.agreementId!]).toMatchObject([{ kind: 'created' }])
  const id = h.create(definition({ quote: '后续排练' })).agreementId!
  h.advance(86_400_001)
  h.command('start', 'voice', id)
  expect(current().eligibleGroup(agreement(id))).toBe(false)
  expect(current().cluesByAgreement).toEqual({})
  h.control.setGrant({ ...h.grant })
  expect(current().cluesByAgreement).toEqual({})
  expect(current().runContexts).toEqual({})
})

it.each(['before grant', 'expired', 'evicted'])('retains only a verified revision suffix when the beginning is %s', mode => {
  vi.stubEnv('KAIROS_HOME_DAYS', '1')
  onTestFinished(() => vi.unstubAllEnvs())
  const { h, register, current, agreement } = fixture({ chat: '*' })
  const id = register(h.source('feishu', '以前的安排'))
  register(h.source('feishu', '以前的调整'), id)
  h.advance(mode === 'before grant' ? 1000 : 86_400_001)
  if (mode === 'before grant') h.store.save('grant', { ...h.control.grant, since: h.now })
  if (mode === 'evicted') h.store.expire(h.now - 86_400_000)
  const edit = h.source('feishu', '现在请提醒白板入镜')
  const last = h.source('feishu', '改为排练三十分钟')
  register(edit, id)
  register(last, id)
  for (const s of [edit, last]) h.store.save('origin', { ...s, formation: undefined })
  expect(current().eligibleGroup(agreement(id))).toBe(false)
  const run = h.command('start', 'voice', id).runId!
  expect(current().eligibleGroup(agreement(id))).toBe(true)
  expect(current().cluesByAgreement[id]).toMatchObject([
    { kind: 'edited', text: edit.text }, { kind: 'edited', text: last.text },
  ])
  h.advance(1000)
  const mobile = h.source('home', '改为二十分钟', { actor: h.grant.device })
  const result = h.control.apply(mobile, planSchema.parse({ kind: 'revise', target: id,
    definition: definition({ quote: mobile.text, durationSeconds: 1200 }) }), false, agreement(id))
  expect(result.status).toBe('updated')
  expect(current().eligibleGroup(agreement(id))).toBe(true)
  expect(current().cluesByAgreement[id]?.map(c => c.text)).toEqual([edit.text, last.text, mobile.text])
  expect(current().runContexts[run]!.seconds).toBe(2700)
  for (const bad of [{ chat: edit.chat + '-elsewhere' }, { epoch: h.grant.epoch + 1 }, { outcome: undefined }]) {
    h.store.save('origin', { ...edit, ...bad })
    expect(current().eligibleGroup(agreement(id))).toBe(false)
    expect(current().cluesByAgreement).toEqual({})
  }
  h.store.save('origin', edit)
  h.command('unshare', 'voice', run)
  expect(current().eligibleGroup(agreement(id))).toBe(false)
  expect(current().cluesByAgreement).toEqual({})
})
