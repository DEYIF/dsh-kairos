import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startRuntime } from '@upstream-fixtures/host.ts'
import { EventStore, type EventMemory } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { watchInbox } from '../src/inbox.ts'
import { INBOX_KIND, INBOX_SEND_URL, inboxKind } from '../src/inbox-kind.ts'
import { MEMORY_KIND, memoryKind } from '../src/kind.ts'
import { watchMemory } from '../src/source.ts'
import { findSourceTime } from '../src/source-time.ts'
import { registerFactTools } from '../src/tools.ts'
import { UnitStore } from '../src/units.ts'

async function startMeetingInbox(batchSize = 1) {
  const host = await startRuntime()
  const { runtime } = host
  const root = join(host.directory, 'kairos-inbox')
  mkdirSync(join(root, 'feishu'), { recursive: true })
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, sources: {
    ...settings.sources,
    [INBOX_KIND]: { enabled: true, config: { dir: root, batchSize, intervalSeconds: 2 } },
    [MEMORY_KIND]: { enabled: true, config: {} },
  } })
  const inboxKindRegistration = runtime.sources.register(inboxKind as never)
  const memoryKindRegistration = runtime.sources.register(memoryKind as never)
  const inbox = runtime.context(inboxKind)
  const memory = runtime.context(memoryKind)
  const events = new EventStore(inbox.state)
  const facts = new FactStore(inbox.state)
  const units = new UnitStore(inbox.state)
  const toolContext = {
    inboxState: inbox.state,
    timeContext: { findOrigin: (origin: Parameters<typeof findSourceTime>[2]) => findSourceTime(inbox.state, undefined, origin) },
  }
  const unregisterTools = registerFactTools(host.ctx as never, runtime as never, facts, events, undefined, units,
    undefined, undefined, undefined, toolContext)
  const posts: { id: string; chatId?: string; userId?: string; text: string }[] = []
  const submitted = vi.spyOn(runtime.outbox, 'send')
  const destinations = () => submitted.mock.calls.map(([m]) => m.channel.address.chatId).sort()
  vi.stubEnv('KAIROS_FEISHU_SEND_TOKEN', 'fixture')
  vi.stubEnv('KAIROS_FEISHU_SEND_URL', INBOX_SEND_URL)
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    if (url !== INBOX_SEND_URL || typeof options.body !== 'string') throw new Error(`Unexpected request to ${url}`)
    posts.push(JSON.parse(options.body))
    return Response.json({ status: 'sent', messageId: 'om_result' })
  })
  vi.stubGlobal('fetch', fetch)
  const controller = new AbortController()
  const watchers = [watchInbox({ ctx: inbox as never, host: runtime as never, events, facts,
    signal: controller.signal, intervalMs: 15 })]

  const promptFor = (messageId: string) => host.deliveries.mock.calls.find(([delivery]) =>
    delivery.sessionId === runtime.masterId && delivery.text.includes(`id=${messageId})`))?.[0].text

  async function relay(chatId: string, id: string, words: string) {
    const writtenAt = '2026-11-01T01:00:00Z'
    writeFileSync(join(root, 'feishu', `${id}.json`), JSON.stringify({
      id, source: 'feishu', conversation: chatId, sender: 'ou_alice', chat_type: 'group', capturedAt: writtenAt, text: words,
    }))
    await vi.waitFor(() => expect(promptFor(id)).toBeDefined())
    return { kind: 'message', id: `feishu:${id}` } as const
  }

  const tool = (name: string, input: unknown) => host.runTool(runtime.masterId, name, input)
  const finishTurn = () => {
    const agent = host.agents.get(runtime.masterId)!
    agent.status = 'idle'
    host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  }
  const startDeliveries = () => {
    watchers.push(watchMemory({ ctx: memory as never, facts, units, host: runtime as never, principal: { feishuUserId: 'ou_owner' },
      signal: controller.signal, intervalMs: 15 }))
  }
  return { relay, promptFor, tool, facts, finishTurn, startDeliveries, posts, destinations, submitted, outbox: runtime.outbox, async close() {
    controller.abort()
    await Promise.all(watchers)
    unregisterTools()
    inboxKindRegistration()
    memoryKindRegistration()
    try { await host.stop() } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs() }
  } }
}

type MeetingInbox = Awaited<ReturnType<typeof startMeetingInbox>>

