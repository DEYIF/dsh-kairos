import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage } from '../src/contracts.ts'
import type { AdmittedInboxMessage } from '../src/inbox.ts'
import { FeishuMemoryRecall, parseFeishuMemberRequest, type FeishuRecallDelivery } from '../src/memory-v2/feishu-recall.ts'
import { renderMemberNotices } from '../src/memory-v2/member-notices.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { FEISHU_NOTICE_CHANNEL, type FeishuResult } from '../src/memory-v2/terminal-feishu.ts'
import { TerminalRoutes } from '../src/memory-v2/terminal-routes.ts'

const now = Date.parse('2026-12-02T08:00:00Z')
const binding = { scopeId: 'home', principalId: 'member', purpose: 'household-assist',
  conversation: 'oc_member', sender: 'ou_member',
}
const query = '物理复习'
const recallRequest = { kind: 'recall', query } as const
const sourceKey = 'desk-memory'
const noVisibleMemory = '当前没有可显示的相关记忆。'

let memory: MemoryStore | undefined
afterEach(() => {
  memory?.close()
  memory = undefined
  vi.useRealTimers()
})

function fixture() {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const store = memory = new MemoryStore(':memory:')
  const { scopeId, principalId, purpose } = binding
  store.putScope({ id: scopeId, kind: 'household', timeZone: 'Asia/Hong_Kong' })
  store.putPerson({ scopeId, id: principalId })
  store.appendEvidence({ id: 'consent', scopeId, sourceKey: 'setup', externalId: 'consent',
    kind: 'confirmation', receivedAt: now - 7000,
  })
  store.putGrant({ id: 'read-own-memory', scopeId, subjectPersonId: principalId, grantedByPersonId: principalId,
    granteeRef: 'person:' + principalId, operation: 'read', purpose, confirmationEvidenceId: 'consent',
    validFrom: now - 6000, restrictions: { sourceKeys: [sourceKey] },
  })
  store.appendEvidence({ id: 'plan', scopeId, sourceKey, externalId: 'plan', kind: 'message', receivedAt: now - 5000,
    payload: { text: 'Raw evidence contains unrelated private details.' },
    participants: [{ ref: principalId, personId: principalId, relation: 'data_subject' }],
  })
  store.putClaim({ id: 'study', scopeId, subjectPersonId: principalId, revision: 1, predicate: 'study.plan',
    value: '物理复习计划', origin: 'observed', state: 'asserted', recordedAt: now - 4500,
    evidence: [{ evidenceId: 'plan', stance: 'supports' }],
  }, { purpose })
  const routes = new TerminalRoutes(store, [FEISHU_NOTICE_CHANNEL])
  const terminal = { scopeId, recipientId: principalId, channel: FEISHU_NOTICE_CHANNEL, destination: binding.sender } as const
  const deliver = vi.fn<(message: FeishuRecallDelivery) => Promise<FeishuResult>>(async () => 'sent')
  const runtime = new MemoryRuntime(store, 'active', undefined, routes)
  const recall = new FeishuMemoryRecall(store, routes, deliver, runtime)
  const receipts = new Map<string, OutboundMessage>()
  const source = { notify: vi.fn((message: OutboundMessage) => {
    if (!receipts.has(message.id)) receipts.set(message.id, message)
  }) }
  const pending = () => [...receipts.values()].at(-1)!
  const send = (message: OutboundMessage, worker = recall) => worker.channel().channel!.send({ commands: undefined }, message)
  return { store, routes, terminal, recall, deliver, runtime, source, receipts, pending, send }
}

function message(id = 'om_query', overrides: Partial<AdmittedInboxMessage> = {}): AdmittedInboxMessage {
  return { source: 'feishu', id, text: '查记忆 ' + query, addressed: 'direct', conversation: binding.conversation,
    sender: binding.sender, capturedAt: new Date(now).toISOString(), ...overrides,
  }
}

