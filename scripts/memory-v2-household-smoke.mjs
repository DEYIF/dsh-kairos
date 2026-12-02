import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createIngressSmoke } from './memory-v2-ingress-smoke.mjs'
import { createRoomAudioSmoke, roomAudioAnchor } from './memory-v2-room-audio-smoke.mjs'

const timezone = 'Asia/Hong_Kong'
const purpose = 'household-acceptance'
const adult = 'guardian'
const child = 'child'
const sibling = 'sibling'
const roomEndpoint = 'verified-room'
const deskEndpoint = 'desk-observation-feed'
const phoneEndpoint = 'phone-activity-feed'
const roomSource = 'room-dialogue'
const deskSource = 'desk-sensor'
const phoneSource = 'phone-state'
export const householdDialogue = '苗苗，以后写作业时如果手机正在播娱乐短视频，就先把作业写完。看老师发的课程视频时可以继续。'
export const householdContinuation = '还有，你以后写作业时如果手机正在播娱乐短视频，就先把作业写完。看老师发的课程视频时可以继续。'
const deskText = '书桌观察记录。参与者在写作业。'
const entertainment = '手机状态记录。娱乐短视频正在播放。课程查阅状态为关闭。'
const classVideo = '手机状态记录。短视频正在播放，当前视频是这次作业需要查阅的课程。'
const oneSource = '单台书桌传感器同时报告参与者正在写作业，并在播放娱乐短视频，课程查阅状态为关闭。'
const notice = '先把作业写完。'
const homework = { key: 'activity', value: 'homework' }
const shortVideo = { key: 'phone_activity', value: 'short_video' }
const courseLookup = { key: 'course_lookup', value: true }
const stamp = value => new Date(value).toISOString()

/** Fixed semantic responses for the authorized synthetic sources. */
export function householdCandidates(evidence, people) {
  const { id, kind, occurredAt, text } = evidence
  assert(Number.isSafeInteger(occurredAt), 'Native household input must preserve source time.')
  if (kind === 'asr') {
    assert([householdDialogue, householdContinuation, roomAudioAnchor].includes(text), 'Unexpected household utterance.')
    assert.equal(evidence.speakerPersonId, adult)
    assert.equal(evidence.addresseePersonId, child)
    assert.equal(evidence.timeOrigin.kind, 'observation')
    if (text === roomAudioAnchor) return { facts: [], intents: [] }
    return { facts: [], intents: [{
      evidenceIds: [id],
      actor: { personId: child },
      recipientPersonId: child,
      appliesTo: 'future_episodes',
      when: [homework, shortVideo],
      exceptions: [[courseLookup]],
      time: null,
      message: notice,
    }] }
  }

  assert.equal(kind, 'connector')
  assert.equal(people.length, 1)
  assert([child, sibling].includes(people[0].id))
  const observations = new Map([
    [deskText, [[homework, true]]],
    [entertainment, [[shortVideo, true], [courseLookup, false]]],
    [classVideo, [[shortVideo, true], [courseLookup, true]]],
    [oneSource, [[homework, true], [shortVideo, true], [courseLookup, false]]],
  ]).get(text)
  assert(observations, 'Fixture encountered an unrecognized household input.')
  return {
    intents: [],
    facts: observations.map(([predicate, truth]) => ({ ...predicate, evidenceIds: [id],
      personId: people[0].id, origin: 'observed', truth })),
  }
}

