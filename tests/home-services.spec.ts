import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openArchive } from '../scripts/home/archive.mjs'
import { planSchema, type Agreement } from '../src/agreements.ts'
import type { DuplexRuntime } from '../src/duplex-runtime.ts'
import { homeAgreements } from '../src/home-agreements.ts'
import { RunCompanion } from '../src/run-companion.ts'
import { RunPlanner } from './legacy-planner.ts'
import { definition, setup } from './run-fixture.ts'

function fixture() {
  const h = setup({}, true)
  const archive = openArchive(h.root, { now: () => h.now })
  onTestFinished(() => archive.close())
  const plans: unknown[] = []
  const ask = vi.fn(async () => Response.json({ choices: [{ message: { content: JSON.stringify(plans.shift()) } }] }))
  const planner = new RunPlanner({ key: 'fixture', model: 'fixture', visionModel: 'fixture', url: 'http://127.0.0.1', fetcher: ask })
  const rt = { control: h.control, store: h.store, opts: { root: h.root }, planner,
    companion: new RunCompanion(h.control, { decide: async () => ({ action: 'quiet' }) }) } as unknown as DuplexRuntime
  const read = () => homeAgreements(rt, h.control.grant.epoch) as Promise<any>
  const post = (input: unknown) => homeAgreements(rt, h.control.grant.epoch, input) as Promise<any>
  const confirm = (id: string) => post({ action: 'confirm', id })
  const select = (a: Agreement) => ({ target: a.id, revision: a.revision })
  return { h, plans, ask, read, post, select, confirm, archive }
}

it('separates live timers, conditional milestone prompts and actual pending work; removes expired and played items', async () => {
  const { h, read } = fixture()
  const { runId, agreementId } = h.create(definition({ goals: [] }), 'voice', true)
  h.advance(60_000)
  const result = await read()
  expect(result.agreements).toMatchObject([{ id: agreementId, revision: 1, active: true, seconds: 2700 }])
  expect(result.services).toContainEqual(expect.objectContaining({
    kind: 'active', runId, agreementId, phase: 'running', at: h.now + 2640_000,
  }))
  expect(result.services).toContainEqual(expect.objectContaining({ kind: 'conditional', purpose: 'cheer', runId, detail: expect.stringContaining('5分钟') }))
  expect(result.services.filter((s: any) => s.kind === 'queued')).toHaveLength(0)
  const queued = h.control.queue({ run: runId, purpose: 'companion', content: 'fixture content' })
  h.control.queue({ run: runId, purpose: 'response', content: 'private response' })
  h.control.queue({ run: runId, purpose: 'gap', content: 'expired', validUntil: h.now })
  const queuedList = (await read()).services.filter((s: any) => s.kind === 'queued')
  expect(queuedList).toMatchObject([{ phase: 'queued', runId }])
  expect(JSON.stringify(queuedList)).not.toContain('fixture content')
  const action = h.store.get('action', queued)!
  h.store.save('action', { ...action, phase: 'submitted' })
  expect((await read()).services).toContainEqual(expect.objectContaining({ kind: 'queued', phase: 'submitted' }))
  h.store.save('action', { ...action, phase: 'confirmed', result: 'played' })
  expect((await read()).services.some((s: any) => s.kind === 'queued')).toBe(false)
  h.command('pause', 'voice', runId)
  expect((await read()).services).toMatchObject([{ kind: 'active', phase: 'paused' }])
  expect((await read()).services[0]).not.toHaveProperty('at')
  h.advance(90_000)
  h.command('resume', 'voice', runId)
  expect((await read()).services[0].at).toBe(h.now + 2640_000)
  h.command('mute', 'voice', runId)
  expect((await read()).services).toHaveLength(1)
  h.close(runId!)
  expect((await read()).services).toMatchObject([{ kind: 'conditional', agreementId }])
})

