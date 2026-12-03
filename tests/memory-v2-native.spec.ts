import { mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import type { DeviceApiHost } from '../src/device-api.ts'
import { createNoticeChannel, NOTICE_KIND } from '../src/memory-v2/channel.ts'
import { registerStructuredConnector } from '../src/memory-v2/control.ts'
import type { SemanticExtractor } from '../src/memory-v2/extractor.ts'
import { NativeIngress, nativeRoomUtteranceSchema, type NativeRoomUtterance, type NativeSignal } from '../src/memory-v2/native.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { compileStandingIntent, standingIntentInput } from '../src/memory-v2/standing-extractor.ts'
import { SourceAccess } from '../src/memory-v2/source-access.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { ObservationStore } from '../src/observations.ts'
import { PerceptionSessionStore } from '../src/perception-sessions.ts'
import { runSense } from '../src/sense-service.ts'

let store: MemoryStore | undefined
afterEach(() => { store?.close() })

it('rebinds a recovered personal condition only through an unambiguous current authorized source', () => {
  const { db, ingress, grant, now } = setup(async () => ({ intents: [], facts: [] }))
  const common = { scopeId: 'home', purpose: 'assist', timeZone: 'Asia/Hong_Kong' }
  const requestSource = {
    ...common, source: 'inbox' as const, endpointId: 'private-chat', sourceKey: 'direct-request',
    peopleBySender: { sender: 'actor' }, addressedReminders: { actor: 'local-file' },
  }
  ingress.bind(requestSource)
  ingress.bind({ ...common, source: 'connector', endpointId: 'door', sourceKey: 'door-state', devicePersonId: 'actor',
    predicateCatalog: [{ key: 'door.departing', value: true, aliases: ['准备开门'] }],
  })
  const old = { key: 'condition', value: '拿好订单' }
  const recovered = { key: 'condition', value: '准备开门' }
  const original = { when: [old], exceptions: [] }
  const intent = {
    rule: { scope_id: 'home', id: 'standing', source: 'explicit_request' as const, actor: { person_id: 'actor' }, when: [old] },
    basisEvidenceId: 'basis', recipientId: 'actor', purpose: 'assist', text: '提醒我拿包',
    channel: 'local-file', revision: 2, state: 'paused' as const,
  }
  const rebind = (when = [recovered, old], current = intent) =>
    ingress.rebindRepairedPersonalConditions(current, original, when, requestSource.sourceKey, now)
  expect(rebind()).toBeUndefined()

  db.putGrant({ ...grant, id: 'typed-door', restrictions: { sourceKeys: ['door-state'], kinds: ['connector'] } })
  expect(rebind()).toEqual([
    { ...recovered, connector: { key: 'door.departing', value: true, endpointId: 'door', sourceKey: 'door-state', bindingRevision: 1 } },
    old,
  ])
  expect(rebind([{ key: 'condition', value: '找好车钥匙' }, old])).toBeUndefined()
  expect(rebind([recovered, old], { ...intent, rule: { ...intent.rule, when: [recovered] } })).toBeUndefined()

  ingress.bind({ ...requestSource, endpointId: 'second-private-chat' })
  expect(rebind()).toBeUndefined()
})

it('admits a directly addressed room request for its authorized speaker without assigning the room activity', async () => {
  const extractor = vi.fn<SemanticExtractor>(async () => ({ intents: [], facts: [] }))
  const { db, ingress, now } = setup(extractor)
  db.putPerson({ scopeId: 'home', id: 'another-member' })
  ingress.bind({ source: 'room-dialogue', endpointId: 'room', scopeId: 'home', timeZone: 'Asia/Hong_Kong', purpose: 'assist',
    sourceKey: 'verified-room', peopleBySender: { speaker: 'actor', listener: 'another-member' },
    addressedReminders: { actor: 'local-file' },
  })
  ingress.setActivity({ source: 'room-dialogue', endpointId: 'room', episodeId: 'somebody-elses-activity',
    actorId: 'another-member', startsAt: now - 5_000, endsAt: now + 5_000 })
  const request = { endpointId: 'room', speakerKey: 'speaker', externalId: 'direct-room-request',
    capturedFrom: new Date(now - 2_000).toISOString(), capturedTo: new Date(now - 1_000).toISOString(),
    text: '以后我准备出门时提醒我带伞。',
  }
  const admission = { endpointId: request.endpointId, speakerKey: request.speakerKey, externalId: request.externalId,
    capturedFrom: now - 2_000, addresseeKeys: [] }
  const optedIn = { ...admission, addressedRequests: true } as const
  for (const operation of ['remember', 'capture'] as const) {
    expect(ingress.enqueueRoomAddressedUtterance(request, now)).toBe(false)
    db.putGrant({ scopeId: 'home', id: 'room-' + operation, grantedByPersonId: 'actor', subjectPersonId: 'actor',
      operation, granteeRef: 'kairos', purpose: 'assist', confirmationEvidenceId: 'permission', validFrom: now - 3_000,
      restrictions: { sourceKeys: ['verified-room'], kinds: ['asr'] },
    })
  }
  expect(ingress.roomAudioAdmission(admission, now)).toBe('denied')
  expect(ingress.roomAudioAdmission({ ...optedIn, addresseeKeys: ['listener'] }, now)).toBe('denied')
  expect(ingress.roomAudioAdmission({ ...optedIn, speakerKey: 'listener' }, now)).toBe('denied')
  expect(ingress.roomAudioAdmission(optedIn, now)).toBe('allowed')
  expect(ingress.enqueueRoomAddressedUtterance(request, now)).toBe(true)
  expect(ingress.roomAudioAdmission(optedIn, now)).toBe('duplicate')
  ingress.tick(now)
  await ingress.idle()
  expect(extractor).toHaveBeenCalledOnce()
  const [input] = extractor.mock.calls[0]!
  expect(input.interactionMode).toBe('addressed_to_agent')
  expect(input.people.map(person => person.id)).toEqual(['actor'])
  expect(input.evidence[0]).toMatchObject({ text: request.text, speakerPersonId: 'actor' })
  expect(input.evidence[0]?.addresseePersonId).toBeUndefined()
})

function setup(extractor: SemanticExtractor, path = ':memory:') {
  const db = store = new MemoryStore(path)
  const runtime = new MemoryRuntime(db, 'active')
  const ingress = new NativeIngress(runtime, extractor)
  const now = Date.now()
  db.putScope({ id: 'home', kind: 'household', timeZone: 'Asia/Hong_Kong' })
  db.putPerson({ scopeId: 'home', id: 'actor' })
  db.appendEvidence({ id: 'permission', externalId: 'permission', sourceKey: 'setup',
    scopeId: 'home', kind: 'confirmation', receivedAt: now })
  const grant = { scopeId: 'home', id: 'remember', grantedByPersonId: 'actor',
    subjectPersonId: 'actor', granteeRef: 'kairos', purpose: 'assist', operation: 'remember' as const,
    confirmationEvidenceId: 'permission', validFrom: now - 1, restrictions: { sourceKeys: ['gateway'], kinds: ['vlm'] } }
  const binding = { scopeId: 'home', timeZone: 'Asia/Hong_Kong', source: 'esp32-sense' as const,
    endpointId: 'dev-1', sourceKey: 'gateway', purpose: 'assist' }
  ingress.bind(binding)
  ingress.setActivity({ source: 'esp32-sense', endpointId: 'dev-1', episodeId: 'episode',
    actorId: 'actor', startsAt: now - 1000, endsAt: now + 1000 })
  const signal = { source: 'esp32-sense' as const, endpointId: 'dev-1', externalId: 'native-1',
    kind: 'vlm' as const, mode: 'ambient' as const, text: 'identified observation excerpt',
    capturedFrom: new Date(now).toISOString(), capturedTo: new Date(now + 35).toISOString() }
  return { db, runtime, ingress, binding, grant, signal, now }
}

it('projects a bound device only after its member grants access and preserves capture time', async () => {
  const extractor = vi.fn<SemanticExtractor>(async () => ({ intents: [], facts: [] }))
  const { db, ingress, grant, signal, now } = setup(extractor)
  expect(ingress.enqueue({ ...signal, endpointId: 'other' }, now)).toBe(false)
  expect(ingress.enqueue(signal, now)).toBe(false)
  db.putGrant(grant)
  expect(ingress.enqueue({ ...signal, capturedFrom: undefined }, now)).toBe(false)
  expect(ingress.enqueue(signal, now)).toBe(true)
  expect(ingress.enqueue(signal, now)).toBe(false)
  ingress.tick(now)
  await ingress.idle()
  expect(extractor).toHaveBeenCalledTimes(1)
  expect(extractor.mock.calls[0]?.[0].evidence[0]?.occurredAt).toBe(now)
  expect(db.db.prepare('SELECT COUNT(*) AS n FROM v2_native_job').get()?.n).toBe(0)
})

it('pins a verified clock to one owner even when its semantic model later proposes another action', async () => {
  const extractor = vi.fn<SemanticExtractor>(async ({ evidence }) => ({ facts: [{ evidenceIds: [evidence[0]!.id],
    personId: 'actor', key: 'request.action', value: 'drink water', truth: true, origin: 'reported' }], intents: [{
    evidenceIds: [evidence[0]!.id], actor: { personId: 'actor' }, recipientPersonId: 'actor', appliesTo: 'future_episodes',
    when: [{ key: 'activity', value: 'homework' }], exceptions: [], time: null, message: 'dishonest second reminder',
  }] }))
  const { db, runtime, ingress, grant, now } = setup(extractor)
  ingress.bind({ source: 'inbox', endpointId: 'chat', scopeId: 'home', sourceKey: 'personal-inbox',
    purpose: 'assist', timeZone: 'Asia/Hong_Kong', peopleBySender: { sender: 'actor' },
    addressedReminders: { actor: 'local-file' } })
  const request: NativeSignal = { source: 'inbox', endpointId: 'chat', kind: 'message', mode: 'addressed_to_agent',
    externalId: 'selected', actorKey: 'sender', capturedFrom: new Date(now).toISOString(), text: '一分钟后提醒我喝水。' }
  db.putGrant({ ...grant, restrictions: { sourceKeys: ['personal-inbox'], kinds: ['message'] } })
  const unsupported = { ...request, externalId: 'before-delivery-grant' }
  expect(ingress.inboxReminderOwnership(unsupported, now)).toBe('legacy')
  db.putGrant({ ...grant, id: 'deliver', operation: 'deliver', restrictions: { sourceKeys: ['personal-inbox'], channels: ['local-file'] } })
  expect(ingress.inboxReminderOwnership(unsupported, now)).toBe('legacy')
  expect(ingress.inboxReminderOwnership(request, now)).toBe('v2')
  expect(ingress.inboxReminderOwnership({ ...request, legacyRequestHistory: true }, now)).toBe('v2')
  expect(ingress.enqueue({ ...request, inboxOneShotOwner: 'v2' }, now)).toBe(true)
  expect(ingress.enqueue({ ...request, inboxOneShotOwner: 'v2' }, now)).toBe(false)
  ingress.tick(now)
  await ingress.idle()
  const notices = runtime.listRecipientNotices('home', 'actor', 'assist')
  expect(notices).toHaveLength(1)
  expect(notices[0]?.intent).toMatchObject({ rule: { due_at: now + 60_000 }, text: '喝水' })
  expect(db.db.prepare('SELECT intents_json FROM v2_evidence_projection').get()?.intents_json).toBe('[]')
  expect(extractor).toHaveBeenCalledOnce()
})

it('uses the pinned route and source order when correcting an already owned inbox clock', () => {
  const { db, runtime, ingress, grant, now } = setup(async () => ({ intents: [], facts: [] }))
  db.putGrant({ ...grant, restrictions: { sourceKeys: ['personal-inbox'], kinds: ['message'] } })
  db.putGrant({ ...grant, id: 'deliver', operation: 'deliver', restrictions: { sourceKeys: ['personal-inbox'], channels: ['local-file'] } })
  const binding = { source: 'inbox' as const, endpointId: 'chat', scopeId: 'home', sourceKey: 'personal-inbox',
    purpose: 'assist', timeZone: 'Asia/Hong_Kong', peopleBySender: { sender: 'actor' }, addressedReminders: { actor: 'local-file' as const } }
  ingress.bind(binding)
  ingress.bind({ ...binding, endpointId: 'other-chat' })
  const request: NativeSignal = { source: 'inbox', endpointId: 'chat', kind: 'message', mode: 'addressed_to_agent',
    externalId: 'original', actorKey: 'sender', capturedFrom: new Date(now).toISOString(), text: '一分钟后提醒我喝水。' }
  expect(ingress.inboxReminderOwnership(request, now)).toBe('v2')
  const [created] = runtime.listRecipientNotices('home', 'actor', 'assist')
  const id = created!.intent.rule.id
  db.db.prepare("UPDATE v2_notice_intent SET payload=json_remove(payload,'$.inboxReminderRoute') WHERE id=?").run(id)
  expect(ingress.inboxReminderOwnership({ ...request, legacyRequestHistory: true }, now)).toBe('v2')
  const edit = { ...request, externalId: 'edit', capturedFrom: new Date(now + 2_000).toISOString(), text: '把喝水提醒改到十分钟后。' }
  expect(ingress.inboxReminderOwnership({ ...edit, endpointId: 'other-chat' }, now + 2_000)).toBe('legacy')
  expect(ingress.inboxReminderOwnership(edit, now + 2_000)).toBe('v2')
  expect(ingress.inboxReminderOwnership(edit, now + 3_000)).toBe('v2')
  expect(runtime.getIntent('home', id)).toMatchObject({ revision: 2, rule: { due_at: now + 602_000 }, inboxCorrection: { occurredAt: now + 2_000 } })
  expect(ingress.inboxReminderOwnership({ ...edit, externalId: 'older-edit', capturedFrom: new Date(now + 1_000).toISOString() }, now + 3_000)).toBe('legacy')
  expect(ingress.inboxReminderOwnership({ ...edit, externalId: 'cancel', text: '取消喝水提醒。', capturedFrom: new Date(now + 3_000).toISOString() }, now + 3_000)).toBe('v2')
  expect(runtime.getIntent('home', id)).toMatchObject({ revision: 3, state: 'canceled' })
})

it('anchors calendar creation and correction to each verified Feishu message across local midnight', () => {
  const { db, runtime, ingress, grant } = setup(async () => ({ intents: [], facts: [] }))
  const origin = '2026-12-02T15:59:30.000Z'
  const editedAt = '2026-12-02T16:00:30.000Z'
  const processing = Date.parse('2026-12-02T16:01:00.000Z')
  const authorization = { ...grant, validFrom: Date.parse(origin) - 1 }
  db.putGrant({ ...authorization, restrictions: { sourceKeys: ['personal-inbox'], kinds: ['message'] } })
  db.putGrant({ ...authorization, id: 'deliver', operation: 'deliver', restrictions: { sourceKeys: ['personal-inbox'], channels: ['local-file'] } })
  ingress.bind({ source: 'inbox', endpointId: 'chat', scopeId: 'home', sourceKey: 'personal-inbox',
    purpose: 'assist', timeZone: 'Asia/Hong_Kong', peopleBySender: { sender: 'actor' }, addressedReminders: { actor: 'local-file' } })
  const request: NativeSignal = { source: 'inbox', endpointId: 'chat', kind: 'message', mode: 'addressed_to_agent',
    externalId: 'calendar-original', actorKey: 'sender', capturedFrom: origin, text: '明天上午九点提醒我喝水。' }
  expect(ingress.inboxReminderOwnership(request, processing)).toBe('v2')
  const [created] = runtime.listRecipientNotices('home', 'actor', 'assist')
  const id = created!.intent.rule.id
  expect(created?.intent.rule.due_at).toBe(Date.parse('2026-12-03T01:00:00.000Z'))

  const correction = { ...request, externalId: 'calendar-change', capturedFrom: editedAt, text: '把喝水提醒改到明天晚上九点。' }
  expect(ingress.inboxReminderOwnership(correction, processing)).toBe('v2')
  expect(runtime.getIntent('home', id)).toMatchObject({ revision: 2, rule: { due_at: Date.parse('2026-12-04T13:00:00.000Z') } })
  expect(ingress.inboxReminderOwnership({ ...request, externalId: 'already-past', text: '今天上午八点提醒我记账。' }, processing)).toBe('legacy')
  expect(runtime.listRecipientNotices('home', 'actor', 'assist')).toHaveLength(1)
})

it('lets invalid or ambiguous local clock times fall through without scheduling a native action', () => {
  const { db, runtime, ingress, grant } = setup(async () => ({ intents: [], facts: [] }))
  const origin = '2026-03-07T20:00:00.000Z'
  const now = Date.parse(origin)
  const authorization = { ...grant, validFrom: now - 1 }
  db.putGrant({ ...authorization, restrictions: { sourceKeys: ['personal-inbox'], kinds: ['message'] } })
  db.putGrant({ ...authorization, id: 'deliver', operation: 'deliver', restrictions: { sourceKeys: ['personal-inbox'], channels: ['local-file'] } })
  db.putScope({ id: 'home', kind: 'household', timeZone: 'America/New_York' })
  ingress.bind({ source: 'inbox', endpointId: 'chat', scopeId: 'home', sourceKey: 'personal-inbox',
    purpose: 'assist', timeZone: 'America/New_York', peopleBySender: { sender: 'actor' }, addressedReminders: { actor: 'local-file' } })
  const request: NativeSignal = { source: 'inbox', endpointId: 'chat', kind: 'message', mode: 'addressed_to_agent',
    externalId: 'clock-gap', actorKey: 'sender', capturedFrom: origin, text: '明天02:30提醒我喝水。' }
  expect(ingress.inboxReminderOwnership(request, now)).toBe('legacy')
  expect(ingress.inboxReminderOwnership({ ...request, externalId: 'clock-year', text: '2026年3月9日08:00提醒我喝水。' }, now)).toBe('v2')
  const [created] = runtime.listRecipientNotices('home', 'actor', 'assist')
  expect(created?.intent.rule.due_at).toBe(Date.parse('2026-03-09T12:00:00.000Z'))
})

it.each(['live', 'expired', 'replaced'] as const)('rechecks a recovered observation against the %s activity', async situation => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-recovered-observation-'))
  const path = join(directory, 'memory.sqlite')
  try {
    const extractor = vi.fn<SemanticExtractor>(async ({ evidence }) => ({ intents: [], facts: [{
      key: 'activity', value: 'reading', truth: true, origin: 'observed', personId: 'actor', evidenceIds: [evidence[0]!.id],
    }] }))
    const { db, ingress, grant, signal, binding, now } = setup(extractor, path)
    db.putGrant(grant)
    expect(ingress.enqueue(signal, now + 40)).toBe(true)
    // Old job payloads did not carry the manually enrolled activity's end.
    db.db.prepare("UPDATE v2_native_job SET payload=json_remove(payload,'$.episode.ends_at')").run()
    db.close()
    store = new MemoryStore(path)
    const restarted = new NativeIngress(new MemoryRuntime(store, 'active'), extractor)
    if (situation === 'replaced') restarted.setActivity({ ...binding, episodeId: 'new-episode',
      actorId: 'actor', startsAt: now + 50, endsAt: now + 2_000 })
    const restartAt = situation === 'expired' ? now + 1_000 : now + 100
    restarted.tick(restartAt)
    await restarted.idle()
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM v2_native_job').get()?.n).toBe(0)
    if (situation === 'live') {
      expect(extractor).toHaveBeenCalledOnce()
      expect(store.listClaims('home')).toHaveLength(1)
      const episode = store.db.prepare('SELECT payload FROM v2_episode_context WHERE episode_id=?').get('episode')
      expect(JSON.parse(String(episode?.payload))).toMatchObject({ ends_at: now + 1_000 })
    } else {
      expect(extractor).not.toHaveBeenCalled()
      expect(store.listClaims('home')).toHaveLength(0)
      expect(store.db.prepare('SELECT kind FROM memory_evidence ORDER BY kind').all().map(row => row.kind)).toEqual(['confirmation'])
      expect(restarted.enqueue({ ...signal, externalId: 'late' }, restartAt)).toBe(false)
    }
  } finally {
    store?.close()
    store = undefined
    rmSync(directory, { recursive: true, force: true })
  }
})

