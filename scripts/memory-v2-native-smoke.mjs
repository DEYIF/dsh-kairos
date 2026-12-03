import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { householdCandidates, householdContinuation, householdSmoke } from './memory-v2-household-smoke.mjs'
import { createTerminalFixture, terminalSmoke } from './memory-v2-terminal-smoke.mjs'
import { correctionSmoke } from './memory-v2-correction-smoke.mjs'
import { memberPanelSmoke } from './memory-v2-member-panel-smoke.mjs'
import { boundStandingFixture, holdoutCandidates, holdoutSmoke } from './memory-v2-holdout-smoke.mjs'
import { familyBoundCandidates, familyBoundSmoke, familyStandingFixture } from './memory-v2-family-bound-smoke.mjs'
import { createRoomAudioFixture, createRoomDialogueTurnsFixture, createRoomSpeakerFixture, createRoomStandingAmendmentFixture,
  roomAcknowledgementCandidates, roomAudioModel, roomDialogueTurnsSmoke, roomStandingAmendment,
  roomStandingAmendmentCandidates, roomTemporaryPermission } from './memory-v2-room-audio-smoke.mjs'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const launch = join(repo, 'scripts', 'kairos-dev.ps1')
const args = process.argv.slice(2)
const standaloneModes = ['--household', '--ingress', '--terminals', '--correction', '--member-panel', '--holdout',
  '--structured-connector', '--bound-connector', '--family-bound-connector', '--family-observed-activity',
  '--room-audio', '--room-speaker', '--room-dialogue-turns', '--room-standing-amendment', '--room-temporary-permission',
  '--room-temporary-reversal', '--legacy-history']
assert(args.every(arg => ['--voice', '--real-model', ...standaloneModes].includes(arg)),
  'Usage: node scripts/memory-v2-native-smoke.mjs [--voice] [--real-model], or one of ' + standaloneModes.join(', '))
const withVoice = args.includes('--voice')
const realModel = args.includes('--real-model')
const withIngress = args.includes('--ingress')
const withRoomSpeaker = args.includes('--room-speaker')
const withRoomDialogueTurns = args.includes('--room-dialogue-turns')
const withRoomTemporaryReversal = args.includes('--room-temporary-reversal')
const withRoomTemporaryPermission = args.includes('--room-temporary-permission') || withRoomTemporaryReversal
const withRoomStandingAmendment = args.includes('--room-standing-amendment') || withRoomTemporaryPermission
const roomContinuation = withRoomTemporaryPermission ? roomTemporaryPermission : roomStandingAmendment
const withRoomAudio = args.includes('--room-audio') || withRoomSpeaker || withRoomDialogueTurns || withRoomStandingAmendment
const withHousehold = args.includes('--household') || withIngress || withRoomAudio
const withTerminals = args.includes('--terminals')
const withCorrection = args.includes('--correction')
const withMemberPanel = args.includes('--member-panel')
const withStructuredConnector = args.includes('--structured-connector')
const withBoundConnector = args.includes('--bound-connector')
const withObservedActivity = args.includes('--family-observed-activity')
const withLegacyHistory = args.includes('--legacy-history')
const withFamilyBoundConnector = args.includes('--family-bound-connector') || withObservedActivity
const withHoldout = args.includes('--holdout') || withStructuredConnector || withBoundConnector
assert(!args.some(arg => standaloneModes.includes(arg)) || args.length === 1,
  'Run each standalone mode as its own local-fixture scenario.')
