import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ConversationMemory } from '../src/conversation-memory.ts'
import { JsonState } from '../src/data.ts'
import type { DeviceApiHost } from '../src/device-api.ts'
import { ObservationTasks } from '../src/observation-tasks.ts'
import { registerPeoplePanelApi } from '../src/people-panel-api.ts'

it('shows only the authorized household’s standing agreements as their status and original wording change', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-agreements-panel-'))
  const memory = new ConversationMemory(new JsonState(join(directory, 'state.json')))
  const conversation = 'oc_household'
  const otherConversation = 'oc_other'
  let binding: string | undefined = conversation

  const evidenceFrom = (group: string, id: string, text: string, personId: string) => {
    const message = { id, conversation: group, text }
    const evidence = [{ messageId: id, quote: text }]
    memory.recordTurn(group, { messageId: id, speaker: { personId, evidence }, addressee: null, mentioned: [] }, [message])
    return { message, evidence }
  }
  const createAgreement = (group: string, name: string, text: string) => {
    const person = memory.upsertPerson(group, { name }, 'workbench')!
    const { message, evidence } = evidenceFrom(group, 'om_create', text, person.id)
    const result = memory.applyAgreement(group, {
      kind: 'create', messageId: message.id, evidence, subjectPersonId: person.id,
      activity: '用电脑学习', condition: '玩手机', response: '请先放下手机',
    }, [message])
    if (result.status !== 'applied') throw new Error('Test agreement was not created')
    return { person, agreement: result.agreement, evidence }
  }

  let route: Parameters<DeviceApiHost['register']>[0] | undefined
  const server = createServer((req, res) => {
    if (route?.path === req.url) void route.handler(req, res)
    else res.writeHead(404).end()
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server is not listening')
    registerPeoplePanelApi({ host: address.address, port: address.port, register: definition => {
      route = definition
      return () => undefined
    } }, memory, () => binding)
    const url = 'http://127.0.0.1:' + address.port + '/kairos/api/people'
    const headers = { 'X-Kairos-Request': '1' }
    const read = async () => {
      const response = await fetch(url, { headers })
      expect(response.status).toBe(200)
      return (await response.json()).standingAgreements
    }

    createAgreement(otherConversation, '另一家人', '另一家人的约定')
    expect(await read()).toEqual([])
    const { person, agreement, evidence } = createAgreement(conversation, '小邓', '小邓在用电脑学习的时候不允许玩手机')
    expect(await read()).toEqual([expect.objectContaining({
      id: agreement.id, revision: 1, status: 'active', subjectPersonName: '小邓',
      activity: '用电脑学习', condition: '玩手机', response: '请先放下手机', evidence,
    })])

    const amended = evidenceFrom(conversation, 'om_amend', '玩手机时请提醒先放到书包里', person.id)
    memory.applyAgreement(conversation, {
      kind: 'amend', agreementId: agreement.id, messageId: amended.message.id, evidence: amended.evidence,
      activity: '用电脑学习', condition: '玩手机', response: '请把手机放到书包里',
    }, [amended.message])
    expect(await read()).toEqual([expect.objectContaining({
      id: agreement.id, revision: 2, status: 'active', response: '请把手机放到书包里', evidence: amended.evidence,
    })])

    const revoked = evidenceFrom(conversation, 'om_revoke', '取消用电脑学习时的手机约定', person.id)
    memory.applyAgreement(conversation, {
      kind: 'revoke', agreementId: agreement.id, messageId: revoked.message.id, evidence: revoked.evidence,
    }, [revoked.message])
    expect(await read()).toEqual([expect.objectContaining({
      id: agreement.id, revision: 3, status: 'revoked', evidence: revoked.evidence,
    })])
    expect((await fetch(url, { headers: { ...headers, Origin: 'https://external.invalid' } })).status).toBe(403)
    binding = undefined
    expect((await fetch(url, { headers })).status).toBe(403)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
})

it('shows authorized household names, aliases and the original relationship quote on the local workbench', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-people-panel-'))
  const memory = new ConversationMemory(new JsonState(join(directory, 'state.json')))
  const conversation = 'oc_household'
  let binding: string | undefined = conversation
  const mother = memory.upsertPerson(conversation, { name: '林岚', aliases: ['岚岚'] }, 'workbench-1')!
  const child = memory.upsertPerson(conversation, { name: '小宇' }, 'workbench-2')!
  memory.upsertPerson('oc_other', { name: '李达' }, 'workbench-3')
  const quote = '林岚是小宇的妈妈。'
  const messageId = 'om_relationship'
  const evidence = [{ messageId, quote }]
  memory.recordRelationship(conversation, { personId: mother.id, relatedPersonId: child.id, label: '妈妈' }, messageId,
    evidence, [{ id: messageId, conversation, text: quote }])
  let route: Parameters<DeviceApiHost['register']>[0] | undefined
  const server = createServer((req, res) => {
    if (route?.path === req.url) void route.handler(req, res)
    else res.writeHead(404).end()
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server is not listening')
    registerPeoplePanelApi({ host: address.address, port: address.port, register: definition => {
      route = definition
      return () => undefined
    } }, memory, () => binding)
    const url = `http://127.0.0.1:${address.port}/kairos/api/people`
    const headers = { 'X-Kairos-Request': '1' }
    const response = await fetch(url, { headers })
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.people).toHaveLength(2)
    expect(result.people).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '林岚', aliases: ['岚岚', '小宇的妈妈'], relationships: [
        expect.objectContaining({ personName: '林岚', relatedPersonName: '小宇', label: '妈妈', evidence }),
      ] }),
      expect.objectContaining({ name: '小宇' }),
    ]))
    expect((await fetch(url, { headers: { ...headers, Origin: 'https://external.invalid' } })).status).toBe(403)
    expect((await fetch(url)).status).toBe(403)
    binding = undefined
    expect((await fetch(url, { headers })).status).toBe(403)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
})

