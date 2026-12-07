import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startRuntime } from '../../dsh-superagent-prototype/tests/fixtures/host.ts'
import { ConversationMemory, type StandingAgreement } from '../src/conversation-memory.ts'
import { ConversationObservation, registerConversationObservationTools } from '../src/conversation-observation.ts'
import { watchInbox, type InboxMessage } from '../src/inbox.ts'
import { INBOX_KIND, INBOX_SEND_URL, inboxKind } from '../src/inbox-kind.ts'
import { ObservationTasks } from '../src/observation-tasks.ts'

const group = 'oc_observation'
const device = 'board-test'
const original = '阿远对柚子说，以后浇花时托盘积水就提醒先放下水壶。'
const activity = '柚子现在开始浇水了。'
const terms = { activity: '浇花', condition: '托盘积水', response: '请先放下水壶' }

async function startConversation(conflictTimeout?: 'pause' | 'keep_original') {
  const host = await startRuntime()
  const { runtime } = host
  const directory = join(host.directory, 'kairos-inbox')
  mkdirSync(join(directory, 'feishu'), { recursive: true })
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    [INBOX_KIND]: { enabled: true, config: { dir: directory, batchSize: 1, intervalSeconds: 2 } },
  } })
  const disposeSource = runtime.sources.register(inboxKind as never)
  const inbox = runtime.context(inboxKind)
  const memory = new ConversationMemory(inbox.state)
  let now = Date.now()
  const enabledAt = now - 1_000
  let workflow: ConversationObservation
  const withdrawn: string[] = []
  const tasks = new ObservationTasks(inbox.state, {
    now: () => now,
    observe: async () => ({ summary: '已开始浇水，托盘积水', activity: 'started', intervention: 'detected',
      verdict: 'continue', evidenceIds: [], observedAt: new Date(now).toISOString() }),
    resolveInferred: async task => workflow.resolvePlan(task),
    dispatchIntervention() {},
    withdrawIntervention: id => { withdrawn.push(id) },
  })
  const posts: { id: string; chatId?: string; text: string }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url !== INBOX_SEND_URL || typeof init.body !== 'string') throw new Error('Unexpected HTTP boundary in conversation fixture')
    posts.push(JSON.parse(init.body))
    return new Response(null, { status: 204 })
  }))
  const authorization = {
    authorize(message: { sender?: string; capturedAt?: string }, operation?: string) {
      if (Date.parse(message.capturedAt ?? '') < enabledAt) return false
      if (operation === 'agreement:arbitrate' || operation === 'attribution:correct') return message.sender === 'ou_resolver'
      if (operation?.startsWith('agreement:')) return message.sender === 'ou_maker' || message.sender === 'ou_other_maker'
      return true
    },
  }
  const publishTools = () => {
    workflow = new ConversationObservation({
      conversation: group, device, inbox: inbox as never, memory, tasks: () => tasks, ...authorization,
      ...(conflictTimeout === undefined ? {} : { conflictTimeout, conflictTimeoutMs: 20_000 }),
      now: () => now, assessStart: async () => true,
      assessPlan: async ({ agreements }) => ({ agreementId: agreements[0]?.id }),
    }, runtime as never)
    return registerConversationObservationTools(host.ctx as never, runtime.masterId, workflow)
  }
  let disposeTools = publishTools()
  const controller = new AbortController()
  const watching = watchInbox({
    ctx: inbox as never, host: runtime as never, intervalMs: 15, signal: controller.signal,
    conversation: { id: group, prepare: (...args) => workflow.prepare(...args) },
  })
  const tool = (name: string, input: unknown) => host.runTool(runtime.masterId, name, { input })
  const remember = (input: unknown) => tool('kairos_conversation_remember', input)
  const observe = (input: unknown) => tool('kairos_conversation_observe', input)
  function finish() {
    const agent = host.agents.get(runtime.masterId)!
    agent.status = 'idle'
    host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  }
  const messages = new Map<string, InboxMessage>()
  async function relay(messageId: string, text: string, sender = 'ou_maker', conversation = group, timestamp = now) {
    const message: InboxMessage = { id: messageId, source: 'feishu', conversation, sender, chatType: 'group',
      capturedAt: new Date(timestamp).toISOString(), text }
    messages.set(messageId, message)
    writeFileSync(join(directory, 'feishu', messageId + '.json'), JSON.stringify({ ...message, chat_type: 'group' }))
    await vi.waitFor(() => expect(host.deliveries.mock.calls.some(([call]) => call.text.includes('id=' + messageId + ')'))).toBe(true))
    return [{ messageId, quote: text }]
  }
  async function person(messageId: string, name: string, evidence: { messageId: string; quote: string }[]) {
    const result = await remember({ kind: 'person', messageId, person: { name, evidence } })
    expect(result).toMatchObject({ ok: true })
    return (result.person as { id: string }).id
  }
  async function turn(messageId: string, evidence: { messageId: string; quote: string }[], speaker: string | null, subject: string | null) {
    return remember({ kind: 'turn', messageId, turn: { messageId, speaker: speaker === null ? null : { personId: speaker, evidence },
      addressee: null, mentioned: [], activitySubject: subject === null ? null : { personId: subject, evidence } } })
  }
  async function agreement() {
    const messageId = 'om_original'
    const evidence = await relay(messageId, original)
    const maker = await person(messageId, '阿远', evidence)
    const subject = await person(messageId, '柚子', evidence)
    expect(await turn(messageId, evidence, maker, subject)).toMatchObject({ ok: true })
    const result = await remember({ kind: 'agreement', change: { kind: 'create', messageId, evidence, subjectPersonId: subject, ...terms } })
    expect(result).toMatchObject({ status: 'applied' })
    finish()
    return { agreement: result.agreement as StandingAgreement, maker, subject }
  }
  async function challenge(agreement: StandingAgreement, subject: string) {
    const messageId = 'om_challenge'
    const evidence = await relay(messageId, '阿雁对柚子说，以后浇花托盘积水时提醒继续浇。', 'ou_other_maker')
    const challenger = await person(messageId, '阿雁', evidence)
    expect(await turn(messageId, evidence, challenger, subject)).toMatchObject({ ok: true })
    expect(await remember({ kind: 'agreement', change: {
      kind: 'create', messageId, evidence, subjectPersonId: subject, ...terms, response: '继续浇',
    } })).toMatchObject({ status: 'conflict' })
    await runtime.outbox.sent()
    const notice = posts.find(post => post.id.startsWith('kairos-conversation-clarify:'))!
    expect(notice).toMatchObject({ chatId: group, text: expect.stringContaining(evidence[0]!.quote) })
    finish()
    return { challenger, conflictId: notice.id.slice('kairos-conversation-clarify:'.length), agreement }
  }
  async function startActivity(messageId: string, subject: string) {
    const evidence = await relay(messageId, activity)
    await turn(messageId, evidence, null, subject)
    const result = await observe({ kind: 'start', messageId, quote: activity, personId: subject,
      goal: '陪柚子浇花', activityStartCondition: '柚子正在浇水', completionCondition: '柚子放下水壶' })
    expect(result).toMatchObject({ ok: true, taskId: expect.any(String) })
    finish()
    return result.taskId as string
  }
  async function authorizeDecision(messageId: string, text: string) {
    const evidence = await relay(messageId, text, 'ou_resolver')
    const resolver = await person(messageId, '阿冰', evidence)
    await turn(messageId, evidence, resolver, null)
  }
  return { remember, observe, finish, relay, agreement, challenge, person, turn, tasks, withdrawn, posts,
    relayText: (messageId: string) => host.deliveries.mock.calls.find(([call]) => call.text.includes('id=' + messageId + ')'))?.[0].text,
    startActivity, authorizeDecision, outbox: runtime.outbox,
    advance: (ms: number) => { now += ms },
    async replayAfterRestart(messageId: string) {
      finish()
      disposeTools()
      disposeTools = publishTools()
      const requestId = 'replay:' + messageId
      const prompt = workflow.prepare(requestId, [messages.get(messageId)!], [])
      await runtime.sessions.prompt(runtime.masterId, requestId, prompt, 'queue')
    },
    async close() {
      controller.abort()
      await watching
      disposeTools()
      disposeSource()
      try { await host.stop() } finally { vi.unstubAllGlobals() }
    } }
}