if (realModel && (!process.env.KAIROS_DEV_MODEL_URL?.trim() || !process.env.KAIROS_DEV_MODEL_NAME?.trim())) {
  throw new Error('Real-model smoke needs KAIROS_DEV_MODEL_URL and KAIROS_DEV_MODEL_NAME from the dedicated test configuration.')
}
const runId = randomUUID().slice(0, 8)
const runtimeName = `native-smoke-${runId}`
const devDir = join(repo, '.tmp-dsh', runtimeName)
const port = withLegacyHistory ? 3185 : withRoomTemporaryReversal ? 3186 : 3184
const base = `http://127.0.0.1:${port}`
const controlUrl = `${base}/kairos/api/memory-v2`
const modelName = 'kairos-memory-fixture'
const sourceKey = 'fixture-inbox'
const voiceSourceKey = 'fixture-esp32'
const purpose = 'native-smoke'
const speaker = 'fixture-member'
const chat = `oc_native${runId}`
const sender = `ou_native${runId}`
const historyOwner = `ou_fixture_history_${runId}`
const addressedText = realModel ? '从我发送这条消息的时间算起，一分钟后请提醒我喝水。' : '请根据我发这条消息的时间提醒我喝水。'
const ambientText = '我打算喝水，过会儿想起来就好。'
const noticeText = '提醒你喝水。'
const formerRequestText = '合成交接清单已经备好，请从这条消息发出的时间提醒我复查。'
const formerNotice = '复查合成交接清单。'
const legacyTransportCalls = []
let legacyTransportError
const voiceText = realModel ? '我今天喝了两杯水。' : '今天喝水以后睡得更好。'
const voicePredicate = 'fixture.hydration_with_sleep'
const deviceId = `fixture-esp32-${runId}`
const observedRequests = []
let deviceHealthRequests = 0
const terminalFixture = withTerminals ? createTerminalFixture(devDir) : undefined
const roomSpeaker = withRoomSpeaker ? await createRoomSpeakerFixture(householdContinuation, repo) : undefined
const roomAudioFixture = withRoomStandingAmendment ? createRoomStandingAmendmentFixture(roomContinuation, withRoomTemporaryReversal)
  : withRoomDialogueTurns ? createRoomDialogueTurnsFixture(householdContinuation)
  : roomSpeaker?.fixture ?? (withRoomAudio ? createRoomAudioFixture(householdContinuation) : undefined)

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 128_000) throw new Error('Fixture request exceeds its size limit.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function candidatesFor(excerpt) {
  if (excerpt.text === voiceText) {
    assert.equal(excerpt.kind, 'asr')
    assert.equal(excerpt.speakerPersonId, speaker)
    assert.equal(excerpt.timeOrigin.kind, 'observation')
    assert(Number.isSafeInteger(excerpt.occurredAt), 'Voice should carry the gateway timestamp.')
    return { intents: [], facts: [{ evidenceIds: [excerpt.id], personId: speaker,
      key: voicePredicate, value: true, truth: true, origin: 'reported' }] }
  }
  const historical = withLegacyHistory && excerpt.text === formerRequestText
  const isAddressed = excerpt.text === addressedText || historical
  const isAmbient = excerpt.text === ambientText
  assert(isAddressed || isAmbient, 'Fixture accepts only the synthetic texts from this run.')
  assert.equal(excerpt.kind, 'message')
  assert.equal(excerpt.speakerPersonId, speaker)
  assert.equal(excerpt.timeOrigin.kind, 'message')
  assert(Number.isSafeInteger(excerpt.occurredAt), 'Native Inbox should carry its original timestamp.')
  // The model proposes the same reminder for both. The adapter must distinguish their addressing.
  const facts = historical ? [{ evidenceIds: [excerpt.id], personId: speaker, key: 'fixture.handover_prepared',
    value: true, truth: true, origin: 'reported' }] : []
  return { facts, intents: [{
    evidenceIds: [excerpt.id],
    actor: null,
    recipientPersonId: speaker,
    when: [],
    exceptions: [],
    time: { kind: 'after_source', minutes: 0, origin: excerpt.timeOrigin },
    message: historical ? formerNotice : noticeText,
  }] }
}

