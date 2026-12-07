import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startRuntime } from '../../dsh-superagent-prototype/tests/fixtures/host.ts'
import { JsonState, scopedContext } from '../src/data.ts'
import { EventStore, type EventMemory } from '../src/events.ts'
import { FactStore, type Fact } from '../src/facts.ts'
import { watchInbox } from '../src/inbox.ts'
import { inboxKind, INBOX_KIND, INBOX_SEND_URL } from '../src/inbox-kind.ts'
import { memoryKind, MEMORY_KIND } from '../src/kind.ts'
import { emitFact, factThreadKey, factTrigger, notifyFact, watchMemory } from '../src/source.ts'
import { findSourceTime, rememberMessageSourceTime } from '../src/source-time.ts'
import { registerFactTools } from '../src/tools.ts'
import { UnitStore } from '../src/units.ts'

const capturedAt = '2026-11-01T01:00:00.000Z'
const meetingAt = '2026-11-01T01:05:00.000Z'

function originalMessage(id: string) {
  return { kind: 'message' as const, id: 'feishu:' + id }
}

async function startUpgrade() {
  const host = await startRuntime()
  const { runtime } = host
  const inboxDir = join(host.directory, 'kairos-inbox')
  mkdirSync(join(inboxDir, 'feishu'), { recursive: true })
  const settings = runtime.store.settings()
  runtime.store.saveSettings({
    ...settings,
    sources: {
      ...settings.sources,
      [INBOX_KIND]: { enabled: true, config: { dir: inboxDir, batchSize: 1, intervalSeconds: 2 } },
      [MEMORY_KIND]: { enabled: true, config: {} },
    },
    policy: {
      ...settings.policy,
      rules: [{ id: 'meeting-materials', name: '会议材料', enabled: true, instruction: '为会议整理材料。' }],
      sources: {
        ...settings.policy.sources,
        [MEMORY_KIND]: { allowed: [], admission: { memory: { unlistedUnaddressed: 'inferred' } } },
      },
    },
  })
  const removeSource = runtime.sources.register(inboxKind as never)
  const removeMemory = runtime.sources.register(memoryKind as never)
  const state = new JsonState(join(host.directory, 'kairos-state-copy.json'))
  const inbox = scopedContext(runtime.context(inboxKind) as never, host.directory, state)
  const memory = scopedContext(runtime.context(memoryKind) as never, host.directory, state)
  const events = new EventStore(state)
  const facts = new FactStore(state)
  const units = new UnitStore(state)
  const removeTools = registerFactTools(host.ctx as never, runtime as never, facts, events, undefined, units,
    undefined, undefined, undefined, { inboxState: state, timeContext: {
      findOrigin: origin => findSourceTime(state, undefined, origin),
    } })
  const controller = new AbortController()
  const tool = (name: string, input: unknown) => host.runTool(runtime.masterId, name, input)
  let watching: Promise<void> | undefined
  let delivering: Promise<void> | undefined
  const posts: { id: string; chatId?: string; userId?: string }[] = []
  const deliveryGate = new Map<string, Promise<void>>()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url !== INBOX_SEND_URL || typeof init.body !== 'string') throw new Error('Unexpected HTTP boundary in upgrade fixture')
    const post = JSON.parse(init.body)
    posts.push(post)
    await deliveryGate.get(post.id)
    return new Response(null, { status: 204 })
  }))

  function writeMessage(chatId: string, id: string, words: string) {
    writeFileSync(join(inboxDir, 'feishu', id + '.json'), JSON.stringify({
      id, source: 'feishu', conversation: chatId, sender: 'ou_test', capturedAt, text: words,
    }))
  }

  return {
    tool,
    posts,
    deliveryGate,
    outbox: runtime.outbox,
    acceptWork: async (fact: Fact) => {
      expect(await emitFact(memory, facts, fact)).toBe('stored')
      const trigger = factTrigger(memory, fact)
      await runtime.idle()
      await tool('orchestrator_eval', { trigger_id: trigger.id })
      const result = await tool('orchestrator_eval_decide', { decision: 'accept', trigger_id: trigger.id, title: '准备例会材料',
        worktree_name: 'meeting-materials', scope: '整理例会材料', reason: '会议需要材料', intent_evidence: '整理例会材料',
        acknowledgement: '正在准备',
        rule_assessments: [{ rule_id: 'meeting-materials', matched: true, reason: '整理会议材料' }],
        direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: '整理例会材料' },
      })
      expect(result).toMatchObject({ decision: 'accept', ticket: { ticket_id: expect.any(String) } })
      return (result.ticket as { ticket_id: string }).ticket_id
    },
    ticket: (id: string) => memory.tickets.get(id),
    ticketThread: (fact: Fact) => memory.threads.get(factThreadKey(fact)),
    sendExisting: (fact: Fact) => notifyFact(memory, facts, fact, undefined, { feishuUserId: 'ou_owner' }),
    startDelivering() {
      delivering = watchMemory({ ctx: memory, facts, units, signal: controller.signal, intervalMs: 15,
        principal: { feishuUserId: 'ou_owner' } })
    },
    received(chatId: string, id: string) {
      writeMessage(chatId, id, '五分钟后开例会')
      rememberMessageSourceTime(state, originalMessage(id).id, capturedAt)
      state.set('kairos-inbox:seen:' + originalMessage(id).id, true)
    },
    start() {
      watching = watchInbox({ ctx: inbox, host: runtime as never, events, facts, signal: controller.signal, intervalMs: 15 })
    },
    async ask(chatId: string, id: string) {
      writeMessage(chatId, id, '查一下例会')
      await vi.waitFor(() => expect(host.deliveries.mock.calls.some(([call]) =>
        call.sessionId === runtime.masterId && call.text.includes('id=' + id + ')'))).toBe(true))
    },
    finishTurn() {
      const agent = host.agents.get(runtime.masterId)!
      agent.status = 'idle'
      host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
    },
    async close() {
      controller.abort()
      await watching
      await delivering
      removeTools()
      removeSource()
      removeMemory()
      try { await host.stop() } finally { vi.unstubAllGlobals() }
    },
  }
}

