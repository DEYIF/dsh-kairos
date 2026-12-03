import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

export const roomAudioModel = 'kairos-room-audio-fixture'
export const roomAudioAnchor = '苗苗，我想跟你说一件事。'
const roomAcknowledgement = '我知道了。'
const dialogueDeskText = '书桌观察记录。参与者在写作业。'
const dialoguePhoneText = '手机状态记录。娱乐短视频正在播放。课程查阅状态为关闭。'
const originalRuleText = '苗苗，每次写作业的时候不要用手机。'
export const roomStandingAmendment = '你如果要查资料，可以用手机。'
export const roomTemporaryPermission = '你今天可以用手机。'
const roomTemporaryReversal = '今天還是不能用手機。'
const originalAction = '不要用手机'
const homeworkCondition = '写作业'
const phoneCondition = '用手机'
const researchException = '查资料'
const researchPhoneText = '手机状态记录。正在使用手机查资料。'
const entertainmentPhoneText = '手机状态记录。手机正在播放娱乐视频，没有查资料。'
const quotedCondition = value => ({ key: 'condition', value })

function syntheticAudio(frequency) {
  const sampleRate = 16_000
  const samples = sampleRate * 5
  const buffer = Buffer.alloc(44 + samples * 2)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(buffer.length - 8, 4)
  buffer.write('WAVEfmt ', 8)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * 2, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i++) {
    buffer.writeInt16LE(Math.round(1000 * Math.sin(2 * Math.PI * frequency * i / sampleRate)), 44 + i * 2)
  }
  return buffer
}

/** Local provider-shaped ASR fixture for a generated PCM room capture. */
export function createRoomAudioFixture(transcript, clips) {
  const wav = clips?.wav ?? syntheticAudio(440)
  const unclearWav = clips?.unclearWav ?? syntheticAudio(660)
  const anchorWav = clips?.anchorWav ?? syntheticAudio(330)
  const anchorText = clips?.anchorText ?? roomAudioAnchor
  const acknowledgementWav = clips?.acknowledgementWav
  const reversalWav = clips?.reversalWav
  const maxWavBytes = Math.max(wav.length, unclearWav.length, anchorWav.length, acknowledgementWav?.length ?? 0, reversalWav?.length ?? 0)
  let asrRequests = 0

  return {
    get requests() { return asrRequests },
    wav,
    unclearWav,
    anchorWav,
    acknowledgementWav,
    reversalWav,
    async handle(request, response) {
      if (request.url !== '/v1/audio/transcriptions') return false
      assert.equal(request.method, 'POST')
      assert.equal(request.headers.authorization, undefined)
      const chunks = []
      let total = 0
      for await (const chunk of request) {
        total += chunk.length
        assert(total <= maxWavBytes + 4096, 'Unexpected amount of fixture ASR data.')
        chunks.push(chunk)
      }
      const form = await new Request('http://127.0.0.1/v1/audio/transcriptions', {
        method: 'POST', headers: { 'content-type': request.headers['content-type'] },
        body: Buffer.concat(chunks),
      }).formData()
      assert.equal(form.get('model'), roomAudioModel)
      const file = form.get('file')
      assert(file && typeof file.arrayBuffer === 'function')
      assert.equal(file.type, 'audio/wav')
      const bytes = Buffer.from(await file.arrayBuffer())
      const text = bytes.equals(wav) ? transcript : bytes.equals(anchorWav) ? anchorText
        : bytes.equals(unclearWav) ? '苗苗、小宇，大家先停一停。'
          : acknowledgementWav && bytes.equals(acknowledgementWav) ? roomAcknowledgement
            : reversalWav && bytes.equals(reversalWav) ? roomTemporaryReversal : undefined
      assert(text, 'The room upload changed before reaching ASR.')
      asrRequests++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ text }))
      return true
    },
  }
}