it('never extrapolates a due time from an observation goal or promises a conditional reminder', async () => {
  const { h, read } = fixture()
  const { runId } = h.create(definition({ clock: 'observed', activity: '正在排练' }), 'voice', true)
  h.advance(1000)
  h.observe(runId!, { activity: 'yes', '1.0': 'no' })
  const { services } = await read()
  expect(services[0]).toMatchObject({ kind: 'active', detail: expect.stringContaining('已确认活动1秒') })
  expect(services[0]).not.toHaveProperty('at')
  expect(services.some((s: any) => s.kind === 'queued')).toBe(false)
  expect(services).toContainEqual(expect.objectContaining({ kind: 'conditional', detail: expect.stringContaining('白板入镜') }))
})

it('allows local voice starts on a group agreement, excludes external starts, and honors unshare past the audit page', async () => {
  const { h, read, post, select, archive } = fixture()
  const install = (title: string, startNow: boolean) => {
    const d = definition({ title, quote: title, goals: [] })
    return h.control.apply(h.source('feishu', title, { actor: h.grant.owner + '-group-member' }),
      planSchema.parse({ kind: 'create', definition: d, startNow }), false)
  }
  const external = install('外部请求', true)
  h.advance(1000)
  h.close(external.runId!)
  h.advance(1000)
  const local = install('现场开始', false)
  const run = h.command('start', 'voice', local.agreementId).runId!
  h.control.queue({ run, purpose: 'companion', content: 'private words' })
  h.control.queue({ run: external.runId, purpose: 'gap', content: 'private words' })
  const result = await read()
  expect(h.run(run).recipient).not.toBe(h.grant.owner)
  expect(archive.feed().runs.map(r => r.id)).toEqual([run])
  expect(result.agreements).toMatchObject([{ id: local.agreementId, group: true }])
  expect(result.services.some((s: any) => s.kind === 'active' && s.runId === run)).toBe(true)
  expect(result.services.some((s: any) => s.kind === 'queued' && s.runId === run)).toBe(true)
  expect(JSON.stringify(result)).not.toMatch(/外部请求|group-member|private words/)
  const foreign = h.store.get('agreement', local.agreementId!)!
  expect(await post({ action: 'edit', ...select(foreign), seconds: 20 })).toMatchObject({ ok: true, operation: 'edit' })
  await expect(post({ action: 'disable', ...select(foreign) })).rejects.toThrow()
  h.command('unshare', 'voice', run)
  for (let i = 0; i < 65; i++) h.store.log(h.grant.epoch, h.now, 'fixture', String(i))
  expect(await read()).toMatchObject({ services: [], agreements: [], cluesByAgreement: {} })
  await expect(post({ action: 'edit', ...select(foreign), seconds: 20 })).rejects.toThrow()
  expect(archive.feed().runs).toEqual([])
})

it('links an owner Feishu start to the authorized group preset without granting permission to disable it', async () => {
  const { h, read, archive, post, select } = fixture()
  const { runId, agreementId } = h.create(definition(), 'feishu', true)
  h.control.queue({ run: runId, purpose: 'companion', content: 'fixture' })
  const data = await read()
  expect(data.agreements).toMatchObject([{ id: agreementId, group: true }])
  expect(data.services.filter((s: any) => s.kind === 'active' || s.kind === 'queued'))
    .toMatchObject([{ kind: 'active', runId }, { kind: 'queued', runId }])
  expect(data.services.every((s: any) => s.agreementId === agreementId)).toBe(true)
  expect(archive.feed().runs).toMatchObject([{ id: runId }])
  const item = h.store.get('agreement', agreementId!)!
  await expect(post({ action: 'disable', ...select(item) })).rejects.toThrow()
  const original = h.store.get('origin', h.run(runId!).sourceId)!
  for (const extra of [{ tenantKey: 'elsewhere' }, { chat: 'different-chat' }, { appId: 'another-app' }, { actor: 'another-member' }]) {
    h.store.save('origin', { ...original, ...extra })
    expect(archive.feed().runs).toEqual([])
    expect((await read()).services).toEqual([])
  }
  h.store.save('origin', original)
  h.store.save('run', { ...h.run(runId!), sourceId: 'missing' })
  expect(archive.feed().runs).toEqual([])
  expect((await read()).services).toEqual([])
})