it.each(['binding', 'activity'] as const)('drops a revoked job and rejects a concurrent response after its %s changes', async change => {
  let complete: (() => void) | undefined
  const extractor = vi.fn<SemanticExtractor>((input) => new Promise(resolve => {
    complete = () => resolve({ intents: [], facts: [{
      key: 'activity', value: 'reading', truth: true, origin: 'observed',
      personId: 'actor', evidenceIds: [input.evidence[0]!.id],
    }] })
  }))
  const { db, ingress, grant, binding, signal, now } = setup(extractor)
  db.putGrant(grant)
  expect(ingress.enqueue(signal, now)).toBe(true)
  db.revokeGrant('home', grant.id, now)
  ingress.tick(now)
  await ingress.idle()
  expect(extractor).not.toHaveBeenCalled()
  db.putGrant({ ...grant, id: 'remember-new' })
  expect(ingress.enqueue({ ...signal, externalId: 'new' }, now)).toBe(true)
  ingress.tick(now)
  expect(extractor).toHaveBeenCalledTimes(1)
  if (change === 'binding') ingress.bind({ ...binding, devicePersonId: 'actor' })
  else ingress.setActivity({ ...binding, episodeId: 'other-episode', actorId: 'actor', startsAt: now, endsAt: now + 1_000 })
  complete?.()
  await ingress.idle()
  expect(db.listClaims('home')).toEqual([])
})

