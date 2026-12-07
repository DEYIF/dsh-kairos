import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startRuntime } from '../../dsh-superagent-prototype/tests/fixtures/host.ts'
import { ConversationMemory } from '../src/conversation-memory.ts'
import { ConversationObservation, registerConversationObservationTools } from '../src/conversation-observation.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { watchInbox } from '../src/inbox.ts'
import { InboxEffects } from '../src/inbox-effects.ts'
import { trackInboxRouterTurns } from '../src/inbox-router-turn.ts'
import { INBOX_KIND, INBOX_SEND_URL, inboxKind } from '../src/inbox-kind.ts'
import { MEMORY_KIND, memoryKind } from '../src/kind.ts'
import { ObservationTasks } from '../src/observation-tasks.ts'
import { watchMemory, withdrawFactReminders } from '../src/source.ts'
import { registerFactTools } from '../src/tools.ts'
import { UnitStore } from '../src/units.ts'

const chatId = 'oc_review'
const eventKey = 'review-meeting'
const materialTime = '2026-11-01T01:01:00.000Z'
const materialWorkTime = '2026-11-01T01:10:00.000Z'
const initialMeetingTime = '2026-11-01T01:20:00.000Z'
const newMeetingTime = '2026-11-01T01:40:00.000Z'

async function startMeetings(recovery = false, assessment: 'accept' | 'reject' | 'timeout' = 'accept') {
  const host = await startRuntime()
  const { runtime } = host
  type RouterInboxMessage = NonNullable<ReturnType<typeof host.agents.get>>['inbox']['nextTurn'][number]
  const committed = new Map<string, RouterInboxMessage>()
  let activeMessageId: string | undefined
  // The fixture keeps delivered messages in the inbox arrays after consuming them. DSH removes them when a turn claims them.
  const stopTrackingCommitted = host.ctx.on('session/event', (session, event) => {
    if (session.id !== runtime.masterId) return
    if (event.type === 'turn/start' || event.type === 'turn/end') activeMessageId = undefined
    if (event.type !== 'user/message') return
    activeMessageId = event.data.id
    committed.set(event.data.id, event.data)
    const upcoming = host.agents.get(runtime.masterId)?.inbox.nextTurn
    const index = upcoming?.findIndex(message => message.id === event.data.id) ?? -1
    if (index >= 0) upcoming?.splice(index, 1)
  })
  const root = join(host.directory, 'kairos-inbox', 'feishu')
  mkdirSync(root, { recursive: true })
  const settings = runtime.store.settings()
  runtime.store.saveSettings({
    ...settings,
    sources: {
      ...settings.sources,
      [INBOX_KIND]: { enabled: true, config: { batchSize: 1, intervalSeconds: 2 } },
      [MEMORY_KIND]: { enabled: true, config: {} },
    },
    policy: {
      ...settings.policy,
      rules: [{ id: 'materials', name: '例会材料', enabled: true, instruction: '准备已明确安排的材料，接受时保持安静。' }],
      sources: { ...settings.policy.sources, [MEMORY_KIND]: { allowed: [], admission: { memory: { unlistedUnaddressed: 'inferred' } } } },
    },
  })
  const unregisterInboxKind = runtime.sources.register(inboxKind as never)
  const unregisterMemoryKind = runtime.sources.register(memoryKind as never)
  const inbox = runtime.context(inboxKind)
  const memory = runtime.context(memoryKind)
  const events = new EventStore(inbox.state)
  const facts = new FactStore(inbox.state)
  const units = new UnitStore(inbox.state)
  const effects = new InboxEffects(inbox.state)
  const routerTurn = trackInboxRouterTurns(host.ctx as never, runtime.masterId, inbox.state)
  const snapshots: string[] = []
  let workflow: ConversationObservation
  const tasks = new ObservationTasks(inbox.state, {
    observe: async ({ task }) => {
      snapshots.push(task.id)
      return { summary: '柚子正在整理材料', activity: 'started', intervention: 'clear', verdict: 'continue',
        evidenceIds: [], observedAt: new Date().toISOString() }
    },
    resolveInferred: task => workflow.resolvePlan(task),
  })
  workflow = new ConversationObservation({
    conversation: chatId, device: 'board-test', inbox: inbox as never,
    memory: new ConversationMemory(inbox.state), inboxEffects: effects,
    tasks: () => tasks, deviceReady: async () => true,
    assessPlan: async () => {
      if (assessment === 'timeout') throw new DOMException('model timed out', 'TimeoutError')
      return assessment === 'accept' ? {} : undefined
    },
  }, runtime as never)
  const registerRouter = () => {
    const unregisterObservation = recovery
      ? registerConversationObservationTools(host.ctx as never, runtime.masterId, workflow)
      : undefined
    const unregisterTools = registerFactTools(host.ctx as never, runtime as never, facts, events, undefined, units,
      undefined, undefined, undefined, {
        inboxState: inbox.state,
        ...(recovery ? { inboxEffects: effects } : {}),
        withdrawReminder: fact => withdrawFactReminders(fact, runtime.outbox),
      })
    return () => { unregisterObservation?.(); unregisterTools() }
  }
  let unregisterRouter = registerRouter()
  const shipments: { id: string; chatId?: string; userId?: string; text: string }[] = []
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url !== INBOX_SEND_URL || typeof options.body !== 'string') throw new Error(`Unexpected request to ${url}`)
    shipments.push(JSON.parse(options.body))
    return new Response(null, { status: 204 })
  })
  const controller = new AbortController()
  let inboxController = new AbortController()
  const runInbox = () => watchInbox({ ctx: inbox as never, host: runtime as never, events, facts,
    signal: inboxController.signal, intervalMs: 15,
    ...(recovery ? { effects, routerTurn, conversation: { id: chatId, prepare: (...args) => workflow.prepare(...args) } } : {}) })
  let currentInbox = runInbox()
  const watchers: Promise<void>[] = []

  const tool = (name: string, input: unknown, sourceId?: string) => {
    if (sourceId !== undefined) claimLatestRelay(sourceId, true)
    return host.runTool(runtime.masterId, name, input)
  }
  async function requestObservation(messageId: string) {
    const quote = '柚子现在开始整理材料'
    const evidence = [{ messageId, quote }]
    const created = await tool('kairos_conversation_remember', { input: { kind: 'person', messageId, person: { name: '柚子', evidence } } }, messageId)
    expect(created).toMatchObject({ ok: true })
    const personId = (created.person as { id: string }).id
    expect(await tool('kairos_conversation_remember', { input: { kind: 'turn', messageId,
      turn: { messageId, speaker: null, addressee: null, mentioned: [], activitySubject: { personId, evidence } },
    } }, messageId)).toMatchObject({ ok: true })
    return tool('kairos_conversation_observe', { input: {
      kind: 'start', messageId, quote, personId, goal: '帮助柚子整理材料',
      activityStartCondition: '柚子在整理材料', completionCondition: '柚子整理完毕',
      service: { condition: '稿件散落时', speech: '请收拢稿件' },
    } }, messageId)
  }
  const finishTurn = () => {
    const agent = host.agents.get(runtime.masterId)!
    activeMessageId = undefined
    agent.status = 'idle'
    host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  }
  const startOtherTurn = () => {
    const agent = host.agents.get(runtime.masterId)!
    activeMessageId = undefined
    agent.status = 'running'
    host.ctx.emit('agent/status', { agent, status: 'running' } as never)
  }
  async function relay(id: string, words: string, capturedAt = '2026-11-01T01:00:00Z', claim = true) {
    writeFileSync(join(root, `${id}.json`), JSON.stringify({
      id, source: 'feishu', conversation: chatId, sender: 'ou_alice',
      capturedAt, text: words, chat_type: 'group',
    }))
    await vi.waitFor(() => expect(deliveryFor(id)).toBeDefined())
    if (claim) claimLatestRelay(id)
    return { kind: 'message', id: `feishu:${id}` }
  }
  const runMemory = () => {
    watchers.push(watchMemory({ ctx: memory as never, facts, units, host: runtime as never,
      principal: { feishuUserId: 'ou_owner' }, signal: controller.signal, intervalMs: 15 }))
  }
  async function acceptMaterials() {
    let triggerId: string | undefined
    await vi.waitFor(() => {
      const delivery = host.deliveries.mock.calls.map(([item]) => item).find(item =>
        item.sessionId === runtime.masterId && item.text.startsWith('{"kind":"candidate"') && item.text.includes('准备会议材料'))
      triggerId = delivery === undefined ? undefined : JSON.parse(delivery.text).trigger_id
      expect(triggerId).toBeTypeOf('string')
    })
    await tool('orchestrator_eval', { trigger_id: triggerId })
    const accepted = await tool('orchestrator_eval_decide', {
      trigger_id: triggerId,
      decision: 'accept',
      title: '准备会议材料',
      worktree_name: 'meeting-materials',
      scope: '整理例会提纲',
      reason: '已有材料任务到期',
      intent_evidence: '先准备会议材料',
      rule_assessments: [{ rule_id: 'materials', matched: true, reason: '例会材料已安排' }],
      direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: '整理例会提纲' },
    })
    expect(accepted).toMatchObject({ decision: 'accept', ticket: { ticket_id: expect.any(String) } })
    const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
    await runtime.idle()
    finishTurn()
    return ticketId
  }
  async function completeMaterials(ticketId: string) {
    const summary = '例会提纲材料完成'
    await host.runTool(`worker-${ticketId}`, 'orchestrator_report', { state: 'ready', summary })
    expect(memory.tickets.get(ticketId)).toMatchObject({ ended: { outcome: 'completed' } })
    const id = `kairos-result:${ticketId}`
    await vi.waitFor(async () => {
      await runtime.outbox.sent()
      expect(runtime.outbox.status(id)).toBe('sent')
    })
    return shipments.filter(shipment => shipment.id === id)
  }
  const deliveriesFor = (id: string) => host.deliveries.mock.calls.map(([call]) => call).filter(call =>
    call.sessionId === runtime.masterId && call.text.includes(recovery ? `- feishu:${id} business=` : `id=${id})`))
  const deliveryFor = (id: string) => deliveriesFor(id).at(-1)
  const relayCount = (id: string) => deliveriesFor(id).length
  function claimLatestRelay(id: string, force = false) {
    const delivery = deliveryFor(id)!
    const agent = host.agents.get(runtime.masterId)! as ReturnType<typeof host.agents.get> & { session: object }
    if (!force && activeMessageId === delivery.id) return
    const message = agent.inbox.nextTurn.find(item => item.id === delivery.id) ?? committed.get(delivery.id)!
    agent.status = 'running'
    // Drive the model fixture into the queued relay's turn even if an upstream control notice woke it first.
    host.ctx.emit('session/event', agent.session as never, { type: 'turn/start' } as never)
    host.ctx.emit('session/event', agent.session as never, { type: 'user/message', data: message } as never)
  }
  async function claimReplay(id: string) {
    await vi.waitFor(() => expect(relayCount(id)).toBe(2))
    claimLatestRelay(id)
  }
  const restartInbox = async () => {
    inboxController.abort()
    await currentInbox
    unregisterRouter()
    unregisterRouter = registerRouter()
    inboxController = new AbortController()
    currentInbox = runInbox()
  }
  return { runtime, relay, relayCount, claimLatestRelay, claimReplay, restartInbox, tool, startOtherTurn, finishTurn, runMemory, acceptMaterials, completeMaterials, shipments, effects,
    requestObservation, snapshots, sample: () => tasks.tick(),
    openTickets: () => memory.tickets.open(), async close() {
    controller.abort()
    inboxController.abort()
    await Promise.all([...watchers, currentInbox])
    routerTurn.dispose()
    stopTrackingCommitted()
    unregisterRouter()
    unregisterInboxKind()
    unregisterMemoryKind()
    try { await host.stop() } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  } }
}