async function scheduleMeeting(inbox: MeetingInbox, chatId: string, messageId: string) {
  const origin = await inbox.relay(chatId, messageId, '五分钟后开例会，到时在群里提醒大家')
  const result = await inbox.tool('kairos_memory_apply', {
    origin,
    event: { eventKey: 'meeting:2026-11-01T01:05:00Z', title: '例会', timeIntent: { kind: 'after_source', origin, minutes: 5 } },
    services: [{ serviceKey: 'reminder', subject: '例会', text: '例会开始', delivery: 'notify',
      dueIntent: { kind: 'before_event', minutes: 0 }, targets: ['feishu'], interruptionPolicy: 'direct' }],
    fallbackChannel: { source: INBOX_KIND, thread: chatId, address: { chatId, bridgeUrl: INBOX_SEND_URL } },
  })
  expect(result).toMatchObject({ ok: true, event: { title: '例会', time: '2026-11-01T01:05:00.000Z' } })
  inbox.finishTurn()
  return { event: result.event as EventMemory, unit: result.unit as { id: string }, facts: result.facts as { id: string }[] }
}

it('retains separate source groups for simultaneous meetings and blocks public delivery', async () => {
  const inbox = await startMeetingInbox()
  try {
    const first = await scheduleMeeting(inbox, 'oc_observation', 'om_meeting1')
    const second = await scheduleMeeting(inbox, 'oc_ordinary', 'om_meeting2')
    expect(first.event.id).not.toBe(second.event.id)

    inbox.startDeliveries()
    await vi.waitFor(async () => {
      await inbox.outbox.sent()
      expect(inbox.destinations()).toEqual(['oc_observation', 'oc_ordinary'])
      expect(inbox.submitted.mock.calls.map(([m]) => inbox.outbox.status(m.id))).toEqual(['dropped', 'dropped'])
    })
    expect(inbox.posts).toEqual([])
  } finally {
    await inbox.close()
  }
})

it('only finds the meeting from the Feishu group that asks about it', async () => {
  const inbox = await startMeetingInbox()
  try {
    const first = await scheduleMeeting(inbox, 'oc_observation', 'om_meeting1')
    const second = await scheduleMeeting(inbox, 'oc_ordinary', 'om_meeting2')
    const lookup = async (chatId: string, messageId: string) => {
      const origin = await inbox.relay(chatId, messageId, '今天的例会几点？')
      const result = await inbox.tool('kairos_event_list', { query: '例会', origin })
      expect(result).toMatchObject({ ok: true })
      inbox.finishTurn()
      return (result.events as EventMemory[]).map(event => event.id)
    }
    expect(await lookup('oc_observation', 'om_lookup1')).toEqual([first.event.id])
    expect(await lookup('oc_ordinary', 'om_lookup2')).toEqual([second.event.id])
  } finally {
    await inbox.close()
  }
})

it('finds the group’s meeting when two same-group messages arrive together', async () => {
  const inbox = await startMeetingInbox(4)
  try {
    const { event } = await scheduleMeeting(inbox, 'oc_observation', 'om_meeting1')
    await Promise.all([
      inbox.relay('oc_observation', 'om_question1', '我们什么时候开例会？'),
      inbox.relay('oc_observation', 'om_question2', '能查一下刚才的会议吗？'),
    ])
    expect(inbox.promptFor('om_question1')).toContain('id=om_question2)')
    expect(await inbox.tool('kairos_event_list', { query: '例会' })).toMatchObject({ ok: true, events: [{ id: event.id }] })
  } finally {
    await inbox.close()
  }
})