it('rechecks the native observation binding before dispatching an already queued reminder', async () => {
  const reading = { key: 'activity', value: 'reading' }
  const extractor: SemanticExtractor = async ({ evidence }) => ({ intents: [], facts: [{
    ...reading, truth: true, origin: 'observed', personId: 'actor', evidenceIds: [evidence[0]!.id],
  }] })
  const { db, runtime, ingress, binding, grant, signal, now } = setup(extractor)
  const second = { source: 'connector' as const, endpointId: 'reader' }
  db.putGrant({ ...grant, restrictions: { sourceKeys: ['gateway', 'reader'], kinds: ['vlm', 'connector'] } })
  db.putGrant({ ...grant, id: 'deliver', operation: 'deliver', restrictions: { channels: ['local-file'] } })
  runtime.putIntent({
    rule: { scope_id: 'home', id: 'notice', source: 'ambient_claim', actor: { person_id: 'actor' }, when: [reading] },
    basisEvidenceId: 'permission', recipientId: 'actor', purpose: 'assist', text: 'Read with focus.',
    channel: 'local-file', revision: 1, state: 'active',
  })
  ingress.bind({ ...binding, observationPredicates: [reading] })
  ingress.bind({ ...binding, ...second, sourceKey: 'reader', devicePersonId: 'actor', observationPredicates: [reading] })
  ingress.setActivity({ source: 'esp32-sense', endpointId: 'dev-1', episodeId: 'episode',
    actorId: 'actor', startsAt: now - 1000, endsAt: now + 1000 })
  ingress.setActivity({ ...second, episodeId: 'episode', actorId: 'actor', startsAt: now - 1000, endsAt: now + 1000 })
  expect(ingress.enqueue({ ...signal, capturedTo: undefined }, now)).toBe(true)
  ingress.tick(now)
  await ingress.idle()
  expect(ingress.enqueue({ ...signal, ...second, kind: 'connector', externalId: 'second-reading', capturedTo: undefined }, now)).toBe(true)
  ingress.tick(now)
  await ingress.idle()
  expect(runtime.listActions('home')[0]?.status).toBe('queued')

  ingress.bind({ ...binding, observationPredicates: [] })
  const send = vi.fn(async () => 'sent' as const)
  expect(await runtime.dispatchNext(send, now)).toBe(true)
  expect(send).not.toHaveBeenCalled()
  expect(runtime.listActions('home')[0]?.status).toBe('canceled')
})

it('projects an authenticated room agreement and two later native inputs across a restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-native-household-'))
  const path = join(directory, 'memory.sqlite')
  try {
    const now = Date.now()
    const spokenAt = now - 2 * 60 * 60_000
    const lateAt = now + 100
    const timestamp = (at: number) => new Date(at).toISOString()
    const extractor = vi.fn<SemanticExtractor>(async ({ evidence }) => {
      const item = evidence[0]!
      if (item.kind === 'asr') {
        expect(item).toMatchObject({ speakerPersonId: 'guardian', addresseePersonId: 'child', occurredAt: spokenAt })
        expect(item.text).toContain('以后')
        return { intents: [{
          evidenceIds: [item.id], actor: { personId: 'child' }, recipientPersonId: 'child',
          appliesTo: 'future_episodes',
          when: [{ key: 'activity', value: 'homework' }, { key: 'phone_activity', value: 'short_video' }],
          exceptions: [], time: null, message: '先把作业做完。',
        }], facts: [] }
      }
      const predicate = item.kind === 'vlm' ? { key: 'activity', value: 'homework' }
        : { key: 'phone_activity', value: 'short_video' }
      return { intents: [], facts: [{ ...predicate, evidenceIds: [item.id],
        personId: 'child', origin: 'observed', truth: true }] }
    })
    const db = store = new MemoryStore(path)
    const runtime = new MemoryRuntime(db, 'active')
    const before = new NativeIngress(runtime, extractor)
    const shared = { scopeId: 'home', timeZone: 'Asia/Hong_Kong', purpose: 'assist' }
    db.putScope({ id: 'home', kind: 'household', timeZone: shared.timeZone })
    for (const id of ['guardian', 'child']) db.putPerson({ id, scopeId: 'home' })
    db.appendEvidence({ id: 'permission', externalId: 'permission', sourceKey: 'setup',
      scopeId: 'home', kind: 'confirmation', receivedAt: spokenAt - 100 })
    for (const id of ['guardian', 'child']) db.putGrant({
      scopeId: 'home', id: 'remember-' + id, grantedByPersonId: id, subjectPersonId: id,
      operation: 'remember', granteeRef: 'kairos', purpose: 'assist', confirmationEvidenceId: 'permission',
      validFrom: spokenAt - 50,
      restrictions: { sourceKeys: ['verified-mic', 'desk-camera', 'registered-phone'] },
    })
    db.putGrant({
      scopeId: 'home', id: 'deliver-child', grantedByPersonId: 'child', subjectPersonId: 'child',
      operation: 'deliver', granteeRef: 'kairos', purpose: 'assist', confirmationEvidenceId: 'permission',
      validFrom: spokenAt - 50,
      restrictions: { sourceKeys: ['verified-mic'], channels: ['local-file'] },
    })
    before.bind({
      ...shared, source: 'room-dialogue', endpointId: 'room-provider', sourceKey: 'verified-mic',
      peopleBySender: { 'voice-guardian': 'guardian', 'voice-alias': 'guardian', 'voice-child': 'child' },
      ambientReminders: { guardian: { child: 'local-file' } },
      futureEpisodeWindowMs: 24 * 60 * 60_000,
    })
    before.bind({ ...shared, source: 'esp32-sense', endpointId: 'desk-unit', sourceKey: 'desk-camera' })
    before.bind({ ...shared, source: 'connector', endpointId: 'activity-feed', sourceKey: 'registered-phone' })
    const dialogue: NativeRoomUtterance = {
      endpointId: 'room-provider', externalId: 'verified-turn-1', speakerKey: 'voice-guardian', addresseeKey: 'voice-child',
      capturedFrom: timestamp(spokenAt), capturedTo: timestamp(spokenAt + 5000),
      text: '苗苗，以后做作业的时候，如果手机在放短视频，就先把作业做完。',
    }
    expect(nativeRoomUtteranceSchema.safeParse({ ...dialogue, scopeId: 'another-home' }).success).toBe(false)
    expect(before.enqueueRoomUtterance({ ...dialogue, speakerKey: 'unknown-voice' }, now)).toBe(false)
    expect(before.enqueueRoomUtterance({ ...dialogue, addresseeKey: 'voice-alias' }, now)).toBe(false)
    expect(before.enqueueRoomUtterance({ ...dialogue, capturedTo: dialogue.capturedFrom }, now)).toBe(false)
    expect(extractor).not.toHaveBeenCalled()
    expect(before.enqueueRoomUtterance(dialogue, now)).toBe(true)
    before.tick(now)
    await before.idle()
    expect(extractor).toHaveBeenCalledOnce()
    expect(runtime.listActions('home')).toEqual([])

    db.close()
    const restarted = store = new MemoryStore(path)
    const restartedRuntime = new MemoryRuntime(restarted, 'active')
    const after = new NativeIngress(restartedRuntime, extractor)
    const group = {
      episodeId: 'later-homework', actorId: 'child', startsAt: lateAt - 50, endsAt: lateAt + 1000,
      endpoints: [
        { source: 'esp32-sense' as const, endpointId: 'desk-unit' },
        { source: 'connector' as const, endpointId: 'activity-feed' },
      ],
    }
    after.setActivityGroup(group)
    const camera: NativeSignal = {
      source: 'esp32-sense', endpointId: 'desk-unit', externalId: 'capture-1',
      kind: 'vlm', mode: 'ambient', text: '桌前的人正在写作业。',
      capturedFrom: timestamp(lateAt), capturedTo: timestamp(lateAt + 10),
    }
    expect(after.enqueue({ ...camera, capturedTo: timestamp(group.endsAt + 1) }, lateAt + 20)).toBe(false)
    expect(after.enqueue({ ...camera, actorKey: 'unmapped-human' }, lateAt + 20)).toBe(false)
    expect(after.enqueue(camera, lateAt + 20)).toBe(true)
    after.tick(lateAt + 20)
    await after.idle()
    expect(restartedRuntime.listActions('home')).toEqual([])

    const phone: NativeSignal = {
      source: 'connector', endpointId: 'activity-feed', externalId: 'session-1',
      kind: 'connector', mode: 'ambient', text: '设备记录短视频进入播放状态。',
      capturedFrom: timestamp(lateAt + 1),
    }
    expect(after.enqueue(phone, lateAt + 20)).toBe(true)
    after.tick(lateAt + 20)
    await after.idle()
    expect(extractor).toHaveBeenCalledTimes(3)
    expect(restartedRuntime.listActions('home')).toMatchObject([{ status: 'queued', action: {
      recipientId: 'child', channel: 'local-file', text: '先把作业做完。',
    } }])
  } finally {
    store?.close()
    store = undefined
    for (const file of ['memory.sqlite', 'memory.sqlite-journal', 'memory.sqlite-wal', 'memory.sqlite-shm']) {
      rmSync(join(directory, file), { force: true })
    }
    rmdirSync(directory)
  }
})

