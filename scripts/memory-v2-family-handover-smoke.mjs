import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { createRoomAudioFixture, roomAudioModel } from './memory-v2-room-audio-smoke.mjs'

const { values } = parseArgs({ options: { availability: { type: 'boolean' }, 'whisper-wav': { type: 'string' } } })
const withWhisper = Boolean(values['whisper-wav'])
const withAvailability = values.availability || withWhisper
const realAudio = withWhisper ? await readFile(resolve(values['whisper-wav'])) : undefined
const whisper = 'http://127.0.0.1:19097/v1/audio/transcriptions'

const runtime = 'family-handover-' + randomUUID().slice(0, 8)
const dir = resolve('.tmp-dsh', runtime)
const port = 3184
const base = 'http://127.0.0.1:' + port
const api = base + '/kairos/api/memory-v2'
const roomSource = 'family-room'
const room = { source: 'room-dialogue', endpointId: roomSource }
const roomText = withAvailability ? '小雨。等媽媽有空的時候,通知她明天會下雨。'
  : '小宇，等妈妈开完会，记得告诉她图书馆的借阅证在玄关的抽屉里。'
const outsideRouteText = withWhisper ? roomText : withAvailability ? '小雨，等媽媽有空的時候，告訴她停車票在門邊的小碟子裡。'
  : '小宇，等妈妈开完会，告诉她停车票在门边的小碟子里。'
const message = withAvailability ? '明天會下雨。' : '图书馆的借阅证在玄关的抽屉里。'
const condition = withAvailability ? '有空的時候' : '开完会'
const asr = createRoomAudioFixture(roomText, { anchorText: outsideRouteText })
const speaker = 'father'
const listener = 'child'
const recipient = 'mother'
const listenerAlias = withAvailability ? '小雨' : '小宇'
const displayNames = { [speaker]: '爸爸', [listener]: '林雨', [recipient]: withAvailability ? '媽媽' : '妈妈' }
const availability = { key: 'availability.state', value: 'free' }
const scopeId = runtime
const timeZone = 'Asia/Hong_Kong'
const purpose = 'household-handover'
const shared = { scopeId, timeZone, purpose }
const stamp = timestamp => new Date(timestamp).toISOString()

let providerError
let modelCalls = 0
let whisperCalls = 0
const provider = createServer(async (request, response) => {
  try {
    if (withWhisper && request.url === '/v1/audio/transcriptions') {
      assert.equal(request.method, 'POST')
      const data = await new Response(request, { headers: { 'content-type': request.headers['content-type'] } }).formData()
      assert.deepEqual(Buffer.from(await data.get('file').arrayBuffer()), realAudio)
      data.set('model', 'whisper-base')
      const result = await fetch(whisper, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000), body: data })
      assert.equal(result.status, 200)
      const transcript = (await result.json()).text.trim()
      assert.equal(transcript, roomText)
      whisperCalls++
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: transcript }))
      return
    }
    if (await asr.handle(request, response)) return
    assert.equal(request.url, '/v1/chat/completions')
    assert.equal(request.method, 'POST')
    assert.equal(request.headers.authorization, undefined)
    const body = await new Response(request).json()
    assert.equal(body.model, 'kairos-memory-fixture')
    const { evidence } = JSON.parse(body.messages.find(message => message.role === 'user').content)
    assert.equal(evidence.length, 1)
    assert.equal(evidence[0].speakerPersonId, recipient, 'The approved handover must bypass model extraction')
    assert.equal(evidence[0].text, outsideRouteText)
    modelCalls++
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: JSON.stringify({ intents: [], facts: [] }) } }],
    }))
  } catch (error) {
    providerError = error
    response.writeHead(500).end()
  }
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
const fixturePort = provider.address().port

async function launch(action) {
  const launchArgs = ['-NoProfile', '-File', 'scripts/kairos-dev.ps1', '-Action', action, '-RuntimeName', runtime, '-Port', String(port)]
  if (action === 'Start') launchArgs.push('-DevicePerception', '-MemoryFixturePort', String(fixturePort))
  const launcher = spawn('pwsh.exe', launchArgs, { windowsHide: true, stdio: 'inherit', env: {
    ...process.env, KAIROS_DEV_ASR_URL: 'http://127.0.0.1:' + fixturePort + '/v1', KAIROS_DEV_ASR_NAME: roomAudioModel,
    KAIROS_DEV_ASR_API_KEY: '', KAIROS_DEV_VLM_URL: '', KAIROS_DEV_VLM_NAME: '', KAIROS_DEV_VLM_API_KEY: '',
    KAIROS_DEV_MODEL_API_KEY: '', KAIROS_DEV_MODEL_TIMEOUT_MS: '30000',
  } })
  assert.equal((await once(launcher, 'exit'))[0], 0, 'Isolated Kairos ' + action)
}