it('reports capture progress on replay and distinguishes a new group message from the running observation', async () => {
  const h = await startConversation()
  try {
    const { subject } = await h.agreement()
    const messageId = 'om_activity_status'
    const evidence = await h.relay(messageId, activity)
    await h.turn(messageId, evidence, null, subject)
    const input = { kind: 'start', messageId, quote: activity, personId: subject,
      goal: '陪柚子浇花', activityStartCondition: '柚子正在浇水', completionCondition: '柚子放下水壶' }
    const accepted = await h.observe(input)
    expect(accepted).toMatchObject({ ok: true, taskId: expect.any(String), replayed: false,
      progress: { phase: 'awaiting_visual_confirmation', recordedRounds: 0, detectedRounds: 0, reminder: 'none' } })
    await h.tasks.tick()
    expect(await h.observe(input)).toMatchObject({ ok: true, taskId: accepted.taskId, replayed: true,
      progress: { phase: 'sampling', recordedRounds: 1, detectedRounds: 1, reminder: 'queued' } })
    h.finish()

    const newMessageId = 'om_new_activity_status'
    const nextEvidence = await h.relay(newMessageId, activity)
    expect(h.relayText(newMessageId)).toContain('kairos_conversation_observe({input:{kind:"start"')
    expect(h.relayText(newMessageId)).toContain('"sourceMessageId":"om_activity_status"')
    expect(h.relayText(newMessageId)).toContain('"phase":"sampling"')
    await h.turn(newMessageId, nextEvidence, null, subject)
    const repeated = await h.observe({ ...input, messageId: newMessageId })
    expect(repeated).toMatchObject({ ok: false,
      reason: expect.stringContaining('设备已有持续感知任务'),
      current: { sourceMessageId: messageId, phase: 'sampling', recordedRounds: 1 } })
  } finally { await h.close() }
})