it('restores each original meeting to its own group using the source message recorded with the meeting', async () => {
  const upgrade = await startUpgrade()
  try {
    upgrade.received('oc_observation', 'om_history_a')
    upgrade.received('oc_ordinary', 'om_history_b')
    const legacy = async (eventKey: string, messageId: string, service: boolean) => {
      const item = await upgrade.tool('kairos_memory_apply', {
        event: { eventKey, title: '例会', timeIntent: { kind: 'after_source', origin: originalMessage(messageId), minutes: 5 } },
        services: service ? [{ serviceKey: 'reminder', subject: '例会', text: '会议开始', delivery: 'notify' }] : [],
        fallbackChannel: { source: INBOX_KIND, thread: 'oc_owner_outbox',
          address: { chatId: 'oc_owner_outbox', bridgeUrl: INBOX_SEND_URL } },
      })
      expect(item).toMatchObject({ ok: true, event: { time: meetingAt } })
      return item as { event: EventMemory; unit: { id: string }; facts: { id: string }[] }
    }
    const first = await legacy('legacy-observation-meeting', 'om_history_a', true)
    const second = await legacy('legacy-ordinary-meeting', 'om_history_b', false)
    expect(first.event.source).toBeUndefined()
    expect(second.event.source).toBeUndefined()

    upgrade.start()
    await upgrade.ask('oc_observation', 'om_view_a')
    expect(await upgrade.tool('kairos_event_list', { query: '例会' })).toMatchObject({
      ok: true, events: [{ id: first.event.id, revision: first.event.revision, source: { chatId: 'oc_observation', messageId: 'om_history_a' } }],
    })
    upgrade.finishTurn()
    await upgrade.ask('oc_ordinary', 'om_view_b')
    expect(await upgrade.tool('kairos_event_list', { query: '例会' })).toMatchObject({
      ok: true, events: [{ id: second.event.id, revision: second.event.revision, source: { chatId: 'oc_ordinary', messageId: 'om_history_b' } }],
    })
  } finally {
    await upgrade.close()
  }
})

