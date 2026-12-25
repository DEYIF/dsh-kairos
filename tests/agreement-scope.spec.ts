import { describe, expect, it } from 'vitest'
import { planSchema } from '../src/agreements.ts'
import { definition, setup } from './run-fixture.ts'

describe('V5–6 service ownership across Feishu and voice', () => {
  it('checks scope and original authorship before deduplicating a completed message', () => {
    const h = setup()
    const d = definition()
    const s = h.source('feishu', d.quote)
    const p = planSchema.parse({ kind: 'create', definition: d })
    expect(h.control.apply(s, p).status).toBe('installed')
    for (const change of [{ actor: 'ou_spoof' }, { text: 'different' }, { chat: 'oc_another' }]) {
      const result = h.control.apply({ ...s, ...change }, p)
      expect(result.status).toBe('denied')
      expect(result.agreementId).toBeUndefined()
    }
    h.control.setGrant({ ...h.grant, active: false })
    expect(h.control.apply(s, p).status).toBe('denied')
  })

  it('binds the group author, resists duplicate deliveries, allows group members, and waits for on-site start', () => {
    const h = setup()
    const d = definition()
    const s = h.source('feishu', d.quote)
    const create = planSchema.parse({ kind: 'create', definition: d })
    const first = h.control.apply(s, create)
    expect(h.control.apply(s, create)).toEqual(first)
    expect(h.control.waiting()).toHaveLength(1)
    expect(h.control.open()).toEqual([])
    const crossChat = h.source('feishu', '我马上开始', { chat: 'oc_other', actor: 'ou_other', groupNickname: s.groupNickname })
    expect(h.control.apply(crossChat, planSchema.parse({ kind: 'control', operation: 'start' })).status).toBe('denied')
    expect(h.control.open()).toEqual([])
    h.advance(1200)
    expect(h.command('start').status).toBe('started')
    expect(h.command('start').status).toBe('duplicate')
    expect(h.control.open()).toHaveLength(1)
    expect(h.control.open()[0]).toMatchObject({ agreement: first.agreementId, share: true, start: h.now })
    expect(h.control.waiting()[0]).toMatchObject({ creator: s.actor, sourceId: s.id, revision: 1 })
  })

  it('denies mismatched app, tenant, chat, board, grant and capture time while allowing any member of the selected group', () => {
    const h = setup()
    h.advance(181_000)
    const d = definition()
    const plan = planSchema.parse({ kind: 'create', definition: d, startNow: true })
    for (const override of [{ appId: 'another' }, { tenantKey: 'another' }, { chat: 'oc_other' },
      { epoch: h.grant.epoch - 1 }, { at: h.now + 2000 }, { at: h.now - 181_000 }]) {
      expect(h.control.apply(h.source('feishu', d.quote, override), plan).status).toBe('denied')
    }
    expect(h.control.apply(h.source('voice', d.quote, { actor: 'other-board' }), plan).status).toBe('denied')
    expect(h.control.open()).toHaveLength(0)
    expect(h.control.waiting()).toHaveLength(0)
    expect(h.store.pending(h.grant.epoch)).toEqual([])
    const member = h.control.apply(h.source('feishu', d.quote, { actor: 'ou_member', groupNickname: '家长' }), plan)
    expect(member.status).toBe('started')
    expect(h.control.open()[0]).toMatchObject({ share: true, recipient: 'ou_member' })
  })

  it('treats an ignore decision, missing original quote and ambiguous activity as non-starts', () => {
    const h = setup()
    const complaint = h.source('feishu', '昨天总是练得不好')
    expect(h.control.apply(complaint, planSchema.parse({ kind: 'ignore' })).status).toBe('ignored')
    expect(h.control.apply(h.source('feishu', '昨天总是练得不好'),
      planSchema.parse({ kind: 'create', definition: definition() })).status).toBe('clarify')
    expect(h.control.waiting()).toHaveLength(0)
    h.create()
    h.create(definition({ title: '写生', quote: '画画时每次要画满一小时', durationSeconds: 3600, goals: [] }))
    expect(h.command('start').status).toBe('clarify')
    expect(h.control.open()).toHaveLength(0)
    expect(h.command('start', 'voice', '写生').status).toBe('started')
    expect(h.control.open()[0]?.definition.title).toBe('写生')
  })

  it('changes one voice agreement through Feishu, preserves its identity and allows Feishu finish', () => {
    const h = setup()
    const first = h.create(definition(), 'voice')
    expect(h.control.waiting()[0]?.definition.feedback).toBe('requester')
    const voiceRunId = h.command('start').runId!
    expect(h.run(voiceRunId)).toMatchObject({ share: true, recipient: 'ou_owner' })
    expect(h.command('finish', 'voice').status).toBe('finished')
    const d = definition({ quote: '以后改成半小时', durationSeconds: 1800 })
    h.advance(1000)
    const edit = h.source('feishu', d.quote)
    const revise = planSchema.parse({ kind: 'revise', definition: d, target: first.agreementId })
    expect(h.control.apply(edit, revise).status).toBe('updated')
    expect(h.control.apply(edit, revise).status).toBe('updated')
    expect(h.control.waiting()).toMatchObject([{ id: first.agreementId, revision: 2, creator: 'ou_owner' }])
    h.advance(500)
    const id = h.command('start').runId!
    expect(h.run(id)).toMatchObject({ version: 2, definition: { durationSeconds: 1800 } })
    expect(h.command('finish', 'feishu').status).toBe('finished')
    expect(h.run(id).state).toBe('closed')
  })

  it('sends a voice-initiated report privately to the bound owner by default, unless marked local', () => {
    const h = setup()
    const r = h.create(definition(), 'voice', true).runId!
    h.advance(5000)
    expect(h.close(r)).toMatchObject({ state: 'closed', share: true, recipient: 'ou_owner' })
    expect(h.actions(r).filter(a => a.channel === 'private')).toMatchObject([{ purpose: 'report', recipient: 'ou_owner' }])
    h.advance(1000)
    const localRun = h.create(definition({ title: '本地自测', quote: '本地记一下别发飞书', feedback: 'local' }), 'voice', true).runId!
    h.advance(5000)
    expect(h.close(localRun)).toMatchObject({ state: 'closed', share: false })
    expect(h.actions(localRun).some(a => a.channel === 'private')).toBe(false)
  })

  it('requires observation permission independently from the ability to run a timer', () => {
    const h = setup({ observe: false })
    const visual = h.create()
    expect(h.command('start', 'voice', visual.agreementId).status).toBe('denied')
    const simple = h.create(definition({ title: '计时', quote: '等五分钟', goals: [], durationSeconds: 300 }))
    expect(h.command('start', 'voice', simple.agreementId).status).toBe('started')
  })
})
