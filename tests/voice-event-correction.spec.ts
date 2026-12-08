import { createServer } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startRuntime } from '../../dsh-superagent-prototype/tests/fixtures/host.ts'
import { registerDeviceApi, type DeviceApiHost } from '../src/device-api.ts'
import { createEsp32Voice } from '../src/esp32-voice.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { watchInbox } from '../src/inbox.ts'
import { INBOX_KIND, inboxKind } from '../src/inbox-kind.ts'
import { ObservationTasks } from '../src/observation-tasks.ts'
import { ObservationStore } from '../src/observations.ts'
import type { SpeechAddressee } from '../src/perception.ts'
import { findSourceTime } from '../src/source-time.ts'
import { registerFactTools } from '../src/tools.ts'
import { UnitStore } from '../src/units.ts'

const household = 'oc_family'
const board = 'board-exam'
const boardEpoch = 'exam-epoch'
const captureAt = '2026-12-08T14:52:05+08:00'

async function startVoiceCorrections() {
  const host = await startRuntime()
  const runtime = host.runtime
  const inboxDir = join(host.directory, 'kairos-inbox')
  mkdirSync(join(inboxDir, 'feishu'), { recursive: true })
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, sources: {
    ...settings.sources, [INBOX_KIND]: { enabled: true, config: { dir: inboxDir, batchSize: 1, intervalSeconds: 2 } },
  } })
  const unregisterSource = runtime.sources.register(inboxKind as never)
  const inbox = runtime.context(inboxKind)
  const state = inbox.state
  const events = new EventStore(state)
  const facts = new FactStore(state)
  const units = new UnitStore(state)
  const observations = new ObservationStore(state)
  const deviceVoiceDir = join(host.directory, 'voice', 'esp32')
  mkdirSync(deviceVoiceDir, { recursive: true })
  const audioPath = join(deviceVoiceDir, 'voice-turn.wav')
  const wav = Buffer.alloc(64)
  wav.write('RIFF')
  wav.write('WAVE', 8)
  writeFileSync(audioPath, wav)
  let now = Date.parse(captureAt) - 1000
  const tasks = new ObservationTasks(state, {
    now: () => now,
    async observe() { return { summary: '小宇在写作业', verdict: 'continue', evidenceIds: [] } },
  })
  tasks.start({ goal: '观察作业', completionCondition: '作业结束', durationMinutes: 5, requestId: 'study' }, board, undefined, {
    conversation: household, sourceMessageId: 'om_study', personId: 'student', personDescription: '小宇',
    activityStartCondition: '小宇在写作业', observationEpoch: boardEpoch,
  })
  let grant = true
  const transcribeAudio = vi.fn()
  const classifySpeechAddressee = vi.fn<(transcript: string) => Promise<SpeechAddressee | undefined>>()
  const spoken: Array<{ id: string; text?: string }> = []
  const withdrawn: string[] = []
  const voice = createEsp32Voice({
    host: runtime as never, state, observations, dataDir: host.directory, timeZone: 'Asia/Hong_Kong',
    perception: { transcribeAudio, classifySpeechAddressee }, observationTasks: () => tasks,
    readDeviceHealth: async () => ({ connected: true, autonomous: true, deviceId: board, observationEpoch: boardEpoch }),
    authorizeEventCorrection: task => grant && task.device === board && task.inferred?.conversation === household,
    notify: message => { spoken.push(message) },
  })
  const unregisterTools = registerFactTools(host.ctx as never, runtime as never, facts, events, undefined, units,
    observations, undefined, undefined, {
      inboxState: state, esp32Reply: voice.reply, esp32Correction: voice.correctionTurn,
      withdrawReminder: fact => { withdrawn.push(fact.id) },
      timeContext: { timeZone: 'Asia/Hong_Kong', findOrigin: source => findSourceTime(state, observations, source) },
    })
  const controller = new AbortController()
  const watcher = watchInbox({ ctx: inbox as never, host: runtime as never, events, facts, signal: controller.signal, intervalMs: 15 })
  const routes = new Map<string, Parameters<DeviceApiHost['register']>[0]['handler']>()
  const unregisterDevice = registerDeviceApi({
    register(route) {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
  }, runtime as never, { utterance: voice.utterance, gatewayToken: 'fixture-only-token' })
  const http = createServer((req, res) => {
    const route = routes.get(req.url ?? '')
    if (route === undefined) res.writeHead(404).end()
    else void route(req, res)
  })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const address = http.address()
  if (address === null || typeof address === 'string') throw new Error('Expected a loopback port')
  const tool = (name: string, input: unknown) => host.runTool(runtime.masterId, name, input)
  function finish() {
    const agent = host.agents.get(runtime.masterId)!
    agent.status = 'idle'
    host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  }
  async function event(chatId: string, messageId: string, eventKey = 'exam') {
    writeFileSync(join(inboxDir, 'feishu', messageId + '.json'), JSON.stringify({
      id: messageId, conversation: chatId, sender: 'ou_author', chat_type: 'group', source: 'feishu',
      text: '小邓 12 月 9 日上午 9 点考试，提前提醒我。', capturedAt: '2026-12-08T13:00:00+08:00',
    }))
    await vi.waitFor(() => expect(host.deliveries.mock.calls.some(([message]) => message.text.includes(messageId))).toBe(true))
    const result = await tool('kairos_memory_apply', {
      origin: { kind: 'message', id: 'feishu:' + messageId },
      event: { eventKey, title: '小邓考试（2026-12-09）', time: '2026-12-09T09:00:00+08:00' },
      services: [{ serviceKey: 'reminder', subject: '考试', text: '准备考试', delivery: 'notify',
        dueIntent: { kind: 'before_event', minutes: 30 }, targets: ['esp32'] }],
    })
    expect(result).toMatchObject({ ok: true })
    finish()
    return result as { event: { id: string }; facts: { id: string }[] }
  }
  async function say(requestId: string, transcript: string, classification: SpeechAddressee, duringPlayback = false) {
    now = Date.parse(captureAt) + 1000
    transcribeAudio.mockResolvedValueOnce({ transcript })
    classifySpeechAddressee.mockResolvedValueOnce(classification)
    const response = await fetch('http://127.0.0.1:' + address.port + '/kairos/api/esp32/utterance', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-kairos-token': 'fixture-only-token' },
      body: JSON.stringify({ requestId, turnId: requestId, deviceId: board, audioPath, at: captureAt,
        endedAt: captureAt, observationEpoch: boardEpoch, duringPlayback }),
    })
    expect(response.status).toBe(200)
    return response.json() as Promise<{ observationId: string }>
  }
  return { event, say, tool, finish, spoken, withdrawn, revoke: () => { grant = false }, async close() {
    controller.abort()
    await watcher
    unregisterDevice()
    unregisterTools()
    unregisterSource()
    await new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections() })
    await host.stop()
  } }
}