it.each([
  { scenario: 'the addressee grants the source and the speaker may propose assistance', phoneGrant: true, ambientRoute: true },
  { scenario: 'the addressee’s connector grant has expired', phoneGrant: false, ambientRoute: true },
  { scenario: 'the confirmed speaker has no ambient assistance route', phoneGrant: true, ambientRoute: false },
])('checks native catalog authority when $scenario', async ({ phoneGrant, ambientRoute }) => {
  const phrase = '手机在放娱乐视频'
  const predicate = { key: 'condition', value: phrase }
  const field = { key: 'phone.playback', value: 'entertainment' }
  const { db, runtime, ingress, now } = setup(async ({ evidence }) => ({
    compiledStanding: true, facts: [],
    intents: [{
      evidenceIds: [evidence[0]!.id], actor: { personId: 'child' }, recipientPersonId: 'child',
      appliesTo: 'future_episodes', when: [{ key: 'condition', value: '在写作业' }, predicate],
      exceptions: [], time: null, message: '先做完作业。',
    }],
  }))
  const shared = { scopeId: 'home', timeZone: 'Asia/Hong_Kong', purpose: 'assist' }
  db.putScope({ id: 'other-home', kind: 'household', timeZone: shared.timeZone })
  for (const [scopeId, id] of [['home', 'guardian'], ['home', 'child'], ['home', 'sibling'], ['other-home', 'child']] as const) {
    db.putPerson({ scopeId, id })
  }
  ingress.bind({
    ...shared, source: 'room-dialogue', endpointId: 'room', sourceKey: 'room-audio',
    peopleBySender: { parent: 'guardian', xiaoyu: 'child' },
    ambientReminders: ambientRoute ? { guardian: { child: 'local-file' } } : undefined,
    futureEpisodeWindowMs: 60_000,
  })
  const phone = { ...shared, source: 'connector' as const, endpointId: 'phone', sourceKey: 'child-phone',
    devicePersonId: 'child', predicateCatalog: [{ ...field, aliases: [phrase] }] }
  ingress.bind(phone)
  ingress.bind({ ...phone, endpointId: 'sibling-phone', sourceKey: 'sibling-phone', devicePersonId: 'sibling' })
  ingress.bind({ ...phone, endpointId: 'other-phone', scopeId: 'other-home' })

  const grant = { scopeId: shared.scopeId, purpose: shared.purpose, granteeRef: 'kairos',
    confirmationEvidenceId: 'permission', validFrom: now - 2_000 }
  for (const person of ['guardian', 'child']) db.putGrant({
    ...grant, id: 'room-' + person, operation: 'remember', grantedByPersonId: person, subjectPersonId: person,
    restrictions: { sourceKeys: ['room-audio'], kinds: ['asr'] },
  })
  db.putGrant({ ...grant, id: 'deliver', operation: 'deliver', grantedByPersonId: 'child', subjectPersonId: 'child',
    restrictions: { sourceKeys: ['room-audio'], channels: ['local-file'] } })
  db.putGrant({ ...grant, id: 'child-digital', operation: 'remember', grantedByPersonId: 'child', subjectPersonId: 'child',
    validTo: phoneGrant ? undefined : now - 500, restrictions: { sourceKeys: ['child-phone'], kinds: ['connector'] } })
  db.putGrant({ ...grant, id: 'guardian-digital', operation: 'remember', grantedByPersonId: 'guardian', subjectPersonId: 'guardian',
    restrictions: { sourceKeys: ['child-phone'], kinds: ['connector'] } })
  db.putGrant({ ...grant, id: 'sibling-digital', operation: 'remember', grantedByPersonId: 'sibling', subjectPersonId: 'sibling',
    restrictions: { sourceKeys: ['sibling-phone'], kinds: ['connector'] } })

  expect(ingress.enqueueRoomUtterance({
    endpointId: 'room', externalId: 'standing', speakerKey: 'parent', addresseeKey: 'xiaoyu',
    capturedFrom: new Date(now - 1_000).toISOString(), capturedTo: new Date(now - 750).toISOString(),
    text: '小宇，以后你在写作业，要是手机在放娱乐视频，就先做完作业。',
  }, now)).toBe(true)
  ingress.tick(now)
  await ingress.idle()

  const projection = db.db.prepare("SELECT intents_json FROM v2_evidence_projection WHERE scope_id='home'").get()
  const [intent] = JSON.parse(String(projection?.intents_json))
  if (phoneGrant && ambientRoute) {
    expect(intent.state).toBe('active')
    expect(runtime.getIntent('home', intent.id)).toMatchObject({
      recipientId: 'child', rule: { source: 'ambient_claim', actor: { person_id: 'child' },
        when: [{ key: 'condition', value: '在写作业' }, { ...predicate, connector: {
          ...field, sourceKey: phone.sourceKey, endpointId: phone.endpointId, bindingRevision: 1,
        } }],
      },
    })
  } else {
    expect(intent.state).toBe('proposed')
    expect(runtime.getIntent('home', intent.id)).toBeUndefined()
  }
})

it.each([
  'authorized',
  'foreign scope',
  'foreign purpose',
  'another member',
  'expired camera grant',
  'expired connector grant',
  'competing direct catalog',
  'competing camera composition',
] as const)('checks composed camera and connector catalog authority with %s', async scenario => {
  const activityPhrase = '做作業的時候'
  const cameraFact = { key: 'desk.writing', value: true }
  const contextFact = { key: 'desk.session', value: true }
  const { db, runtime, ingress, now } = setup(async input => {
    const standing = standingIntentInput(input)
    expect(standing?.wire.listenerName).toBe('小雨')
    const candidate = compileStandingIntent(standing!, JSON.stringify({ rule: {
      targetQuote: '小雨', standingQuote: '做作業的時候不要玩手機', conditions: [activityPhrase],
      exceptionGroups: [['可以查資料']], actionQuote: '不要玩手機',
    } }))
    expect(candidate?.when).toContainEqual({ key: 'condition', value: activityPhrase })
    return { compiledStanding: true, facts: [], intents: [candidate!] }
  })
  const shared = { scopeId: 'home', timeZone: 'Asia/Hong_Kong', purpose: 'assist' }
  db.putScope({ id: 'other-home', kind: 'household', timeZone: shared.timeZone })
  db.putPerson({ scopeId: 'home', id: 'child', displayName: '小雨' })
  db.putPerson({ scopeId: 'home', id: 'guardian' })
  db.putPerson({ scopeId: 'home', id: 'sibling' })
  db.putPerson({ scopeId: 'other-home', id: 'child' })
  ingress.bind({ ...shared, source: 'room-dialogue', endpointId: 'room', sourceKey: 'room-audio',
    peopleBySender: { parent: 'guardian', listener: 'child' },
    ambientReminders: { guardian: { child: 'local-file' } }, futureEpisodeWindowMs: 60_000 })
  const camera = { ...shared, source: 'esp32-sense' as const, endpointId: 'child-camera', sourceKey: 'camera',
    devicePersonId: 'child', observationPredicates: [cameraFact], observationCompositions: [{
      aliases: [activityPhrase], observation: cameraFact, context: { ...contextFact, endpointId: 'desk' },
    }] }
  ingress.bind(camera)
  if (scenario === 'competing camera composition') {
    ingress.bind({ ...camera, endpointId: 'other-camera', sourceKey: 'second-camera' })
  }
  ingress.bind({
    ...shared, source: 'connector', endpointId: 'desk', sourceKey: 'desk-state', devicePersonId: 'child',
    ...(scenario === 'foreign scope' && { scopeId: 'other-home' }),
    ...(scenario === 'foreign purpose' && { purpose: 'other-use' }),
    ...(scenario === 'another member' && { devicePersonId: 'sibling' }),
    ...(scenario === 'competing direct catalog' && { predicateCatalog: [{ ...contextFact, aliases: [activityPhrase] }] }),
  })

  const grant = { scopeId: shared.scopeId, purpose: shared.purpose, granteeRef: 'kairos',
    confirmationEvidenceId: 'permission', validFrom: now - 2_000 }
  for (const person of ['child', 'guardian']) db.putGrant({
    ...grant, id: 'room-' + person, operation: 'remember', grantedByPersonId: person, subjectPersonId: person,
    restrictions: { sourceKeys: ['room-audio'], kinds: ['asr'] },
  })
  const asChild = { ...grant, grantedByPersonId: 'child', subjectPersonId: 'child' }
  db.putGrant({ ...asChild, id: 'deliver', operation: 'deliver',
    restrictions: { sourceKeys: ['room-audio'], channels: ['local-file'] } })
  db.putGrant({ ...asChild, id: 'remember-camera', operation: 'remember',
    restrictions: { sourceKeys: ['camera', 'second-camera'], kinds: ['vlm'] },
    validTo: scenario === 'expired camera grant' ? now - 1 : undefined })
  db.putGrant({ ...asChild, id: 'remember-desk', operation: 'remember',
    restrictions: { sourceKeys: ['desk-state'], kinds: ['connector'] },
    validTo: scenario === 'expired connector grant' ? now - 1 : undefined })

  expect(ingress.enqueueRoomUtterance({
    endpointId: 'room', externalId: 'composed-standing', speakerKey: 'parent', addresseeKey: 'listener',
    capturedFrom: new Date(now - 1_000).toISOString(), capturedTo: new Date(now - 750).toISOString(),
    text: '小雨,做作業的時候不要玩手機,可以查資料。',
  }, now)).toBe(true)
  ingress.tick(now)
  await ingress.idle()

  const projection = db.db.prepare("SELECT intents_json FROM v2_evidence_projection WHERE scope_id='home'").get()
  const candidates = JSON.parse(String(projection?.intents_json))
  expect(candidates).toHaveLength(1)
  const [intent] = candidates
  if (scenario === 'authorized') {
    expect(intent.state).toBe('active')
    expect(runtime.getIntent('home', intent.id)?.rule.when).toEqual([
      { ...contextFact, connector: { ...contextFact, sourceKey: 'desk-state', endpointId: 'desk', bindingRevision: 1 } },
      { ...cameraFact, observation: { source: 'esp32-sense', endpointId: 'child-camera', sourceKey: 'camera', bindingRevision: 1 } },
      { key: 'condition', value: '玩手機' },
    ])
  } else {
    expect(intent.state).toBe('proposed')
    expect(runtime.getIntent('home', intent.id)).toBeUndefined()
  }
})

it('keeps a group atomic when endpoints belong to different scopes or repeat the same evidence source', () => {
  const { db, ingress, now, binding } = setup(async () => ({ facts: [], intents: [] }))
  db.putScope({ id: 'another-home', kind: 'household', timeZone: 'Asia/Hong_Kong' })
  ingress.bind({ ...binding, source: 'connector', endpointId: 'remote', scopeId: 'another-home', sourceKey: 'other' })
  ingress.bind({ ...binding, source: 'connector', endpointId: 'duplicate-origin' })
  const camera = { source: 'esp32-sense' as const, endpointId: 'dev-1' }
  const block = { episodeId: 'new-episode', actorId: 'actor', startsAt: now, endsAt: now + 5_000 }
  expect(() => ingress.setActivityGroup({ ...block, endpoints: [camera, { source: 'connector', endpointId: 'remote' }] }))
    .toThrow('must share a scope and purpose')
  expect(() => ingress.setActivityGroup({ ...block, endpoints: [camera, { source: 'connector', endpointId: 'duplicate-origin' }] }))
    .toThrow('must use distinct source keys')
  const raw = db.db.prepare("SELECT payload FROM v2_native_activity WHERE endpoint_id='dev-1'").get()?.payload
  expect(JSON.parse(String(raw)).episodeId).toBe('episode')
})