it('keeps a live materials Ticket and old Outbox receipts through repeated ownership reconciliation', async () => {
  const upgrade = await startUpgrade()
  const pending = Promise.withResolvers<void>()
  try {
    upgrade.received('oc_observation', 'om_history_a')
    const main = await upgrade.tool('kairos_memory_apply', {
      event: { eventKey: 'legacy-ongoing', title: '例会',
        timeIntent: { kind: 'after_source', origin: originalMessage('om_history_a'), minutes: 5 } },
      services: [
        { serviceKey: 'reminder', subject: '例会', text: '会议开始', dueAt: meetingAt, delivery: 'notify', audience: 'owner_private' },
        { serviceKey: 'materials', subject: '准备例会材料', text: '整理例会材料', dueAt: meetingAt, delivery: 'ticket' },
      ],
      fallbackChannel: { source: INBOX_KIND, thread: 'oc_observation',
        address: { chatId: 'oc_observation', bridgeUrl: INBOX_SEND_URL } },
    })
    const unresolved = await upgrade.tool('kairos_memory_apply', {
      event: { eventKey: 'legacy-unresolved', title: '存量例会' },
      services: [{ serviceKey: 'reminder', subject: '存量例会', text: '会议开始', dueAt: meetingAt, delivery: 'notify' }],
      fallbackChannel: { source: INBOX_KIND, thread: 'oc_ordinary',
        address: { chatId: 'oc_ordinary', bridgeUrl: INBOX_SEND_URL } },
    })
    expect(main).toMatchObject({ ok: true })
    expect(unresolved).toMatchObject({ ok: true })
    const [reminder, materials] = main.facts as Fact[]
    const unresolvedReminder = (unresolved.facts as Fact[])[0]!
    const sentId = 'kairos-reminder:' + reminder!.id
    const pendingId = 'kairos-reminder:' + unresolvedReminder.id
    expect(upgrade.sendExisting(reminder!)).toBe('sent')
    await upgrade.outbox.sent()
    expect(upgrade.outbox.status(sentId)).toBe('sent')
    const ticket = await upgrade.acceptWork(materials!)
    expect(upgrade.ticketThread(materials!)).toMatchObject({ subscriptions: [ticket] })
    upgrade.finishTurn()

    upgrade.deliveryGate.set(pendingId, pending.promise)
    expect(upgrade.sendExisting(unresolvedReminder)).toBe('sent')
    await vi.waitFor(() => expect(upgrade.posts).toContainEqual(expect.objectContaining({ id: pendingId, chatId: 'oc_ordinary' })))
    expect(upgrade.outbox.status(pendingId)).toBe('pending')

    upgrade.start()
    await upgrade.ask('oc_observation', 'om_upgrade_pass_one')
    expect(await upgrade.tool('kairos_event_list', { query: '例会' })).toMatchObject({
      ok: true, events: [{ id: (main.event as EventMemory).id, revision: (main.event as EventMemory).revision }],
    })
    expect(await upgrade.tool('kairos_fact_list', {})).toMatchObject({ ok: true, facts: expect.arrayContaining([
      expect.objectContaining({ id: reminder!.id, unitId: (main.unit as { id: string }).id, status: 'done' }),
      expect.objectContaining({ id: materials!.id, unitId: (main.unit as { id: string }).id, status: 'done' }),
    ]) })
    expect(upgrade.ticket(ticket)).toMatchObject({ id: ticket })
    expect(upgrade.outbox.status(sentId)).toBe('sent')
    expect(upgrade.outbox.status(pendingId)).toBe('pending')
    upgrade.finishTurn()

    await upgrade.ask('oc_ordinary', 'om_upgrade_pass_two')
    expect(await upgrade.tool('kairos_unit_cancel', { eventId: (unresolved.event as EventMemory).id })).toMatchObject({ ok: false })
    upgrade.finishTurn()
    pending.resolve()
    upgrade.startDelivering()
    await upgrade.outbox.sent()
    expect(upgrade.outbox.status(pendingId)).toBe('sent')
    expect(upgrade.posts.filter(post => post.id === sentId)).toEqual([expect.objectContaining({ id: sentId, userId: 'ou_owner' })])
    expect(upgrade.posts.filter(post => post.id === pendingId)).toHaveLength(1)
    expect(upgrade.ticketThread(materials!)).toMatchObject({ subscriptions: [ticket] })
  } finally {
    pending.resolve()
    await upgrade.close()
  }
})

it('keeps missing and conflicting historical ownership out of automatic group management', async () => {
  const upgrade = await startUpgrade()
  try {
    upgrade.received('oc_observation', 'om_event_history')
    upgrade.received('oc_ordinary', 'om_service_history')
    const conflict = await upgrade.tool('kairos_memory_apply', {
      event: { eventKey: 'legacy-conflict', title: '例会',
        timeIntent: { kind: 'after_source', origin: originalMessage('om_event_history'), minutes: 5 } },
      services: [{ serviceKey: 'reminder', subject: '例会', text: '会议开始', delivery: 'notify',
        dueIntent: { kind: 'after_source', origin: originalMessage('om_service_history'), minutes: 5 } }],
    })
    const missing = await upgrade.tool('kairos_memory_apply', {
      event: { eventKey: 'legacy-missing', title: '例会',
        timeIntent: { kind: 'absolute', origin: originalMessage('om_deleted_history'), at: meetingAt } },
      services: [],
    })
    expect(conflict).toMatchObject({ ok: true })
    expect(missing).toMatchObject({ ok: true })
    const conflicted = conflict.event as EventMemory
    const untraceable = missing.event as EventMemory

    upgrade.start()
    await upgrade.ask('oc_observation', 'om_view_conflict')
    expect(await upgrade.tool('kairos_event_list', { query: '例会' })).toEqual({ ok: true, events: [] })
    expect(await upgrade.tool('kairos_unit_cancel', { eventId: conflicted.id })).toMatchObject({ ok: false })
    expect(await upgrade.tool('kairos_unit_rebuild', { eventId: untraceable.id, services: [] })).toMatchObject({ ok: false })
    upgrade.finishTurn()
    expect(await upgrade.tool('kairos_event_list', { query: '例会' })).toMatchObject({ ok: true, events: expect.arrayContaining([
      expect.objectContaining({ id: conflicted.id, legacyOwnership: { status: 'conflicting', references: [
        { messageId: 'om_event_history', chatId: 'oc_observation' },
        { messageId: 'om_service_history', chatId: 'oc_ordinary', factId: (conflict.facts as { id: string }[])[0]!.id },
      ] } }),
      expect.objectContaining({ id: untraceable.id, legacyOwnership: { status: 'missing', references: [
        { messageId: 'om_deleted_history' },
      ] } }),
    ]) })
  } finally {
    await upgrade.close()
  }
})