it.each(['voice', 'feishu'] as const)('hides another member starting a %s agreement addressed to the owner', async channel => {
  const { h, read, archive } = fixture()
  const registered = h.create(definition(), channel)
  const at = new Date(h.now).toISOString()
  archive.image({ deviceId: h.grant.device, capturedAt: at, bytes: Buffer.from([1]), kind: 'question', turnId: 'same-instant' })
  const image = archive.feed().images[0]!.id
  const start = h.control.apply(h.source('feishu', '开始', { actor: 'other-member' }),
    planSchema.parse({ kind: 'control', operation: 'start', target: registered.agreementId }), false)
  expect(start.status).toBe('started')
  const run = start.runId!
  expect(h.run(run).recipient).toBe(h.grant.owner)
  h.control.queue({ run, purpose: 'companion', content: 'private task' })
  archive.turn({ deviceId: h.grant.device, at, turnId: 'same-instant', text: 'private input' })
  expect((await read()).services).toEqual([])
  expect(archive.feed()).toMatchObject({ runs: [], events: [], turns: [], images: [], imageCount: 0 })
  expect(archive.picture(image)).toBeUndefined()
  h.advance(1000)
  h.close(run)
  expect(h.run(run).report).toBeTruthy()
  expect(archive.feed({ run }).runs).toEqual([])
  expect(archive.feed().events).toEqual([])
  expect(archive.picture(image)).toBeUndefined()
})

it('previews exact duration edits and future-only disable by id, preserving the ongoing run and unrelated agreements', async () => {
  const { h, post, confirm, select, ask, read } = fixture()
  const first = h.create(definition(), 'voice', true)
  const other = h.create(definition({ quote: '同名另一活动' }), 'voice')
  const current = () => h.store.get('agreement', first.agreementId!)!
  const old = current()
  const preview = await post({ action: 'edit', ...select(old), seconds: 1234, text: '' })
  expect(preview).toMatchObject({ operation: 'edit', seconds: 1234 })
  expect(current()).toEqual(old)
  expect(await confirm(preview.id)).toMatchObject({ ok: true, status: 'updated' })
  expect(current().definition).toEqual({ ...old.definition, quote: expect.any(String), durationSeconds: 1234 })
  expect(current().revision).toBe(2)
  await expect(post({ action: 'edit', ...select(old), seconds: 250 })).rejects.toThrow()
  await expect(post({ action: 'disable', ...select(old) })).rejects.toThrow()
  const stop = await post({ action: 'disable', ...select(current()) })
  expect(stop.operation).toBe('disable')
  expect(current().state).toBe('waiting')
  expect(await confirm(stop.id)).toMatchObject({ ok: true, status: 'stopped' })
  expect(current().state).toBe('disabled')
  expect(h.run(first.runId!)).toMatchObject({ state: 'running', definition: old.definition })
  expect(h.store.get('agreement', other.agreementId!)?.definition.durationSeconds).toBe(2700)
  expect((await read()).agreements).toMatchObject([{ id: other.agreementId }])
  expect(h.store.pending(h.grant.epoch)).toHaveLength(0)
  expect(ask).not.toHaveBeenCalled()
  await expect(confirm(stop.id)).rejects.toThrow()
})

it('keeps a targeted edit inside the selected agreement and requires confirmation of the proposed conditions', async () => {
  const { h, plans, post, confirm, select } = fixture()
  const first = h.create(definition({ goals: [] }), 'voice')
  const item = h.store.get('agreement', first.agreementId!)!
  const edit = { action: 'edit', ...select(item), text: '发现白板就提醒我', seconds: 600 }
  plans.push({ kind: 'create', definition: { durationSeconds: 90, subject: item.definition.subject,
    title: '无关新约定', startWhen: '开始' } })
  expect(await post(edit)).toMatchObject({ ok: false })
  expect(h.control.waiting()).toEqual([item])
  plans.push({ kind: 'revise', target: 'A1', startNow: true, apply: 'both',
    definition: { durationSeconds: 90, goals: item.definition.goals.concat(definition().goals) } })
  const preview = await post(edit)
  expect(preview).toMatchObject({ operation: 'edit', seconds: 600, goals: [{ label: '白板入镜' }] })
  expect(h.control.waiting()).toEqual([item])
  await confirm(preview.id)
  expect(h.control.waiting()).toMatchObject([{ id: item.id, definition: { durationSeconds: 600, goals: definition().goals } }])
  expect(h.control.open()).toEqual([])
})