async function waitFor(check, label) {
  const deadline = Date.now() + 40_000
  do {
    if (providerError) throw providerError
    const result = await check()
    if (result) return result
    await delay(120)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

async function post(path, tokenHeader, token, payload, { contentType = 'application/json', headers } = {}) {
  const response = await fetch(api + path, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45_000),
    headers: { 'content-type': contentType, [tokenHeader]: token, ...headers },
    body: contentType === 'application/json' ? JSON.stringify(payload) : payload,
  })
  return { code: response.status, body: await response.json() }
}

let started = false
let memory
let dsh
try {
  await launch('Start')
  started = true
  const controlToken = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  async function command(command, input) {
    const { code, body } = await post('', 'x-kairos-control-token', controlToken, { command, ...input })
    assert.equal(code, 200, command + ' ' + (body.error ?? ''))
    return body.result
  }

  const reference = Date.now() - 60_000
  const confirmationEvidenceId = 'synthetic-authorization'
  await command('scope', { input: { id: scopeId, kind: 'household', timeZone } })
  for (const [id, displayName] of Object.entries(displayNames)) await command('person', { input: { scopeId, id, displayName } })
  await command('evidence', { input: { scopeId, id: confirmationEvidenceId, externalId: confirmationEvidenceId,
    sourceKey: 'fixture-control', kind: 'confirmation', receivedAt: reference } })
  const grant = (id, person, operation, restrictions) => command('grant', {
    input: { id, scopeId, purpose, subjectPersonId: person, grantedByPersonId: person, granteeRef: 'kairos',
      operation, restrictions, confirmationEvidenceId, validFrom: reference },
  })
  for (const person of [speaker, listener, recipient]) {
    await grant(person + '-capture', person, 'capture', { sourceKeys: [roomSource], kinds: ['asr'] })
    await grant(person + '-remember', person, 'remember', { sourceKeys: [roomSource], kinds: ['asr'] })
  }
  await grant('handover-delivery', recipient, 'deliver', { sourceKeys: [roomSource], channels: ['local-file'] })
  await command('native-bind', { input: { ...shared, ...room, sourceKey: roomSource,
    peopleBySender: { [speaker]: speaker, [listener]: listener, [recipient]: recipient },
    ambientHandovers: [{ speakerId: speaker, addresseeId: listener, recipientId: recipient, aliases: [displayNames[recipient]],
      channel: 'local-file', validForMs: 600_000 }],
  } })
  const issueRoom = speakerKey => command('source-credential-issue', { input: { ...room, speakerKey, addresseeKey: listener,
    audio: { addressees: [{ key: listener, aliases: [listenerAlias] }] },
  } })
  const roomCredential = await issueRoom(speaker)
  const unauthorizedRoomCredential = await issueRoom(recipient)
  const sendRoomAudio = (token, externalId, capturedAt, wav = asr.wav) => post('/room-audio', 'x-kairos-source-token', token, realAudio ?? wav, {
    contentType: 'audio/wav', headers: { 'x-kairos-source-event-id': externalId,
      'x-kairos-captured-from': stamp(capturedAt - (withWhisper ? 7_335 : 5_000)), 'x-kairos-captured-to': stamp(capturedAt) },
  })
  async function enrollAvailability(person) {
    const endpoint = { source: 'connector', endpointId: person + '-availability' }
    await grant(person + '-availability', person, 'remember', { sourceKeys: [endpoint.endpointId], kinds: ['connector'] })
    await command('native-bind', { input: { ...shared, ...endpoint, sourceKey: endpoint.endpointId, devicePersonId: person,
      ...(person === recipient && { predicateCatalog: [{ ...availability, aliases: [condition] }] }),
    } })
    const { token } = await command('source-credential-issue', { input: { ...endpoint,
      evidence: [{ key: availability.key, values: ['free', 'busy'] }],
      activity: { actorId: person, endpoints: [], maxDurationMs: 90_000 },
    } })
    return token
  }
  const recipientStateToken = await enrollAvailability(recipient)
  const otherStateToken = await enrollAvailability(speaker)

  async function sourcePost(path, token, input) {
    const { code, body } = await post(path, 'x-kairos-source-token', token, input)
    assert.equal(code, 202, path + ' ' + (body.error ?? ''))
    return body
  }
  const begin = (token, activityId, startedAt = Date.now()) => sourcePost('/activity', token, { operation: 'start', activityId, startedAt })
  const end = (token, activityId) => sourcePost('/activity', token, { operation: 'end', activityId, endedAt: Date.now() })
  const report = (token, externalId, truth, at = Date.now()) => sourcePost('/connector-evidence', token, {
    externalId, capturedFrom: stamp(at), validUntil: stamp(at + 60_000),
    facts: [{ ...availability, truth }, { ...availability, value: 'busy', truth: !truth }],
  })

  memory = new DatabaseSync(join(dir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  dsh = new DatabaseSync(join(dir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  const activeIntents = memory.prepare("SELECT payload FROM v2_notice_intent WHERE scope_id=? AND state='active'")
  const notices = () => command('actions', { scopeId })
  const roomAt = Date.now() - 5_000
  const unauthorizedTurn = await sendRoomAudio(unauthorizedRoomCredential.token, 'unapproved-speaker', roomAt, asr.anchorWav)
  assert.deepEqual(unauthorizedTurn, { code: 202, body: { queued: true } })
  const projectionExists = memory.prepare("SELECT 1 FROM sqlite_schema WHERE name='v2_evidence_projection'")
  await waitFor(() => projectionExists.get() && memory.prepare(`SELECT 1 FROM v2_evidence_projection p
    JOIN memory_evidence e ON e.scope_id=p.scope_id AND e.id=p.evidence_id WHERE p.scope_id=? AND e.source_key=?`)
    .get(scopeId, roomSource), 'projection of room speech from speaker outside the handover route')
  const callsBeforeHandover = modelCalls
  assert.deepEqual(activeIntents.all(scopeId), [])
  assert.deepEqual(await notices(), [])

  assert.deepEqual(await sendRoomAudio(roomCredential.token, 'conversation-handover', roomAt),
    { code: 202, body: { queued: true } })
  const intent = await waitFor(() => activeIntents.get(scopeId), 'approved ambient handover intent').then(row => JSON.parse(row.payload))
  assert.equal(intent.recipientId, recipient)
  assert.equal(intent.rule.actor.person_id, recipient)
  assert.equal(intent.channel, 'local-file')
  assert.equal(intent.rule.when.length, 1)
  assert.equal(intent.rule.when[0].value, condition)
  assert(intent.rule.when.some(item => item.connector?.endpointId === recipient + '-availability'
    && item.connector.key === availability.key && item.connector.value === availability.value), JSON.stringify(intent.rule))
  const speech = memory.prepare('SELECT kind,source_key,payload_json FROM memory_evidence WHERE scope_id=? AND id=?')
    .get(scopeId, intent.basisEvidenceId)
  assert.equal(speech.kind, 'asr')
  assert.equal(speech.source_key, roomSource)
  assert.equal(JSON.parse(speech.payload_json).transcript, roomText)
  assert.deepEqual(await sendRoomAudio(roomCredential.token, 'conversation-handover', roomAt),
    { code: 202, body: { queued: false } })
  assert.equal(withWhisper ? whisperCalls : asr.requests, 2, 'Replaying the existing source event must skip ASR')
  assert.deepEqual(await notices(), [])

  const recipientActivity = await begin(recipientStateToken, 'recipient-meeting', Date.now() - 2_000)
  assert.equal(recipientActivity.status, 'opened')
  const otherActivity = await begin(otherStateToken, 'speaker-meeting')
  assert.equal(otherActivity.status, 'opened')
  assert.deepEqual(await report(otherStateToken, 'source-from-other-member', true), { status: 'recorded' })
  assert.deepEqual(await notices(), [])

  const decisions = memory.prepare(`SELECT payload FROM v2_notice_decision
    WHERE scope_id=? AND intent_id=? AND occurrence_id=? ORDER BY sequence DESC LIMIT 1`)
  const decision = episode => {
    const result = decisions.get(scopeId, intent.rule.id, episode)
    return result && JSON.parse(result.payload).result
  }
  const unknownAt = Date.now()
  assert.deepEqual(await sourcePost('/connector-evidence', recipientStateToken, {
    externalId: 'recipient-availability-unavailable', capturedFrom: stamp(unknownAt), validUntil: stamp(unknownAt + 60_000),
    facts: [], unknownKeys: [availability.key],
  }), { status: 'recorded' })
  assert.equal(decision(recipientActivity.episodeId)?.reason, 'evidence_missing')
  assert.deepEqual(await notices(), [])
  await delay(5)
  const busyAt = Date.now()
  assert.deepEqual(await report(recipientStateToken, 'recipient-still-in-meeting', false, busyAt), { status: 'recorded' })
  assert.equal(decision(recipientActivity.episodeId)?.reason, 'condition_refuted')
  const oldFree = await report(recipientStateToken, 'late-old-free-status', true, busyAt - 1)
  assert(['recorded', 'ignored'].includes(oldFree.status), JSON.stringify(oldFree))
  assert.equal(decision(recipientActivity.episodeId)?.reason, 'condition_refuted')
  assert.deepEqual(await notices(), [])

  await delay(5)
  const finishedAt = Date.now()
  assert(finishedAt > busyAt)
  assert.deepEqual(await report(recipientStateToken, 'recipient-meeting-finished', true, finishedAt), { status: 'recorded' })
  const delivery = await waitFor(async () => (await notices()).find(row => row.status === 'sent'), 'one actual DSH handover send')
  assert.equal(delivery.action.recipientId, recipient)
  assert.equal(delivery.action.intentId, intent.rule.id)
  assert.equal(decision(recipientActivity.episodeId)?.reason, 'conditions_supported')
  const receipt = dsh.prepare("SELECT json_extract(value, '$.status') AS status FROM outbox WHERE id=?")
  assert.deepEqual(receipt.all(delivery.action.id).map(row => row.status), ['sent'])
  const deliveries = join(dir, 'data', 'memory-v2', 'deliveries')
  const files = await readdir(deliveries)
  assert.equal(files.length, 1)
  const local = JSON.parse(await readFile(join(deliveries, files[0]), 'utf8'))
  assert.deepEqual(local, { id: delivery.action.id, scopeId, recipientId: recipient, text: message })
  assert.deepEqual(await report(recipientStateToken, 'recipient-meeting-finished', true, finishedAt), { status: 'duplicate' })
  assert.equal((await end(recipientStateToken, 'recipient-meeting')).status, 'closed')
  const next = await begin(recipientStateToken, 'later-recipient-meeting')
  assert.equal(next.status, 'opened')
  assert.deepEqual(await report(recipientStateToken, 'recipient-free-again-later', true), { status: 'recorded' })
  assert.equal(decision(next.episodeId)?.reason, 'handover_already_scheduled')
  assert.equal((await end(recipientStateToken, 'later-recipient-meeting')).status, 'closed')
  assert.equal((await notices()).length, 1)
  assert.deepEqual(await readdir(deliveries), files)
  const outboxRows = dsh.prepare(`SELECT id,json_extract(value,'$.status') status,json_extract(value,'$.text') text
    FROM outbox WHERE json_extract(value,'$.channel.source')='kairos-action'`).all()
  assert.deepEqual(outboxRows.map(row => [row.id, row.status, row.text]), [[delivery.action.id, 'sent', message]])
  assert.equal(modelCalls - callsBeforeHandover, 0)
  assert.equal(providerError, undefined)
  console.log(JSON.stringify({ runtime, handoverModelCalls: modelCalls - callsBeforeHandover,
    asr: withWhisper ? 'whisper-base on synthesized Mandarin' : 'synthetic transcript', condition,
    recipient, basis: intent.basisEvidenceId, otherMember: 'quiet', busy: 'condition_refuted', staleFree: 'quiet',
    outbox: 'sent', replay: 'quiet', laterActivity: 'handover_already_scheduled', actionId: delivery.action.id }))
} finally {
  memory?.close()
  dsh?.close()
  provider.closeAllConnections()
  await new Promise(done => provider.close(done))
  if (started) await launch('Stop')
}