describe('private Feishu memory recall', () => {
  it('answers a private reminder reason from current access at the actual Feishu send', async () => {
    const { store, routes, terminal, runtime, recall, deliver, source, pending, send } = fixture()
    const { scopeId, principalId, purpose } = binding
    routes.bind(terminal)
    recall.bind(binding, now - 1000)
    store.putGrant({ id: 'reminder-delivery', scopeId, subjectPersonId: principalId, grantedByPersonId: principalId,
      purpose, granteeRef: 'kairos', operation: 'deliver', confirmationEvidenceId: 'consent', validFrom: now - 6000,
      restrictions: { channels: ['local-file'] },
    })
    runtime.putIntent({ rule: { id: 'study-reminder', scope_id: scopeId, source: 'explicit_request', due_at: now },
      recipientId: principalId, purpose, channel: 'local-file', basisEvidenceId: 'plan', state: 'active', revision: 1,
      text: '打开物理复习笔记',
    })
    runtime.evaluateDue(now)
    await runtime.dispatchNext(() => 'sent', now)
    const code = renderMemberNotices(runtime, binding, now).split('｜')[0]!
    const body = '提醒原因 ' + code
    const request = parseFeishuMemberRequest(body)!
    expect(request).toEqual({ kind: 'notice', command: { kind: 'explain', code } })
    recall.enqueue(message('om_without_opt_in', { text: body }), request, source)
    expect(source.notify).not.toHaveBeenCalled()

    recall.bind({ ...binding, manageReminders: true }, now - 1000)
    recall.enqueue(message('om_group_reason', { text: body, addressed: undefined }), request, source)
    recall.enqueue(message('om_other_reason', { text: body, sender: 'ou_other' }), request, source)
    expect(source.notify).not.toHaveBeenCalled()
    recall.enqueue(message('om_reason', { text: body }), request, source)
    const beforeRevocation = pending()
    expect(beforeRevocation.text).toBe('Kairos member memory reply')
    expect(JSON.stringify(beforeRevocation)).not.toContain(code)
    await expect(send(beforeRevocation)).resolves.toBe('sent')
    expect(deliver.mock.lastCall?.[0].text).toContain('打开物理复习笔记')

    recall.enqueue(message('om_reason_after_revoke', { text: body }), request, source)
    const afterRevocation = pending()
    store.revokeGrant(scopeId, 'read-own-memory', now)
    await expect(send(afterRevocation)).resolves.toBe('sent')
    expect(deliver.mock.lastCall?.[0]).toMatchObject({ userId: binding.sender, text: '这条提醒已送达。当前权限无法查看触发依据。' })
    expect(store.db.prepare('SELECT query,status FROM v2_feishu_recall_request WHERE id=?').get(afterRevocation.id))
      .toEqual({ query: null, status: 'sent' })
  })

  it('queues one opaque reply for the exact enrolled conversation and sender', async () => {
    const { store, routes, terminal, recall, deliver, runtime, source, receipts, pending, send } = fixture()
    expect(() => recall.bind(binding, now - 1000)).toThrow('private Feishu terminal')
    routes.bind(terminal)
    expect(() => recall.bind({ ...binding, sender: 'ou_other' }, now - 1000)).toThrow('same sender')
    const enrolled = recall.bind(binding, now - 1000)
    expect(recall.bind(binding, now)).toEqual(enrolled)
    recall.enqueue(message('om_group', { addressed: undefined }), recallRequest, source)
    recall.enqueue(message('om_wrong_member', { sender: 'ou_other' }), recallRequest, source)
    recall.enqueue(message('om_wrong_dm', { conversation: 'oc_other' }), recallRequest, source)
    recall.enqueue(message('om_without_date', { capturedAt: undefined }), recallRequest, source)
    recall.enqueue(message('om_before_enrollment', { capturedAt: new Date(now - 1001).toISOString() }), recallRequest, source)
    expect(source.notify).not.toHaveBeenCalled()

    recall.enqueue(message(), recallRequest, source)
    recall.enqueue(message(), recallRequest, source)
    expect(receipts.size).toBe(1)
    const queued = pending()
    expect(queued).toEqual({ id: expect.stringMatching(/^kairos-recall:[a-f0-9]{64}$/u), kind: 'reply',
      text: 'Kairos member memory reply', channel: { source: 'kairos-recall', thread: queued.id, address: { routeId: queued.id } },
    })
    expect(JSON.stringify(queued)).not.toContain(query)
    expect(JSON.stringify(queued)).not.toContain(binding.sender)
    expect(deliver).not.toHaveBeenCalled()
    await expect(send({ ...queued, text: 'Injected plaintext' })).resolves.toBe('gone')
    await expect(send({ ...queued, channel: { ...queued.channel, address: { routeId: queued.id, chatId: binding.conversation } } }))
      .resolves.toBe('gone')
    expect(deliver).not.toHaveBeenCalled()

    const restarted = new FeishuMemoryRecall(store, routes, deliver, runtime)
    await expect(send(queued, restarted)).resolves.toBe('sent')
    await expect(send(queued)).resolves.toBe('sent')
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(deliver).toHaveBeenCalledWith({
      id: queued.id, scopeId: binding.scopeId, recipientId: binding.principalId, userId: binding.sender,
      channel: FEISHU_NOTICE_CHANNEL, text: '观察记录｜study.plan＝物理复习计划',
    })
  })

  it('rechecks the read grant at channel send and discards the completed query text', async () => {
    const { store, routes, terminal, recall, deliver, source, pending, send } = fixture()
    routes.bind(terminal)
    recall.bind(binding, now - 1000)
    recall.enqueue(message(), recallRequest, source)
    const queued = pending()
    store.revokeGrant(binding.scopeId, 'read-own-memory', now)
    await expect(send(queued)).resolves.toBe('sent')
    expect(deliver).toHaveBeenCalledOnce()
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ userId: binding.sender, text: noVisibleMemory }))
    expect(store.db.prepare('SELECT query,status FROM v2_feishu_recall_request WHERE id=?').get(queued.id))
      .toEqual({ query: null, status: 'sent' })
  })

  it('invalidates pending replies after either a terminal change or a recall rebind', async () => {
    const { routes, terminal, recall, deliver, source, pending, send } = fixture()
    routes.bind(terminal)
    recall.bind(binding, now - 1000)
    recall.enqueue(message('om_stale_terminal'), recallRequest, source)
    const oldTerminal = pending()
    recall.enqueue(message('om_stale_binding'), recallRequest, source)
    const oldBinding = pending()
    const newSender = 'ou_new_member'
    routes.bind({ ...terminal, destination: newSender })
    await expect(send(oldTerminal)).resolves.toBe('gone')
    expect(recall.bind({ ...binding, sender: newSender }, now).revision).toBe(2)
    await expect(send(oldBinding)).resolves.toBe('gone')
    expect(deliver).not.toHaveBeenCalled()
    recall.enqueue(message('om_fresh', { sender: newSender }), recallRequest, source)
    await expect(send(pending())).resolves.toBe('sent')
    expect(deliver).toHaveBeenCalledOnce()
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ userId: newSender, text: '观察记录｜study.plan＝物理复习计划' }))
  })

  it('delivers older pending memory replies after adding member reminder operations', async () => {
    const { store, routes, terminal, runtime, recall, deliver, source, pending, send } = fixture()
    routes.bind(terminal)
    recall.bind(binding, now - 1000)
    recall.enqueue(message(), recallRequest, source)
    const saved = pending()
    store.db.exec('ALTER TABLE v2_feishu_recall_request DROP COLUMN operation')
    const upgraded = new FeishuMemoryRecall(store, routes, deliver, runtime)
    await expect(send(saved, upgraded)).resolves.toBe('sent')
    expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '观察记录｜study.plan＝物理复习计划' }))
  })
})