it('shows the current activity role on the recipient’s person card and clears it when the activity ends', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-role-panel-'))
  const state = new JsonState(join(directory, 'state.json'))
  const memory = new ConversationMemory(state)
  const tasks = new ObservationTasks(state, { observe: async () => ({ verdict: 'unknown', summary: '暂无', evidenceIds: [] }) })
  const conversation = 'oc_household'
  const child = memory.upsertPerson(conversation, { name: '小宇' }, 'workbench-1')!
  const mother = memory.upsertPerson(conversation, { name: '林岚' }, 'workbench-2')!
  const recipientRole = '陪小宇写作业的人'
  const plan = { requestId: 'workbench', goal: '写作业', completionCondition: '作业写完', durationMinutes: 20 }
  const inferred = {
    conversation, sourceMessageId: 'om_activity', personId: child.id,
    personDescription: '小宇', activityStartCondition: '开始写作业', recipientRole,
  }
  let route: Parameters<DeviceApiHost['register']>[0] | undefined
  const server = createServer((req, res) => {
    if (route?.path === req.url) void route.handler(req, res)
    else res.writeHead(404).end()
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server is not listening')
    registerPeoplePanelApi({ host: address.address, port: address.port, register: definition => {
      route = definition
      return () => undefined
    } }, memory, () => conversation, () => tasks)
    const read = async () => {
      const response = await fetch('http://127.0.0.1:' + address.port + '/kairos/api/people', { headers: { 'X-Kairos-Request': '1' } })
      expect(response.status).toBe(200)
      return (await response.json()).people
    }
    const pending = tasks.start(plan, 'device', undefined, inferred)
    expect(await read()).toContainEqual(expect.objectContaining({
      id: child.id, pendingActivityRole: { label: recipientRole, reason: '缺少足以确认受话人的活动证据' },
    }))

    tasks.stop(pending.id)
    const evidence = { messageId: 'om_role', quote: '今天小宇的妈妈陪他写作业' }
    const started = tasks.start(plan, 'device', undefined, {
      ...inferred, sourceMessageId: evidence.messageId, roleAssignment: { label: recipientRole, personId: mother.id, evidence },
    })
    expect(await read()).toContainEqual(expect.objectContaining({
      id: mother.id, currentActivityRole: { label: recipientRole, evidence },
    }))

    tasks.stop(started.id)
    tasks.start(plan, 'device-other', undefined, {
      ...inferred, conversation: 'oc_other', roleAssignment: { label: '另一家的角色', personId: mother.id, evidence },
    })
    const people = await read()
    expect(people).not.toContainEqual(expect.objectContaining({ currentActivityRole: expect.anything() }))
    expect(people).not.toContainEqual(expect.objectContaining({ pendingActivityRole: expect.anything() }))
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
})