type Meetings = Awaited<ReturnType<typeof startMeetings>>
const mixedMessage = '安排例会并准备材料。柚子现在开始整理材料，稿件散落时请提醒她收拢稿件。'

function mixedBusinessInput(messageId: string) {
  return {
    origin: { kind: 'message', id: `feishu:${messageId}` },
    event: { eventKey, title: '例会', time: newMeetingTime },
    services: [{ serviceKey: 'materials', subject: '准备会议材料', text: '整理例会提纲', delivery: 'ticket',
      dueAt: materialTime, audience: 'owner_approved_group' }],
  }
}

async function scheduleMeeting(meetings: Meetings, audience: 'owner_private' | 'owner_approved_group') {
  const origin = await meetings.relay('om_meeting', '例会时间 09:20，到点提醒，先准备会议材料')
  const result = await meetings.tool('kairos_memory_apply', {
    origin,
    event: { eventKey, title: '例会', time: initialMeetingTime },
    services: [
      { serviceKey: 'reminder', subject: '例会', text: '例会开始', delivery: 'notify',
        dueIntent: { kind: 'before_event', minutes: 0 } },
      { serviceKey: 'materials', subject: '准备会议材料', text: '整理例会提纲', delivery: 'ticket',
        dueAt: materialTime, audience },
    ],
  })
  expect(result).toMatchObject({ ok: true })
  meetings.finishTurn()
  return result as { event: { id: string }; unit: { id: string }; facts: { id: string; serviceKey: string }[] }
}