it('merges persona with legacy preferences, permits separate resets and drops both fields on rebind', async () => {
  const { h, post, read } = fixture()
  writeFileSync(join(h.root, 'home-preference.json'), JSON.stringify({ epoch: h.grant.epoch, device: h.grant.device, text: '等我说完' }))
  expect(await read()).toMatchObject({ preference: '等我说完', persona: '', defaultPersona: expect.stringContaining('陪伴伙伴') })
  await post({ action: 'persona', text: '温和的朋友' })
  expect(await read()).toMatchObject({ preference: '等我说完', persona: '温和的朋友' })
  await post({ action: 'preference', text: '' })
  expect(await read()).toMatchObject({ preference: '', persona: '温和的朋友' })
  await post({ action: 'preference', text: '回答简单些' })
  await post({ action: 'persona', text: '' })
  expect(await read()).toMatchObject({ preference: '回答简单些', persona: '' })
  await expect(post({ action: 'persona', text: 'a'.repeat(801) })).rejects.toThrow()
  await post({ action: 'persona', text: '小助手' })
  h.control.setGrant({ ...h.grant })
  expect(await read()).toMatchObject({ preference: '', persona: '' })
  await post({ action: 'preference', text: '先给提示' })
  expect(await read()).toMatchObject({ preference: '先给提示', persona: '' })
})

it('traces a same-time creation, confirmed edits and actual starts by identifiers, keeping each run snapshot intact', async () => {
  const { h, read, archive, post, select, confirm } = fixture()
  const original = definition({ quote: 'first-voice', finishWhen: '明确说结束', assistance: ['给出简短提示'] })
  const id = h.create(original, 'voice').agreementId!
  h.create(definition({ quote: 'unrelated-same-title' }), 'voice')
  const first = h.command('start', 'voice', id).runId!
  const edit = async (seconds: number) => {
    const draft = await post({ action: 'edit', ...select(h.store.get('agreement', id)!), seconds })
    expect((await confirm(draft.id)).ok).toBe(true)
  }
  // Identical timestamps for start and later edit must not leak that edit into the running version.
  await edit(1200)
  const snapshot = (await read()).runContexts[first]
  expect(snapshot).toMatchObject({
    originKind: 'device', seconds: 2700, revision: 1, assistance: original.assistance, finishWhen: original.finishWhen,
    requirements: original.goals, muted: false, recurring: true,
  })
  const voice = archive.feed().turns
  const created = { kind: 'created', channel: 'voice', turnId: voice.find(t => t.text === 'first-voice')!.id, at: h.now }
  const started = { kind: 'started', channel: 'voice', turnId: voice.find(t => t.text === 'start')!.id, at: h.now }
  expect(snapshot.context).toEqual([created, started])
  expect(JSON.stringify(snapshot)).not.toMatch(/first-voice|unrelated-same-title|agreementId|sourceId/)
  h.close(first)
  h.advance(1000)
  const second = h.command('start', 'voice', id).runId!
  h.advance(1000)
  await edit(900)
  const result = await read()
  expect(result.runContexts[first]).toEqual(snapshot)
  expect(result.runContexts[second]).toMatchObject({ revision: 2, seconds: 1200, context: [
    created, { kind: 'edited', channel: 'home', text: expect.stringContaining('20分钟') },
    { kind: 'started', channel: 'voice' },
  ] })
  const current = result.agreements.find((a: Agreement) => a.id === id)
  expect(current).toMatchObject({ revision: 3, seconds: 900, finishWhen: original.finishWhen,
    assistance: original.assistance, context: [
      created, { kind: 'edited', channel: 'home', text: expect.stringContaining('20分钟') },
      { kind: 'edited', channel: 'home', text: expect.stringContaining('15分钟') },
    ] })
  expect(current.context[1]).not.toHaveProperty('turnId')
})