export async function createRoomSpeakerFixture(transcript, repo, captureWave = wav => wav) {
  const [{ createRoomSpeakerMatcher }, { createRoomSpeakerSource }] = await Promise.all([
    import('./room-speaker-embedding.mjs'), import('./room-speaker-source.mjs'),
  ])
  const cached = resolve(process.env.KAIROS_SPEAKER_FIXTURE_DIR?.trim() || join(repo, '.tmp-dsh', 'speaker-probe'))
  const runtimePath = join(cached, 'npm', 'node_modules', 'sherpa-onnx-node')
  const modelPath = join(cached, 'campplus-pinned.onnx')
  const loadClip = (voice, index) => readFile(join(cached, 'english-' + voice + '-' + index + '.wav'))
  const [wav, anchorWav, unclearWav, unknown, enrolled, otherEnrollment] = await Promise.all([
    loadClip('slt', 3), loadClip('slt', 4), loadClip('slt', 5), loadClip('awb', 3),
    Promise.all([0, 1, 2].map(index => loadClip('slt', index))),
    Promise.all([0, 1, 2].map(index => loadClip('rms', index))),
    access(modelPath), access(join(runtimePath, 'package.json')),
  ]).catch(error => {
    if (error.code !== 'ENOENT') throw error
    throw new Error('Missing speaker fixtures in ' + cached
      + '. Set KAIROS_SPEAKER_FIXTURE_DIR to the cache with campplus-pinned.onnx, the Sherpa-ONNX runtime, and the synthetic WAV files.')
  })
  return {
    fixture: createRoomAudioFixture(transcript, { wav: captureWave(wav), anchorWav: captureWave(anchorWav),
      unclearWav: captureWave(unclearWav) }),
    unknown: captureWave(unknown),
    createRoomSpeakerSource,
    createMatcher: speakerKey => createRoomSpeakerMatcher({
      runtimePath, modelPath,
      enrollments: [{ speakerId: speakerKey, clips: enrolled }, { speakerId: 'other-fixture-speaker', clips: otherEnrollment }],
    }),
  }
}

function postRoomAudio(base, { externalId, wav, token, capturedFrom, capturedTo, conversationId, previousId }) {
  return fetch(base + '/kairos/api/memory-v2/room-audio', {
    method: 'POST', signal: AbortSignal.timeout(10_000), redirect: 'manual', body: wav,
    headers: { 'content-type': 'audio/wav', 'x-kairos-source-event-id': externalId,
      'x-kairos-captured-from': capturedFrom, 'x-kairos-captured-to': capturedTo,
      ...(token ? { 'x-kairos-source-token': token } : {}),
      ...(conversationId ? { 'x-kairos-conversation-id': conversationId } : {}),
      ...(previousId ? { 'x-kairos-previous-event-id': previousId } : {}) },
  })
}

async function accepted(response, label) {
  assert.equal(response.status, 202, label)
  return response.json()
}

