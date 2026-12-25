import { afterEach, describe, expect, it, vi } from 'vitest'
import { RunDelivery } from '../src/run-delivery.ts'
import { inboxKind } from '../src/inbox-kind.ts'
import type { OutboundMessage } from '../src/contracts.ts'
import { planSchema } from '../src/agreements.ts'
import { definition, setup } from './run-fixture.ts'

describe('V7–9 report and private action evidence', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

  it('requires platform evidence for an owner-only report, ignores a supplied recipient and distinguishes read from sent', async () => {
    const h = setup()
    const id = h.start()
    h.advance(1000)
    h.close(id)
    vi.stubEnv('KAIROS_FEISHU_SEND_TOKEN', 'fixture')
    vi.stubEnv('KAIROS_FEISHU_SEND_URL', 'http://127.0.0.1:7111/send')
    const notify = vi.fn<(msg: OutboundMessage) => void>()
    const sender = new RunDelivery(h.control, {} as never, notify)
    let accepted = false
    const fake = vi.fn(async (url: string, _request: RequestInit) => {
      if (url.endsWith('/receipt')) return Response.json(accepted
        ? { status: 'read', messageId: 'om_confirmed', confirmedAt: new Date(h.now).toISOString() } : { status: 'absent' })
      accepted = true
      return Response.json({ status: 'sent', messageId: 'om_confirmed' })
    })
    vi.stubGlobal('fetch', fake)
    sender.tick(false)
    const msg = notify.mock.calls[0]![0]
    sender.receipt(msg.id, 'sent')
    expect(h.store.get('action', msg.id)?.phase).toBe('submitted')
    const send = sender.wrap(inboxKind).channel!.send
    expect(await send({ commands: {} }, { ...msg, text: 'different' })).toBe('gone')
    msg.channel.address = { chatId: 'oc_unapproved', userId: 'ou_unapproved' }
    expect(await send({ commands: {} }, msg)).toBe('sent')
    const req = fake.mock.calls.find(([url]) => url.endsWith('/send'))![1]
    const body = JSON.parse(String(req.body))
    expect(body.userId).toBe(h.grant.owner)
    expect(body.chatId).toBeUndefined()
    expect(h.store.get('action', msg.id)).toMatchObject({ phase: 'confirmed', result: 'sent', messageId: 'om_confirmed' })
    expect(h.store.get('action', msg.id)?.readAt).toBeUndefined()
    h.advance(9000)
    sender.tick(false)
    await vi.waitFor(() => expect(h.store.get('action', msg.id)?.result).toBe('read'))
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('a transport sent acknowledgement does not prove playback, and a barge-in suppresses late playback receipts', () => {
    const h = setup()
    const id = h.start()
    h.observe(id, { '1.0': 'yes' })
    h.advance(1000)
    h.observe(id, { '1.0': 'yes' })
    const sender = new RunDelivery(h.control, {} as never, vi.fn())
    sender.tick(true)
    const reminder = h.actions(id)[0]!
    expect(sender.permit(reminder.id, 'board')).toBe(true)
    sender.receipt(reminder.id, 'sent')
    expect(h.actions(id)[0]!.phase).toBe('submitted')
    sender.receipt(reminder.id, 'interrupted')
    sender.receipt(reminder.id, 'played')
    expect(sender.permit(reminder.id, 'board')).toBe(false)
    expect(h.actions(id)[0]!).toMatchObject({ result: 'interrupted', phase: 'cancelled' })
    expect(h.run(id).state).toBe('running')
  })

  it('runs 2700 explicit ticks against SQLite, counting behavior, playback outcomes, interrupted Q&A and occlusions separately', () => {
    const h = setup({ shareTopics: false })
    const id = h.start()
    const start = h.now
    for (let sec = 0; sec < 2700; sec++) {
      h.at(start + sec * 1000)
      if (sec >= 100 && sec < 104) continue
      const yes = (sec >= 30 && sec < 50) || (sec >= 500 && sec < 510)
      h.observe(id, { '1.0': yes ? 'yes' : sec === 65 ? 'unknown' : 'no' })
      if (sec === 31 || sec === 501) {
        const action = h.store.pending(h.grant.epoch).find(a => a.purpose === 'reminder')!
        expect(h.control.valid(action, 'board')).toBe(true)
        h.store.save('action', { ...action, result: sec === 31 ? 'played' : 'interrupted', phase: 'confirmed', updated: h.now })
      }
      if (sec === 200) {
        h.control.apply(h.source('voice', '为什么会反光？', { playback: 'interrupted' }),
          planSchema.parse({ kind: 'question', detail: '画面反光' }))
      }
    }
    h.at(start + 2700_000)
    h.control.clock()
    expect(h.run(id).state).toBe('due')
    h.advance(30_000)
    h.control.clock()
    h.advance(2000)
    h.control.clock()
    const report = h.run(id).report!
    expect(report).toContain('45分钟')
    expect(report).toContain('确认2次')
    expect(report).toContain('缺测5秒')
    expect(report).toContain('已播提醒1次，打断1次')
    expect(report).toContain('画面反光')
    expect(report).toContain('讲解被打断')
    const outbound = h.actions(id).filter(a => a.channel === 'private')
    expect(outbound).toMatchObject([{ purpose: 'report', phase: 'queued' }])
    expect(outbound[0]!.content).not.toContain('画面反光')
    expect(outbound[0]!.messageId).toBeUndefined()
    expect(h.control.valid(outbound[0]!)).toBe(true)
    const next = h.command('start').runId!
    expect(next).not.toBe(id)
    expect(h.run(next).tracks[0]!.episodes).toEqual([])
    expect(h.store.related('origin', next).some(s => s.topic)).toBe(false)
  }, 30_000)

  it('produces a local shortfall report with no inferred behavior when no frames arrived', () => {
    const h = setup({ share: false })
    const id = h.start()
    h.advance(120_000)
    const result = h.close(id)
    expect(result.report).toContain('还差43分钟')
    expect(result.report).toContain('无足够证据计数')
    expect(result.report).not.toContain('确认0次')
    expect(h.actions(id).some(a => a.channel === 'private')).toBe(false)
  })

  it('allows a run to continue after unsharing without creating a private report or stopping observation', () => {
    const h = setup()
    const id = h.start()
    h.command('unshare')
    h.observe(id, { '1.0': 'yes' })
    h.advance(1000)
    h.observe(id, { '1.0': 'yes' })
    expect(h.actions(id)).toHaveLength(1)
    h.advance(1000)
    expect(h.close(id).report).toContain('确认1次')
    expect(h.actions(id).some(a => a.channel === 'private')).toBe(false)
  })

  it('keeps timing revisions isolated from the previous visual condition and invalidates old reminders', () => {
    const h = setup()
    const id = h.start()
    h.observe(id, { '1.0': 'yes' })
    h.advance(1000)
    h.observe(id, { '1.0': 'yes' })
    const prev = h.actions(id)[0]!
    h.advance(500)
    const d = definition({ quote: '改成20分钟，取消画面要求', goals: [], durationSeconds: 1200 })
    const plan = planSchema.parse({ kind: 'revise', target: h.run(id).agreement, definition: d, apply: 'both' })
    expect(h.control.apply(h.source('feishu', d.quote), plan).ok).toBe(true)
    expect(h.control.valid(prev, 'board')).toBe(false)
    expect(h.run(id).tracks[0]!.until).toBe(h.now)
    expect(h.run(id).version).toBe(2)
    expect(h.run(id).definition.durationSeconds).toBe(1200)
    expect(h.actions(id)[0]!.phase).toBe('cancelled')
  })

  it('does not duplicate prompts or reports on a replayed question or end command', () => {
    const h = setup()
    const id = h.start(definition({ recurring: false }))
    const question = h.source('voice', '为什么会反光？', { playback: 'played' })
    const plan = planSchema.parse({ kind: 'question', detail: '反光', offer: '可以调整角度。' })
    h.control.apply(question, plan)
    h.control.apply(question, plan)
    const end = h.source('voice', '结束')
    const finish = planSchema.parse({ kind: 'control', operation: 'finish' })
    h.control.apply(end, finish, false)
    h.control.apply(end, finish, false)
    h.advance(2000)
    h.control.clock()
    h.control.clock()
    expect(h.actions(id).filter(a => a.purpose === 'offer')).toHaveLength(0)
    expect(h.actions(id).filter(a => a.purpose === 'report')).toHaveLength(1)
    expect(h.run(id).report).toContain('相关提问共1次')
    expect(h.control.waiting()).toHaveLength(0)
  })
})
