import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ConversationMemory } from '../src/conversation-memory.ts'
import { JsonState } from '../src/data.ts'
import type { DeviceApiHost } from '../src/device-api.ts'
import { ObservationTasks, type ObservationIntervention } from '../src/observation-tasks.ts'
import { registerIdentityCorrectionApi, registerPeoplePanelApi } from '../src/people-panel-api.ts'

it('shows the speaker and camera presence independently and withholds conflicting names', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'kairos-multimodal-identity-'))
  const state = new JsonState(join(folder, 'memory.json'))
  const memory = new ConversationMemory(state)
  const group = 'oc_household_test'
  const child = memory.upsertPerson(group, { name: '小宇' }, 'child')!
  const mother = memory.upsertPerson(group, { name: '林岚' }, 'mother')!
  const grandmother = memory.upsertPerson(group, { name: '周琴' }, 'grandmother')!
  const queued: ObservationIntervention[] = []
  let now = Date.parse('2026-12-08T19:30:00+08:00')
  const tasks = new ObservationTasks(state, {
    now: () => now,
    resolveInferred: task => task.inferred,
    async observe() {
      return { summary: '小宇拿手机', verdict: 'continue', evidenceIds: [], activity: 'started', intervention: 'detected',
        observedAt: new Date(now).toISOString(), presentPeople: [{ personId: grandmother.id, bindingId: 'grandmother-face', modality: 'face' }] }
    },
    dispatchIntervention(_task, entry) { queued.push(entry) },
  })
  const task = tasks.start({ requestId: 'homework', goal: '观察作业', completionCondition: '作业完成', durationMinutes: 15,
    intervalSeconds: 5 }, 'board', undefined, {
    conversation: group, sourceMessageId: 'start', personId: child.id, personDescription: '小宇', activityStartCondition: '开始写作业',
    recipientRole: '陪伴的人',
    roleAssignment: { personId: mother.id, label: '陪伴的人', evidence: { messageId: 'speech', quote: '我来接手' }, speakerObservationId: 'speech' },
    intervention: { agreementId: 'phone', agreementRevision: '1', condition: '拿手机', speech: '林岚，请提醒小宇休息',
      recipientPersonId: mother.id, identityObservationId: 'speech' },
  })
  now += 1000
  function record(id: string, transcript: string, conflict = false) {
    return tasks.recordSpeech(task.id, 'board', {
      observationId: id, transcript, capturedAt: new Date(now - 5).toISOString(), endedAt: new Date(now).toISOString(),
      speakerHints: [
        { personId: mother.id, bindingId: 'mother-voice', modality: 'voice' },
        ...(conflict ? [{ personId: grandmother.id, modality: 'text' as const, quote: '我是周琴' }] : []),
      ],
    })
  }
  expect(record('separate', '我来接手')).toBe(true)
  expect(record('speech', '我是周琴，我来接手', true)).toBe(true)
  await tasks.tick()
  const routes: Parameters<DeviceApiHost['register']>[0][] = []
  const server = createServer((req, res) => {
    const route = routes.find(item => item.path === req.url)
    if (route !== undefined) void route.handler(req, res)
    else res.writeHead(404).end()
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Panel fixture was not listening')
    const webServer = { host: address.address, port: address.port, register: (definition: typeof routes[number]) => {
      routes.push(definition)
      return () => undefined
    } }
    registerPeoplePanelApi(webServer, memory, () => group, () => tasks)
    registerIdentityCorrectionApi(webServer, memory, () => group, () => tasks)
    const base = 'http://127.0.0.1:' + address.port
    const headers = { 'X-Kairos-Request': '1' }
    const response = await fetch(base + '/kairos/api/people', { headers })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      currentIdentity: {
        presence: [{ personId: grandmother.id, name: '周琴' }],
        speech: expect.arrayContaining([
          expect.objectContaining({ observationId: 'separate', speaker: expect.objectContaining({ status: 'identified', personId: mother.id }) }),
          expect.objectContaining({ observationId: 'speech', transcript: '我是周琴，我来接手', speaker: expect.objectContaining({ status: 'conflict' }) }),
        ]),
      },
      people: expect.arrayContaining([expect.objectContaining({ id: child.id, pendingActivityRole: {
        label: '陪伴的人', reason: '当次说话人证据冲突',
      } })]),
    })
    expect(queued).toEqual([])
    const correct = (origin: string, personId: string) => fetch(base + '/kairos/api/identity-correction', {
      method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: task.id, observationId: 'speech', personId }),
    })
    expect((await correct('https://external.invalid', grandmother.id)).status).toBe(403)
    expect((await correct(base, 'someone-outside-the-household')).status).toBe(404)
    expect((await correct(base, grandmother.id)).status).toBe(204)
    expect(await (await fetch(base + '/kairos/api/people', { headers })).json()).toMatchObject({
      people: expect.arrayContaining([expect.objectContaining({
        id: grandmother.id, currentActivityRole: expect.objectContaining({ label: '陪伴的人' }),
      })]),
      currentIdentity: { speech: expect.arrayContaining([expect.objectContaining({
        observationId: 'speech', identityChange: 'identity_corrected', speaker: expect.objectContaining({ personId: grandmother.id }),
      })]) },
    })
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    rmSync(folder, { recursive: true, force: true })
  }
})