const fixture = createServer(async (req, res) => {
  try {
    if (withLegacyHistory && req.method === 'POST' && req.url === '/send') {
      const envelope = await readJson(req)
      legacyTransportCalls.push(envelope)
      if (envelope.userId !== historyOwner || !envelope.text.endsWith('\n' + formerNotice)) {
        legacyTransportError = new Error('Unexpected legacy transport envelope')
        res.writeHead(400).end()
        return
      }
      res.writeHead(200).end('{}')
      return
    }
    if ((withVoice || withTerminals) && req.method === 'GET' && req.url === '/health') {
      deviceHealthRequests++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ connected: true, autonomous: false, deviceId }))
      return
    }
    if (terminalFixture && await terminalFixture.handle(req, res, readJson)) return
    if (roomAudioFixture && await roomAudioFixture.handle(req, res)) return
    assert(!withTerminals, 'Terminal transport verification does not need the model fixture.')
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, undefined, 'The dev launcher must discard ambient model credentials.')
    const body = await readJson(req)
    assert.equal(body.model, modelName)
    assert.equal(body.response_format.type, 'json_object')
    const request = JSON.parse(body.messages.find(message => message.role === 'user').content)
    let candidates
    if (withRoomStandingAmendment) {
      candidates = roomStandingAmendmentCandidates(request)
    } else {
      const compactFixture = withBoundConnector && request.interaction === 'addressed_self' ? boundStandingFixture
        : withFamilyBoundConnector && request.interaction === 'ambient_addressee' ? familyStandingFixture : undefined
      if (compactFixture) {
        candidates = compactFixture(request)
        observedRequests.push({ text: request.text })
      } else {
        assert.equal(request.evidence.length, 1)
        const excerpt = request.evidence[0]
        if (!withHousehold && !withHoldout && !withFamilyBoundConnector) assert.deepEqual(request.people.map(person => person.id), [speaker])
        const acknowledgement = withRoomDialogueTurns ? roomAcknowledgementCandidates(excerpt) : undefined
        candidates = withFamilyBoundConnector ? familyBoundCandidates(excerpt, request.people)
          : withHousehold ? acknowledgement ?? householdCandidates(excerpt, request.people)
          : withHoldout ? holdoutCandidates(excerpt, request.people, { boundConnector: withBoundConnector }) : candidatesFor(excerpt)
        observedRequests.push(excerpt)
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(candidates) } }] }))
  } catch (error) {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: String(error) }))
  }
})

async function runLauncher(action, modelPort, mode = 'active') {
  const args = ['-NoProfile', '-File', launch, '-Action', action, '-Port', String(port), '-RuntimeName', runtimeName]
  if (action === 'Start' && withLegacyHistory) args.push('-MemoryV2Mode', mode,
    '-LegacyInboxFixturePort', String(modelPort), '-FixtureFeishuUserId', historyOwner)
  if (modelPort) args.push('-MemoryFixturePort', String(modelPort))
  if ((withVoice || withTerminals) && modelPort) args.push('-DeviceFixture')
  if (withTerminals && modelPort) args.push('-TerminalFixture')
  if (realModel && action === 'Start') args.push('-RealModel')
  const roomAudioEnv = withRoomAudio && action === 'Start' ? {
    ...process.env, KAIROS_DEV_ASR_URL: 'http://127.0.0.1:' + modelPort + '/v1',
    KAIROS_DEV_ASR_NAME: roomAudioModel, KAIROS_DEV_ASR_API_KEY: '',
    KAIROS_DEV_VLM_URL: '', KAIROS_DEV_VLM_NAME: '', KAIROS_DEV_VLM_API_KEY: '',
  } : undefined
  if (roomAudioEnv) args.push('-DevicePerception')
  const env = (withBoundConnector || withFamilyBoundConnector || withRoomStandingAmendment) && action === 'Start'
    ? { ...(roomAudioEnv ?? process.env), KAIROS_DEV_COMPACT_STANDING: '1' } : roomAudioEnv
  const child = spawn('pwsh.exe', args, { cwd: repo, windowsHide: true, stdio: 'inherit', env })
  const [exitCode] = await once(child, 'exit')
  if (exitCode !== 0) throw new Error(`Kairos Dev launcher exited with code ${exitCode}.`)
}

async function verifySources() {
  const response = await fetch(`${base}/orchestrator/api/settings`, { headers: { 'x-orchestrator-request': '1' } })
  assert.equal(response.status, 200)
  const { sources } = await response.json()
  assert.equal(sources.find(source => source.id === 'kairos-inbox')?.value.enabled, true)
  assert.equal(sources.find(source => source.id === 'kairos-action')?.value.enabled, true)
  assert(sources.every(source => !['feishu', 'github'].includes(source.id)))
  assert.equal(sources.some(source => source.id === 'kairos-esp32'), withVoice || withTerminals)
}

