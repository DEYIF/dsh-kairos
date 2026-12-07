import { describe, expect, it, vi } from 'vitest'
import { ConversationMemory } from '../src/conversation-memory.ts'
import { ConversationObservation } from '../src/conversation-observation.ts'
import type { OutboundMessage, SourceContextLike } from '../src/contracts.ts'
import type { InboxMessage } from '../src/inbox.ts'
import { ObservationTasks } from '../src/observation-tasks.ts'

const conversation = 'oc_household'
const masterId = 'master'
const device = 'family-camera'

function setup() {
  let time = Date.parse('2026-12-04T10:00:00+08:00')
  const data = new Map<string, unknown>()
  const state: SourceContextLike['state'] = {
    get: <T>(key: string) => data.get(key) as T | undefined,
    set(key, value) {
      if (value === undefined) data.delete(key)
      else data.set(key, value)
    },
    keys: prefix => [...data.keys()].filter(key => key.startsWith(prefix)),
  }
  const notify = vi.fn<(message: OutboundMessage) => void>()
  const inbox: SourceContextLike = {
    state, notify, deployment: { stateDir: '' }, ready: Promise.resolve(), configured: () => true,
    config: () => undefined, report() {}, receive: () => 'stored',
    threads: { get: () => undefined, describe() {} }, tickets: { get: () => undefined, open: () => [] },
    triggers: { get: () => undefined, latest: () => undefined },
  }
  const observe = vi.fn(async () => ({ summary: '活动在进行', verdict: 'continue' as const, evidenceIds: ['observation-1'] }))
  const tasks = new ObservationTasks(state, { now: () => time, observe })
  const memory = new ConversationMemory(state)
  const assessStart = vi.fn<NonNullable<ConstructorParameters<typeof ConversationObservation>[0]['assessStart']>>()
    .mockResolvedValue(true)
  const assessPlan = vi.fn<NonNullable<ConstructorParameters<typeof ConversationObservation>[0]['assessPlan']>>()
    .mockImplementation(async ({ agreements }) => ({ agreementId: agreements[0]?.id }))
  const workflow = new ConversationObservation({ memory, conversation, device, inbox, now: () => time, tasks: () => tasks, assessStart, assessPlan }, {
    masterId, sessions: { promptedId: requestId => `relay:${requestId}`, async prompt() {} },
  })

  function message(id: string, text: string, chat = conversation, age = 0): InboxMessage {
    return {
      id, text, conversation: chat, source: 'feishu', chatType: 'group', sender: 'ou_shared_account',
      capturedAt: new Date(time - age).toISOString(),
    }
  }

  function relay(fresh: InboxMessage, recent: InboxMessage[] = []) {
    workflow.prepare(fresh.id, [fresh], recent)
    return (agentId = masterId, form = 'relay') => ({
      agent: { id: agentId, session: { snapshotEvents: () => [
        { type: 'turn/start' }, { type: 'user/message', data: { id: `relay:${fresh.id}`, source: { kind: 'dsh-superagent', form } } },
      ] } },
    })
  }

  const adult = memory.upsertPerson(conversation, { name: '阿远' }, 'console-1')!
  const child = memory.upsertPerson(conversation, { name: '柚子', appearance: '黄色围裙' }, 'console-2')!
  const neighbor = memory.upsertPerson(conversation, { name: '阿雁' }, 'console-3')!

  async function commitAgreement() {
    const original = message('agreement', '我是阿远。以后柚子浇花时，水流到花盆托盘便提醒先关水壶。')
    const execution = relay(original)()
    const evidence = [{ messageId: original.id, quote: original.text }]
    await workflow.review({ kind: 'turn', messageId: original.id, turn: {
      messageId: original.id, speaker: { personId: adult.id, evidence }, addressee: null, mentioned: [],
      activitySubject: { personId: child.id, evidence },
    } }, execution)
    expect(await workflow.review({ kind: 'agreement', change: {
      kind: 'create', messageId: original.id, evidence, subjectPersonId: child.id,
      activity: '浇花', condition: '水开始流入花盆托盘', response: '请先关水壶。',
    } }, execution)).toMatchObject({ status: 'applied' })
    return memory.agreements(conversation)[0]!
  }

  function planFor(start: InboxMessage, agreementId?: string) {
    return {
      kind: 'start' as const, messageId: start.id, quote: '柚子现在该浇花了', personId: child.id, agreementId,
      goal: '陪柚子浇花', activityStartCondition: '柚子正用水壶给花盆浇水', completionCondition: '柚子放下水壶并离开',
    }
  }

  function attributeStart(source: InboxMessage, execution: ReturnType<ReturnType<typeof relay>>) {
    return workflow.review({ kind: 'turn', messageId: source.id, turn: {
      messageId: source.id, speaker: null, addressee: null, mentioned: [],
      activitySubject: { personId: child.id, evidence: [{ messageId: source.id, quote: '柚子现在该浇花了' }] },
    } }, execution)
  }

  return {
    adult, child, neighbor, tasks, memory, notify, observe, assessStart, assessPlan, workflow, message, relay, commitAgreement, planFor, attributeStart,
    advance: (ms: number) => { time += ms },
  }
}