export async function createRoomAudioSmoke({ base, fixture, speaker, command, roomInput }) {
  const { endpointId, speakerKey, addresseeKey } = roomInput
  const credential = await command('source-credential-issue', { input: {
    source: 'room-dialogue', endpointId, speakerKey, addresseeKey, audio: { addressees: [
      { key: addresseeKey, aliases: ['苗苗'] }, { key: 'voice-sibling', aliases: ['小宇'] },
    ] },
  } })
  assert(typeof credential.token === 'string' && credential.token.length > 0)
  const conversationId = 'homework-conversation'
  const anchorId = 'named-room-audio'
  let source
  let forwarded = 0
  let tokenSelected = 0
  if (speaker) {
    const matchSpeaker = await speaker.createMatcher(speakerKey)
    source = speaker.createRoomSpeakerSource({
      baseUrl: base, matchSpeaker,
      tokenFor(id) {
        tokenSelected++
        return id === speakerKey ? credential.token : undefined
      },
      fetchImpl(url, init) {
        forwarded++
        return fetch(url, init)
      },
    })
  }

  function send(externalId, wav, token, options = {}) {
    return postRoomAudio(base, {
      externalId, wav, token, conversationId: options.conversationId, previousId: options.previousId,
      capturedFrom: options.capturedFrom ?? roomInput.capturedFrom, capturedTo: options.capturedTo ?? roomInput.capturedTo,
    })
  }

  async function assertUnauthorized(response) {
    assert([401, 403].includes(response.status), 'Room audio without active authority must be rejected.')
    await response.text()
  }

  async function matched(externalId, wav, label, options = {}) {
    if (!source) return accepted(await send(externalId, wav, credential.token, options), label)
    const result = await source.submit({
      wav, externalId,
      capturedFrom: options.capturedFrom ?? roomInput.capturedFrom,
      capturedTo: options.capturedTo ?? roomInput.capturedTo,
      conversationId: options.conversationId, previousExternalId: options.previousId,
    })
    assert.equal(result.speakerId, speakerKey, label)
    assert(['queued', 'quiet'].includes(result.status), label)
    return { queued: result.status === 'queued' }
  }

  await assertUnauthorized(await send('anonymous-room-audio', fixture.wav))
  assert.equal(fixture.requests, 0)
  if (source) {
    const unknown = await source.submit({
      wav: speaker.unknown, externalId: 'unknown-synthetic-speaker',
      capturedFrom: roomInput.capturedFrom, capturedTo: roomInput.capturedTo,
    })
    assert.equal(unknown.status, 'unattributed')
    assert.equal(tokenSelected, 0)
    assert.equal(forwarded, 0)
    assert.equal(fixture.requests, 0)
  }
  const unclear = await matched('unclear-room-audio', fixture.unclearWav, 'Ambiguous audio response')
  assert.equal(unclear.queued, false)
  assert.equal(fixture.requests, 1)

  return {
    speakerProof: speaker && (() => ({ engine: 'CAM++ CPU', unknown: 'held-local', forwarded })),
    async anchor() {
      const endsAt = Date.parse(roomInput.capturedFrom) - 1_000
      const anchor = await matched(anchorId, fixture.anchorWav, 'Explicitly addressed room audio response', {
        conversationId, capturedFrom: new Date(endsAt - 5_000).toISOString(), capturedTo: new Date(endsAt).toISOString(),
      })
      assert.equal(anchor.queued, true)
    },
    async assertDifferentConversationSilent() {
      const unclear = await matched('another-conversation-audio', fixture.wav, 'Different conversation follow-up response', {
        conversationId: 'separate-homework-conversation', previousId: anchorId,
      })
      assert.equal(unclear.queued, false)
    },
    submit: async input => matched(input.externalId, fixture.wav, 'Attributed room audio response', {
      conversationId, previousId: anchorId,
    }),
    async revoke() {
      assert.deepEqual(await command('source-credential-revoke', { id: credential.id }), { revoked: true })
      const calls = fixture.requests
      await assertUnauthorized(await send('revoked-room-audio', fixture.wav, credential.token))
      assert.equal(fixture.requests, calls)
    },
  }
}

export function createRoomDialogueTurnsFixture(continuation, anchorText) {
  return createRoomAudioFixture(continuation, { acknowledgementWav: syntheticAudio(550), anchorText })
}

export function roomAcknowledgementCandidates(excerpt) {
  if (excerpt.text !== roomAcknowledgement) return undefined
  assert.equal(excerpt.kind, 'asr')
  assert.equal(excerpt.speakerPersonId, 'child')
  assert.equal(excerpt.addresseePersonId, 'guardian')
  return { facts: [], intents: [] }
}

export function createRoomStandingAmendmentFixture(continuation = roomStandingAmendment, reversal = false) {
  return createRoomAudioFixture(continuation, {
    acknowledgementWav: syntheticAudio(550), anchorText: originalRuleText, ...(reversal && { reversalWav: syntheticAudio(770) }),
  })
}

export function roomStandingAmendmentCandidates(request) {
  if (request.task === 'standing_exception') {
    assert.equal(request.text, roomStandingAmendment)
    assert.equal(request.originalText, originalRuleText)
    assert.equal(request.action, originalAction)
    return { amendment: null }
  }
  if (request.interaction === 'ambient_addressee') {
    if (request.text !== originalRuleText) return { rule: null }
    return { rule: { targetQuote: null, standingQuote: '每次', conditions: [homeworkCondition, phoneCondition],
      exceptionGroups: [], actionQuote: originalAction } }
  }
  const [excerpt] = request.evidence
  const acknowledgement = roomAcknowledgementCandidates(excerpt)
  if (acknowledgement) return acknowledgement
  if (excerpt.kind === 'asr' && excerpt.text === roomStandingAmendment) return { intents: [], facts: [] }
  assert.equal(excerpt.kind, 'connector')
  const facts = {
    [dialogueDeskText]: [[homeworkCondition, true]],
    [researchPhoneText]: [[phoneCondition, true], [researchException, true]],
    [entertainmentPhoneText]: [[phoneCondition, true], [researchException, false]],
  }[excerpt.text]
  assert(facts, 'Unexpected observation in the standing amendment fixture.')
  return { intents: [], facts: facts.map(([value, truth]) => ({ ...quotedCondition(value), truth,
    evidenceIds: [excerpt.id], personId: 'child', origin: 'observed' })) }
}