it('keeps an immediate creation once and attaches live-only revisions exclusively to their actual run', async () => {
  const { h, archive, read, post, select, confirm } = fixture()
  const { agreementId, runId } = h.create(definition({ quote: 'create-now' }), 'voice', true)
  h.advance(1000)
  const d = definition({ quote: 'this-run-only', durationSeconds: 450, assistance: ['这一次才用'] })
  const change = h.control.apply(h.source('voice', d.quote),
    planSchema.parse({ kind: 'revise', target: agreementId, definition: d, apply: 'current' }), false)
  expect(change.status).toBe('updated')
  h.advance(1000)
  const edit = await post({ action: 'edit', ...select(h.store.get('agreement', agreementId!)!), seconds: 900 })
  await confirm(edit.id)
  h.close(runId!)
  const next = h.command('start', 'voice', agreementId).runId!
  const data = await read()
  const turns = archive.feed().turns
  const created = turns.find(t => t.text === 'create-now')!.id
  const current = turns.find(t => t.text === 'this-run-only')!.id
  expect(data.runContexts[runId!]).toMatchObject({ revision: 2, seconds: 450, assistance: ['这一次才用'],
    context: [{ kind: 'created', turnId: created }, { kind: 'edited', turnId: current }] })
  expect(data.runContexts[next]).toMatchObject({ revision: 2, seconds: 900, assistance: [],
    context: [{ kind: 'created', turnId: created }, { kind: 'edited', channel: 'home' }, { kind: 'started' }] })
  expect(data.agreements[0].context).toMatchObject([{ kind: 'created', turnId: created }, { kind: 'edited', channel: 'home' }])
  expect(JSON.stringify(data.runContexts[next])).not.toContain(current)
})

it('keeps the authorized group message on the service, separate from the local start and run snapshot', async () => {
  const { h, read, archive } = fixture()
  const d = definition({ quote: 'private origin', startWhen: 'private start', finishWhen: 'private finish',
    assistance: ['private assistance'], goals: [{ label: '白板入镜', condition: 'private condition',
      reminder: 'private reminder', thresholdSeconds: 14, notify: false }] })
  const group = h.control.apply(h.source('feishu', d.quote, { actor: h.grant.owner + '-other' }),
    planSchema.parse({ kind: 'create', definition: d }), false)
  const run = h.command('start', 'voice', group.agreementId).runId!
  const data = await read()
  const snapshot = data.runContexts[run]
  expect(data.agreements).toMatchObject([{ id: group.agreementId, group: true }])
  expect(data.cluesByAgreement[group.agreementId!]).toEqual([
    { kind: 'created', channel: 'feishu', at: h.now, text: d.quote, nickname: '排练者' },
  ])
  expect(snapshot).toMatchObject({ originKind: 'external', startWhen: '', finishWhen: '', assistance: [],
    context: [{ kind: 'started', channel: 'voice', turnId: archive.feed().turns[0]!.id }],
  })
  expect(snapshot.requirements).toEqual([{ label: '白板入镜', notify: false, thresholdSeconds: 14 }])
  expect(JSON.stringify(snapshot)).not.toMatch(/private|agreementId/)
  expect(JSON.stringify(data)).not.toMatch(/sourceId|other|tenant/)
})