it('reschedules a queued reminder and continues the original materials Ticket to the group', async () => {
  const meetings = await startMeetings()
  try {
    vi.setSystemTime(new Date(materialWorkTime))
    const original = await scheduleMeeting(meetings, 'owner_approved_group')
    const [reminder, materials] = original.facts
    meetings.runMemory()
    const ticketId = await meetings.acceptMaterials()
    await meetings.runtime.settings.pause(true, 'panel')
    vi.setSystemTime(new Date(initialMeetingTime))
    const oldId = `kairos-reminder:${reminder!.id}`
    await vi.waitFor(() => expect(meetings.runtime.outbox.status(oldId)).toBe('pending'))

    const origin = await meetings.relay('om_move', '例会只改到 09:40')
    expect(await meetings.tool('kairos_memory_apply', {
      origin,
      event: { eventKey, title: '例会', time: newMeetingTime },
      serviceUpdate: 'reschedule',
    })).toMatchObject({ ok: true, event: { id: original.event.id, time: newMeetingTime }, unit: { id: original.unit.id } })
    expect(meetings.runtime.outbox.status(oldId)).toBeUndefined()
    expect(await meetings.tool('kairos_fact_list', {})).toMatchObject({
      facts: expect.arrayContaining([
        expect.objectContaining({ id: reminder!.id, serviceKey: 'reminder', dueAt: newMeetingTime, status: 'waiting' }),
        expect.objectContaining({ id: materials!.id, serviceKey: 'materials', dueAt: materialTime, status: 'done' }),
      ]),
    })
    expect(meetings.openTickets()).toMatchObject([{ id: ticketId }])
    meetings.finishTurn()

    await meetings.runtime.settings.pause(false, 'panel')
    await meetings.runtime.outbox.sent()
    expect(meetings.shipments.filter(item => item.id.startsWith('kairos-reminder:'))).toEqual([])
    vi.setSystemTime(new Date(newMeetingTime))
    const newReceiptId = `${oldId}:v1`
    await vi.waitFor(async () => {
      await meetings.runtime.outbox.sent()
      expect(meetings.runtime.outbox.status(newReceiptId)).toBe('sent')
    })
    expect(meetings.shipments.filter(item => item.id.startsWith('kairos-reminder:'))).toEqual([
      expect.objectContaining({ id: newReceiptId, chatId, text: expect.stringContaining('09:40') }),
    ])
    expect(await meetings.completeMaterials(ticketId)).toEqual([
      expect.objectContaining({ chatId, text: '例会提纲材料完成' }),
    ])
  } finally {
    await meetings.close()
  }
})