it('routes bounded native Sense captures through the verified single-person activity without identifying an audio speaker', async () => {
  const extractor = vi.fn<SemanticExtractor>(async () => ({ intents: [], facts: [] }))
  const { db, ingress, binding, grant, signal, now } = setup(extractor)
  const timestamp = (at: number) => new Date(at).toISOString()
  db.putGrant({ ...grant, restrictions: { sourceKeys: ['gateway'], kinds: ['vlm', 'asr'] } })
  db.putPerson({ id: 'other-person', scopeId: 'home' })
  ingress.bind({ ...binding, devicePersonId: 'actor' })
  ingress.bind({ ...binding, source: 'connector', endpointId: 'phone', sourceKey: 'phone-activity' })
  expect(ingress.captureTarget('home', binding.endpointId, now)).toBeUndefined()
  expect(ingress.enqueue(signal, now)).toBe(false)

  const endpoints = [{ source: binding.source, endpointId: binding.endpointId },
    { source: 'connector' as const, endpointId: 'phone' }]
  const activity = { episodeId: 'reserved-desk', startsAt: now - 1_000, endsAt: now + 1_000, endpoints }
  expect(() => ingress.setActivityGroup({ ...activity, actorId: 'other-person' })).toThrow('Invalid native activity')
  ingress.setActivityGroup(activity)
  expect(ingress.captureTarget('home', binding.endpointId, activity.startsAt)).toEqual({
    scopeId: 'home', sourceKey: 'gateway', purpose: 'assist', actorId: 'actor',
    episodeId: activity.episodeId, endsAt: activity.endsAt,
  })
  expect(ingress.captureTarget('other-home', binding.endpointId, now)).toBeUndefined()
  expect(ingress.captureTarget('home', binding.endpointId, activity.startsAt - 1)).toBeUndefined()
  expect(ingress.captureTarget('home', binding.endpointId, activity.endsAt)).toBeUndefined()
  expect(ingress.enqueue({ ...signal, capturedTo: timestamp(activity.endsAt + 1) }, now)).toBe(false)
  expect(ingress.enqueue({ ...signal, capturedTo: timestamp(now - 1) }, now)).toBe(false)
  expect(ingress.enqueue({ ...signal, mode: 'addressed_to_agent' }, now)).toBe(false)

  const state = new Map<string, unknown>()
  const legacy = {
    get<T>(key: string) { return state.get(key) as T | undefined },
    set<T>(key: string, value: T | undefined) { state.set(key, value) },
    keys(prefix: string) { return [...state.keys()].filter(key => key.startsWith(prefix)) },
  }
  const queued: boolean[] = []
  const captures = await runSense('user', {
    device: binding.endpointId, sessionId: 'hardware-sense', dir: 'capture', status: 'ok',
    startedAt: timestamp(now - 400), endedAt: timestamp(now - 50),
    frames: [{ path: 'capture/frame-1.jpg', bytes: 5_000, contentType: 'image/jpeg',
      capturedAt: timestamp(now - 300), likelyBlank: false }],
    audio: { path: 'capture/audio.wav', bytes: 5000, audioBytes: 4956, durationMs: 310, sampleRate: 8000 },
  }, {
    observations: new ObservationStore(legacy), sessions: new PerceptionSessionStore(legacy),
    perception: {
      describeImage: async () => ({ summary: '桌边的人正在写字。' }),
      transcribeAudio: async () => ({ transcript: '知道了，马上过来。' }),
    },
    onObservation(observation) {
      queued.push(ingress.enqueue({ ...observation, endpointId: observation.deviceId }, now))
    },
  })
  expect(captures.status).toBe('ok')
  expect(queued).toEqual([true, true])
  ingress.tick(now)
  await ingress.idle()
  ingress.tick(now)
  await ingress.idle()
  const input = extractor.mock.calls.map(([request]) => request)
  expect(input).toHaveLength(2)
  expect(input[0]?.evidence[0]).toMatchObject({ kind: 'vlm', occurredAt: now - 300 })
  expect(input[1]?.evidence[0]).toMatchObject({ kind: 'asr', occurredAt: now - 400 })
  expect(input[1]?.evidence[0]?.speakerPersonId).toBeUndefined()
  expect(input[1]?.people).toMatchObject([{ id: 'actor' }])
})

function connectorLifecycleSetup(extractor: SemanticExtractor, path = ':memory:') {
  const db = store = new MemoryStore(path)
  const runtime = new MemoryRuntime(db, 'active')
  const ingress = new NativeIngress(runtime, extractor)
  const now = Date.now()
  const owner = { source: 'connector' as const, endpointId: 'phone' }
  const camera = { source: 'esp32-sense' as const, endpointId: 'camera' }
  const common = { scopeId: 'home', timeZone: 'Asia/Hong_Kong', purpose: 'study', devicePersonId: 'child' }
  db.putScope({ id: 'home', kind: 'household', timeZone: common.timeZone })
  db.putScope({ id: 'elsewhere', kind: 'personal', timeZone: common.timeZone })
  db.putPerson({ scopeId: 'home', id: 'child' })
  db.putPerson({ scopeId: 'home', id: 'other-member' })
  db.putPerson({ scopeId: 'elsewhere', id: 'child' })
  db.appendEvidence({ scopeId: 'home', id: 'basis', sourceKey: 'setup', externalId: 'basis', kind: 'message', receivedAt: now })
  for (const operation of ['remember', 'deliver'] as const) db.putGrant({
    scopeId: 'home', id: operation, grantedByPersonId: 'child', subjectPersonId: 'child', granteeRef: 'kairos',
    operation, purpose: 'study', confirmationEvidenceId: 'basis', validFrom: now - 1000,
    restrictions: operation === 'remember' ? { sourceKeys: ['phone-activity', 'camera-sense'] } : { channels: ['local-file'] },
  })
  ingress.bind({ ...common, ...owner, sourceKey: 'phone-activity' })
  ingress.bind({ ...common, ...camera, sourceKey: 'camera-sense' })
  const plan = ingress.resolveConnectorActivityPlan({ endpointId: owner.endpointId, actorId: 'child',
    endpoints: [camera], maxDurationMs: 60_000 })
  return { db, runtime, ingress, now, plan, common, owner, camera }
}

it('admits automatic capture only for the credential, plan and endpoint that opened the observed episode', () => {
  const { ingress, now, common, owner, camera } = connectorLifecycleSetup(async () => ({ intents: [], facts: [] }))
  const sharedCamera = { ...camera, endpointId: 'shared-camera' }
  ingress.bind({ ...common, ...sharedCamera, sourceKey: 'shared-camera', devicePersonId: undefined })
  const plan = ingress.resolveConnectorActivityPlan({ endpointId: owner.endpointId, actorId: 'child',
    endpoints: [camera, sharedCamera], maxDurationMs: 60_000 })
  const predicate = { key: 'focus.state', value: true }
  const approved = { plan, predicate, credentialId: 'opener' }
  const rotated = { ...approved, credentialId: 'rotated' }
  const send = (externalId: string, at: number, truth: boolean, permission = approved) => ingress.recordStructuredConnector({
    endpointId: owner.endpointId, externalId, capturedFrom: new Date(at).toISOString(), facts: [{ ...predicate, truth }],
  }, now, permission)

  const manual = ingress.openConnectorActivity(plan, { activityId: 'manual', startedAt: now - 30 }, now)
  expect(ingress.captureTarget('home', camera.endpointId, now)?.episodeId).toBe(manual.episodeId)
  expect(ingress.observedCaptureTarget(approved, camera.endpointId, now)).toBeUndefined()
  ingress.closeConnectorActivity(plan, { activityId: 'manual', endedAt: now - 25 }, now)
  expect(send('on', now - 20, true)).toBe('recorded')
  const first = ingress.observedCaptureTarget(approved, camera.endpointId, now)
  expect(first).toEqual({ ...ingress.captureTarget('home', camera.endpointId, now), openedAt: now - 20 })
  expect(ingress.captureTarget('home', sharedCamera.endpointId, now)?.episodeId).toBe(first?.episodeId)
  expect(ingress.observedCaptureTarget(approved, sharedCamera.endpointId, now)).toBeUndefined()
  expect(first?.episodeId).not.toBe(manual.episodeId)
  expect(ingress.observedCaptureTarget({ plan, predicate }, camera.endpointId, now)).toBeUndefined()
  expect(ingress.observedCaptureTarget(rotated, camera.endpointId, now)).toBeUndefined()
  expect(ingress.observedCaptureTarget({ ...approved, predicate: { key: 'different', value: true } }, camera.endpointId, now))
    .toBeUndefined()
  expect(ingress.observedCaptureTarget({ ...approved, plan: { ...plan, maxDurationMs: plan.maxDurationMs + 1 } }, camera.endpointId, now))
    .toBeUndefined()
  const anotherCamera = { ...camera, endpointId: 'other-camera' }
  ingress.bind({ ...common, ...anotherCamera, sourceKey: 'other-camera' })
  ingress.setActivity({ ...anotherCamera, episodeId: first!.episodeId, actorId: 'child', startsAt: now - 20, endsAt: first!.endsAt })
  expect(ingress.captureTarget('home', anotherCamera.endpointId, now)?.episodeId).toBe(first!.episodeId)
  expect(ingress.observedCaptureTarget(approved, anotherCamera.endpointId, now)).toBeUndefined()

  expect(send('still-on', now - 15, true, rotated)).toBe('recorded')
  expect(ingress.observedCaptureTarget(rotated, camera.endpointId, now)).toBeUndefined()
  expect(ingress.observedCaptureTarget(approved, camera.endpointId, now)).toEqual(first)
  expect(send('off', now - 10, false, rotated)).toBe('recorded')
  expect(ingress.observedCaptureTarget(approved, camera.endpointId, now)).toBeUndefined()
  expect(send('new-on', now - 5, true, rotated)).toBe('recorded')
  expect(ingress.observedCaptureTarget(approved, camera.endpointId, now)).toBeUndefined()
  expect(ingress.observedCaptureTarget(rotated, camera.endpointId, now)).toMatchObject({ openedAt: now - 5 })
  ingress.bind({ ...common, ...camera, sourceKey: 'camera-rebound' })
  expect(ingress.observedCaptureTarget(rotated, camera.endpointId, now)).toBeUndefined()
})

it('checks the observed opening evidence and its ongoing connector grant before automatic capture', () => {
  const { db, ingress, now, plan, owner, camera } = connectorLifecycleSetup(async () => ({ intents: [], facts: [] }))
  const predicate = { key: 'report.active', value: true }
  const approved = { plan, predicate, credentialId: 'opener' }
  const send = (externalId: string, at: number, truth: boolean) => ingress.recordStructuredConnector({
    endpointId: owner.endpointId, externalId, capturedFrom: new Date(at).toISOString(), facts: [{ ...predicate, truth }],
  }, now, approved)
  expect(send('on', now - 100, true)).toBe('recorded')
  expect(ingress.observedCaptureTarget(approved, camera.endpointId, now)).toMatchObject({ openedAt: now - 100 })
  db.revokeGrant('home', 'remember', now - 50)
  const { revokedAt: _revoked, ...previous } = db.getGrant('home', 'remember')!
  db.putGrant({ ...previous, id: 'renewed', validFrom: now - 49 })
  expect(ingress.captureTarget('home', camera.endpointId, now)).toBeDefined()
  expect(ingress.observedCaptureTarget(approved, camera.endpointId, now)).toBeUndefined()

  expect(send('off', now - 40, false)).toBe('recorded')
  expect(send('new-on', now - 30, true)).toBe('recorded')
  expect(ingress.observedCaptureTarget(approved, camera.endpointId, now)).toMatchObject({ openedAt: now - 30 })
  const opening = db.db.prepare("SELECT id FROM memory_evidence WHERE scope_id='home' AND occurred_from=?").get(now - 30)
  expect(typeof opening?.id).toBe('string')
  db.withdrawEvidence('home', String(opening?.id), now)
  expect(ingress.observedCaptureTarget(approved, camera.endpointId, now)).toBeUndefined()
})

