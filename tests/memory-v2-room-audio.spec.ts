import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeviceApiHost } from '../src/device-api.ts'
import { registerMemoryRoomAudio } from '../src/memory-v2/control.ts'
import { withdrawMemoryEvidence } from '../src/memory-v2/correction.ts'
import type { SemanticExtractor } from '../src/memory-v2/extractor.ts'
import { NativeIngress } from '../src/memory-v2/native.ts'
import { InvalidRoomWavError, resolveRoomAddressee, transcribeRoomAudio } from '../src/memory-v2/room-audio.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { SourceAccess } from '../src/memory-v2/source-access.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import type { PerceptionProvider } from '../src/perception.ts'

const scopeId = 'home'
const roomSource = 'registered-room-mic'
const purpose = 'family-assistance'
const speakerKey = 'guard-voice'
const addresseeKey = 'first-child-voice'
const secondKey = 'second-child-voice'
const endpointId = 'room-mic'
const roomRoute = { source: 'room-dialogue', endpointId, speakerKey, addresseeKey } as const
const transcript = '苗苗，以后在这个房间做功课时，先做完再开视频。'
const followUp = '还有，你做作业的时候别看娱乐视频。'
const acknowledgement = '我知道了。'
const speaker = 'guardian'
const first = 'first-child'
const second = 'second-child'

let store: MemoryStore | undefined
afterEach(() => { store?.close(); store = undefined })

function monoWav() {
  const sampleBytes = 3200
  const wav = Buffer.alloc(44 + sampleBytes)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16_000, 24)
  wav.writeUInt32LE(32_000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(sampleBytes, 40)
  wav.writeInt16LE(100, 46)
  return wav
}

function conversation(id: string, previous?: string): Record<string, string> {
  return { 'x-kairos-conversation-id': id, ...(previous ? { 'x-kairos-previous-event-id': previous } : {}) }
}

type Transcribe = NonNullable<PerceptionProvider['transcribeAudio']>
type RoomRoute = Parameters<DeviceApiHost['register']>[0]

function setup(transcribe = vi.fn<Transcribe>(async () => ({ transcript })), enrolled = [first, second], addressed = false) {
  const db = store = new MemoryStore(':memory:')
  const runtime = new MemoryRuntime(db, 'active')
  const extractor = vi.fn<SemanticExtractor>(async () => ({ intents: [], facts: [] }))
  const native = new NativeIngress(runtime, extractor)
  const access = new SourceAccess(db, (source, endpoint) => native.credentialBinding(source, endpoint))
  const now = Date.now()
  const capturedFrom = now - 3000
  const capturedTo = capturedFrom + 100
  db.putScope({ id: scopeId, kind: 'household', timeZone: 'Asia/Hong_Kong' })
  for (const personId of [speaker, first, second]) db.putPerson({ scopeId, id: personId })
  const approvalAt = now - 60 * 60_000
  db.appendEvidence({ scopeId, id: 'permission', externalId: 'permission', sourceKey: 'trusted-setup', kind: 'confirmation', receivedAt: approvalAt })
  native.bind({ source: 'room-dialogue', scopeId, endpointId, sourceKey: roomSource, purpose, timeZone: 'Asia/Hong_Kong',
    peopleBySender: { [speakerKey]: speaker, [addresseeKey]: first, [secondKey]: second },
    ...(addressed && { addressedReminders: { [speaker]: 'local-file' } }),
  })
  const grant = (personId: string, operation: 'capture' | 'remember') => db.putGrant({
    scopeId, id: `${operation}-${personId}`, grantedByPersonId: personId, subjectPersonId: personId,
    purpose, operation, granteeRef: 'kairos', confirmationEvidenceId: 'permission', validFrom: approvalAt,
    restrictions: { sourceKeys: [roomSource], kinds: ['asr'] },
  })
  const token = access.issue({ ...roomRoute, audio: { addressees: [
    { key: addresseeKey, aliases: ['苗苗'] }, ...(enrolled.includes(second) ? [{ key: secondKey, aliases: ['森森'] }] : []),
  ] } }).token
  const routes: RoomRoute[] = []
  registerMemoryRoomAudio({ register(route) { routes.push(route); return () => {} } }, native, access, { transcribeAudio: transcribe })
  expect(routes.map(route => [route.kind, route.path])).toEqual([['exact', '/kairos/api/memory-v2/room-audio']])

  async function post(input: {
    id?: string; token?: string; body?: Buffer; startsAt?: number; endsAt?: number; headers?: Record<string, string>
  } = {}) {
    const req = Object.assign(Readable.from([input.body ?? monoWav()]), {
      method: 'POST', headers: {
        'content-type': 'audio/wav', 'x-kairos-source-token': input.token ?? token,
        'x-kairos-source-event-id': input.id ?? 'fixture-clip',
        'x-kairos-captured-from': new Date(input.startsAt ?? capturedFrom).toISOString(),
        'x-kairos-captured-to': new Date(input.endsAt ?? capturedTo).toISOString(), ...input.headers,
      },
    }) as unknown as IncomingMessage
    let status = 0
    let body: unknown
    const res = { writeHead: (code: number) => { status = code }, end: (data: string) => { body = JSON.parse(data) } }
    await routes[0]!.handler(req, res as unknown as ServerResponse)
    return { status, body }
  }

  const grantAll = () => {
    for (const personId of [speaker, ...enrolled]) {
      grant(personId, 'capture')
      grant(personId, 'remember')
    }
  }
  const drain = async () => { native.tick(Date.now()); await native.idle() }
  return { db, runtime, access, native, extractor, transcribe, grant, grantAll, post, drain, capturedFrom, now }
}