it('cancels a queued reminder while its materials Ticket still delivers to the owner', async () => {
  const meetings = await startMeetings()
  try {
    vi.setSystemTime(new Date(materialWorkTime))
    const original = await scheduleMeeting(meetings, 'owner_private')
    const [reminder, materials] = original.facts
    meetings.runMemory()
    const ticketId = await meetings.acceptMaterials()
    await meetings.runtime.settings.pause(true, 'panel')
    vi.setSystemTime(new Date(initialMeetingTime))
    const receiptId = `kairos-reminder:${reminder!.id}`
    await vi.waitFor(() => expect(meetings.runtime.outbox.status(receiptId)).toBe('pending'))

    const origin = await meetings.relay('om_no_reminder', '只取消例会提醒，资料照常准备')
    await expect(meetings.tool('kairos_memory_apply', {
      origin,
      event: { eventKey, title: '例会' },
      serviceUpdate: 'cancel-reminders',
    })).resolves.toMatchObject({ ok: true, event: { id: original.event.id }, unit: { id: original.unit.id } })
    expect(meetings.runtime.outbox.status(receiptId)).toBeUndefined()
    expect(await meetings.tool('kairos_fact_list', {})).toMatchObject({
      facts: expect.arrayContaining([expect.objectContaining({ id: materials!.id, serviceKey: 'materials', dueAt: materialTime, status: 'done' })]),
    })
    expect(meetings.openTickets()).toMatchObject([{ id: ticketId }])
    meetings.finishTurn()

    await meetings.runtime.settings.pause(false, 'panel')
    expect(await meetings.completeMaterials(ticketId)).toEqual([
      expect.objectContaining({ userId: 'ou_owner', text: '例会提纲材料完成' }),
    ])
    expect(meetings.shipments.filter(item => item.id.startsWith('kairos-reminder:'))).toEqual([])
  } finally {
    await meetings.close()
  }
})