it('leaves an established rule unchanged when its attributed maker uses a sender outside the binding permissions', async () => {
  const h = await startConversation()
  try {
    const { agreement, maker, subject } = await h.agreement()
    const messageId = 'om_unauthorized_revoke'
    const evidence = await h.relay(messageId, '阿远说取消给柚子的浇花提醒。', 'ou_guest')
    expect(await h.turn(messageId, evidence, maker, subject)).toMatchObject({ ok: true })
    expect(await h.remember({ kind: 'agreement', change: { kind: 'revoke', agreementId: agreement.id, messageId, evidence } }))
      .toMatchObject({ status: 'unverified' })
    h.finish()
    const sourceId = 'om_start'
    const startEvidence = await h.relay(sourceId, activity)
    await h.turn(sourceId, startEvidence, null, subject)
    expect(await h.observe({ kind: 'start', messageId: sourceId, quote: activity, personId: subject,
      goal: '陪柚子浇花', activityStartCondition: '柚子正在浇水', completionCondition: '柚子放下水壶' }))
      .toMatchObject({ ok: true, taskId: expect.any(String) })
  } finally {
    await h.close()
  }
})

it('withdraws old reminder versions and replays an authorized amendment only once', async () => {
  const h = await startConversation()
  try {
    const { agreement, maker, subject } = await h.agreement()
    const taskId = await h.startActivity('om_activity_amend', subject)
    await h.tasks.tick()
    const old = h.tasks.get(taskId)?.incident
    expect(old).toMatchObject({ agreementRevision: '1' })

    const messageId = 'om_amend'
    const evidence = await h.relay(messageId, '阿远说，把柚子的浇花约定改成托盘积水时提醒她端走托盘。')
    await h.turn(messageId, evidence, maker, subject)
    const amendment = { kind: 'agreement', change: { kind: 'amend', messageId, evidence, agreementId: agreement.id,
      ...terms, response: '请端走托盘' } }
    expect(await h.remember(amendment)).toMatchObject({ status: 'applied', agreement: { id: agreement.id, revision: 2 } })
    expect(h.withdrawn).toEqual([old!.id])
    await h.replayAfterRestart(messageId)
    expect(await h.remember(amendment)).toMatchObject({ status: 'duplicate', agreement: { id: agreement.id, revision: 2 } })
    h.finish()
    h.advance(31_000)
    await h.tasks.tick()
    expect(h.tasks.get(taskId)?.inferred?.intervention).toMatchObject({ agreementRevision: '2', speech: '请端走托盘' })

    const revoke = 'om_revoke'
    const revocation = await h.relay(revoke, '阿远说，今后取消柚子浇花的这个提醒。')
    await h.turn(revoke, revocation, maker, subject)
    expect(await h.remember({ kind: 'agreement', change: { kind: 'revoke', agreementId: agreement.id,
      messageId: revoke, evidence: revocation,
    } })).toMatchObject({ status: 'applied', agreement: { id: agreement.id, status: 'revoked', revision: 3 } })
    expect(h.tasks.get(taskId)?.status).toBe('cancelled')
  } finally {
    await h.close()
  }
})

it('applies the winning alternative for one running activity and keeps the standing rule for the next activity', async () => {
  const h = await startConversation()
  try {
    const { agreement, subject } = await h.agreement()
    const first = await h.startActivity('om_first_activity', subject)
    const { conflictId } = await h.challenge(agreement, subject)
    await h.tasks.tick()
    expect(h.tasks.get(first)?.incident).toBeUndefined()
    const text = '我是阿冰，只有这次按阿雁的继续浇方案。'
    await h.authorizeDecision('om_once', text)
    expect(await h.observe({ kind: 'resolve_conflict', conflictId, messageId: 'om_once', quote: text,
      decision: { kind: 'once', taskId: first } })).toMatchObject({ ok: true })
    h.finish()
    h.advance(31_000)
    await h.tasks.tick()
    expect(h.tasks.get(first)?.inferred?.intervention?.speech).toBe('继续浇')
    h.tasks.stop(first)
    const second = await h.startActivity('om_second_activity', subject)
    await h.tasks.tick()
    expect(h.tasks.get(second)?.inferred?.intervention?.speech).toBe(terms.response)
  } finally {
    await h.close()
  }
})