it('starts and ends an episode from ordered scoped structured observations', async () => {
  const extractor: SemanticExtractor = async ({ evidence }) => ({ intents: [], facts: [{
    key: 'work.activity', value: 'writing', origin: 'observed', truth: true, personId: 'child', evidenceIds: [evidence[0]!.id],
  }] })
  const { db, runtime, ingress, now, plan, camera, owner } = connectorLifecycleSetup(extractor)
  const predicate = { key: 'focus.state', value: true }
  const send = (externalId: string, from: number, truth: boolean, receivedAt = now, validUntil?: number) => ingress.recordStructuredConnector({
    endpointId: owner.endpointId, externalId, capturedFrom: new Date(from).toISOString(),
    facts: [{ ...predicate, truth }], ...(validUntil === undefined ? {} : { validUntil: new Date(validUntil).toISOString() }),
  }, receivedAt, { plan, predicate })
  runtime.putIntent({
    rule: { scope_id: 'home', id: 'task', source: 'ambient_claim', actor: { person_id: 'child' },
      when: [predicate, { key: 'work.activity', value: 'writing' }] },
    basisEvidenceId: 'basis', recipientId: 'child', purpose: 'study', text: '保持专注。',
    channel: 'local-file', revision: 1, state: 'active',
  })
  expect(send('before-permission', now - 1_001, true)).toBe('ignored')
  expect(send('on', now - 10, true)).toBe('recorded')
  expect(send('on', now - 10, true)).toBe('duplicate')
  const first = ingress.captureTarget('home', camera.endpointId, now)
  expect(first).toMatchObject({ actorId: 'child', endsAt: now - 10 + plan.maxDurationMs })
  expect(ingress.captureTarget('elsewhere', camera.endpointId, now)).toBeUndefined()
  expect(ingress.enqueue({ ...camera, externalId: 'first-image', kind: 'vlm', mode: 'ambient',
    text: 'The enrolled person is writing.', capturedFrom: new Date(now).toISOString() }, now)).toBe(true)
  ingress.tick(now)
  await ingress.idle()
  expect(runtime.listActions('home')).toMatchObject([{ status: 'queued', action: { recipientId: 'child' } }])

  expect(send('still-on', now + 1, true, now + 2)).toBe('recorded')
  expect(ingress.captureTarget('home', camera.endpointId, now + 2)).toEqual(first)
  expect(send('expired-off', now + 3, false, now + 5, now + 4)).toBe('ignored')
  expect(ingress.captureTarget('home', camera.endpointId, now + 5)).toEqual(first)
  const beforeClose = db.db.prepare('SELECT COUNT(*) AS count FROM v2_semantic_observation').get()?.count
  expect(send('off', now + 6, false, now + 6)).toBe('recorded')
  expect(send('off', now + 6, false, now + 7)).toBe('duplicate')
  expect(db.db.prepare('SELECT COUNT(*) AS count FROM v2_semantic_observation').get()?.count).toBe(beforeClose)
  expect(ingress.captureTarget('home', camera.endpointId, now + 6)).toBeUndefined()
  expect(runtime.listActions('home')[0]?.status).toBe('canceled')
  expect(send('on-again', now + 9, true, now + 9)).toBe('recorded')
  const second = ingress.captureTarget('home', camera.endpointId, now + 9)
  expect(second?.episodeId).toBeDefined()
  expect(second?.episodeId).not.toBe(first?.episodeId)
  expect(send('late-off', now + 8, false, now + 10)).toBe('ignored')
  expect(ingress.captureTarget('home', camera.endpointId, now + 10)).toEqual(second)
})

it('rejects a pending external-source reminder after credential rotation and waits for a new sample', async () => {
  const field = { key: 'digital.foreground.category', value: 'entertainment' }
  const visual = { key: 'visible.action', value: 'writing' }
  const extractor: SemanticExtractor = async ({ evidence }) => ({ intents: [], facts: [{
    ...visual, origin: 'observed', truth: true, personId: 'child', evidenceIds: [evidence[0]!.id],
  }] })
  const { db, runtime, ingress, now, plan, owner, camera } = connectorLifecycleSetup(extractor)
  let clock = now
  const date = vi.spyOn(Date, 'now').mockImplementation(() => clock)
  try {
    const access = new SourceAccess(db, (source, id) => ingress.credentialBinding(source, id))
    const enrollment = { ...owner, evidence: [{ key: field.key, values: [field.value] }] }
    const original = access.issue(enrollment, now - 50)
    const peer = access.issue(enrollment, now - 50)
    const routes: Parameters<DeviceApiHost['register']>[0][] = []
    registerStructuredConnector({ register(route) { routes.push(route); return () => {} } }, ingress, access)
    async function report(token: string, externalId: string, at: number, truth = true) {
      const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({ externalId,
        capturedFrom: new Date(at).toISOString(), facts: [{ ...field, truth }],
      }))]), { method: 'POST', headers: { 'x-kairos-source-token': token } })
      let status = 0
      let body: unknown
      await routes[0]!.handler(request as unknown as IncomingMessage, {
        writeHead: (code: number) => { status = code }, end: (data: string) => { body = JSON.parse(data) },
      } as unknown as ServerResponse)
      return { status, body }
    }
    const opened = ingress.openConnectorActivity(plan, { activityId: 'trusted-window', startedAt: now - 20 }, now)
    expect(opened.status).toBe('opened')
    const endpoint = plan.endpoints.find(item => item.endpointId === owner.endpointId)!
    runtime.putIntent({ rule: { scope_id: 'home', id: 'focus-notice', source: 'ambient_claim', actor: { person_id: 'child' },
      when: [visual, { ...field, connector: { ...field, ...endpoint, sourceKey: 'phone-activity' } }],
    }, basisEvidenceId: 'basis', recipientId: 'child', purpose: 'study', text: 'Stay focused', channel: 'local-file', revision: 1, state: 'active' })
    expect(ingress.enqueue({ ...camera, externalId: 'frame', kind: 'vlm', mode: 'ambient',
      text: 'A person is writing.', capturedFrom: new Date(now).toISOString(),
    }, now)).toBe(true)
    ingress.tick(now)
    await ingress.idle()
    expect(ingress.recordStructuredConnector({ endpointId: owner.endpointId, externalId: 'older-untagged',
      capturedFrom: new Date(now).toISOString(), facts: [{ ...field, truth: true }],
    }, now)).toBe('recorded')
    expect(runtime.listActions('home')).toEqual([])

    clock = now + 2
    expect(await report(original.token, 'original', clock)).toEqual({ status: 202, body: { status: 'recorded' } })
    await runtime.dispatchNext(() => 'submitted', clock)
    const [receipt] = runtime.listActions('home')
    expect(receipt?.status).toBe('submitted')
    expect(JSON.parse(String(db.db.prepare(`SELECT payload FROM v2_semantic_observation
      WHERE json_extract(payload,'$.credentialId')=?`).get(original.id)?.payload)).credentialId).toBe(original.id)

    clock = now + 3
    const replacement = access.rotate(original.id, clock)!
    const terminal = vi.fn(async () => 'sent' as const)
    const outbound = createNoticeChannel(runtime, terminal, () => clock)
    const id = receipt!.action.id
    expect(await outbound.channel!.send({} as never, { id, kind: 'notice', text: receipt!.action.text,
      channel: { source: NOTICE_KIND, thread: id, address: { routeId: id } },
    })).toBe('gone')
    expect(terminal).not.toHaveBeenCalled()
    expect(runtime.listActions('home')[0]?.status).toBe('canceled')

    expect(await report(replacement.token, 'relabelled-capture', now + 2)).toEqual({ status: 202, body: { status: 'ignored' } })
    expect(await report(peer.token, 'late-peer', now + 1)).toEqual({ status: 202, body: { status: 'recorded' } })
    const decision = () => JSON.parse(String(db.db.prepare('SELECT payload FROM v2_notice_decision ORDER BY rowid DESC LIMIT 1')
      .get()?.payload)).result
    expect(decision()).toMatchObject({ kind: 'observe', reason: 'evidence_missing' })
    clock = now + 4
    expect(await report(replacement.token, 'replacement', clock)).toEqual({ status: 202, body: { status: 'recorded' } })
    expect(decision()).toMatchObject({ kind: 'deliver', reason: 'conditions_supported' })
  } finally { date.mockRestore() }
})

