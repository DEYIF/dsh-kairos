import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { withdrawMemoryEvidence } from '../src/memory-v2/correction.ts'
import { applyMemberNoticeCommand, parseMemberNoticeCommand, renderMemberNotices } from '../src/memory-v2/member-notices.ts'
import type { MemoryQueryContext } from '../src/memory-v2/query.ts'
import { MemoryRuntime, type NoticeIntent } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { TerminalRoutes } from '../src/memory-v2/terminal-routes.ts'

const now = Date.parse('2026-12-02T08:00:00Z')
const context = { scopeId: 'family', principalId: 'member', purpose: 'assist' }
const kind = 'household'
const timeZone = 'Asia/Hong_Kong'
const sourceKey = 'own-notes'

let db: MemoryStore | undefined
afterEach(() => { db?.close(); db = undefined })

function code(id: string, viewer = context): string {
  return createHash('sha256').update(JSON.stringify([viewer.scopeId, viewer.principalId, viewer.purpose, id])).digest('hex').slice(0, 10)
}

function setup() {
  const store = db = new MemoryStore(':memory:')
  const routes = new TerminalRoutes(store, ['feishu-private'])
  const runtime = new MemoryRuntime(store, 'active', undefined, routes)
  const { scopeId, principalId, purpose } = context
  for (const scope of [scopeId, 'neighbor']) {
    store.putScope({ id: scope, kind, timeZone })
    for (const person of [principalId, 'sibling', 'guardian']) store.putPerson({ scopeId: scope, id: person })
  }
  function basis(id: string, people: string[], parentIds?: string[], scope = scopeId) {
    store.appendEvidence({ scopeId: scope, id, sourceKey, externalId: id, kind: 'message', receivedAt: now - 100,
      payload: { text: 'Raw evidence that stays private.' }, parentIds,
      participants: people.map(personId => ({ ref: personId, personId, relation: 'speaker' })),
    })
  }
  basis('self', [principalId])
  basis('joint', [principalId, 'guardian'])
  basis('derived-from-joint', [principalId], ['joint'])
  basis('self', [principalId], undefined, 'neighbor')

  function notice(id: string, overrides: Partial<NoticeIntent> = {}, options: Partial<NoticeIntent['rule']> = {}) {
    runtime.putIntent({ rule: { id, scope_id: scopeId, source: 'explicit_request', due_at: now, valid_until: now + 500, ...options },
      basisEvidenceId: 'self', recipientId: principalId, purpose, channel: 'local-file', state: 'active', revision: 1,
      text: 'Letter for tomorrow', ...overrides,
    })
  }
  function allowDelivery(id: string, recipient = principalId, channel = 'local-file', terminalId?: string) {
    store.putGrant({ scopeId, id, subjectPersonId: recipient, grantedByPersonId: recipient,
      granteeRef: 'kairos', operation: 'deliver', purpose, confirmationEvidenceId: 'self', validFrom: now - 100,
      restrictions: { channels: [channel], ...(terminalId && { routeIds: [terminalId] }) },
    })
  }
  function apply(command: Parameters<typeof applyMemberNoticeCommand>[2], viewer: MemoryQueryContext = context, at = now) {
    return applyMemberNoticeCommand(runtime, viewer, command, at)
  }
  return { store, runtime, routes, notice, apply, allowDelivery }
}