export async function householdSmoke({ command, devDir, runId, waitFor, verifyOutbox, observedRequests, ingress, roomAudio }) {
  const scopeId = `household-${runId}`
  const now = Date.now()
  const spokenAt = now - (roomAudio ? 20_000 : 2 * 60 * 60_000)
  const spokenEnd = spokenAt + 5_000
  const windowMs = 24 * 60 * 60_000
  const endpoints = [deskEndpoint, phoneEndpoint].map(endpointId => ({ source: 'connector', endpointId }))
  const permission = 'fixture-confirmation'
  const shared = { scopeId, timeZone: timezone, purpose }
  const memoryPath = join(devDir, 'data', 'memory-v2', 'kairos.sqlite')
  const dshPath = join(devDir, 'superagent', 'orchestrator.sqlite')
  const deliveries = join(devDir, 'data', 'memory-v2', 'deliveries')
  const memory = new DatabaseSync(memoryPath, { readOnly: true })
  const dsh = new DatabaseSync(dshPath, { readOnly: true })
  let sourceIngress
  let audioIngress
  let anchorEvidence

  async function bind(source, endpointId, sourceKey, extra) {
    await command('native-bind', { input: { ...shared, source, endpointId, sourceKey, ...extra } })
  }

  async function grant(personId, operation, restrictions) {
    await command('grant', { input: {
      scopeId, id: `${personId}-${operation}`, grantedByPersonId: personId, subjectPersonId: personId,
        granteeRef: 'kairos', purpose, operation, confirmationEvidenceId: permission, validFrom: spokenAt - 10_000,
      restrictions,
    } })
  }

  function projectionOf(excerpt) {
    const row = memory.prepare(`SELECT e.occurred_from AS sourceTime, e.occurred_to AS sourceEnd,
      e.id, p.intents_json FROM v2_evidence_projection p
      JOIN memory_evidence e ON e.scope_id=p.scope_id AND e.id=p.evidence_id
      WHERE p.scope_id = ? AND p.purpose = ? AND p.evidence_id = ?`).get(scopeId, purpose, excerpt.id)
    return row?.intents_json == null ? undefined : { ...row, intents: JSON.parse(row.intents_json) }
  }

  function decisionFor(episodeId) {
    const row = memory.prepare(`SELECT payload FROM v2_notice_decision WHERE scope_id = ? AND occurrence_id = ?
      ORDER BY sequence DESC LIMIT 1`).get(scopeId, episodeId)
    return row === undefined ? undefined : JSON.parse(row.payload).result
  }

  function receiptCount() {
    return dsh.prepare("SELECT count(*) AS total FROM outbox WHERE json_extract(value, '$.channel.source') = 'kairos-action'")
      .get().total
  }

  async function assertSilent(episodeId, expectedReason) {
    if (episodeId) assert.equal(decisionFor(episodeId)?.reason, expectedReason)
    assert.deepEqual(await command('actions', { scopeId }), [])
    assert.equal(receiptCount(), 0)
  }

  async function attachActivity(episodeId, actorId) {
    const startsAt = Date.now() - 170_000
    const endsAt = Date.now() + 60_000
    const result = await command('native-activity-group', { input: { episodeId, actorId, startsAt, endsAt, endpoints } })
    assert.deepEqual(result, { attached: true })
  }

  async function submitConnector(input) {
    if (sourceIngress) return sourceIngress.submit('connector', input)
    return command('connector-event', { input })
  }

  async function submitRoom(input) {
    if (audioIngress) return audioIngress.submit(input)
    if (sourceIngress) return sourceIngress.submit('room-dialogue', input)
    return command('native-room-utterance', { input })
  }

  async function emitSource(endpointId, externalId, text, capturedAt = Date.now()) {
    const before = observedRequests.length
    const input = { endpointId, externalId, text, capturedFrom: stamp(capturedAt) }
    assert.deepEqual(await submitConnector(input), { queued: true })
    const excerpt = await waitFor(() => observedRequests.slice(before).find(item => item.text === text), `inference for ${externalId}`)
    const projection = await waitFor(() => projectionOf(excerpt), `projection for ${externalId}`)
    assert.equal(projection.sourceTime, capturedAt)
    return { input, id: projection.id }
  }

  try {
    await command('scope', { input: { id: scopeId, kind: 'household', timeZone: timezone } })
    for (const id of [adult, child, sibling]) await command('person', { input: { scopeId, id } })
    await command('evidence', { input: {
      scopeId, id: permission, sourceKey: 'fixture-control', externalId: permission, kind: 'confirmation', receivedAt: spokenAt - 15_000,
    } })
    for (const id of [adult, child, sibling]) {
      await grant(id, 'remember', { sourceKeys: [roomSource, deskSource, phoneSource] })
      if (roomAudio) await grant(id, 'capture', { sourceKeys: [roomSource], kinds: ['asr'] })
    }
    await grant(child, 'deliver', { channels: ['local-file'], sourceKeys: [roomSource] })
    await bind('room-dialogue', roomEndpoint, roomSource, {
      peopleBySender: { 'voice-guardian': adult, 'voice-child': child, 'voice-sibling': sibling },
      ambientReminders: { [adult]: { [child]: 'local-file' } },
      futureEpisodeWindowMs: windowMs,
    })
    await bind('connector', deskEndpoint, deskSource)
    await bind('connector', phoneEndpoint, phoneSource)

    const roomInput = {
      endpointId: roomEndpoint, externalId: 'room-agreement', speakerKey: 'voice-guardian', addresseeKey: 'voice-child',
      capturedFrom: stamp(spokenAt), capturedTo: stamp(spokenEnd), text: householdDialogue,
    }
    if (roomAudio) {
      audioIngress = await createRoomAudioSmoke({ ...roomAudio, command, roomInput })
      assert.equal(memory.prepare('SELECT count(*) AS total FROM v2_native_job').get().total, 0)
      assert.equal(observedRequests.length, 0)
      await audioIngress.anchor()
      const anchor = await waitFor(() => observedRequests.find(item => item.text === roomAudioAnchor), 'explicit room anchor')
      anchorEvidence = await waitFor(() => projectionOf(anchor), 'explicit room anchor projection')
      assert.deepEqual(anchorEvidence.intents, [])
      await audioIngress.assertDifferentConversationSilent()
    } else if (ingress) {
      sourceIngress = await createIngressSmoke({ ...ingress, command, roomInput, deskEndpoint, phoneEndpoint, deskText })
      assert.equal(memory.prepare('SELECT count(*) AS total FROM v2_native_job').get().total, 0)
      assert.equal(observedRequests.length, 0)
    } else {
      assert.deepEqual(await submitRoom({ ...roomInput, externalId: 'unbound-room-speaker', speakerKey: 'unknown-voice' }),
        { queued: false })
    }
    assert.equal((await submitRoom(roomInput)).queued, true)
    const ruleText = roomAudio ? householdContinuation : householdDialogue
    const spoken = await waitFor(() => observedRequests.find(item => item.text === ruleText), 'room dialogue inference')
    const agreement = await waitFor(() => projectionOf(spoken), 'room dialogue projection')
    assert.equal(agreement.sourceTime, spokenAt)
    assert.equal(agreement.sourceEnd, spokenEnd)
    if (anchorEvidence) {
      const parents = memory.prepare('SELECT parent_id AS id FROM memory_evidence_parent WHERE scope_id=? AND evidence_id=?')
        .all(scopeId, agreement.id)
      assert.deepEqual(parents.map(item => item.id), [anchorEvidence.id])
    }
    assert.equal(agreement.intents.length, 1)
    assert.equal(agreement.intents[0].state, 'active')
    const intentId = agreement.intents[0].id
    const intent = memory.prepare('SELECT payload FROM v2_notice_intent WHERE scope_id = ? AND id = ?').get(scopeId, intentId)
    const saved = JSON.parse(intent.payload)
    assert.equal(saved.episodeId, undefined)
    assert.equal(saved.rule.valid_until, spokenAt + windowMs)
    assert.equal(saved.basisEvidenceId, agreement.id)
    await assertSilent()

    await attachActivity('sibling-study', sibling)
    await emitSource(deskEndpoint, 'sibling-desk', deskText)
    await emitSource(phoneEndpoint, 'sibling-phone', entertainment)
    await assertSilent('sibling-study', 'actor_mismatch')

    await sourceIngress?.rotateDesk()

    await attachActivity('required-class-video', child)
    await emitSource(phoneEndpoint, 'class-phone', classVideo)
    await emitSource(deskEndpoint, 'class-desk', deskText)
    await assertSilent('required-class-video', 'exception_applies')

    await attachActivity('single-source-study', child)
    await emitSource(deskEndpoint, 'one-sensor', oneSource)
    await assertSilent('single-source-study', 'independent_sources_missing')

    await attachActivity('stale-camera-study', child)
    await emitSource(deskEndpoint, 'expired-desk', deskText, Date.now() - 150_000)
    await emitSource(phoneEndpoint, 'fresh-phone', entertainment)
    await assertSilent('stale-camera-study', 'evidence_missing')

    await attachActivity('confirmed-study', child)
    const desk = await emitSource(deskEndpoint, 'confirmed-desk', deskText)
    await assertSilent('confirmed-study', 'evidence_missing')
    const phone = await emitSource(phoneEndpoint, 'confirmed-phone', entertainment)
    const dispatched = await waitFor(async () => (await command('actions', { scopeId })).find(item =>
      item.status === 'sent'), 'household reminder in DSH Outbox')
    assert.equal(dispatched.action.intentId, intentId)
    assert.equal(dispatched.action.recipientId, child)
    assert.equal(dispatched.action.channel, 'local-file')
    assert.equal(dispatched.action.text, notice)
    assert.deepEqual(decisionFor('confirmed-study'), {
      kind: 'deliver', reason: 'conditions_supported', evidence_ids: [desk.id, phone.id].sort(),
    })
    verifyOutbox(dispatched.action.id)

    const callsBeforeReplay = observedRequests.length
    const repeats = await Promise.all([
      submitRoom(roomInput), submitConnector(desk.input), submitConnector(phone.input),
    ])
    if (sourceIngress) assert.deepEqual(repeats, [{ queued: false }, { queued: false }, { queued: false }])
    if (audioIngress) assert.equal(repeats[0].queued, false)
    await sourceIngress?.revokePhone()
    await audioIngress?.revoke()
    await waitFor(() => memory.prepare('SELECT count(*) AS total FROM v2_native_job').get().total === 0 || undefined, 'native queue drain')
    assert.equal(observedRequests.length, callsBeforeReplay)
    if (roomAudio) assert.equal(roomAudio.fixture.requests, 4, 'Replayed and unauthorized clips should stay outside ASR.')
    assert.deepEqual(await command('actions', { scopeId }), [dispatched])
    assert.equal(receiptCount(), 1)
    const files = (await readdir(deliveries)).filter(filename => filename.endsWith('.json'))
    assert.equal(files.length, 1)
    const delivered = join(deliveries, files[0])
    assert.deepEqual(JSON.parse(await readFile(delivered, 'utf8')), {
      id: dispatched.action.id, scopeId, recipientId: child, text: notice,
    })
    console.log(JSON.stringify({ scopeId, sourceTime: stamp(spokenAt), intentId, actionId: dispatched.action.id,
      outbox: 'sent', evidence: [desk.id, phone.id], delivered, modelCalls: observedRequests.length,
      silentCases: ['actor_mismatch', 'exception_applies', 'independent_sources_missing', 'evidence_missing'],
      ingressRejections: sourceIngress?.checks,
      roomAudio: roomAudio && { asrCalls: roomAudio.fixture.requests, ambiguous: 'silent', revoked: 'rejected',
        otherConversation: 'silent', priorEvidence: anchorEvidence?.id, speaker: audioIngress?.speakerProof?.() },
    }, null, 2))
  } finally {
    memory.close()
    dsh.close()
  }
}