it('retains a finished one-off snapshot, hides expired origins and discards unshared and rebound activity context', async () => {
  vi.stubEnv('KAIROS_HOME_DAYS', '1')
  onTestFinished(() => vi.unstubAllEnvs())
  const { h, read, archive } = fixture()
  const temporary = h.create(definition({ recurring: false, quote: 'only-once' }), 'voice', true)
  h.close(temporary.runId!)
  const closed = await read()
  expect(closed.agreements).toEqual([])
  expect(closed.runContexts[temporary.runId!]).toMatchObject({ recurring: false, context: [{ kind: 'created' }] })
  const waiting = h.create(definition({ quote: 'old setup' }), 'voice')
  h.advance(86400_001)
  const run = h.command('start', 'voice', waiting.agreementId).runId!
  const active = await read()
  expect(active.agreements[0].context).toEqual([])
  expect(Object.keys(active.runContexts)).toEqual([run])
  expect(active.runContexts[run].context).toMatchObject([{ kind: 'started', turnId: archive.feed().turns[0]!.id }])
  h.command('unshare', 'voice', run)
  expect((await read()).runContexts).toEqual({})
  h.control.setGrant({ ...h.grant })
  expect(await read()).toMatchObject({ agreements: [], runContexts: {} })
})

it('preserves the original group request, ongoing run and private recipient across paired Home edits', async () => {
  const { h, post, read, confirm, ask, plans } = fixture()
  const actor = h.grant.owner + '-requester'
  const d = definition({ quote: '每次排练计时20分钟', durationSeconds: 1200, goals: [] })
  const request = h.source('feishu', d.quote, { actor, groupNickname: '排练老师' })
  const target = h.control.apply(request, planSchema.parse({ kind: 'create', definition: d }), false).agreementId!
  const original = h.store.get('origin', request.id)
  h.advance(1000)
  const first = h.command('start', 'voice', target).runId!
  const runBefore = h.run(first)
  expect((await read()).agreements).toMatchObject([{ id: target, group: true, active: true, revision: 1 }])
  await expect(post({ action: 'disable', target, revision: 1 })).rejects.toThrow('不能')
  const draft = await post({ action: 'edit', target, revision: 1, seconds: 1800 })
  expect(ask).not.toHaveBeenCalled()
  expect(h.store.get('agreement', target)!.revision).toBe(1)
  expect(await confirm(draft.id)).toMatchObject({ status: 'updated' })
  const text = '以后改为四十分钟'
  plans.push({ kind: 'revise', target, apply: 'both', startNow: true, definition: {
    ...d, quote: text, subject: '改写主体', feedback: 'local', recurring: false, durationSeconds: 2400,
  } })
  const edit = await post({ action: 'edit', target, revision: 2, text })
  expect(await confirm(edit.id)).toMatchObject({ status: 'updated' })
  expect(h.run(first)).toEqual(runBefore)
  expect(h.store.get('origin', request.id)).toEqual(original)
  expect(h.store.get('agreement', target)).toMatchObject({
    channel: 'feishu', creator: actor, revision: 3,
    definition: { durationSeconds: 2400, subject: d.subject, feedback: 'requester', recurring: true },
  })
  const data = await read()
  expect(data.cluesByAgreement[target]).toContainEqual({
    channel: 'feishu', kind: 'created', text: d.quote, nickname: request.groupNickname, at: request.at,
  })
  expect(JSON.stringify(data)).not.toContain(actor)
  h.close(first)
  const second = h.command('start', 'voice', target).runId!
  expect(h.run(second)).toMatchObject({ recipient: actor, definition: { durationSeconds: 2400 } })
  h.close(second)
  for (const id of [first, second]) {
    expect(h.actions(id).find(a => a.purpose === 'report')).toMatchObject({ channel: 'private', recipient: actor })
  }
})

it('rejects unselected group edits and expires a pending preview when the source is no longer authorized', async () => {
  const { h, post, confirm, plans } = fixture()
  const d = definition()
  const target = h.create(d).agreementId!
  const change = { kind: 'revise', target, apply: 'future', definition: d }
  plans.push(change)
  expect(await post({ action: 'preview', text: d.quote })).toMatchObject({ ok: false })
  const fake = h.source('home', d.quote, { actor: h.grant.device })
  expect(h.control.apply(fake, planSchema.parse(change), false).status).toBe('denied')
  const draft = await post({ action: 'edit', target, revision: 1, seconds: 1800 })
  h.advance(1000)
  h.control.setGrant({ ...h.grant, active: false })
  await expect(confirm(draft.id)).rejects.toThrow('授权')
  expect(h.store.get('agreement', target)!.revision).toBe(1)
})