describe('member notice controls', () => {
  it('recognizes only complete reminder control and explanation commands', () => {
    expect(parseMemberNoticeCommand('我的提醒')).toEqual({ kind: 'list' })
    expect(parseMemberNoticeCommand('暫停提醒 12345ABcde')).toEqual({ kind: 'pause', code: '12345abcde' })
    expect(parseMemberNoticeCommand('恢復提醒 12345abcde')).toEqual({ kind: 'resume', code: '12345abcde' })
    expect(parseMemberNoticeCommand('提醒原因 12345ABcde')).toEqual({ kind: 'explain', code: '12345abcde' })
    for (const text of ['请暂停提醒 12345abcde', '暂停提醒 12345abcde0', '恢复提醒\n12345abcde', '暂停提醒 12345abcde。',
      '提醒原因', '提醒原因 12345abcde ?', '为什么提醒原因 12345abcde']) {
      expect(parseMemberNoticeCommand(text)).toBeUndefined()
    }
  })

  it('explains only sent reminders with current, self-only approval evidence', async () => {
    const { store, notice, runtime, allowDelivery, apply } = setup()
    const { scopeId, principalId, purpose } = context
    allowDelivery('own-delivery')
    allowDelivery('sibling-delivery', 'sibling')
    notice('self-clock', { text: '自己的提醒 @all https://private.test/link' })
    notice('joint-basis', { basisEvidenceId: 'derived-from-joint', text: '家庭私人事项' })
    notice('other', { recipientId: 'sibling' })
    runtime.evaluateDue(now)
    const explain = (id: string, at = now, viewer = context) => apply({ kind: 'explain', code: code(id) }, viewer, at).text
    expect(explain('self-clock')).toBe('未找到这条提醒的已送达记录。')
    while (await runtime.dispatchNext(() => 'sent', now)) { /* Settle the isolated fixture queue. */ }

    const limited = '这条提醒已送达。当前权限无法查看触发依据。'
    expect(explain('self-clock')).toBe(limited)
    store.putGrant({ id: 'own-read', scopeId, subjectPersonId: principalId, grantedByPersonId: principalId,
      purpose, granteeRef: 'person:' + principalId, operation: 'read', confirmationEvidenceId: 'self',
      validFrom: now - 100, restrictions: { sourceKeys: [sourceKey] },
    })
    const afterExpiry = explain('self-clock', now + 501)
    expect(afterExpiry).toContain('到了设定的提醒时间。')
    expect(afterExpiry).toContain('自己的提醒')
    expect(afterExpiry).not.toMatch(/@all|https:\/\/|Raw evidence/)
    expect(explain('joint-basis')).toBe(limited)
    expect(explain('other')).toBe('未找到这条提醒的已送达记录。')
    expect(explain('self-clock', now, { ...context, scopeId: 'neighbor' })).toBe('未找到这条提醒的已送达记录。')
    expect(explain('self-clock', now, { ...context, purpose: 'work' })).toBe('未找到这条提醒的已送达记录。')
    withdrawMemoryEvidence(runtime, scopeId, 'self', now + 1)
    expect(explain('self-clock', now + 2)).toBe(limited)
  })

  it('checks every approval source for a conditional reminder, including one with a shared participant', async () => {
    const { store, notice, runtime, allowDelivery, apply } = setup()
    const { scopeId, principalId, purpose } = context
    const condition = { key: 'departing', value: true }
    allowDelivery('own-delivery')
    notice('conditional', { text: '把出门用品带上' }, { due_at: undefined, when: [condition], actor: { person_id: principalId } })
    store.putGrant({ id: 'own-read', scopeId, subjectPersonId: principalId, grantedByPersonId: principalId,
      purpose, granteeRef: 'person:' + principalId, operation: 'read', confirmationEvidenceId: 'self', validFrom: now - 100,
      restrictions: { sourceKeys: [sourceKey, 'door-sensor', 'departure-state'] },
    })
    const record = (occurrence: string, timestamp: number, shared: boolean) => {
      const episode = { id: occurrence, scope_id: scopeId, event_at: timestamp, actor: { person_id: principalId, certainty: 'confirmed' as const } }
      for (const sourceKey of ['door-sensor', 'departure-state']) {
        const id = occurrence + '-' + sourceKey
        const people = shared && sourceKey === 'departure-state' ? [principalId, 'sibling'] : [principalId]
        runtime.recordObservation({ scopeId, id, externalId: id, sourceKey, kind: 'connector', receivedAt: timestamp,
          occurredFrom: timestamp, occurredTo: timestamp + 1,
          participants: people.map(personId => ({ ref: personId, personId, relation: 'data_subject' })),
        }, episode, [condition], timestamp)
      }
    }
    const request = { kind: 'explain', code: code('conditional') } as const
    record('first', now, false)
    expect(await runtime.dispatchNext(() => 'sent', now)).toBe(true)
    expect(apply(request).text).toContain('当时的观测满足了提醒条件。')
    record('second', now + 1, true)
    expect(await runtime.dispatchNext(() => 'sent', now + 1)).toBe(true)
    expect(apply(request, context, now + 1).text).toBe('这条提醒已送达。当前权限无法查看触发依据。')
  })

  it('lists only the recipient scope and purpose, and reveals titles only with current self-only read consent', () => {
    const { store, notice, runtime, apply } = setup()
    notice('self', { text: '私人标题 @all <at>保留</at>' })
    notice('joint', { basisEvidenceId: 'joint', text: '家庭标题' })
    notice('ancestor', { basisEvidenceId: 'derived-from-joint', text: '衍生标题' })
    notice('other-viewer', { recipientId: 'sibling', text: '兄弟姐妹标题' })
    notice('other-purpose', { purpose: 'work', text: '另一用途标题' })
    notice('other-scope', { text: '另一作用域标题' }, { scope_id: 'neighbor' })
    const before = apply({ kind: 'list' }).text
    expect(before).toContain(code('self'))
    expect(before).toContain(code('joint'))
    expect(before).not.toMatch(/标题|Raw evidence/)
    const readGrant = { scopeId: context.scopeId, subjectPersonId: context.principalId, grantedByPersonId: context.principalId,
      purpose: context.purpose, granteeRef: 'person:' + context.principalId, operation: 'read' as const,
      confirmationEvidenceId: 'self', validFrom: now - 100,
    }
    store.putGrant({ ...readGrant, id: 'limited-read', restrictions: { sourceKeys: [sourceKey], predicates: ['note.topic'] } })
    expect(renderMemberNotices(runtime, context, now)).toBe(before)
    store.putGrant({ ...readGrant, id: 'full-read', restrictions: { sourceKeys: [sourceKey], kinds: ['message'] } })
    const after = renderMemberNotices(runtime, context, now)
    expect(after).toContain('私人标题')
    expect(after).not.toMatch(/家庭标题|衍生标题|兄弟姐妹标题|另一用途标题|另一作用域标题|@all|<at>|Raw evidence/)
    store.revokeGrant(context.scopeId, 'full-read', now + 1)
    expect(renderMemberNotices(runtime, context, now + 1)).toBe(before)
    expect(apply({ kind: 'pause', code: code('other-viewer', { ...context, principalId: 'sibling' }) }))
      .toEqual({ text: '未找到可管理的提醒。', withdrawnActionIds: [] })
  })

  it('retains a recipient mute across revisions and preserves admin pause after member resume', async () => {
    const { store, runtime, notice, allowDelivery, apply } = setup()
    allowDelivery('own-delivery')
    allowDelivery('other-delivery', 'sibling')
    notice('mine')
    notice('other', { recipientId: 'sibling' }, { actor: { person_id: context.principalId } })
    runtime.evaluateDue(now)
    const own = runtime.listActions(context.scopeId).find(row => row.action.intentId === 'mine')!.action
    await runtime.dispatchNext(() => 'submitted', now)
    const prior = apply({ kind: 'pause', code: code('mine') })
    expect(prior).toEqual({ text: '已暂停提醒 ' + code('mine') + '。', withdrawnActionIds: [own.id] })
    expect(apply({ kind: 'pause', code: code('mine') }).withdrawnActionIds).toEqual([])
    expect(runtime.validateDelivery(own.id, own.id, own.text, now)).toBeUndefined()
    expect(runtime.listActions(context.scopeId).find(row => row.action.intentId === 'other')?.status).toBe('queued')

    const reopened = new MemoryRuntime(store, 'active')
    const before = reopened.getIntent(context.scopeId, 'mine')!
    reopened.putIntent({ ...before, revision: 2, text: 'Revised reminder' })
    expect(reopened.getIntent(context.scopeId, 'mine')?.state).toBe('active')
    expect(renderMemberNotices(reopened, context, now)).toContain(code('mine') + '｜已暂停接收')
    reopened.setIntentState(context.scopeId, 'mine', 2, 'paused')
    expect(applyMemberNoticeCommand(reopened, context, { kind: 'resume', code: code('mine') }, now + 1).text)
      .toContain('规则仍处于暂停状态')
    expect(reopened.getIntent(context.scopeId, 'mine')?.state).toBe('paused')
    expect(renderMemberNotices(reopened, context, now)).toContain(code('mine') + '｜规则已暂停')
  })

  it('preserves in-flight receipts and checks the current terminal when a member resumes', async () => {
    const { runtime, routes, notice, allowDelivery, apply } = setup()
    const route = routes.bind({ scopeId: context.scopeId, recipientId: context.principalId,
      channel: 'feishu-private', destination: 'ou_fixture',
    })
    allowDelivery('private-delivery', context.principalId, 'feishu-private', route.id)
    notice('sending', { channel: 'feishu-private' })
    runtime.evaluateDue(now)
    const sending = runtime.listActions(context.scopeId)[0]!.action
    await runtime.dispatchNext(() => 'submitted', now)
    expect(runtime.beginDelivery(sending.id)).toBe(true)
    expect(apply({ kind: 'pause', code: code('sending') }).withdrawnActionIds).toEqual([])
    expect(runtime.listActions(context.scopeId)[0]?.status).toBe('sending')
    runtime.markDelivered(sending.id)
    expect(runtime.listActions(context.scopeId)[0]?.status).toBe('sent')
    routes.disable(context.scopeId, route.id)
    apply({ kind: 'resume', code: code('sending') }, context, now + 1)
    expect(runtime.evaluateDue(now)[0]).toMatchObject({ kind: 'silent', reason: 'authorization_denied' })
  })

  it('preserves the newest source command across arrival order and restart', () => {
    const { runtime, store, notice } = setup()
    notice('mine')
    const reminderCode = code('mine')
    const command = (worker: MemoryRuntime, kind: 'pause' | 'resume', requestedAt: number) =>
      applyMemberNoticeCommand(worker, context, { kind, code: reminderCode }, now, requestedAt)
    expect(command(runtime, 'pause', now - 200).text).toContain('已暂停提醒')
    expect(command(runtime, 'resume', now - 100).text).toContain('已恢复接收提醒')
    expect(command(runtime, 'resume', now - 50).text).toContain('已恢复接收提醒')

    const reopened = new MemoryRuntime(store, 'active')
    expect(command(reopened, 'pause', now - 150)).toEqual({
      text: '提醒设置未变更。当前接收偏好为接收。', withdrawnActionIds: [],
    })
    expect(command(reopened, 'pause', now - 75).text).toBe('提醒设置未变更。当前接收偏好为接收。')
    expect(renderMemberNotices(reopened, context, now)).toContain(reminderCode + '｜启用')
    expect(store.db.prepare('SELECT muted, muted_at FROM v2_notice_recipient_mute').get())
      .toEqual({ muted: 0, muted_at: now - 50 })

    // Two opposite requests at the same provider timestamp cannot be ordered.
    expect(command(reopened, 'pause', now - 50).text).toContain('已暂停提醒')
    expect(command(reopened, 'pause', now - 50).withdrawnActionIds).toEqual([])
    expect(command(reopened, 'resume', now - 50).text).toBe('提醒设置未变更。当前接收偏好为暂停接收。')
    expect(renderMemberNotices(reopened, context, now)).toContain(reminderCode + '｜已暂停接收')
  })

  it('rejects a mutation after the reminder expires, even if requested before expiry', () => {
    const { runtime, store, notice } = setup()
    notice('expires')
    const request = { kind: 'pause' as const, code: code('expires') }
    expect(applyMemberNoticeCommand(runtime, context, request, now + 500, now + 499)).toEqual({
      text: '未找到可管理的提醒。', withdrawnActionIds: [],
    })
    expect(store.db.prepare('SELECT 1 FROM v2_notice_recipient_mute').get()).toBeUndefined()
  })
})