it('reuses the applied business result when the Router repeats the same source message', async () => {
  const meetings = await startMeetings()
  try {
    const origin = await meetings.relay('om_same_source', '例会改到 09:40，也请看我开始准备资料')
    const input = { origin, event: { eventKey, title: '例会', time: newMeetingTime } }
    const first = await meetings.tool('kairos_memory_apply', input)
    expect(first).toMatchObject({ ok: true, event: { title: '例会', revision: 1 } })
    const replay = await meetings.tool('kairos_memory_apply', { ...input, event: { ...input.event, title: '例会资料' } })
    expect(replay).toMatchObject({ ok: true, event: { title: '例会', revision: 1 } })
  } finally {
    await meetings.close()
  }
})

it.each(['queued', 'committed'] as const)('does not replay an incomplete Feishu message while its Router relay is %s', async phase => {
  const meetings = await startMeetings(true)
  try {
    vi.setSystemTime(new Date(materialWorkTime))
    const messageId = 'om_slow_observation'
    meetings.startOtherTurn()
    await meetings.relay(messageId, mixedMessage, materialWorkTime, phase === 'committed')

    const overdue = '2026-11-01T01:10:31.000Z'
    vi.setSystemTime(new Date(overdue))
    // Arrival of a new relay proves that the watcher has polled past the original replay deadline.
    await meetings.relay('om_probe', '另一条后来收到的消息', overdue, false)
    expect(meetings.relayCount(messageId)).toBe(1)

    if (phase === 'queued') meetings.claimLatestRelay(messageId)
    meetings.finishTurn()
    await meetings.claimReplay(messageId)
  } finally {
    await meetings.close()
  }
})