it('revokes an identity-dependent queued reminder and keeps actual playback in history', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'kairos-identity-revocation-'))
  try {
    const state = new JsonState(join(folder, 'memory.json'))
    const group = 'oc_household_test'
    const dispatched: ObservationIntervention[] = []
    const withdrawn: string[] = []
    const played = new Set<string>()
    let now = Date.parse('2026-12-08T19:30:00+08:00')
    const tasks = new ObservationTasks(state, {
      now: () => now,
      resolveInferred: task => task.inferred,
      async observe() {
        return { summary: '小宇继续拿手机', verdict: 'continue', evidenceIds: [], activity: 'started', intervention: 'detected',
          observedAt: new Date(now).toISOString() }
      },
      dispatchIntervention(_task, entry) { dispatched.push(entry) },
      withdrawIntervention(id) { withdrawn.push(id) },
      playbackReceipt: id => played.has(id) ? 'played' : undefined,
    })
    const task = tasks.start({ requestId: 'homework', goal: '观察作业', completionCondition: '作业完成', durationMinutes: 15,
      intervalSeconds: 5 }, 'board', undefined, {
      conversation: group, sourceMessageId: 'start-2', personId: 'child', personDescription: '小宇', activityStartCondition: '开始写作业',
      recipientRole: '陪伴的人',
      roleAssignment: { personId: 'mother', label: '陪伴的人', evidence: { messageId: 'speaker', quote: '我来接手' }, speakerObservationId: 'speaker' },
      intervention: { agreementId: 'phone', agreementRevision: '1', condition: '拿手机', speech: '林岚，请提醒小宇休息',
        recipientPersonId: 'mother', identityObservationId: 'speaker' },
    })
    now += 1000
    tasks.recordSpeech(task.id, 'board', {
      observationId: 'speaker', transcript: '我是林岚，我来接手', capturedAt: new Date(now - 5).toISOString(),
      endedAt: new Date(now).toISOString(), speakerHints: [
        { personId: 'mother', bindingId: 'voice-mother', modality: 'voice' },
        { personId: 'mother', modality: 'text', quote: '我是林岚' },
      ],
    })
    await tasks.tick()
    const first = dispatched[0]!
    expect(await tasks.authorizeIntervention(first.id, 'board', 20_000)).toBe(true)
    tasks.invalidateBinding(group, { personId: 'mother', bindingId: 'voice-mother', modality: 'voice' })
    expect(withdrawn).toEqual([first.id])
    expect(await tasks.authorizeIntervention(first.id, 'board', 20_000)).toBe(false)
    now += 1000
    await tasks.tick()
    const second = dispatched[1]!
    expect(second.id).not.toBe(first.id)
    expect(await tasks.authorizeIntervention(second.id, 'board', 20_000)).toBe(true)
    played.add(second.id)
    expect(tasks.correctSpeaker(group, task.id, 'speaker', 'grandmother')).toBe(true)
    expect(tasks.identityHistory(group)).toEqual([
      expect.objectContaining({ id: second.id, actualPlayback: 'played', identityChange: 'identity_corrected' }),
      expect.objectContaining({ id: first.id, actualPlayback: 'withdrawn', identityChange: 'binding_removed' }),
    ])
    expect(withdrawn).toEqual([first.id])
  } finally { rmSync(folder, { recursive: true, force: true }) }
})

it('discards an observation result that was in flight when its speaker was corrected', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'kairos-identity-race-'))
  try {
    const state = new JsonState(join(folder, 'memory.json'))
    const group = 'oc_household_test'
    const pending = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let now = Date.parse('2026-12-08T19:30:00+08:00')
    const tasks = new ObservationTasks(state, {
      now: () => now,
      resolveInferred: task => task.inferred,
      async observe() {
        started.resolve()
        await pending.promise
        return { summary: '推理已读取旧归属', verdict: 'continue', evidenceIds: [], activity: 'started', intervention: 'detected',
          observedAt: new Date(now).toISOString() }
      },
    })
    const task = tasks.start({ requestId: 'homework', goal: '观察作业', completionCondition: '作业完成', durationMinutes: 15 }, 'board', undefined, {
      conversation: group, sourceMessageId: 'start-3', personId: 'child', personDescription: '小宇', activityStartCondition: '开始写作业',
      roleAssignment: { personId: 'mother', label: '陪伴的人', evidence: { messageId: 'speaker', quote: '我来接手' }, speakerObservationId: 'speaker' },
    })
    now += 1000
    tasks.recordSpeech(task.id, 'board', {
      observationId: 'speaker', transcript: '我来接手', capturedAt: new Date(now - 5).toISOString(),
      endedAt: new Date(now).toISOString(), speakerHints: [{ personId: 'mother', bindingId: 'voice-mother', modality: 'voice' }],
    })
    const watching = tasks.tick()
    await started.promise
    expect(tasks.correctSpeaker(group, task.id, 'speaker', 'grandmother')).toBe(true)
    pending.resolve()
    await watching
    expect(tasks.get(task.id)?.evidence).toEqual([])
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