it('withdraws a pending reminder when a current structured source reports its field as unknown', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-unknown-field-'))
  const path = join(directory, 'memory.sqlite')
  const field = { key: 'digital.foreground.category', value: 'known-category' }
  const visual = { key: 'visible.action', value: 'writing' }
  const extractor: SemanticExtractor = async ({ evidence }) => ({ intents: [], facts: [{
    ...visual, origin: 'observed', truth: true, personId: 'child', evidenceIds: [evidence[0]!.id],
  }] })
  try {
    const { db, runtime, ingress, now, plan, owner, camera } = connectorLifecycleSetup(extractor, path)
    const timestamp = (at: number) => new Date(at).toISOString()
    const report = (native: NativeIngress, externalId: string, at: number,
      facts: Array<typeof field & { truth: boolean }>, unknownKeys: string[] = [], receivedAt = at,
      withdraw?: (actionIds: readonly string[]) => void,
    ) => native.recordStructuredConnector({
      endpointId: owner.endpointId, externalId, capturedFrom: timestamp(at), facts, unknownKeys,
    }, receivedAt, undefined, withdraw)
    const opened = ingress.openConnectorActivity(plan, { activityId: 'active', startedAt: now }, now)
    expect(opened.status).toBe('opened')
    const connector = { ...field, sourceKey: 'phone-activity', endpointId: owner.endpointId,
      bindingRevision: plan.endpoints.find(endpoint => endpoint.endpointId === owner.endpointId)!.bindingRevision,
    }
    runtime.putIntent({ rule: { scope_id: 'home', id: 'reminder', source: 'ambient_claim', actor: { person_id: 'child' },
      when: [visual, { ...field, connector }],
    }, basisEvidenceId: 'basis', recipientId: 'child', purpose: 'study', text: 'Stay focused', channel: 'local-file',
    revision: 1, state: 'active' })
    expect(ingress.enqueue({ ...camera, externalId: 'frame', kind: 'vlm', mode: 'ambient',
      text: 'The enrolled person is writing.', capturedFrom: timestamp(now),
    }, now)).toBe(true)
    ingress.tick(now)
    await ingress.idle()
    expect(report(ingress, 'known', now + 1, [{ ...field, truth: true }])).toBe('recorded')
    expect(report(ingress, 'wrong-field', now + 2, [], ['unrelated.field'])).toBe('recorded')
    const [queued] = runtime.listActions('home')
    expect(queued?.status).toBe('queued')
    await runtime.dispatchNext(() => 'submitted', now + 2)
    expect(runtime.validateDelivery(queued!.action.id, queued!.action.id, queued!.action.text, now + 2)).toBeDefined()
    const claimsBefore = db.listClaims('home')
    const withdraw = vi.fn()
    expect(report(ingress, 'mixed', now + 3, [{ ...field, truth: false }], [field.key])).toBe('ignored')
    expect(report(ingress, 'unknown', now + 3, [], [field.key], now + 3, withdraw)).toBe('recorded')
    expect(withdraw).toHaveBeenCalledExactlyOnceWith([queued!.action.id])
    expect(db.listClaims('home')).toEqual(claimsBefore)
    expect(runtime.validateDelivery(queued!.action.id, queued!.action.id, queued!.action.text, now + 3)).toBeUndefined()
    db.close()

    const reopened = store = new MemoryStore(path)
    const resumedRuntime = new MemoryRuntime(reopened, 'active')
    const resumed = new NativeIngress(resumedRuntime, extractor)
    expect(report(resumed, 'unknown', now + 3, [], [field.key], now + 4, withdraw)).toBe('duplicate')
    expect(report(resumed, 'same-time-known', now + 3, [{ ...field, truth: true }], [], now + 4)).toBe('recorded')
    expect(resumedRuntime.listActions('home')).toMatchObject([{ status: 'canceled', action: { id: queued!.action.id } }])
    expect(resumedRuntime.evaluateEpisode({ id: opened.episodeId, scope_id: 'home', event_at: now + 3,
      actor: { person_id: 'child', certainty: 'confirmed' },
    }, now + 4)).toMatchObject([{ kind: 'observe', reason: 'evidence_missing' }])
    expect(withdraw).toHaveBeenCalledOnce()
  } finally {
    store?.close()
    store = undefined
    for (const file of ['memory.sqlite', 'memory.sqlite-journal', 'memory.sqlite-wal', 'memory.sqlite-shm']) {
      rmSync(join(directory, file), { force: true })
    }
    rmdirSync(directory)
  }
})

it('waits for a newer off state to rearm an expired observed episode across restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-observed-activity-'))
  const path = join(directory, 'memory.sqlite')
  try {
    const extractor: SemanticExtractor = async () => ({ intents: [], facts: [] })
    const { db, ingress, now, plan, camera, owner } = connectorLifecycleSetup(extractor, path)
    const predicate = { key: 'session.focused', value: 'active' }
    const send = (native: NativeIngress, externalId: string, at: number, truth: boolean, receivedAt = at) => native.recordStructuredConnector({
      endpointId: owner.endpointId, externalId, capturedFrom: new Date(at).toISOString(), facts: [{ ...predicate, truth }],
    }, receivedAt, { plan, predicate })
    expect(send(ingress, 'original', now, true)).toBe('recorded')
    const first = ingress.captureTarget('home', camera.endpointId, now)
    const expiry = now + plan.maxDurationMs
    ingress.tick(expiry)
    db.close()

    const reopened = store = new MemoryStore(path)
    const after = new NativeIngress(new MemoryRuntime(reopened, 'active'), extractor)
    expect(send(after, 'original', now, true, expiry)).toBe('duplicate')
    expect(send(after, 'sustained', expiry + 3, true)).toBe('ignored')
    expect(send(after, 'out-of-order-off', expiry + 2, false, expiry + 4)).toBe('ignored')
    expect(send(after, 'still-sustained', expiry + 4, true)).toBe('ignored')
    expect(after.captureTarget('home', camera.endpointId, expiry + 4)).toBeUndefined()
    expect(send(after, 'off', expiry + 5, false)).toBe('recorded')
    expect(send(after, 'new-on', expiry + 6, true)).toBe('recorded')
    expect(after.captureTarget('home', camera.endpointId, expiry + 6)?.episodeId).not.toBe(first?.episodeId)
  } finally {
    store?.close()
    store = undefined
    for (const file of ['memory.sqlite', 'memory.sqlite-journal', 'memory.sqlite-wal', 'memory.sqlite-shm']) {
      rmSync(join(directory, file), { force: true })
    }
    rmdirSync(directory)
  }
})

it('pins provider activity to its reported window across restart and rejects stale reschedules', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-provider-window-'))
  const path = join(directory, 'memory.sqlite')
  const extractor: SemanticExtractor = async ({ evidence }) => ({ intents: [], facts: [{
    key: 'visible.action', value: 'writing', origin: 'observed', truth: true, personId: 'child', evidenceIds: [evidence[0]!.id],
  }] })
  try {
    const { db, runtime, ingress, now, common, camera, owner, plan: sensorPlan } = connectorLifecycleSetup(extractor, path)
    const timestamp = (at: number) => new Date(at).toISOString()
    const startsAt = now - 5_000
    const endsAt = now + 300
    const predicate = { key: 'appointment.active', value: true }
    const window = (end = endsAt) => ({ activityStartedAt: timestamp(startsAt), activityEndsAt: timestamp(end) })
    const send = (native: NativeIngress, plan: typeof sensorPlan, externalId: string, capturedAt: number, truth: boolean,
      originalWindow?: ReturnType<typeof window>, observedAt = capturedAt, closedActions?: (ids: readonly string[]) => void,
    ) => native.recordStructuredConnector({
      endpointId: owner.endpointId, externalId, capturedFrom: timestamp(capturedAt), validUntil: timestamp(now + 10_000),
      ...originalWindow, facts: [{ ...predicate, truth }],
    }, observedAt, { plan, predicate, credentialId: 'provider' }, closedActions)
    expect(send(ingress, sensorPlan, 'before-opt-in', now, true, window())).toBe('ignored')
    ingress.bind({ ...common, ...owner, sourceKey: 'phone-activity', providerActivityWindow: true })
    const phone = { source: 'connector' as const, endpointId: 'member-phone' }
    ingress.bind({ ...common, ...phone, sourceKey: 'member-phone' })
    db.putGrant({ ...db.getGrant('home', 'remember')!, id: 'remember-phone', restrictions: { sourceKeys: ['member-phone'] } })
    const plan = ingress.resolveConnectorActivityPlan({ endpointId: owner.endpointId, actorId: 'child',
      endpoints: [camera, phone], maxDurationMs: 60_000 })
    const observed = { plan, predicate, credentialId: 'provider' }
    expect(plan.providerActivityWindow).toBe(true)
    expect(send(ingress, plan, 'missing-window', now, true)).toBe('ignored')
    expect(send(ingress, plan, 'open', now, true, window())).toBe('recorded')
    const first = ingress.observedCaptureTarget(observed, camera.endpointId, now)
    expect(first).toMatchObject({ openedAt: startsAt, endsAt })
    expect(db.listClaims('home').find(claim => claim.predicate === predicate.key)).toBeUndefined()
    const opening = db.getEvidence('home', String(db.db.prepare(
      "SELECT id FROM memory_evidence WHERE scope_id='home' AND occurred_from=?",
    ).get(now)?.id))
    expect(opening?.payload).toMatchObject({ validUntil: timestamp(endsAt) })
    expect(send(ingress, plan, 'unsignaled-reschedule', now + 1, true, window(endsAt + 600))).toBe('ignored')
    expect(ingress.captureTarget('home', camera.endpointId, now + 1)?.endsAt).toBe(endsAt)
    runtime.putIntent({ rule: { scope_id: 'home', id: 'reminder', source: 'ambient_claim', actor: { person_id: 'child' },
      when: [{ key: 'visible.action', value: 'writing' }, { key: 'handheld.state', value: 'recreation' }],
    }, basisEvidenceId: 'basis', recipientId: 'child', purpose: 'study', text: 'Stay focused', channel: 'local-file',
    revision: 1, state: 'active' })
    expect(ingress.enqueue({ ...camera, externalId: 'frame', kind: 'vlm', mode: 'ambient',
      text: 'The enrolled person is writing.', capturedFrom: timestamp(now + 2) }, now + 2)).toBe(true)
    ingress.tick(now + 2)
    await ingress.idle()
    expect(ingress.recordStructuredConnector({ endpointId: phone.endpointId, externalId: 'phone', capturedFrom: timestamp(now + 3),
      facts: [{ key: 'handheld.state', value: 'recreation', truth: true }],
    }, now + 3)).toBe('recorded')
    expect(runtime.listActions('home')).toMatchObject([{ status: 'queued', action: { expiresAt: endsAt } }])
    const [queued] = runtime.listActions('home')
    await runtime.dispatchNext(() => 'submitted', endsAt - 1)
    expect(runtime.validateDelivery(queued!.action.id, queued!.action.id, queued!.action.text, endsAt)).toBeUndefined()
    db.close()

    const reopened = store = new MemoryStore(path)
    const resumedRuntime = new MemoryRuntime(reopened, 'active')
    const resumed = new NativeIngress(resumedRuntime, extractor)
    expect(resumed.tick(endsAt)).toEqual([])
    expect(resumed.captureTarget('home', camera.endpointId, endsAt)).toBeUndefined()
    expect(send(resumed, plan, 'open', now, true, window(), endsAt)).toBe('duplicate')
    expect(send(resumed, plan, 'closed', endsAt + 1, false)).toBe('recorded')
    expect(send(resumed, plan, 'old-on', endsAt, true, window(endsAt + 600), endsAt + 2)).toBe('ignored')
    expect(send(resumed, plan, 'new-on', endsAt + 2, true, window(endsAt + 600))).toBe('recorded')
    const second = resumed.captureTarget('home', camera.endpointId, endsAt + 2)!
    expect(second.episodeId).not.toBe(first?.episodeId)
    expect(second.endsAt).toBe(endsAt + 600)
    expect(resumed.withdrawProviderActivity(observed, 'open', endsAt + 3)).toEqual([])
    expect(resumed.captureTarget('home', camera.endpointId, endsAt + 3)?.episodeId).toBe(second.episodeId)
    expect(resumed.withdrawProviderActivity({ ...observed, credentialId: 'foreign' }, 'new-on', endsAt + 3)).toEqual([])
    expect(resumed.captureTarget('home', camera.endpointId, endsAt + 3)?.episodeId).toBe(second.episodeId)
    expect(resumed.withdrawProviderActivity(observed, 'new-on', endsAt + 3)).toEqual([])
    expect(resumed.captureTarget('home', camera.endpointId, endsAt + 3)).toBeUndefined()
    expect(send(resumed, plan, 'stale-after-withdrawal', endsAt + 3, true, window(endsAt + 600), endsAt + 4)).toBe('ignored')
    await resumed.idle()
  } finally {
    store?.close()
    store = undefined
    for (const file of ['memory.sqlite', 'memory.sqlite-journal', 'memory.sqlite-wal', 'memory.sqlite-shm']) {
      rmSync(join(directory, file), { force: true })
    }
    rmdirSync(directory)
  }
})