it('queues a fresh Router turn after restart when observation succeeded but business was incomplete', async () => {
  const meetings = await startMeetings(true)
  try {
    vi.setSystemTime(new Date(materialWorkTime))
    const messageId = 'om_interrupted'
    await meetings.relay(messageId, mixedMessage, materialWorkTime)
    expect(meetings.relayCount(messageId)).toBe(1)
    const observation = await meetings.requestObservation(messageId)
    expect(observation).toMatchObject({ ok: true, taskId: expect.any(String) })
    meetings.finishTurn()
    vi.setSystemTime(new Date('2026-11-01T01:10:31.000Z'))
    await meetings.restartInbox()
    await meetings.claimReplay(messageId)

    const input = mixedBusinessInput(messageId)
    expect(await meetings.tool('kairos_memory_apply', input, messageId)).toMatchObject({ ok: true, event: { revision: 1 } })
    expect(await meetings.tool('kairos_inbox_effects', { origin: input.origin }, messageId)).toMatchObject({
      ok: true,
      effects: { business: { status: 'applied' }, observation: { status: 'started', taskId: observation.taskId } },
    })
    await meetings.sample()
    expect(meetings.snapshots).toEqual([observation.taskId])
    meetings.finishTurn()
    meetings.runMemory()
    const ticketId = await meetings.acceptMaterials()
    expect(await meetings.completeMaterials(ticketId)).toHaveLength(1)
  } finally {
    await meetings.close()
  }
})

it('resumes a still-current observation after business had already committed', async () => {
  const meetings = await startMeetings(true)
  try {
    vi.setSystemTime(new Date(materialWorkTime))
    const messageId = 'om_business_first'
    await meetings.relay(messageId, mixedMessage, materialWorkTime)
    const input = mixedBusinessInput(messageId)
    const first = await meetings.tool('kairos_memory_apply', input, messageId)
    expect(first).toMatchObject({ ok: true, event: { revision: 1 } })
    meetings.finishTurn()
    vi.setSystemTime(new Date('2026-11-01T01:10:31.000Z'))
    await meetings.restartInbox()
    await meetings.claimReplay(messageId)

    expect(await meetings.tool('kairos_memory_apply', input, messageId)).toMatchObject({
      ok: true, event: { id: (first.event as { id: string }).id, revision: 1 },
      facts: first.facts,
    })
    const observation = await meetings.requestObservation(messageId)
    expect(observation).toMatchObject({ ok: true, taskId: expect.any(String) })
    await meetings.sample()
    expect(meetings.snapshots).toEqual([observation.taskId])
  } finally {
    await meetings.close()
  }
})

it.each(['reject', 'timeout'] as const)('records observation %s and still delivers the materials once', async assessment => {
  const meetings = await startMeetings(true, assessment)
  try {
    vi.setSystemTime(new Date(materialWorkTime))
    const messageId = `om_${assessment}`
    await meetings.relay(messageId, mixedMessage, materialWorkTime)
    expect(await meetings.requestObservation(messageId)).toMatchObject({ ok: false })
    const input = mixedBusinessInput(messageId)
    expect(await meetings.tool('kairos_memory_apply', input, messageId)).toMatchObject({ ok: true, event: { revision: 1 } })
    expect(await meetings.tool('kairos_inbox_effects', { origin: input.origin }, messageId)).toMatchObject({
      ok: true, effects: { business: { status: 'applied' }, observation: { status: 'rejected', reason: expect.any(String) } },
    })
    await meetings.sample()
    expect(meetings.snapshots).toEqual([])
    meetings.finishTurn()
    meetings.runMemory()
    const ticketId = await meetings.acceptMaterials()
    expect(await meetings.completeMaterials(ticketId)).toHaveLength(1)
  } finally {
    await meetings.close()
  }
})

it('replays an overdue message for business while recording the original observation expiry', async () => {
  const meetings = await startMeetings(true)
  try {
    vi.setSystemTime(new Date(materialWorkTime))
    const messageId = 'om_past_observation'
    await meetings.relay(messageId, mixedMessage, materialWorkTime)
    meetings.finishTurn()
    vi.setSystemTime(new Date('2026-11-01T01:15:01.000Z'))
    await meetings.restartInbox()
    await meetings.claimReplay(messageId)

    const input = mixedBusinessInput(messageId)
    expect(await meetings.tool('kairos_memory_apply', input, messageId)).toMatchObject({ ok: true, event: { revision: 1 } })
    expect(await meetings.tool('kairos_inbox_effects', { origin: input.origin }, messageId)).toMatchObject({
      ok: true, effects: { business: { status: 'applied' }, observation: { status: 'expired' } },
    })
    await meetings.sample()
    expect(meetings.snapshots).toEqual([])
  } finally {
    await meetings.close()
  }
})
