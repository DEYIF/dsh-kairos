import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConversationMemory, type ConversationMessage, type StandingAgreementChange } from '../src/conversation-memory.ts'
import { registerConversationMemoryTools } from '../src/conversation-memory-tools.ts'
import { JsonState } from '../src/data.ts'

const group = 'oc_household'
const directories: string[] = []

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { force: true, recursive: true })
})

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-conversation-'))
  directories.push(directory)
  const path = join(directory, 'state.json')
  return { path, memory: new ConversationMemory(new JsonState(path)) }
}

function quote(message: ConversationMessage, excerpt = message.text) {
  return { messageId: message.id, quote: excerpt }
}

function message(id: string, text: string, conversation = group): ConversationMessage {
  return { id, text, conversation }
}

describe('conversation memory', () => {
  it('preserves semantic role evidence and unknowns through restart, with multiple listeners', () => {
    const { path, memory } = setup()
    const mother = memory.upsertPerson(group, { name: '佳颖', relationship: '小满的妈妈' }, 'console-1')!
    const father = memory.upsertPerson(group, { name: '明远', aliases: ['小满爸爸'] }, 'console-2')!
    const grandpa = memory.upsertPerson(group, { name: '外公' }, 'console-3')!
    const source = message('rule-1', '我是佳颖。明远、外公，小满收拾手工台的时候，等剪刀合起来再把工具箱给他。')
    const other = message('cross-group', '小满是谁？', 'oc_other')
    const child = memory.recordPerson(group, { name: '小满', evidence: [quote(source, '小满收拾手工台')] }, [source])!
    expect(memory.recordPerson(group, { name: '小满', evidence: [quote(other)] }, [source, other])).toBeUndefined()
    expect(memory.recordPerson(group, { name: '小满', evidence: [quote(source, '小满收拾手工台')] }, [source])?.id).toBe(child.id)
    expect(memory.searchPeople('oc_other', '小满')).toEqual([])
    expect(memory.searchPeople(group, '小满爸爸').map(person => person.id)).toEqual([father.id])

    const speaker = { personId: mother.id, evidence: [quote(source, '我是佳颖')] }
    const addressee = [
      { personId: father.id, evidence: [quote(source, '明远、外公')] },
      { personId: grandpa.id, evidence: [quote(source, '明远、外公')] },
    ]
    const activitySubject = { personId: child.id, evidence: [quote(source, '小满收拾手工台')] }
    const unknown = memory.recordTurn(group, {
      messageId: source.id, speaker: { personId: child.id, evidence: [quote(other)] }, addressee,
      mentioned: [activitySubject], activitySubject,
    }, [source, other])
    expect(unknown).toMatchObject({ text: source.text, speaker: null, addressee, mentioned: [activitySubject], activitySubject })

    const reopened = new ConversationMemory(new JsonState(path))
    reopened.recordTurn(group, { messageId: source.id, speaker, addressee: null, mentioned: [] }, [source])
    reopened.recordTurn(group, { messageId: source.id, speaker: activitySubject, addressee: null, mentioned: [] }, [source])
    expect(reopened.turn(group, source.id)).toMatchObject({ speaker, addressee, mentioned: [activitySubject], activitySubject })
    expect(reopened.turn('oc_other', source.id)).toBeUndefined()
  })

  it('requires an exact quotation of the relevant message when attributing a person', () => {
    const { memory } = setup()
    const person = memory.upsertPerson(group, { name: '小林' }, 'console-1')!
    const first = message('m1', '我是小林')
    const second = message('m2', '我下午去准备食材')
    for (const evidence of [[quote(first)], [quote(second, '不存在于本轮原话的内容')]]) {
      const turn = memory.recordTurn(group, {
        messageId: second.id, speaker: { personId: person.id, evidence }, addressee: null, mentioned: [],
      }, [first, second])
      expect(turn?.speaker).toBeNull()
    }
    const speaker = { personId: person.id, evidence: [quote(first), quote(second, '我下午')] }
    expect(memory.recordTurn(group, {
      messageId: second.id, speaker, addressee: null, mentioned: [],
    }, [first, second])?.speaker).toEqual(speaker)
  })

  it('replays revisions safely and leaves a competing rule or other speaker’s edit for confirmation', () => {
    const { memory, path } = setup()
    const maker = memory.upsertPerson(group, { name: '秦宁' }, 'console-1')!
    const other = memory.upsertPerson(group, { name: '吴杨' }, 'console-2')!
    const child = memory.upsertPerson(group, { name: '楚楚' }, 'console-3')!
    const addMessage = (id: string, text: string, personId: string) => {
      const source = message(id, text)
      memory.recordTurn(group, { messageId: id, speaker: { personId, evidence: [quote(source)] }, addressee: null, mentioned: [] }, [source])
      return source
    }
    const initial = addMessage('m1', '我是秦宁。楚楚做手工时，剪刀开着就提醒她合上。', maker.id)
    const create: StandingAgreementChange = {
      kind: 'create', subjectPersonId: child.id, messageId: initial.id, evidence: [quote(initial)],
      activity: '做手工', condition: '剪刀开着', response: '提醒合上剪刀',
    }
    const created = memory.applyAgreement(group, create, [initial])
    expect(created).toMatchObject({ status: 'applied', agreement: { revision: 1, makerPersonId: maker.id } })
    if (created.status !== 'applied') throw new Error('expected a new agreement')
    const { id } = created.agreement

    const counter = addMessage('m2', '我是吴杨。楚楚做手工时，剪刀开着就提醒她先放回盒里。', other.id)
    const counterSource = { messageId: counter.id, evidence: [quote(counter)] }
    expect(memory.applyAgreement(group, { ...create, ...counterSource, response: '提醒放回盒里' }, [counter]))
      .toMatchObject({ status: 'conflict', agreements: [{ id, revision: 1 }] })
    expect(memory.applyAgreement(group, { kind: 'revoke', agreementId: id, ...counterSource }, [counter]))
      .toMatchObject({ status: 'conflict', agreements: [{ id, revision: 1 }] })

    const update = addMessage('m3', '我是秦宁，以后是整理工具时提醒楚楚确认剪刀是否合好了。', maker.id)
    expect(memory.applyAgreement(group, {
      kind: 'amend', agreementId: id, messageId: update.id, evidence: [quote(update)],
      activity: '整理工具', condition: '剪刀开着', response: '提醒确认剪刀是否合好',
    }, [update])).toMatchObject({ status: 'applied', agreement: { id, revision: 2 } })
    const stop = addMessage('m4', '我是秦宁。楚楚关于整理工具的约定以后取消。', maker.id)
    expect(memory.applyAgreement(group, { kind: 'revoke', agreementId: id, messageId: stop.id, evidence: [quote(stop)] }, [stop]))
      .toMatchObject({ status: 'applied', agreement: { id, revision: 3, status: 'revoked' } })

    const reopened = new ConversationMemory(new JsonState(path))
    expect(reopened.applyAgreement(group, create, [initial]))
      .toMatchObject({ status: 'duplicate', agreement: { id, revision: 3, status: 'revoked' } })
    expect(reopened.agreementHistory(group, id).map(item => item.messageId)).toEqual(['m1', 'm3', 'm4'])
    expect(reopened.agreement('oc_other', id)).toBeUndefined()
  })

  it('limits manual person entry to direct master turns and the configured group', async () => {
    const { memory } = setup()
    const tools = new Map<string, { execute(args: unknown, execution: unknown): unknown }>()
    function register(tool: Record<string, unknown>) {
      const name = String(tool.name)
      tools.set(name, tool as unknown as { execute(args: unknown, execution: unknown): unknown })
      return () => { tools.delete(name) }
    }
    const agent = { id: 'master', ctx: { tools: { register } } }
    const off = registerConversationMemoryTools({ on: () => undefined, agents: { get: () => agent } }, { masterId: agent.id }, memory, () => group)
    const execute = (name: string, args: unknown, kind: string, agentId = agent.id) => tools.get(`kairos_conversation_person_${name}`)!.execute(args, {
      agent: { id: agentId, session: { snapshotEvents: () => [
        { type: 'turn/start' }, { type: 'user/message', data: { id: 'console-1', source: { kind, rpcId: 'rpc-1' } } },
      ] } },
    })
    const input = { name: '小方', description: '家里负责照看植物', appearance: '常穿蓝色围裙' }
    expect(await execute('upsert', input, 'dsh-superagent')).toMatchObject({ ok: false })
    expect(await execute('upsert', input, 'user', 'worker')).toMatchObject({ ok: false })
    expect(memory.people(group)).toEqual([])
    expect(await execute('upsert', input, 'user')).toMatchObject({ ok: true, person: input })
    expect(await execute('list', { label: '小方' }, 'user')).toMatchObject({ ok: true, people: [input] })
    expect(memory.people('oc_other')).toEqual([])
    off()
  })
})