export async function roomDialogueTurnsSmoke({ base, command, devDir, runId, waitFor, verifyOutbox, verifyDelivery,
  fixture, continuation, amendment = false, temporary = false, reversal = false }) {
  const scenario = reversal ? 'room-temporary-reversal' : amendment ? 'room-standing-amendment' : 'room-dialogue-turns'
  const scopeId = 'household-' + (reversal ? 'temporary-reversal' : amendment ? 'standing-amendment' : 'dialogue-turns') + '-' + runId
  const timeZone = 'Asia/Hong_Kong'
  const purpose = scenario
  const endpointId = 'paired-room'
  const roomSource = 'dialogue-room'
  const conversationId = 'study-agreement'
  const guardian = 'guardian'
  const child = 'child'
  const bystander = 'bystander'
  const participants = [[guardian, '妈妈'], [child, '苗苗'], [bystander, '小宇']]
  const sources = [
    { source: 'connector', endpointId: 'study-desk', text: dialogueDeskText },
    { source: 'connector', endpointId: 'study-phone', text: amendment ? entertainmentPhoneText : dialoguePhoneText },
  ]
  const shared = { scopeId, timeZone, purpose }
  const referenceTime = Date.now() - 60_000
  const confirmationEvidenceId = 'room-test-confirmation'

  await command('scope', { input: { id: scopeId, kind: 'household', timeZone } })
  await command('evidence', { input: { scopeId, id: confirmationEvidenceId, externalId: confirmationEvidenceId,
    sourceKey: 'fixture-control', kind: 'confirmation', receivedAt: referenceTime } })
  const grant = (personId, operation, restrictions) => command('grant', { input: {
    scopeId, id: personId + '-' + operation, subjectPersonId: personId, grantedByPersonId: personId, granteeRef: 'kairos',
    purpose, operation, confirmationEvidenceId, validFrom: referenceTime, restrictions,
  } })
  for (const [personId] of participants) {
    await command('person', { input: { scopeId, id: personId } })
    await grant(personId, 'capture', { sourceKeys: [roomSource], kinds: ['asr'] })
    await grant(personId, 'remember', { sourceKeys: [roomSource, ...sources.map(item => item.endpointId)] })
  }
  await grant(child, 'deliver', { sourceKeys: [roomSource], channels: ['local-file'] })
  await command('native-bind', { input: { ...shared, source: 'room-dialogue', endpointId, sourceKey: roomSource,
    peopleBySender: Object.fromEntries(participants.map(([personId]) => [personId, personId])),
    ambientReminders: { [guardian]: { [child]: 'local-file' } }, futureEpisodeWindowMs: 86_400_000,
  } })
  async function roomCredential(speakerKey, addresseeKey) {
    const addressees = participants.filter(([personId]) => personId !== speakerKey)
      .map(([key, alias]) => ({ key, aliases: [alias] }))
    const { token } = await command('source-credential-issue', { input: {
      source: 'room-dialogue', endpointId, speakerKey, addresseeKey, audio: { addressees },
    } })
    return token
  }
  const guardianToken = await roomCredential(guardian, child)
  const childToken = await roomCredential(child, guardian)
  const bystanderToken = await roomCredential(bystander, guardian)
  const stamp = value => new Date(value).toISOString()
  const startsAt = Date.now() - (reversal ? 18_000 : 24_000)
  const turn = (externalId, wav, token, offset, previousId, thread = conversationId) => {
    const from = startsAt + offset
    return postRoomAudio(base, { externalId, wav, token, previousId, conversationId: thread,
      capturedFrom: stamp(from), capturedTo: stamp(from + 5_000) }).then(response => accepted(response, externalId))
  }
  const db = new DatabaseSync(join(devDir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  try {
    assert.deepEqual(await turn('unanchored-reply', fixture.acknowledgementWav, childToken, 6_000, undefined, 'unanchored-thread'),
      { queued: false })
    assert.deepEqual(await turn('named-anchor', fixture.anchorWav, guardianToken, 0), { queued: true })
    const projectionTable = db.prepare("SELECT 1 AS present FROM sqlite_schema WHERE name = 'v2_evidence_projection'")
    await waitFor(() => projectionTable.get(), 'native projection storage')
    const projected = db.prepare(`
      SELECT evidence.id, projection.intents_json AS intentsJson
      FROM memory_evidence AS evidence JOIN v2_evidence_projection AS projection
        ON projection.scope_id = evidence.scope_id AND projection.evidence_id = evidence.id
      WHERE evidence.scope_id = ? AND projection.purpose = ? AND evidence.source_key = ?
        AND json_extract(evidence.payload_json, ?) = ? AND projection.intents_json IS NOT NULL
        AND (? IS NULL OR evidence.occurred_from = ?)
    `)
    const roomProjection = text => projected.get(scopeId, purpose, roomSource, '$.transcript', text, null, null)
    const getParents = db.prepare('SELECT parent_id AS id FROM memory_evidence_parent WHERE scope_id = ? AND evidence_id = ?')
    const getParticipants = db.prepare(`
      SELECT relation, person_id AS personId FROM memory_evidence_participant
      WHERE scope_id = ? AND evidence_id = ? AND relation IN ('speaker', 'addressee')
    `)
    const assertRoles = (id, speaker, addressee) => assert.deepEqual(
      Object.fromEntries(getParticipants.all(scopeId, id).map(row => [row.relation, row.personId])), { speaker, addressee },
    )
    const assertParent = (id, parent) => assert.deepEqual(getParents.all(scopeId, id).map(row => row.id), [parent])

    const anchor = await waitFor(() => roomProjection(amendment ? originalRuleText : roomAudioAnchor), 'guardian’s explicit room turn')
    assertRoles(anchor.id, guardian, child)
    const readIntent = db.prepare('SELECT revision, payload FROM v2_notice_intent WHERE scope_id = ? AND id = ?')
    const [initialProjection] = JSON.parse(anchor.intentsJson)
    const readCurrent = id => {
      const row = readIntent.get(scopeId, id)
      return row && { revision: row.revision, ...JSON.parse(row.payload) }
    }
    let initial
    if (amendment) {
      assert(initialProjection, 'The compact extractor must establish the original standing notice.')
      assert.equal(initialProjection.state, 'active')
      initial = readCurrent(initialProjection.id)
      assert.equal(initial.revision, 1)
      assert.equal(initial.basisEvidenceId, anchor.id)
      assert.deepEqual(initial.rule.when, [homeworkCondition, phoneCondition].map(quotedCondition))
      assert.deepEqual(initial.rule.exceptions, [])
    }
    assert.deepEqual(await turn('wrong-room-reply', fixture.acknowledgementWav, childToken, 6_000, 'named-anchor', 'separate-thread'),
      { queued: false })
    assert.deepEqual(await turn('child-acknowledged', fixture.acknowledgementWav, childToken, 6_000, 'named-anchor'), { queued: true })
    const acknowledgement = await waitFor(() => roomProjection(roomAcknowledgement), 'child’s reciprocal room turn')
    assertRoles(acknowledgement.id, child, guardian)
    assertParent(acknowledgement.id, anchor.id)
    assert.deepEqual(JSON.parse(acknowledgement.intentsJson), [])
    assert.deepEqual(await turn('guardian-continued', fixture.wav, guardianToken, 12_000, 'child-acknowledged'), { queued: true })
    const agreement = await waitFor(() => roomProjection(continuation), 'guardian’s continued room agreement')
    assertRoles(agreement.id, guardian, child)
    assertParent(agreement.id, acknowledgement.id)
    const [projectedIntent] = JSON.parse(agreement.intentsJson)
    const intentId = amendment ? initialProjection.id : projectedIntent.id
    const intent = readCurrent(intentId)
    assert.equal(intent.state, 'active')
    if (amendment) {
      assert.equal(intent.revision, initial.revision + (temporary ? 0 : 1))
      assert.equal(intent.recipientId, child)
      assert.equal(intent.basisEvidenceId, temporary ? anchor.id : agreement.id)
      assert.deepEqual(intent.rule.when, initial.rule.when)
      assert.deepEqual(intent.rule.exceptions, temporary ? [] : [[quotedCondition(researchException)]])
      const asrCalls = fixture.requests
      assert.deepEqual(await turn('guardian-continued', fixture.wav, guardianToken, 12_000, 'child-acknowledged'), { queued: false })
      assert.equal(fixture.requests, asrCalls)
      assert.equal(readCurrent(intentId).revision, intent.revision)
      assert.equal(db.prepare('SELECT count(*) AS count FROM v2_notice_intent WHERE scope_id = ?').get(scopeId).count, 1)
    }
    assert.deepEqual(await turn('bystander-reply', fixture.acknowledgementWav, bystanderToken, reversal ? 12_000 : 18_000,
      'guardian-continued', reversal ? 'bystander-thread' : conversationId),
      { queued: false })
    assert.deepEqual(await command('actions', { scopeId }), [])

    for (const { source, endpointId } of sources) {
      await command('native-bind', { input: { ...shared, source, endpointId, sourceKey: endpointId } })
    }
    async function attachActivity(episodeId) {
      const activityAt = Date.now()
      assert.deepEqual(await command('native-activity-group', { input: { episodeId, actorId: child,
        startsAt: activityAt - 1000, endsAt: activityAt + 60_000, endpoints: sources.map(({ source, endpointId }) => ({ source, endpointId })),
      } }), { attached: true })
    }
    async function publishObservation(episodeId, { source, endpointId, text }) {
      const { token } = await command('source-credential-issue', { input: { source, endpointId } })
      const capturedAt = Date.now()
      const response = await fetch(base + '/kairos/api/memory-v2/ingress', {
        method: 'POST', headers: { 'x-kairos-source-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ source, externalId: episodeId + '-' + endpointId, text, capturedFrom: stamp(capturedAt) }),
        signal: AbortSignal.timeout(10_000),
      })
      assert.deepEqual(await accepted(response, endpointId), { queued: true })
      return waitFor(() => projected.get(scopeId, purpose, endpointId, '$.text', text, capturedAt, capturedAt), endpointId + ' projection')
    }
    const readDecision = db.prepare(`
      SELECT payload FROM v2_notice_decision WHERE scope_id = ? AND occurrence_id = ? ORDER BY sequence DESC LIMIT 1
    `)
    let episodeId = 'dialogue-confirmed-study'
    let desk
    let phone
    let reversed
    if (temporary) {
      const window = db.prepare('SELECT valid_from AS startsAt, valid_until AS endsAt FROM v2_temporary_standing_permission WHERE scope_id=? AND intent_id=?')
        .get(scopeId, intentId)
      assert.equal(window.startsAt, startsAt + 17_000)
      assert.equal(new Date(window.endsAt + 8 * 3600_000).toISOString().slice(11), '00:00:00.000Z')
      const exceptionEpisode = 'dialogue-permission-today'
      await attachActivity(exceptionEpisode)
      const allowedDesk = await publishObservation(exceptionEpisode, sources[0])
      const allowedPhone = await publishObservation(exceptionEpisode, sources[1])
      assert.deepEqual(JSON.parse(readDecision.get(scopeId, exceptionEpisode).payload).result,
        { kind: 'silent', reason: 'temporary_exception_applies', evidence_ids: [agreement.id] })
      assert.deepEqual(await command('actions', { scopeId }), [])
      if (reversal) {
        const offset = Date.now() - startsAt
        await delay(5_000)
        const reverse = () => turn('guardian-reversed', fixture.reversalWav, guardianToken, offset, 'guardian-continued')
        assert.deepEqual(await reverse(), { queued: true })
        reversed = await waitFor(() => roomProjection(roomTemporaryReversal), 'guardian reversed the day permission')
        assertRoles(reversed.id, guardian, child)
        assertParent(reversed.id, agreement.id)
        const permission = db.prepare(`SELECT json_extract(payload,'$.effect') AS effect,
          valid_from AS startsAt FROM v2_temporary_standing_permission WHERE scope_id=? AND intent_id=? AND evidence_id=?`)
          .get(scopeId, intentId, reversed.id)
        assert.deepEqual({ ...permission }, { effect: 'revoke', startsAt: startsAt + offset + 5_000 })
        const asrCalls = fixture.requests
        assert.deepEqual(await reverse(), { queued: false })
        assert.equal(fixture.requests, asrCalls)
        episodeId = exceptionEpisode
        desk = allowedDesk
        phone = allowedPhone
      } else {
        const withdrawal = await command('evidence-withdraw', { scopeId, evidenceId: agreement.id })
        assert.deepEqual(withdrawal.evidenceIds, [agreement.id])
        assert.equal(db.prepare('SELECT 1 FROM v2_temporary_standing_permission WHERE scope_id=? AND evidence_id=?')
          .get(scopeId, agreement.id), undefined)
      }
      assert.deepEqual(readCurrent(intentId), initial)
    } else if (amendment) {
      const exceptionEpisode = 'dialogue-research-exception'
      await attachActivity(exceptionEpisode)
      await publishObservation(exceptionEpisode, sources[0])
      const research = await publishObservation(exceptionEpisode, { ...sources[1], text: researchPhoneText })
      const { revision, result } = JSON.parse(readDecision.get(scopeId, exceptionEpisode).payload)
      assert.equal(revision, intent.revision)
      assert.deepEqual(result, { kind: 'silent', reason: 'exception_applies', evidence_ids: [research.id] })
      assert.deepEqual(await command('actions', { scopeId }), [])
    }
    if (!reversal) {
      await attachActivity(episodeId)
      desk = await publishObservation(episodeId, sources[0])
      assert.deepEqual(await command('actions', { scopeId }), [])
      phone = await publishObservation(episodeId, sources[1])
    }
    const { revision, result } = JSON.parse(readDecision.get(scopeId, episodeId).payload)
    assert.equal(revision, intent.revision)
    assert.deepEqual(result, { kind: 'deliver', reason: 'conditions_supported', evidence_ids: [desk.id, phone.id].sort() })
    const dispatched = await waitFor(async () => (await command('actions', { scopeId })).find(action => action.status === 'sent'),
      'one DSH local-file reminder')
    assert.equal(dispatched.action.intentId, intentId)
    assert.equal(dispatched.action.revision, intent.revision)
    assert.equal(dispatched.action.recipientId, child)
    assert.equal(dispatched.action.channel, 'local-file')
    verifyOutbox(dispatched.action.id)
    const delivered = await verifyDelivery(dispatched.action.id, scopeId, amendment ? originalAction : '先把作业写完。', child)
    assert.deepEqual(await command('actions', { scopeId }), [dispatched])
    const roomTurns = [anchor.id, acknowledgement.id, agreement.id, ...(reversed ? [reversed.id] : [])]
    assert.equal(db.prepare('SELECT count(*) AS count FROM memory_evidence WHERE scope_id = ? AND source_key = ?').get(scopeId, roomSource).count,
      roomTurns.length)
    console.log(JSON.stringify({ scopeId, roomTurns,
      evidence: [desk.id, phone.id], recipient: child, actionId: dispatched.action.id, outbox: 'sent', delivered,
      ...(amendment && !temporary && { amendedIntent: intentId, revisions: [initial.revision, intent.revision],
        exception: researchException, exceptionDecision: 'exception_applies', replay: 'duplicate' }),
      ...(temporary && { unchangedRevision: intent.revision, exceptionDecision: 'temporary_exception_applies',
        ...(reversal ? { reversedPermission: agreement.id, reversalEvidence: reversed.id, activity: episodeId, replay: 'duplicate' }
          : { withdrawnPermission: agreement.id }) }),
      silent: ['missing_context', 'different_conversation', 'unrelated_speaker'] }, null, 2))
  } finally {
    db.close()
  }
}