const correction = { addressee: 'device', eventCorrection: 'reschedule' } as const
const correctionInput = { query: '考试', date: { days: 2, quote: '后天' } }

it('reschedules the original authorized Feishu event and its reminder from a foreground ESP32 correction', async () => {
  const h = await startVoiceCorrections()
  try {
    const mine = await h.event(household, 'om_exam')
    const other = await h.event('oc_other', 'om_other_exam')
    const turn = await h.say('change-exam', 'Kairos，我记错了，考试时间其实是后天。', correction)
    expect(await h.tool('kairos_voice_event_correction', correctionInput)).toMatchObject({ ok: true,
      event: { id: mine.event.id, title: '小邓考试（2026-12-10）', time: '2026-12-10T01:00:00.000Z' } })
    expect(h.withdrawn).toContain(mine.facts[0]!.id)
    expect(h.withdrawn).not.toContain(other.facts[0]!.id)
    expect(await h.tool('kairos_device_say', { replyTo: turn.observationId, text: '考试时间已改到后天。' })).toMatchObject({ ok: true })
    expect(h.spoken).toEqual([expect.objectContaining({ text: '考试时间已改到后天。' })])
    h.finish()
    await h.say('check-exam', '你有帮我把考试时间修改到后天吗？', { addressee: 'device', eventCorrection: 'status' })
    expect(await h.tool('kairos_voice_event_correction', { query: '考试' })).toMatchObject({ ok: true,
      event: { id: mine.event.id, time: '2026-12-10T01:00:00.000Z' } })
    expect(await h.tool('kairos_voice_event_correction', correctionInput)).toMatchObject({ ok: false, status: 'clarify' })
  } finally { await h.close() }
})

it('requires a unique existing event and live board authorization', async () => {
  const h = await startVoiceCorrections()
  try {
    await h.event(household, 'om_one')
    await h.event(household, 'om_two', 'second-exam')
    const transcript = 'Kairos，考试时间其实是后天。'
    await h.say('ambiguous-target', transcript, correction)
    expect(await h.tool('kairos_voice_event_correction', correctionInput)).toMatchObject({ ok: false, status: 'clarify' })
    expect(await h.tool('kairos_memory_apply', { event: { eventKey: 'exam', title: '考试后天' }, services: [] })).toMatchObject({ ok: false })
    expect(h.withdrawn).toEqual([])
    h.finish()
    await h.say('authorization-revoked', transcript, correction)
    h.revoke()
    expect(await h.tool('kairos_voice_event_correction', correctionInput)).toMatchObject({ ok: false, status: 'denied' })
    expect(h.withdrawn).toEqual([])
  } finally { await h.close() }
})

it('keeps household, playback, and uncertain speech from applying a date change', async () => {
  const h = await startVoiceCorrections()
  try {
    await h.event(household, 'om_event')
    const transcript = '考试不是明天，是后天。'
    await h.say('household', '她刚才说' + transcript, { addressee: 'household', eventCorrection: 'reschedule' })
    expect(await h.tool('kairos_voice_event_correction', correctionInput)).toMatchObject({ ok: false, status: 'clarify' })
    await h.say('board-playback', transcript, correction, true)
    expect(await h.tool('kairos_voice_event_correction', correctionInput)).toMatchObject({ ok: false, status: 'clarify' })
    h.finish()
    await h.say('unverified', transcript, { addressee: 'unknown', eventCorrection: 'reschedule' })
    expect(await h.tool('kairos_voice_event_correction', correctionInput)).toMatchObject({ ok: false, status: 'clarify' })
    expect(h.withdrawn).toEqual([])
  } finally { await h.close() }
})