function issueAudioSpeaker(access: SourceAccess, from: string, to: string, alias: string) {
  return access.issue({ ...roomRoute, speakerKey: from, addresseeKey: to,
    audio: { addressees: [{ key: to, aliases: [alias] }] },
  }).token
}

function postConversationTurn(h: ReturnType<typeof setup>, anchorAt: number) {
  return (id: string, offset: number, previous?: string, token?: string) => h.post({
    id, token, startsAt: anchorAt + offset, endsAt: anchorAt + offset + 100,
    headers: conversation('room-thread', previous),
  })
}

describe('room audio intake', () => {
  it('applies direct reminder preferences only for the opted-in member without saving the transcript', async () => {
    const asr = vi.fn<Transcribe>().mockResolvedValueOnce({ transcript: '凯罗斯，暂停我的主动提醒。' })
      .mockResolvedValueOnce({ transcript: '凯罗斯，暂停我的主动提醒。' })
      .mockResolvedValueOnce({ transcript: '凱羅斯，恢復我的主动提醒。' })
      .mockResolvedValueOnce({ transcript: '凯罗斯，暂停我的主动提醒。' })
    const h = setup(asr, [first, second], true)
    h.grantAll()
    const config = { source: 'room-dialogue', endpointId, speakerKey } as const
    const ordinary = h.access.issue({ ...config, audio: { addressees: [], addressedRequests: true } })
    const managed = h.access.issue({ ...config, audio: { addressees: [], addressedRequests: true, manageReminders: true } })
    const preferences = () => h.db.db.prepare('SELECT recipient_id, purpose, muted FROM v2_notice_recipient_purpose_mute').all()
    const earlier = h.now - 5000
    const later = h.now - 1000
    expect(await h.post({ id: 'no-opt-in', token: ordinary.token })).toMatchObject({ body: { queued: false } })
    expect(preferences()).toEqual([])
    expect(await h.post({ id: 'pause', token: managed.token, startsAt: earlier, endsAt: earlier + 100 }))
      .toMatchObject({ body: { queued: true } })
    expect(preferences()).toEqual([{ recipient_id: speaker, purpose, muted: 1 }])
    expect(await h.post({ id: 'pause', token: managed.token, startsAt: earlier, endsAt: earlier + 100 }))
      .toMatchObject({ body: { queued: false } })
    expect(await h.post({ id: 'resume', token: managed.token, startsAt: later, endsAt: later + 100 }))
      .toMatchObject({ body: { queued: true } })
    expect(await h.post({ id: 'late-older-pause', token: managed.token, startsAt: earlier, endsAt: earlier + 100 }))
      .toMatchObject({ body: { queued: true } })
    expect(preferences()).toEqual([{ recipient_id: speaker, purpose, muted: 0 }])
    await h.drain()
    expect(h.extractor).not.toHaveBeenCalled()
    expect(asr).toHaveBeenCalledTimes(4)
    expect(h.db.db.prepare("SELECT COUNT(*) AS count FROM memory_evidence WHERE kind='asr'").get()?.count).toBe(0)
  })

  it('stores an explicitly addressed voice request as the enrolled speaker only after opt-in', async () => {
    const request = '凯罗斯，以后我出门时如果会下雨，就提醒我拿雨伞。'
    const asr = vi.fn<Transcribe>()
      .mockResolvedValueOnce({ transcript: request })
      .mockResolvedValueOnce({ transcript: '以后我出门时如果会下雨，就提醒我拿雨伞。' })
      .mockResolvedValueOnce({ transcript: request })
    const h = setup(asr, [first, second], true)
    h.grantAll()
    const personal = h.access.issue({ source: 'room-dialogue', endpointId, speakerKey,
      audio: { addressees: [], addressedRequests: true } })
    expect(await h.post({ id: 'ambient-only' })).toEqual({ status: 202, body: { queued: false } })
    expect(await h.post({ id: 'unaddressed', token: personal.token })).toEqual({ status: 202, body: { queued: false } })
    expect(await h.post({ id: 'personal-request', token: personal.token })).toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    expect(h.extractor).toHaveBeenCalledOnce()
    const projection = h.extractor.mock.calls[0]![0]
    expect(projection.interactionMode).toBe('addressed_to_agent')
    expect(projection.evidence).toEqual([expect.objectContaining({ speakerPersonId: speaker, addresseePersonId: undefined, text: request })])
    expect(projection.people.map(person => person.id)).toEqual([speaker])
    expect(await h.post({ id: 'personal-request', token: personal.token })).toEqual({ status: 202, body: { queued: false } })
    expect(asr).toHaveBeenCalledTimes(3)
  })

  it('transcribes verified WAV bytes, removes its temporary copy, and rejects malformed input before ASR', async () => {
    const wav = monoWav()
    let staged = ''
    const transcribe = vi.fn<Transcribe>(async ({ path, contentType }) => {
      staged = path
      expect(contentType).toBe('audio/wav')
      expect(readFileSync(path)).toEqual(wav)
      return { transcript: ` ${transcript} ` }
    })
    expect(await transcribeRoomAudio(wav, { transcribeAudio: transcribe })).toBe(transcript)
    expect(staged).not.toBe('')
    expect(existsSync(staged)).toBe(false)
    const truncated = wav.subarray(0, wav.length - 1)
    await expect(transcribeRoomAudio(truncated, { transcribeAudio: transcribe })).rejects.toBeInstanceOf(InvalidRoomWavError)
    expect(transcribe).toHaveBeenCalledTimes(1)
  })

  it('accepts a clear opening vocative and abstains on mentions, shared aliases, or self-address', () => {
    const aliases = [{ personId: first, aliases: ['苗苗', '孩子'] }, { personId: second, aliases: ['森森', '孩子'] }]
    expect(resolveRoomAddressee(transcript, aliases, speaker)).toBe(first)
    expect(resolveRoomAddressee('森森，记得拿借阅卡。', aliases, speaker)).toBe(second)
    expect(resolveRoomAddressee('苗苗：記得拿借閱卡。', aliases, speaker)).toBe(first)
    for (const text of ['我刚才想到了苗苗。', '孩子：先看看计划。', '苗苗、森森：大家都来。',
      '苗苗、访客，大家都来。', '刚才提到的人：苗苗。']) {
      expect(resolveRoomAddressee(text, aliases, speaker)).toBeUndefined()
    }
    expect(resolveRoomAddressee(transcript, aliases, first)).toBeUndefined()
  })

  it('projects the enrolled speaker and resolved addressee exactly once through the native queue', async () => {
    const spokenToSecond = '森森。回家以後記得把圖書放好。'
    const h = setup(vi.fn<Transcribe>(async () => ({ transcript: spokenToSecond })))
    h.db.putPerson({ scopeId, id: second, displayName: '林森' })
    h.grantAll()
    expect(await h.post()).toEqual({ status: 202, body: { queued: true } })
    expect(await h.post()).toEqual({ status: 202, body: { queued: false } })
    expect(h.transcribe).toHaveBeenCalledTimes(1)
    expect(h.extractor).not.toHaveBeenCalled()
    await h.drain()
    expect(h.extractor).toHaveBeenCalledTimes(1)
    expect(h.extractor.mock.calls[0]?.[0].evidence[0]).toMatchObject({ kind: 'asr', text: spokenToSecond,
      speakerPersonId: speaker, addresseePersonId: second, addresseeVocative: '森森', occurredAt: h.capturedFrom,
    })
    expect(await h.post()).toEqual({ status: 202, body: { queued: false } })
    expect(h.transcribe).toHaveBeenCalledTimes(1)
  })

  it('checks an audio-capable token and capture and remember grants for every enrolled candidate before ASR', async () => {
    const h = setup()
    const ordinary = h.access.issue(roomRoute)
    expect((await h.post({ token: '' })).status).toBe(401)
    expect((await h.post({ token: ordinary.token })).status).toBe(401)
    for (const person of [speaker, first]) { h.grant(person, 'capture'); h.grant(person, 'remember') }
    expect((await h.post()).status).toBe(403)
    h.grant(second, 'capture')
    expect((await h.post()).status).toBe(403)
    expect(h.transcribe).not.toHaveBeenCalled()
    expect(h.extractor).not.toHaveBeenCalled()
  })

  it('discards an ambiguous transcript without queuing any evidence', async () => {
    const h = setup(vi.fn<Transcribe>(async () => ({ transcript: '苗苗、森森，回来以后先看计划。' })))
    h.grantAll()
    expect(await h.post()).toEqual({ status: 202, body: { queued: false } })
    await h.drain()
    expect(h.transcribe).toHaveBeenCalledTimes(1)
    expect(h.extractor).not.toHaveBeenCalled()
    expect(h.runtime.listActions(scopeId)).toEqual([])
    expect(h.db.db.prepare('SELECT COUNT(*) AS count FROM memory_evidence').get()?.count).toBe(1)
  })

  it('preserves the explicitly addressed parent of a verified same-conversation continuation', async () => {
    const asr = vi.fn<Transcribe>().mockResolvedValueOnce({ transcript }).mockResolvedValueOnce({ transcript: followUp })
    const h = setup(asr)
    h.grantAll()
    const startedAt = h.now - 15_000
    const followsAt = startedAt + 1000
    expect(await h.post({ id: 'named', startsAt: startedAt, endsAt: startedAt + 100, headers: conversation('room-thread') }))
      .toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    expect(await h.post({ id: 'follow', startsAt: followsAt, endsAt: followsAt + 100, headers: conversation('room-thread', 'named') }))
      .toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    const seen = h.extractor.mock.calls.map(([input]) => input.evidence[0]!)
    expect(seen).toEqual([
      expect.objectContaining({ text: transcript, speakerPersonId: speaker, addresseePersonId: first, occurredAt: startedAt }),
      expect.objectContaining({ text: followUp, speakerPersonId: speaker, addresseePersonId: first, occurredAt: followsAt }),
    ])
    expect(h.db.getEvidence(scopeId, seen[1]!.id)?.parentIds).toEqual([seen[0]!.id])
  })

  it('attributes a reciprocating acknowledgement and a return to the original direction with exact evidence parents', async () => {
    const asr = vi.fn<Transcribe>().mockResolvedValueOnce({ transcript })
      .mockResolvedValueOnce({ transcript: acknowledgement }).mockResolvedValueOnce({ transcript: followUp })
    const h = setup(asr)
    h.grantAll()
    const childToken = issueAudioSpeaker(h.access, addresseeKey, speakerKey, '妈妈')
    const startedAt = h.now - 15_000
    const post = postConversationTurn(h, startedAt)
    expect(await post('named', 0)).toEqual({ status: 202, body: { queued: true } })
    expect(await post('ack', 1000, 'named', childToken)).toEqual({ status: 202, body: { queued: true } })
    expect(await post('follow', 2000, 'ack')).toEqual({ status: 202, body: { queued: true } })
    expect(h.extractor).not.toHaveBeenCalled()
    for (let turn = 0; turn < 3; turn++) await h.drain()

    const seen = h.extractor.mock.calls.map(([input]) => input.evidence[0]!)
    expect(seen).toEqual([
      expect.objectContaining({ text: transcript, speakerPersonId: speaker, addresseePersonId: first, occurredAt: startedAt }),
      expect.objectContaining({ text: acknowledgement, speakerPersonId: first, addresseePersonId: speaker, occurredAt: startedAt + 1000 }),
      expect.objectContaining({ text: followUp, speakerPersonId: speaker, addresseePersonId: first, occurredAt: startedAt + 2000 }),
    ])
    const [anchor, reply, continuation] = seen
    expect(h.db.getEvidence(scopeId, reply!.id)?.parentIds).toEqual([anchor!.id])
    expect(h.db.getEvidence(scopeId, continuation!.id)?.parentIds).toEqual([reply!.id])

    expect(withdrawMemoryEvidence(h.runtime, scopeId, anchor!.id).evidenceIds)
      .toEqual(expect.arrayContaining([anchor!.id, reply!.id, continuation!.id]))
    expect(h.db.isEvidenceWithdrawn(scopeId, continuation!.id)).toBe(true)
  })

  it('attributes a subjectless same-day permission only to the speaker who started the linked dialogue', async () => {
    const permission = '今天可以玩手机。'
    const reversal = '今天還是不能玩手機。'
    const asr = vi.fn<Transcribe>().mockResolvedValueOnce({ transcript })
      .mockResolvedValueOnce({ transcript: acknowledgement }).mockResolvedValueOnce({ transcript: permission })
      .mockResolvedValueOnce({ transcript: reversal }).mockResolvedValueOnce({ transcript: reversal })
    const h = setup(asr)
    h.grantAll()
    const childToken = issueAudioSpeaker(h.access, addresseeKey, speakerKey, '妈妈')
    const post = postConversationTurn(h, h.now - 15_000)
    expect(await post('anchor', 0)).toMatchObject({ body: { queued: true } })
    expect(await post('ack', 1000, 'anchor', childToken)).toMatchObject({ body: { queued: true } })
    expect(await post('allow', 2000, 'ack')).toMatchObject({ body: { queued: true } })
    expect(await post('reverse', 3000, 'allow')).toMatchObject({ body: { queued: true } })
    expect(await post('child-reverse', 4000, 'reverse', childToken)).toMatchObject({ body: { queued: false } })

    for (let turn = 0; turn < 4; turn++) await h.drain()
    const [anchor, ack, allow, reverse] = h.extractor.mock.calls.map(([input]) => input.evidence[0]!)
    expect(h.extractor).toHaveBeenCalledTimes(4)
    expect(allow).toMatchObject({ text: permission, speakerPersonId: speaker, addresseePersonId: first })
    expect(reverse).toMatchObject({ text: reversal, speakerPersonId: speaker, addresseePersonId: first })
    expect(h.db.getEvidence(scopeId, ack!.id)?.parentIds).toEqual([anchor!.id])
    expect(h.db.getEvidence(scopeId, allow!.id)?.parentIds).toEqual([ack!.id])
    expect(h.db.getEvidence(scopeId, reverse!.id)?.parentIds).toEqual([allow!.id])
  })

  it.each([
    { name: 'an enrolled child credential without the original speaker as an approved addressee', from: addresseeKey, to: secondKey, alias: '森森', reply: acknowledgement },
    { name: 'a credential from an unrelated enrolled participant', from: secondKey, to: speakerKey, alias: '妈妈', reply: acknowledgement },
    { name: 'an acknowledgement with additional ambiguous content', from: addresseeKey, to: speakerKey, alias: '妈妈', reply: '我知道了。你们都来看看。' },
  ])('does not continue through $name', async ({ from, to, alias, reply }) => {
    const asr = vi.fn<Transcribe>().mockResolvedValueOnce({ transcript })
      .mockResolvedValueOnce({ transcript: reply }).mockResolvedValueOnce({ transcript: followUp })
    const h = setup(asr)
    h.grantAll()
    const token = issueAudioSpeaker(h.access, from, to, alias)
    const post = postConversationTurn(h, h.now - 15_000)
    expect(await post('named', 0)).toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    expect(await post('interrupt', 1000, 'named', token)).toEqual({ status: 202, body: { queued: false } })
    expect(await post('follow', 2000, 'named')).toEqual({ status: 202, body: { queued: false } })
    await h.drain()
    expect(h.extractor).toHaveBeenCalledTimes(1)
  })

  it('does not extend the original conversation time bound after a reciprocal acknowledgement', async () => {
    const asr = vi.fn<Transcribe>().mockResolvedValueOnce({ transcript })
      .mockResolvedValueOnce({ transcript: acknowledgement }).mockResolvedValueOnce({ transcript: followUp })
    const h = setup(asr)
    h.grantAll()
    const token = issueAudioSpeaker(h.access, addresseeKey, speakerKey, '妈妈')
    const post = postConversationTurn(h, h.now - 15_000)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(h.now)
    try {
      expect(await post('named', 0)).toEqual({ status: 202, body: { queued: true } })
      await h.drain()
      clock.mockReturnValue(h.now + 14_000)
      expect(await post('ack', 28_000, 'named', token)).toEqual({ status: 202, body: { queued: true } })
      await h.drain()
      clock.mockReturnValue(h.now + 17_000)
      expect(await post('late', 31_000, 'ack')).toEqual({ status: 202, body: { queued: false } })
      await h.drain()
      expect(h.extractor).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  it('limits a verified dialogue to six attributed turns including the vocative anchor', async () => {
    const asr = vi.fn<Transcribe>(async () => ({ transcript: followUp }))
      .mockResolvedValueOnce({ transcript }).mockResolvedValueOnce({ transcript: acknowledgement })
    const h = setup(asr)
    h.grantAll()
    const childToken = issueAudioSpeaker(h.access, addresseeKey, speakerKey, '妈妈')
    const post = postConversationTurn(h, h.now - 15_000)
    expect(await post('turn-0', 0)).toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    for (let turn = 1; turn < 6; turn++) {
      expect(await post(`turn-${turn}`, turn * 1000, `turn-${turn - 1}`, turn % 2 === 1 ? childToken : undefined))
        .toEqual({ status: 202, body: { queued: true } })
      await h.drain()
    }
    expect(await post('turn-6', 6000, 'turn-5')).toEqual({ status: 202, body: { queued: false } })
    await h.drain()
    expect(h.extractor).toHaveBeenCalledTimes(6)
  })

  it('does not switch the credential for an attributed participant mid-dialogue', async () => {
    const asr = vi.fn<Transcribe>(async () => ({ transcript: followUp }))
      .mockResolvedValueOnce({ transcript }).mockResolvedValueOnce({ transcript: acknowledgement })
    const h = setup(asr)
    h.grantAll()
    const childToken = issueAudioSpeaker(h.access, addresseeKey, speakerKey, '妈妈')
    const parallelChildToken = issueAudioSpeaker(h.access, addresseeKey, speakerKey, '妈妈')
    const post = postConversationTurn(h, h.now - 15_000)
    expect(await post('named', 0)).toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    expect(await post('ack', 1000, 'named', childToken)).toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    expect(await post('follow', 2000, 'ack')).toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    expect(await post('switch', 3000, 'follow', parallelChildToken)).toEqual({ status: 202, body: { queued: false } })
    await h.drain()
    expect(h.extractor).toHaveBeenCalledTimes(3)
  })

  it.each(['new conversation', 'different speaker', 'stale capture', 'wrong predecessor', 'missing predecessor'] as const)(
    'does not inherit the addressee from a %s',
    async test => {
      const asr = vi.fn<Transcribe>().mockResolvedValueOnce({ transcript }).mockResolvedValueOnce({ transcript: followUp })
      const h = setup(asr)
      h.grantAll()
      const startedAt = h.now - 45_000
      expect(await h.post({ id: 'named', startsAt: startedAt, endsAt: startedAt + 100, headers: conversation('room-thread') }))
        .toEqual({ status: 202, body: { queued: true } })
      await h.drain()
      const followsAt = startedAt + (test === 'stale capture' ? 31_000 : 1000)
      const otherSpeaker = test === 'different speaker' ? h.access.issue({
        ...roomRoute, speakerKey: secondKey, audio: { addressees: [{ key: addresseeKey, aliases: ['苗苗'] }] },
      }).token : undefined
      const predecessor = test === 'missing predecessor' ? undefined : test === 'wrong predecessor' ? 'wrong-id' : 'named'
      expect(await h.post({ id: 'follow', startsAt: followsAt, endsAt: followsAt + 100, token: otherSpeaker,
        headers: conversation(test === 'new conversation' ? 'other-thread' : 'room-thread', predecessor),
      })).toEqual({ status: 202, body: { queued: false } })
      await h.drain()
      expect(h.extractor).toHaveBeenCalledTimes(1)
      expect(h.db.db.prepare('SELECT COUNT(*) AS count FROM memory_evidence').get()?.count).toBe(2)
    },
  )

  it('invalidates an addressee when multiple names are spoken and accepts a fresh clear vocative', async () => {
    const other = '森森，记得把书放好。'
    const asr = vi.fn<Transcribe>()
      .mockResolvedValueOnce({ transcript })
      .mockResolvedValueOnce({ transcript: '苗苗、森森，大家都来。' })
      .mockResolvedValueOnce({ transcript: followUp })
      .mockResolvedValueOnce({ transcript: other })
    const h = setup(asr)
    h.grantAll()
    const startedAt = h.now - 5000
    const postClip = (id: string, offset: number, previous?: string) => h.post({
      id, startsAt: startedAt + offset, endsAt: startedAt + offset + 100, headers: conversation('room-thread', previous),
    })
    expect(await postClip('named', 0)).toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    expect(await postClip('ambiguous', 1000, 'named')).toEqual({ status: 202, body: { queued: false } })
    expect(await postClip('old-continuation', 2000, 'named')).toEqual({ status: 202, body: { queued: false } })
    expect(await postClip('new-named', 3000)).toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    expect(h.extractor.mock.calls.map(([input]) => input.evidence[0]?.addresseePersonId)).toEqual([first, second])
  })

  it.each(['你和森森把图书放好。', 'You and Sensen should put the books away.'])(
    'does not infer a singular addressee from a plural direct address',
    async plural => {
      const asr = vi.fn<Transcribe>().mockResolvedValueOnce({ transcript }).mockResolvedValueOnce({ transcript: plural })
      const h = setup(asr)
      h.grantAll()
      expect(await h.post({ id: 'named', headers: conversation('room-thread') }))
        .toEqual({ status: 202, body: { queued: true } })
      await h.drain()
      expect(await h.post({ id: 'plural', startsAt: h.capturedFrom + 1000, endsAt: h.capturedFrom + 1100,
        headers: conversation('room-thread', 'named') })).toEqual({ status: 202, body: { queued: false } })
      await h.drain()
      expect(h.extractor).toHaveBeenCalledTimes(1)
    },
  )

  it('blocks continuation after withdrawal of its explicitly addressed parent', async () => {
    const asr = vi.fn<Transcribe>().mockResolvedValueOnce({ transcript }).mockResolvedValueOnce({ transcript: followUp })
    const h = setup(asr)
    h.grantAll()
    expect(await h.post({ id: 'named', headers: conversation('room-thread') }))
      .toEqual({ status: 202, body: { queued: true } })
    await h.drain()
    const anchorId = h.extractor.mock.calls[0]![0].evidence[0]!.id
    expect(withdrawMemoryEvidence(h.runtime, scopeId, anchorId).evidenceIds).toEqual([anchorId])
    expect(await h.post({ id: 'follow', startsAt: h.capturedFrom + 1000, endsAt: h.capturedFrom + 1100,
      headers: conversation('room-thread', 'named') })).toEqual({ status: 202, body: { queued: false } })
    await h.drain()
    expect(h.extractor).toHaveBeenCalledTimes(1)
    expect(h.runtime.listActions(scopeId)).toEqual([])
  })

  it.each(['capture', 'remember'] as const)('checks %s again after ASR returns', async operation => {
    let finish!: () => void
    const transcribe = vi.fn<Transcribe>(() => new Promise(resolve => { finish = () => resolve({ transcript }) }))
    const h = setup(transcribe)
    h.grantAll()
    const pending = h.post()
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1))
    h.db.revokeGrant(scopeId, `${operation}-${first}`, Date.now())
    finish()
    expect((await pending).status).toBe(403)
    await h.drain()
    expect(h.extractor).not.toHaveBeenCalled()
    expect(h.db.db.prepare('SELECT COUNT(*) AS count FROM memory_evidence').get()?.count).toBe(1)
  })
})