it('closes a timed-out proposal using the configured original rule and reports it to its group', async () => {
  const h = await startConversation('keep_original')
  try {
    const { agreement, subject } = await h.agreement()
    const { conflictId } = await h.challenge(agreement, subject)
    h.advance(21_000)
    const text = '我是阿冰，确认采用新方案。'
    await h.authorizeDecision('om_too_late', text)
    expect(await h.observe({ kind: 'resolve_conflict', conflictId, messageId: 'om_too_late', quote: text,
      decision: { kind: 'accept_proposal' } })).toMatchObject({ ok: false })
    h.finish()
    const task = await h.startActivity('om_after_timeout', subject)
    await h.tasks.tick()
    expect(h.tasks.get(task)?.inferred?.intervention?.speech).toBe(terms.response)
    await h.outbox.sent()
    expect(h.posts.filter(post => post.id === 'kairos-conversation-clarify-timeout:' + conflictId))
      .toEqual([expect.objectContaining({ chatId: group, text: expect.stringContaining('超时') })])
  } finally {
    await h.close()
  }
})

it('lets the authorized original-group resolver confirm a proposal from a different maker', async () => {
  const h = await startConversation()
  try {
    const { agreement, subject } = await h.agreement()
    const { challenger, conflictId } = await h.challenge(agreement, subject)
    const messageId = 'om_accept'
    const text = '我是阿冰。确认采用阿雁的继续浇方案。'
    const evidence = await h.relay(messageId, text, 'ou_resolver')
    const resolver = await h.person(messageId, '阿冰', evidence)
    await h.turn(messageId, evidence, resolver, null)
    expect(await h.observe({ kind: 'resolve_conflict', messageId, quote: text, conflictId,
      decision: { kind: 'accept_proposal' } })).toMatchObject({ ok: true,
      agreement: { revision: 1, makerPersonId: challenger, subjectPersonId: subject, response: '继续浇' },
    })
  } finally {
    await h.close()
  }
})

it('stops the active observation and withdraws its reminder when the source activity subject is corrected', async () => {
  const h = await startConversation()
  try {
    const { subject } = await h.agreement()
    const taskId = await h.startActivity('om_activity_to_correct', subject)
    await h.tasks.tick()
    h.advance(31_000)
    await h.tasks.tick()
    const pending = h.tasks.get(taskId)?.incident
    expect(pending).toMatchObject({ id: expect.any(String) })
    const unauthorized = {
      kind: 'correct', targetMessageId: 'om_activity_to_correct', quote: '刚才没有人在浇水。',
      role: 'activitySubject', attribution: null,
    }
    await h.relay('om_unauthorized_correction', unauthorized.quote, 'ou_guest')
    expect(await h.remember({ ...unauthorized, messageId: 'om_unauthorized_correction' })).toMatchObject({ ok: false })
    h.finish()
    await h.relay('om_cross_group_correction', unauthorized.quote, 'ou_resolver', 'oc_another')
    expect(await h.remember({ ...unauthorized, messageId: 'om_cross_group_correction' })).toMatchObject({ ok: false })
    expect(h.tasks.get(taskId)?.status).toBe('active')
    expect(h.withdrawn).toHaveLength(0)
    h.finish()
    const messageId = 'om_correction'
    const message = '我是阿冰，刚才是阿雁在浇水。柚子只是转述。'
    const evidence = await h.relay(messageId, message, 'ou_resolver')
    const actual = await h.person(messageId, '阿雁', evidence)
    const correction = {
      kind: 'correct', messageId, targetMessageId: 'om_activity_to_correct', quote: message,
      role: 'activitySubject', attribution: { personId: actual, evidence },
    }
    expect(await h.remember({ ...correction, quote: '伪造的原话' })).toMatchObject({ ok: false })
    expect(await h.remember(correction)).toMatchObject({ ok: true, turn: {
      messageId: 'om_activity_to_correct', activitySubject: { personId: actual },
    } })
    expect(h.tasks.get(taskId)?.status).toBe('cancelled')
    expect(h.withdrawn).toEqual([pending!.id])
    expect(await h.remember(correction)).toMatchObject({ ok: true })
    expect(h.withdrawn).toHaveLength(1)
  } finally {
    await h.close()
  }
})