it('only lets a Feishu group rebuild or cancel its own confirmed meeting Unit', async () => {
  const inbox = await startMeetingInbox()
  try {
    const legacy = await inbox.tool('kairos_memory_apply', {
      event: { eventKey: 'legacy-meeting', title: '存量例会' },
      services: [{ serviceKey: 'reminder', subject: '存量例会', text: '会议开始', delivery: 'notify', dueAt: '2026-11-01T01:05:00Z' }],
      fallbackChannel: { source: INBOX_KIND, thread: 'oc_legacy', address: { chatId: 'oc_legacy', bridgeUrl: INBOX_SEND_URL } },
    })
    expect(legacy).toMatchObject({ ok: true })
    const legacyUnit = legacy.unit as { id: string }
    const first = await scheduleMeeting(inbox, 'oc_observation', 'om_meeting1')
    const second = await scheduleMeeting(inbox, 'oc_ordinary', 'om_meeting2')

    const origin = await inbox.relay('oc_observation', 'om_cancel1', '例会不用提醒了')
    expect(await inbox.tool('kairos_unit_cancel', { unitId: second.unit.id })).toMatchObject({ ok: false })
    expect(await inbox.tool('kairos_unit_cancel', { unitId: legacyUnit.id })).toMatchObject({ ok: false })
    expect(await inbox.tool('kairos_unit_rebuild', { eventId: second.event.id, services: [], origin })).toMatchObject({ ok: false })
    expect(await inbox.tool('kairos_unit_rebuild', { eventId: (legacy.event as EventMemory).id, services: [], origin })).toMatchObject({ ok: false })
    expect(await inbox.tool('kairos_unit_rebuild', { eventId: first.event.id, services: [], origin })).toMatchObject({ ok: true })
    expect(await inbox.tool('kairos_unit_cancel', { unitId: first.unit.id, origin })).toMatchObject({ ok: true })
    inbox.finishTurn()

    inbox.startDeliveries()
    await vi.waitFor(async () => {
      await inbox.outbox.sent()
      expect(inbox.destinations()).toEqual(['oc_legacy', 'oc_ordinary'])
      expect(inbox.posts).toEqual([])
    })
  } finally {
    await inbox.close()
  }
})

it('finds and links only unlinked work from the meeting’s Feishu group', async () => {
  const inbox = await startMeetingInbox()
  try {
    const first = await scheduleMeeting(inbox, 'oc_observation', 'om_meeting1')
    const second = await scheduleMeeting(inbox, 'oc_ordinary', 'om_meeting2')
    const previous = (subject: string, chatId: string, messageId: string) => {
      const work = { subject, text: '准备例会资料', source: { chatId, messageId },
        channel: { source: INBOX_KIND, thread: 'owner_dm', address: { userId: 'ou_owner' } } }
      return inbox.facts.record(work)
    }
    const own = previous('整理报名名单', 'oc_observation', 'om_signup')
    const foreign = previous('核对场地清单', 'oc_ordinary', 'om_venue')
    await inbox.relay('oc_observation', 'om_link1', '把报名名单关联到这场例会')

    expect(await inbox.tool('kairos_fact_link_event', { factId: foreign.id, eventId: first.event.id })).toMatchObject({ ok: false })
    expect(await inbox.tool('kairos_fact_link_event', { factId: own.id, eventId: second.event.id })).toMatchObject({ ok: false })
    expect(await inbox.tool('kairos_fact_link_event', { factId: own.id, eventId: first.event.id })).toMatchObject({
      ok: true, fact: { id: own.id, eventId: first.event.id },
    })
    expect(inbox.promptFor('om_link1')).toContain(own.id)
    expect(inbox.promptFor('om_link1')).not.toContain(foreign.id)
  } finally {
    await inbox.close()
  }
})

it('keeps a reminder scoped to its source group without sending it to any group', async () => {
  const inbox = await startMeetingInbox()
  try {
    const origin = await inbox.relay('oc_observation', 'om_meeting1', '五分钟后开例会，到时在群里提醒大家')
    expect(await inbox.tool('kairos_memory_apply', {
      origin,
      event: { eventKey: 'meeting:origin', title: '例会', timeIntent: { kind: 'after_source', origin, minutes: 5 } },
      services: [{ serviceKey: 'reminder', subject: '例会', text: '例会开始', delivery: 'notify',
        dueIntent: { kind: 'before_event', minutes: 0 }, audience: 'origin_thread', interruptionPolicy: 'direct',
        channels: [{ source: INBOX_KIND, thread: 'oc_ordinary', address: { chatId: 'oc_ordinary', bridgeUrl: INBOX_SEND_URL } }] }],
    })).toMatchObject({ ok: true })
    expect(await inbox.tool('kairos_event_list', { origin })).toMatchObject({
      ok: true, events: [{ source: { chatId: 'oc_observation', messageId: 'om_meeting1' } }],
    })
    inbox.finishTurn()

    inbox.startDeliveries()
    await vi.waitFor(async () => {
      await inbox.outbox.sent()
      expect(inbox.destinations()).toEqual(['oc_observation'])
      expect(inbox.posts).toEqual([])
    })
  } finally {
    await inbox.close()
  }
})