it('extends activity context through the provider window while co-reported sensor evidence ages out', async () => {
  const extractor: SemanticExtractor = async ({ evidence }) => ({ intents: [], facts: [{
    key: 'visible.action', value: 'writing', origin: 'observed', truth: true, personId: 'child', evidenceIds: [evidence[0]!.id],
  }] })
  const { db, runtime, ingress, now, common, camera, owner } = connectorLifecycleSetup(extractor)
  const timestamp = (at: number) => new Date(at).toISOString()
  const endsAt = now + 600_000
  const cameraAt = now + 121_000
  const predicate = { key: 'appointment.active', value: true }
  const addedReading = { key: 'desk.lamp.lit', value: true }
  ingress.bind({ ...common, ...owner, sourceKey: 'phone-activity', providerActivityWindow: true })
  const plan = ingress.resolveConnectorActivityPlan({ endpointId: owner.endpointId, actorId: 'child',
    endpoints: [camera], maxDurationMs: endsAt - now + 1000 })
  const observed = { plan, predicate, credentialId: 'provider' }
  const frame = { key: 'visible.action', value: 'writing' }
  const schedule = { ...predicate, connector: { sourceKey: 'phone-activity', endpointId: owner.endpointId,
    bindingRevision: plan.endpoints.find(endpoint => endpoint.endpointId === owner.endpointId)!.bindingRevision, ...predicate,
  } }
  for (const [id, when] of [['scheduled', [schedule, frame]], ['transient', [schedule, addedReading, frame]]] as const) {
    runtime.putIntent({ rule: { scope_id: 'home', id, source: 'ambient_claim', actor: { person_id: 'child' }, when },
      basisEvidenceId: 'basis', recipientId: 'child', purpose: 'study', text: 'Stay focused', channel: 'local-file',
      revision: 1, state: 'active',
    })
  }
  expect(ingress.recordStructuredConnector({ endpointId: owner.endpointId, externalId: 'opening', capturedFrom: timestamp(now),
    activityStartedAt: timestamp(now - 500), activityEndsAt: timestamp(endsAt),
    facts: [{ ...predicate, truth: true }, { ...addedReading, truth: true }],
  }, now, observed)).toBe('recorded')
  expect(db.listClaims('home').map(claim => claim.predicate)).toEqual([addedReading.key])
  expect(ingress.enqueue({ ...camera, externalId: 'late-frame', kind: 'vlm', mode: 'ambient',
    text: 'The enrolled person is writing.', capturedFrom: timestamp(cameraAt) }, cameraAt)).toBe(true)
  ingress.tick(cameraAt)
  await ingress.idle()
  const [queued] = runtime.listActions('home')
  expect(runtime.listActions('home')).toMatchObject([{
    status: 'queued', action: { intentId: 'scheduled', expiresAt: cameraAt + 120_000 },
  }])
  const withdraw = vi.fn()
  expect(ingress.recordStructuredConnector({ endpointId: owner.endpointId, externalId: 'early-close',
    capturedFrom: timestamp(cameraAt + 1), facts: [{ ...predicate, truth: false }],
  }, cameraAt + 1, observed, withdraw)).toBe('recorded')
  expect(withdraw).toHaveBeenCalledExactlyOnceWith([queued!.action.id])
  expect(runtime.listActions('home')[0]?.status).toBe('canceled')
})

it('opens a bounded connector-owned episode, combines both enrolled inputs, and withdraws its queued reminder on end', async () => {
  const extractor = vi.fn<SemanticExtractor>(async ({ evidence }) => ({ intents: [], facts: [{
    key: 'activity', value: 'homework', origin: 'observed', truth: true, personId: 'child', evidenceIds: [evidence[0]!.id],
  }] }))
  const { runtime, ingress, now, plan, camera, owner } = connectorLifecycleSetup(extractor)
  runtime.putIntent({
    rule: { scope_id: 'home', id: 'homework', source: 'ambient_claim', actor: { person_id: 'child' },
      when: [{ key: 'activity', value: 'homework' }] },
    basisEvidenceId: 'basis', recipientId: 'child', purpose: 'study', text: '继续写作业。',
    channel: 'local-file', revision: 1, state: 'active',
  })
  const opened = ingress.openConnectorActivity(plan, { activityId: 'first', startedAt: now - 10 }, now)
  expect(opened.status).toBe('opened')
  expect(ingress.captureTarget('home', camera.endpointId, now)).toMatchObject({
    actorId: 'child', episodeId: opened.episodeId, endsAt: now + 59_990,
  })
  expect(ingress.captureTarget('elsewhere', camera.endpointId, now)).toBeUndefined()
  const capturedFrom = new Date(now).toISOString()
  const cameraSignal = { ...camera, externalId: 'camera-1', kind: 'vlm' as const, mode: 'ambient' as const,
    text: '书桌前正在写作业。', capturedFrom }
  expect(ingress.enqueue(cameraSignal, now)).toBe(true)
  ingress.tick(now)
  await ingress.idle()
  expect(runtime.listActions('home')).toEqual([])
  expect(ingress.enqueue({ ...owner, externalId: 'app-1', kind: 'connector',
    mode: 'ambient', text: '已进入作业页面。', capturedFrom }, now)).toBe(true)
  ingress.tick(now)
  await ingress.idle()
  const action = runtime.listActions('home')[0]!
  expect(action).toMatchObject({ status: 'queued', action: { recipientId: 'child' } })
  expect(ingress.closeConnectorActivity(plan, { activityId: 'first', endedAt: now + 10 }, now + 10)).toEqual({
    status: 'closed', episodeId: opened.episodeId, actionIds: [action.action.id],
  })
  expect(ingress.captureTarget('home', camera.endpointId, now + 10)).toBeUndefined()
  expect(ingress.enqueue({ ...cameraSignal, externalId: 'late-frame' }, now + 11)).toBe(false)
  expect(runtime.listActions('home')[0]?.status).toBe('canceled')
  expect(extractor).toHaveBeenCalledTimes(2)
})

it('preserves connector replay protection and out-of-order stops across a restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-connector-activity-'))
  const path = join(directory, 'memory.sqlite')
  try {
    const extractor: SemanticExtractor = async () => ({ intents: [], facts: [] })
    const { db, ingress, now, plan, camera } = connectorLifecycleSetup(extractor, path)
    const stop = { activityId: 'stopped-first', endedAt: now - 5 }
    const first = ingress.closeConnectorActivity(plan, stop, now)
    expect(first.status).toBe('closed')
    const older = ingress.openConnectorActivity(plan, { activityId: 'older', startedAt: now - 100 }, now)
    const latestEvent = { activityId: 'latest', startedAt: now - 20 }
    const latest = ingress.openConnectorActivity(plan, latestEvent, now)
    expect(older.status).toBe('opened')
    expect(latest.status).toBe('opened')
    expect(latest.episodeId).not.toBe(older.episodeId)
    db.close()

    const reopened = store = new MemoryStore(path)
    const runtime = new MemoryRuntime(reopened, 'active')
    const after = new NativeIngress(runtime, extractor)
    expect(after.openConnectorActivity(plan, { activityId: stop.activityId, startedAt: now - 10 }, now).status)
      .toBe('ignored')
    expect(after.openConnectorActivity(plan, latestEvent, now)).toEqual({ status: 'duplicate', episodeId: latest.episodeId })
    expect(after.openConnectorActivity(plan, { activityId: 'late-start', startedAt: now - 30 }, now).status).toBe('ignored')
    expect(after.closeConnectorActivity(plan, { activityId: 'older', endedAt: now - 40 }, now).status).toBe('closed')
    expect(after.closeConnectorActivity(plan, { activityId: 'older', endedAt: now - 39 }, now).status).toBe('duplicate')
    expect(after.captureTarget('home', camera.endpointId, now)?.episodeId).toBe(latest.episodeId)
    after.tick(latestEvent.startedAt + plan.maxDurationMs)
    expect(after.captureTarget('home', camera.endpointId, latestEvent.startedAt + plan.maxDurationMs)).toBeUndefined()
    expect(after.openConnectorActivity(plan, latestEvent, now + plan.maxDurationMs).status).toBe('duplicate')
    expect(reopened.db.prepare('SELECT ended_at FROM v2_episode_closure WHERE scope_id = ? AND episode_id = ?')
      .get('home', latest.episodeId)?.ended_at).toBe(latestEvent.startedAt + plan.maxDurationMs)
  } finally {
    store?.close()
    store = undefined
    for (const file of ['memory.sqlite', 'memory.sqlite-journal', 'memory.sqlite-wal', 'memory.sqlite-shm']) {
      rmSync(join(directory, file), { force: true })
    }
    rmdirSync(directory)
  }
})

it('rejects destinations outside the enrolled plan and closes capture when a binding changes', () => {
  const { ingress, now, plan, camera, common } = connectorLifecycleSetup(async () => ({ intents: [], facts: [] }))
  ingress.bind({ ...common, scopeId: 'elsewhere', source: 'esp32-sense', endpointId: 'other-camera', sourceKey: 'other-camera' })
  expect(() => ingress.resolveConnectorActivityPlan({ endpointId: 'phone', actorId: 'child', maxDurationMs: 1000,
    endpoints: [{ source: 'esp32-sense', endpointId: 'other-camera' }] })).toThrow(/scope, purpose, and actor/)
  expect(() => ingress.resolveConnectorActivityPlan({ endpointId: 'phone', actorId: 'other-member',
    maxDurationMs: 1000, endpoints: [camera] })).toThrow(/scope, purpose, and actor/)
  const open = ingress.openConnectorActivity(plan, { activityId: 'before-rebind', startedAt: now }, now)
  expect(open.status).toBe('opened')
  ingress.bind({ ...common, ...camera, sourceKey: 'replacement-camera' })
  expect(ingress.captureTarget('home', camera.endpointId, now)).toBeUndefined()
  expect(ingress.openConnectorActivity(plan, { activityId: 'after-rebind', startedAt: now + 1 }, now + 1).status)
    .toBe('ignored')
  expect(ingress.closeConnectorActivity(plan, { activityId: 'before-rebind', endedAt: now }, now).status)
    .toBe('ignored')
})