async function writeInbox({ id, senderId = sender, chatType, text, occurredAt }) {
  const dir = join(devDir, 'data', 'kairos-inbox', 'feishu')
  const target = join(dir, `${id}.json`)
  const temporary = join(dir, `${id}.pending`)
  await mkdir(dir, { recursive: true })
  await writeFile(temporary, JSON.stringify({
    source: 'feishu', id, conversation: chat, sender: senderId,
    capturedAt: new Date(occurredAt).toISOString(), chat_type: chatType, text,
  }), { encoding: 'utf8', flag: 'wx' })
  await rename(temporary, target)
}

async function waitFor(check, label) {
  const deadline = Date.now() + 25_000
  do {
    const value = await check()
    if (value !== undefined) return value
    await delay(300)
  } while (Date.now() < deadline)
  throw new Error(`Timed out while waiting for ${label}.`)
}

function outboxReceipt(id) {
  const db = new DatabaseSync(join(devDir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  try {
    return db.prepare("SELECT json_extract(value, '$.status') AS status, json_extract(value, '$.channel.source') AS source FROM outbox WHERE id = ?").get(id)
  } finally {
    db.close()
  }
}

function verifyOutbox(id) {
  assert.deepEqual({ ...outboxReceipt(id) }, { status: 'sent', source: 'kairos-action' })
}

function projectionFor(scopeId, source, payloadField, text) {
  const db = new DatabaseSync(join(devDir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v2_evidence_projection'").get()) return
    const projection = db.prepare(`SELECT e.id, e.occurred_from AS occurredAt, p.intents_json
      FROM v2_evidence_projection p JOIN memory_evidence e ON p.scope_id = e.scope_id AND p.evidence_id = e.id
      WHERE p.scope_id = ? AND p.purpose = ? AND e.source_key = ? AND json_extract(e.payload_json, ?) = ?`)
      .get(scopeId, purpose, source, '$.' + payloadField, text)
    return projection?.intents_json == null ? undefined : { ...projection, intents: JSON.parse(projection.intents_json) }
  } finally {
    db.close()
  }
}

function intentDueAt(scopeId, intentId) {
  const db = new DatabaseSync(join(devDir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  try {
    return db.prepare('SELECT due_at FROM v2_notice_intent WHERE scope_id = ? AND id = ?').get(scopeId, intentId)?.due_at
  } finally {
    db.close()
  }
}

async function verifyDelivery(id, scopeId, expectedText, recipientId = speaker) {
  const dir = join(devDir, 'data', 'memory-v2', 'deliveries')
  const filenames = (await readdir(dir)).filter(file => file.endsWith('.json'))
  assert.equal(filenames.length, 1)
  const deliveryPath = join(dir, filenames[0])
  const delivery = JSON.parse(await readFile(deliveryPath, 'utf8'))
  assert.deepEqual(delivery, { id, scopeId, recipientId, text: expectedText })
  return deliveryPath
}

async function verifyLegacyHistory(command, scopeId) {
  const historical = { id: 'om_former_' + runId, senderId: historyOwner, chatType: 'p2p', text: formerRequestText, occurredAt: Date.now() }
  const fixturePort = fixture.address().port
  await runLauncher('Stop')
  await writeInbox(historical)
  const stateFile = join(devDir, 'data', 'state.json')
  const installFact = [
    "import { JsonState } from './src/data.ts'",
    "import { EventStore } from './src/events.ts'",
    "import { FactStore } from './src/facts.ts'",
    "import { UnitStore } from './src/units.ts'",
    "import { MemoryGateway } from './src/memory.ts'",
    "import { reminderOutboundId, reminderText } from './src/source.ts'",
    'const [file, user, messageId, at, text] = process.argv.slice(1)',
    'const state = new JsonState(file)',
    'const origin = { kind:"message", id:"feishu:" + messageId }',
    'const gateway = new MemoryGateway(new EventStore(state), new UnitStore(state), new FactStore(state),',
    '  { timeZone:"Asia/Hong_Kong", findOrigin: ref => ref.kind === origin.kind && ref.id === origin.id ? at : undefined })',
    'const result = state.transaction(() => gateway.apply({ event:{ eventKey:"fixture-legacy-history", title:"合成交接清单",',
    '  timeIntent:{kind:"after_source", minutes:0, origin} },',
    '  fallbackChannel:{source:"kairos-inbox", thread:"feishu:user:" + user, address:{ userId:user }},',
    '  services:[{ serviceKey:"reminder", subject:"合成交接清单", text, kind:"schedule", timing:"hard",',
    '    delivery:"notify", audience:"owner_private", dueIntent:{ kind:"before_event", minutes:0 } }] }))',
    'const [fact] = result.facts',
    'console.log(JSON.stringify({ id: reminderOutboundId(fact), text: reminderText(fact) }))',
  ].join('\n')
  const seed = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', installFact, '--',
    stateFile, historyOwner, historical.id, new Date(historical.occurredAt).toISOString(), formerNotice],
  { cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
  const seedClosed = once(seed, 'close')
  const seedOutput = Buffer.concat(await Array.fromAsync(seed.stdout)).toString('utf8')
  assert.equal((await seedClosed)[0], 0)
  const { id: legacyId, text: legacyText } = JSON.parse(seedOutput)
  assert.match(legacyId, /^kairos-reminder:/u)
  await runLauncher('Start', fixturePort, 'legacy')
  await waitFor(async () => {
    if (legacyTransportError) throw legacyTransportError
    const state = JSON.parse(await readFile(stateFile, 'utf8'))
    if (state['kairos-inbox:seen:feishu:' + historical.id] === true && outboxReceipt(legacyId)?.status === 'sent') return true
  }, 'legacy Router admission and sent receipt')
  assert.deepEqual(legacyTransportCalls, [{ id: legacyId, userId: historyOwner, text: legacyText }])

  await runLauncher('Stop')
  await runLauncher('Start', fixturePort)
  const projected = await waitFor(() => projectionFor(scopeId, sourceKey, 'text', historical.text),
    'historical native evidence and candidate')
  assert.equal(projected.occurredAt, historical.occurredAt)
  assert.deepEqual(projected.intents.map(item => [item.state, item.reason]), [['proposed', 'legacy_request_history']])
  assert.equal(intentDueAt(scopeId, projected.intents[0].id), undefined)
  assert((await command('claims', { scopeId })).some(item =>
    item.predicate === 'fixture.handover_prepared' && item.evidence.some(link => link.evidenceId === projected.id)))
  assert.deepEqual(await command('actions', { scopeId }), [])

  await writeInbox({ id: 'om_fresh_' + runId, senderId: historyOwner, chatType: 'p2p', text: addressedText, occurredAt: Date.now() })
  const sent = await waitFor(async () => {
    const actions = await command('actions', { scopeId })
    assert(actions.every(item => item.action.intentId !== projected.intents[0].id))
    return actions.find(item => item.status === 'sent')
  }, 'fresh native direct reminder')
  verifyOutbox(sent.action.id)
  await verifyDelivery(sent.action.id, scopeId, noticeText)
  assert.equal(legacyTransportCalls.length, 1)
  assert.equal((await command('actions', { scopeId })).length, 1)
  assert.deepEqual({ ...outboxReceipt(legacyId) }, { status: 'sent', source: 'kairos-inbox' })
  console.log(JSON.stringify({ scopeId, legacyId, historicalEvidence: projected.id, historicalReason: projected.intents[0].reason,
    legacyDeliveries: legacyTransportCalls.length, nativeDeliveries: 1, activeActionId: sent.action.id }, null, 2))
}

async function verifyVoice(command, grant, scopeId, timeZone) {
  await waitFor(() => deviceHealthRequests > 0 || undefined, 'isolated ESP32 health poll')
  await grant('remember', { sourceKeys: [voiceSourceKey], kinds: ['asr'] }, 'voice-remember')
  await command('native-bind', { input: {
    source: 'esp32-voice', endpointId: deviceId, sourceKey: voiceSourceKey, scopeId, timeZone, purpose,
    devicePersonId: speaker,
  } })
  const path = `${base}/kairos/api/esp32/utterance`
  const token = (await readFile(join(devDir, 'run', 'esp32-fixture.token'), 'utf8')).trim()
  const recordedAt = Date.now()
  const body = JSON.stringify({ deviceId, requestId: `voice-${runId}`, turnId: `voice-${runId}`,
    at: new Date(recordedAt).toISOString(), text: voiceText })
  const headers = { 'content-type': 'application/json' }
  assert.equal((await fetch(path, { method: 'POST', headers, body })).status, 401)

  const send = () => fetch(path, { method: 'POST', headers: { ...headers, 'x-kairos-token': token }, body })
  const accepted = await send()
  assert.equal(accepted.status, 200)
  const first = await accepted.json()
  assert.equal(first.status, 'accepted')
  const replay = await send()
  assert.equal(replay.status, 200)
  assert.deepEqual(await replay.json(), { status: 'duplicate', observationId: first.observationId })

  const projection = await waitFor(() => projectionFor(scopeId, voiceSourceKey, 'transcript', voiceText), 'native ESP32 transcript projection')
  const claim = (await command('claims', { scopeId })).find(item => item.evidence.some(evidence => evidence.evidenceId === projection.id))
  assert(claim, 'Expected a claim supported by the synthetic first-person transcript.')
  if (!realModel) assert.equal(claim.predicate, voicePredicate)
  assert.equal(claim.subjectPersonId, speaker)
  assert.equal(claim.perspectivePersonId, speaker)
  assert.equal(claim.origin, 'reported')
  assert.equal(projection.occurredAt, recordedAt)
  if (!realModel) assert.equal(observedRequests.filter(excerpt => excerpt.text === voiceText).length, 1)
  return { observationId: first.observationId, claimId: claim.id, recordedAt }
}

async function smoke() {
  await verifySources()
  const denied = await fetch(controlUrl)
  assert.equal(denied.status, 401)
  const token = (await readFile(join(devDir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  const headers = { 'x-kairos-control-token': token, 'content-type': 'application/json' }
  const initialized = await fetch(controlUrl, { headers })
  assert.equal((await initialized.json()).mode, 'active')

  async function command(command, content) {
    const response = await fetch(controlUrl, {
      method: 'POST', headers, body: JSON.stringify({ command, ...content }),
      signal: AbortSignal.timeout(8_000),
    })
    const body = await response.json()
    if (!response.ok) throw new Error(`${command} returned HTTP ${response.status}: ${body.error}`)
    return body.result
  }

  if (withRoomDialogueTurns || withRoomStandingAmendment) return roomDialogueTurnsSmoke({
    base, command, devDir, runId, waitFor, verifyOutbox, verifyDelivery, fixture: roomAudioFixture,
    continuation: withRoomStandingAmendment ? roomContinuation : householdContinuation, amendment: withRoomStandingAmendment,
    temporary: withRoomTemporaryPermission, reversal: withRoomTemporaryReversal,
  })
  if (withHousehold) return householdSmoke({ command, devDir, runId, waitFor, verifyOutbox, observedRequests,
    ingress: withIngress ? { base, controlUrl } : undefined,
    roomAudio: roomAudioFixture ? { base, fixture: roomAudioFixture, speaker: roomSpeaker } : undefined })
  if (withCorrection) return correctionSmoke({ base, command, devDir, runId, waitFor, verifyOutbox })
  if (withMemberPanel) return memberPanelSmoke({ base, command, devDir, runId, waitFor, verifyOutbox })
  if (withFamilyBoundConnector) return familyBoundSmoke({ base, command, devDir, runId, waitFor, verifyOutbox,
    observedRequests, observedActivity: withObservedActivity })
  if (withHoldout) return holdoutSmoke({ base, command, devDir, runId, waitFor, verifyOutbox, observedRequests,
    structured: withStructuredConnector, boundConnector: withBoundConnector, inbox: { chat, sender, write: writeInbox } })
  if (terminalFixture) return terminalSmoke({ command, devDir, deviceId, runId, waitFor, terminalFixture })

  const scopeId = `native-office-${runId}`
  const timeZone = 'Asia/Hong_Kong'
  const evidenceId = 'fixture-grant-confirmation'
  const now = Date.now()
  await command('scope', { input: { id: scopeId, kind: 'personal', timeZone } })
  await command('person', { input: { scopeId, id: speaker, displayName: 'Development fixture' } })
  await command('evidence', { input: {
    scopeId, id: evidenceId, sourceKey: 'fixture-control', externalId: evidenceId, kind: 'consent', receivedAt: now,
  } })
  async function grant(operation, restrictions, id = operation) {
    await command('grant', { input: {
      scopeId, id: `fixture-${id}`, grantedByPersonId: speaker, subjectPersonId: speaker,
      granteeRef: 'kairos', purpose, operation, confirmationEvidenceId: evidenceId, validFrom: now, restrictions,
    } })
  }
  await grant('remember', { sourceKeys: [sourceKey], kinds: ['message'] })
  await grant('deliver', { channels: ['local-file'], sourceKeys: [sourceKey] })
  await command('native-bind', { input: {
    source: 'inbox', endpointId: chat, sourceKey, scopeId, timeZone, purpose,
    peopleBySender: { [sender]: speaker, ...(withLegacyHistory && { [historyOwner]: speaker }) },
    addressedReminders: { [speaker]: 'local-file' },
  } })
  if (withLegacyHistory) return verifyLegacyHistory(command, scopeId)

  const capturedAt = Date.now() - (realModel ? 57_000 : 0)
  const addressed = { id: `om_addressed${runId}`, chatType: 'p2p', text: addressedText, occurredAt: capturedAt }
  await writeInbox(addressed)
  const sent = await waitFor(async () => {
    const actions = await command('actions', { scopeId })
    assert(actions.length <= 1, 'A single direct request produced multiple actions.')
    return actions.find(item => item.status === 'sent')
  }, 'native Inbox reminder')
  verifyOutbox(sent.action.id)
  const addressedProjection = projectionFor(scopeId, sourceKey, 'text', addressedText)
  assert.equal(addressedProjection?.occurredAt, capturedAt)
  assert.equal(intentDueAt(scopeId, sent.action.intentId), capturedAt + (realModel ? 60_000 : 0))
  if (realModel) assert.match(sent.action.text, /喝水|饮水/)
  else assert.equal(sent.action.text, noticeText)
  const delivered = await verifyDelivery(sent.action.id, scopeId, sent.action.text)

  await writeInbox(addressed)
  await writeInbox({ id: `om_ambient${runId}`, chatType: 'group', text: ambientText, occurredAt: Date.now() })
  const ambient = await waitFor(() => projectionFor(scopeId, sourceKey, 'text', ambientText), 'ambient Inbox projection commit')
  if (!realModel) assert.equal(ambient.intents.length, 1)
  assert(ambient.intents.every(intent => intent.state === 'proposed'))
  const voice = withVoice ? await verifyVoice(command, grant, scopeId, timeZone) : undefined
  if (!realModel) assert.equal(observedRequests.filter(excerpt => excerpt.text === addressedText).length, 1)
  assert.equal((await command('actions', { scopeId })).length, 1)
  await verifyDelivery(sent.action.id, scopeId, sent.action.text)
  console.log(JSON.stringify({ scopeId, actionId: sent.action.id, capturedAt, delivered, model: realModel ? 'configured' : 'fixture',
    modelCalls: realModel ? undefined : observedRequests.length, outbox: 'sent', voice }, null, 2))
}

fixture.listen(0, '127.0.0.1')
try {
  await once(fixture, 'listening')
  await runLauncher('Start', fixture.address().port)
  await smoke()
} finally {
  try {
    await runLauncher('Stop')
  } finally {
    await new Promise((resolve, reject) => fixture.close(error => error ? reject(error) : resolve()))
  }
}