it('reschedules only the group’s meeting when the Router updates the Event first', async () => {
  const inbox = await startMeetingInbox()
  try {
    const first = await scheduleMeeting(inbox, 'oc_observation', 'om_meeting1')
    const second = await scheduleMeeting(inbox, 'oc_ordinary', 'om_meeting2')
    const origin = await inbox.relay('oc_observation', 'om_reschedule1', '例会改为十分钟后开始')
    const update = {
      eventKey: 'meeting:2026-11-01T01:05:00Z', title: '例会',
      timeIntent: { kind: 'after_source', origin, minutes: 10 },
    }
    expect(await inbox.tool('kairos_event_upsert', update)).toMatchObject({
      ok: true, event: { id: first.event.id, time: '2026-11-01T01:10:00.000Z' },
    })
    expect(await inbox.tool('kairos_event_upsert', {
      ...update, links: [{ relation: 'mentions', toEventId: second.event.id }],
    })).toMatchObject({ ok: false })
    inbox.finishTurn()

    const otherOrigin = await inbox.relay('oc_ordinary', 'om_lookup2', '例会现在几点？')
    expect(await inbox.tool('kairos_event_list', { origin: otherOrigin })).toMatchObject({
      ok: true, events: [{ id: second.event.id, time: '2026-11-01T01:05:00.000Z' }],
    })
  } finally {
    await inbox.close()
  }
})

it('only lists and cancels individual reminders from the Feishu group that asked', async () => {
  const inbox = await startMeetingInbox()
  try {
    const legacy = inbox.facts.record({ subject: '旧提醒', text: '旧提醒' })
    const first = await scheduleMeeting(inbox, 'oc_observation', 'om_meeting1')
    const second = await scheduleMeeting(inbox, 'oc_ordinary', 'om_meeting2')
    const ownReminder = first.facts[0]!
    const foreignReminder = second.facts[0]!
    await inbox.relay('oc_observation', 'om_list1', '看看例会的提醒，只取消本群的提醒')

    const listed = await inbox.tool('kairos_fact_list', {})
    expect(listed.ok).toBe(true)
    expect((listed.facts as { id: string }[]).map(fact => fact.id)).toEqual([ownReminder.id])
    expect(await inbox.tool('kairos_fact_cancel', { id: foreignReminder.id })).toMatchObject({ ok: false })
    expect(await inbox.tool('kairos_fact_cancel', { id: legacy.id })).toMatchObject({ ok: false })
    expect(await inbox.tool('kairos_fact_cancel', { id: ownReminder.id })).toMatchObject({
      ok: true, fact: { id: ownReminder.id, status: 'cancelled' },
    })
  } finally {
    await inbox.close()
  }
})

it('keeps the meeting in its Feishu group when its reminder goes to the owner DM', async () => {
  const inbox = await startMeetingInbox()
  try {
    const origin = await inbox.relay('oc_observation', 'om_meeting1', '五分钟后开例会，到时私聊提醒我')
    const result = await inbox.tool('kairos_memory_apply', {
      origin,
      event: { eventKey: 'meeting:owner', title: '例会', timeIntent: { kind: 'after_source', origin, minutes: 5 } },
      services: [{ serviceKey: 'reminder', subject: '例会', text: '例会开始', delivery: 'notify',
        dueIntent: { kind: 'before_event', minutes: 0 }, audience: 'owner_private', interruptionPolicy: 'direct', targets: ['feishu'] }],
    })
    expect(result).toMatchObject({ ok: true })
    inbox.finishTurn()

    const lookup = await inbox.relay('oc_observation', 'om_lookup1', '例会是几点？')
    expect(await inbox.tool('kairos_event_list', { origin: lookup, query: '例会' })).toMatchObject({
      ok: true, events: [{ id: (result.event as EventMemory).id, source: { chatId: 'oc_observation', messageId: 'om_meeting1' } }],
    })
    inbox.finishTurn()

    inbox.startDeliveries()
    await vi.waitFor(async () => {
      await inbox.outbox.sent()
      expect(inbox.posts.map(({ chatId, userId }) => ({ chatId, userId }))).toEqual([{ chatId: undefined, userId: 'ou_owner' }])
    })
    expect(inbox.outbox.status(inbox.posts[0]!.id)).toBe('sent')
  } finally {
    await inbox.close()
  }
})