describe('conversation-driven observation', () => {
  it('admits only a live group relay and starts once from a supported activity subject', async () => {
    const { child, tasks, workflow, message, relay, commitAgreement, planFor, attributeStart, memory, observe, advance } = setup()
    const agreement = await commitAgreement()
    const start = message('begin', '柚子现在该浇花了。')
    const execution = relay(start)
    const plan = planFor(start, agreement.id)
    expect(await workflow.change(plan, execution())).toMatchObject({ ok: false })
    expect(await attributeStart(start, execution('worker'))).toMatchObject({ ok: false })
    expect(await attributeStart(start, execution(masterId, 'notice'))).toMatchObject({ ok: false })

    const outOfScope = message('unrelated', start.text, 'oc_other')
    expect(await attributeStart(outOfScope, relay(outOfScope)())).toMatchObject({ ok: false })
    const stale = message('stale', start.text, conversation, 6 * 60_000)
    const staleExecution = relay(stale)()
    await attributeStart(stale, staleExecution)
    expect(await workflow.change(planFor(stale, agreement.id), staleExecution)).toMatchObject({ ok: false })

    expect(await attributeStart(start, execution())).toMatchObject({ ok: true, turn: { speaker: null, activitySubject: { personId: child.id } } })
    expect(await workflow.change({ ...plan, quote: '虚构的原话' }, execution())).toMatchObject({ ok: false })
    expect(await workflow.change(plan, execution())).toMatchObject({ ok: true })
    expect(await workflow.change(plan, execution())).toMatchObject({ ok: true })
    const [task] = tasks.list()
    expect(tasks.list()).toHaveLength(1)
    expect(task).toMatchObject({ device, status: 'active', inferred: { sourceMessageId: start.id, personId: child.id, agreementId: agreement.id } })
    expect(JSON.stringify(memory.turn(conversation, start.id))).not.toContain('ou_shared_account')
    expect(observe).not.toHaveBeenCalled()

    advance(1_000)
    const stop = message('stop', '先不用观察浇花了。')
    expect(await workflow.change({ kind: 'stop', messageId: stop.id, quote: stop.text, taskId: task!.id }, relay(stop)()))
      .toMatchObject({ ok: true })
    expect(tasks.get(task!.id)?.status).toBe('cancelled')
  })

  it('leaves the camera idle when the conversation does not establish an imminent activity', async () => {
    const { child, assessPlan, tasks, workflow, message, relay, commitAgreement, planFor } = setup()
    const agreement = await commitAgreement()
    const recent = message('plan', '我们先讨论一下下周怎么安排浇花。')
    const source = message('future', '下周轮到柚子浇花时，托盘里有水就提醒她先关水壶。')
    const execution = relay(source, [recent])()
    const quote = '下周轮到柚子浇花时'
    await workflow.review({ kind: 'turn', messageId: source.id, turn: {
      messageId: source.id, speaker: null, addressee: null, mentioned: [],
      activitySubject: { personId: child.id, evidence: [{ messageId: source.id, quote }] },
    } }, execution)
    assessPlan.mockResolvedValue(undefined)
    const plan = { ...planFor(source, agreement.id), quote }
    expect(await workflow.change({ ...plan, quote: '柚子已经拿起了水壶' }, execution)).toMatchObject({ ok: false })
    expect(assessPlan).not.toHaveBeenCalled()
    const result = await workflow.change(plan, execution)

    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('开始该活动') })
    expect(assessPlan).toHaveBeenCalledOnce()
    expect(assessPlan).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'start', message: source.text, context: [recent.text], personName: child.name, goal: plan.goal,
    }))
    expect(tasks.list()).toEqual([])
  })

  it('uses the independently matched standing agreement when the Router proposes an ad hoc paraphrase', async () => {
    const { assessPlan, tasks, workflow, message, relay, commitAgreement, planFor, attributeStart } = setup()
    const agreement = await commitAgreement()
    const source = message('begin', '柚子现在该浇花了。托盘有水记得关水壶。')
    const execution = relay(source)()
    await attributeStart(source, execution)
    const candidate = { condition: '托盘看起来有水', speech: '暂时把水停一下。' }
    expect(await workflow.change({ ...planFor(source), service: candidate }, execution)).toMatchObject({ ok: true })

    expect(assessPlan).toHaveBeenCalledWith(expect.objectContaining({
      agreements: [{ id: agreement.id, activity: agreement.activity, condition: agreement.condition }],
    }))
    const task = tasks.list()[0]!
    expect(task.inferred?.agreementId).toBe(agreement.id)
    expect(workflow.resolvePlan({ ...task, inferred: task.inferred! })?.intervention).toMatchObject({
      agreementId: agreement.id, agreementRevision: '1', condition: agreement.condition, speech: agreement.response,
    })
  })

  it('rejects a standing agreement when the proposal reverses the speaker and activity subject', async () => {
    const { adult, child, assessStart, workflow, memory, message, relay } = setup()
    const text = '我是阿远。柚子，你以后给花盆补水时，托盘开始积水就先放下水壶。'
    const first = message('original-role', text)
    const second = message('reversed-role', text)
    const reviewFor = async (source: InboxMessage, reverse: boolean) => {
      const execution = relay(source)()
      const evidence = [{ messageId: source.id, quote: source.text }]
      await workflow.review({ kind: 'turn', messageId: source.id, turn: {
        messageId: source.id, speaker: { personId: reverse ? child.id : adult.id, evidence },
        addressee: { personId: reverse ? adult.id : child.id, evidence }, mentioned: [],
      } }, execution)
      return workflow.review({ kind: 'agreement', change: {
        kind: 'create', messageId: source.id, evidence, subjectPersonId: adult.id,
        activity: '给花盆补水', condition: '托盘开始积水', response: '请先放下水壶。',
      } }, execution)
    }

    expect(await reviewFor(first, false)).toMatchObject({ status: 'unverified' })
    expect(assessStart).not.toHaveBeenCalled()

    assessStart.mockResolvedValue(false)
    expect(await reviewFor(second, true)).toMatchObject({ status: 'unverified' })
    expect(assessStart).toHaveBeenCalledOnce()
    expect(assessStart).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'agreement', message: text, personName: adult.name,
    }))
    expect(memory.agreements(conversation)).toEqual([])
  })

  it('asks the same group about a semantic conflict and pauses reminders until the maker confirms', async () => {
    const { adult, child, neighbor, tasks, workflow, message, relay, commitAgreement, planFor, attributeStart, notify, advance } = setup()
    const agreement = await commitAgreement()
    const start = message('begin', '柚子现在该浇花了。')
    const execution = relay(start)()
    await attributeStart(start, execution)
    await workflow.change(planFor(start, agreement.id), execution)
    const initial = tasks.list()[0]!
    const task = { ...initial, inferred: initial.inferred! }
    expect(workflow.resolvePlan(task)?.intervention).toMatchObject({ agreementId: agreement.id, speech: '请先关水壶。' })

    advance(1_000)
    const counter = message('counter', '我是阿雁。柚子以后给盆栽补水，托盘积了水也让她继续浇。')
    const counterExecution = relay(counter)()
    const evidence = [{ messageId: counter.id, quote: counter.text }]
    await workflow.review({ kind: 'turn', messageId: counter.id, turn: {
      messageId: counter.id, speaker: { personId: neighbor.id, evidence }, addressee: null, mentioned: [],
      activitySubject: { personId: child.id, evidence },
    } }, counterExecution)
    expect(await workflow.review({ kind: 'agreement', conflictsWith: [agreement.id], change: {
      kind: 'create', messageId: counter.id, evidence, subjectPersonId: child.id,
      activity: '给盆栽补水', condition: '托盘积水', response: '继续浇',
    } }, counterExecution)).toMatchObject({ status: 'conflict' })
    expect(notify).toHaveBeenCalledOnce()
    const notice = notify.mock.calls[0]![0]
    expect(notice).toMatchObject({ kind: 'notice', channel: { thread: conversation, address: { chatId: conversation } } })
    expect(notice.text).toContain('请确认')
    expect(workflow.resolvePlan(task)?.intervention).toBeUndefined()

    const choice = {
      kind: 'resolve_conflict' as const, conflictId: notice.id.replace('kairos-conversation-clarify:', ''), keepAgreementId: agreement.id,
      messageId: counter.id, quote: counter.text,
    }
    expect(await workflow.change(choice, counterExecution)).toMatchObject({ ok: false })
    const confirmation = message('confirmation', '我是阿远，还是按我原来那条办。')
    const confirmationExecution = relay(confirmation)()
    await workflow.review({ kind: 'turn', messageId: confirmation.id, turn: {
      messageId: confirmation.id, speaker: { personId: adult.id, evidence: [{ messageId: confirmation.id, quote: '我是阿远' }] },
      addressee: null, mentioned: [],
    } }, confirmationExecution)
    expect(await workflow.change({ ...choice, messageId: confirmation.id, quote: confirmation.text }, confirmationExecution))
      .toMatchObject({ ok: true })
    expect(workflow.resolvePlan(task)?.intervention).toMatchObject({ agreementId: agreement.id })
  })

  it('honors a temporary exception for one task and resumes the rule for the next activity', async () => {
    const { adult, tasks, workflow, message, relay, commitAgreement, planFor, attributeStart, advance, memory } = setup()
    const agreement = await commitAgreement()
    const start = message('begin', '柚子现在该浇花了。')
    const execution = relay(start)()
    await attributeStart(start, execution)
    await workflow.change(planFor(start, agreement.id), execution)
    const initial = tasks.list()[0]!
    const task = { ...initial, inferred: initial.inferred! }

    advance(1_000)
    const exception = message('exception', '我是阿远。这盆缺水特别严重，这次托盘沾水先不用提醒。')
    const exceptionExecution = relay(exception)()
    const request = { kind: 'exception' as const, messageId: exception.id, quote: exception.text, taskId: task.id }
    expect(await workflow.change(request, exceptionExecution)).toMatchObject({ ok: false })
    await workflow.review({ kind: 'turn', messageId: exception.id, turn: {
      messageId: exception.id, speaker: { personId: adult.id, evidence: [{ messageId: exception.id, quote: '我是阿远' }] },
      addressee: null, mentioned: [],
    } }, exceptionExecution)
    expect(await workflow.change(request, exceptionExecution)).toMatchObject({ ok: true })
    expect(workflow.resolvePlan(task)?.intervention).toBeUndefined()
    expect(memory.agreement(conversation, agreement.id)).toEqual(agreement)

    tasks.stop(task.id)
    advance(1_000)
    const next = message('next', '柚子现在该浇花了。')
    const nextExecution = relay(next)()
    await attributeStart(next, nextExecution)
    await workflow.change(planFor(next, agreement.id), nextExecution)
    const current = tasks.list().find(item => item.status === 'active')!
    expect(workflow.resolvePlan({ ...current, inferred: current.inferred! })?.intervention).toMatchObject({ agreementId: agreement.id })
  })
})
