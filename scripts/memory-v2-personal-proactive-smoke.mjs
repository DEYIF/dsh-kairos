import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { writeInboxMessage } from './inbox-file.mjs'

const modelUrl = new URL(process.env.KAIROS_DEV_MODEL_URL ?? 'http://127.0.0.1:19095/v1')
const modelName = process.env.KAIROS_DEV_MODEL_NAME ?? 'qwen3-4b-instruct-2507-q4-k-m'
assert(modelUrl.protocol === 'http:' && modelUrl.hostname === '127.0.0.1' && modelUrl.port
  && !modelUrl.username && !modelUrl.password && modelName.trim(), 'Use a dedicated loopback semantic model.')
const args = process.argv.slice(2)
const colloquial = args.length === 1 && args[0] === '--colloquial'
const withAudio = args.length === 2 && args[0] === '--audio'
assert(args.length === 0 || colloquial || withAudio,
  'Usage: node scripts/memory-v2-personal-proactive-smoke.mjs [--colloquial | --audio <synthetic-wav>]')
const wav = withAudio ? await readFile(args[1]) : undefined
const asrUrl = wav && new URL(process.env.KAIROS_DEV_ASR_URL ?? 'http://127.0.0.1:19097/v1')
const asrName = process.env.KAIROS_DEV_ASR_NAME ?? 'whisper-base'
if (wav) {
  assert(asrUrl.protocol === 'http:' && asrUrl.hostname === '127.0.0.1' && asrUrl.port
    && !asrUrl.username && !asrUrl.password && asrName.trim(), 'Use a dedicated loopback transcription model.')
}
const runId = randomUUID().slice(0, 8)
const runtimeName = 'personal-proactive-' + runId
const dir = resolve('.tmp-dsh', runtimeName)
const port = 3184
const base = 'http://127.0.0.1:' + port
const api = '/kairos/api/memory-v2'
const timeZone = 'Asia/Hong_Kong'
const purpose = 'personal-travel'
const person = 'test-traveler'
const requestSourceKey = wav ? 'room-self-request' : 'private-self-request'
const departure = { key: 'travel.preparing_to_leave', value: true }
const rain = { key: 'weather.rain_soon', value: true }
const requestText = colloquial ? '以后我准备出门去公司，如果公司附近接下来一小时会下雨，提醒我带伞。'
  : '以后，如果我正准备出门去公司，而且公司附近接下来一小时会下雨，就提醒我带伞。'
const umbrella = /(?:带|帶|拿)(?:雨)?(?:伞|傘)/u
const iso = value => new Date(value).toISOString()

function waveDurationMs(audio) {
  assert(audio.toString('ascii', 0, 4) === 'RIFF' && audio.toString('ascii', 8, 12) === 'WAVE')
  let bytesPerSecond
  let sampleBytes
  for (let offset = 12; offset + 8 <= audio.length;) {
    const name = audio.toString('ascii', offset, offset + 4)
    const size = audio.readUInt32LE(offset + 4)
    const start = offset + 8
    assert(start + size <= audio.length)
    if (name === 'fmt ') {
      assert(size >= 16)
      bytesPerSecond = audio.readUInt32LE(start + 8)
    }
    if (name === 'data') sampleBytes = size
    offset = start + size + size % 2
  }
  const duration = Math.ceil(sampleBytes * 1_000 / bytesPerSecond)
  assert(duration > 0 && duration <= 30_000, 'Use a synthetic WAV with at most 30 seconds of audio.')
  return duration
}

async function launch(action) {
  const args = ['-NoProfile', '-File', 'scripts/kairos-dev.ps1', '-Action', action,
    '-RuntimeName', runtimeName, '-Port', String(port)]
  if (action === 'Start') args.push('-RealModel')
  if (action === 'Start' && wav) args.push('-DevicePerception')
  const child = spawn('pwsh.exe', args, { windowsHide: true, stdio: 'inherit', env: {
    ...process.env, KAIROS_DEV_MODEL_URL: modelUrl.href, KAIROS_DEV_MODEL_NAME: modelName,
    KAIROS_DEV_MODEL_API_KEY: '', KAIROS_DEV_MODEL_RESPONSE_FORMAT: 'json_schema',
    KAIROS_DEV_COMPACT_STANDING: '1', KAIROS_DEV_MODEL_TIMEOUT_MS: '30000',
    ...(wav && { KAIROS_DEV_ASR_URL: asrUrl.href, KAIROS_DEV_ASR_NAME: asrName, KAIROS_DEV_ASR_API_KEY: '',
      KAIROS_DEV_VLM_URL: '', KAIROS_DEV_VLM_NAME: '', KAIROS_DEV_VLM_API_KEY: '' }),
  } })
  assert.equal((await once(child, 'exit'))[0], 0, 'Isolated Kairos ' + action)
}

async function waitFor(check, label) {
  const until = Date.now() + 40_000
  do {
    const value = await check()
    if (value) return value
    await delay(180)
  } while (Date.now() < until)
  throw new Error('Timed out waiting for ' + label)
}

function post(path, body, headers) {
  return fetch(base + path, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
    body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers },
  })
}

let memory
let dsh
let started = false
try {
  await launch('Start')
  started = true
  const controlToken = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  async function command(command, body) {
    const response = await post(api, { command, ...body }, { 'x-kairos-control-token': controlToken })
    const envelope = await response.json()
    assert.equal(response.status, 200, command + ' ' + (envelope.error ?? ''))
    return envelope.result
  }
  async function sourcePost(path, token, body) {
    const response = await post(api + '/' + path, body, { 'x-kairos-source-token': token })
    const envelope = await response.json()
    assert.equal(response.status, 202, path + ' ' + (envelope.error ?? ''))
    return envelope
  }
  function publish(token, externalId, predicate, truth) {
    const now = Date.now()
    return sourcePost('connector-evidence', token, {
      externalId, capturedFrom: iso(now), validUntil: iso(now + 90_000),
      facts: [{ ...predicate, truth }],
    })
  }
  const requestDuration = wav ? waveDurationMs(wav) : 1_000
  const requestAt = Date.now() - requestDuration
  async function enroll(label) {
    const scopeId = label + '-' + runId
    const shared = { scopeId, timeZone, purpose }
    const connector = name => ({ source: 'connector', endpointId: label + '-' + name })
    const entryway = connector('entryway')
    const weather = connector('weather')
    const entryKey = entryway.endpointId
    const weatherKey = weather.endpointId
    const confirmationEvidenceId = 'fixture-confirmation'

    await command('scope', { input: { id: scopeId, kind: 'personal', timeZone } })
    await command('person', { input: { scopeId, id: person, displayName: '出门测试用户' } })
    await command('evidence', { input: { scopeId, id: confirmationEvidenceId, externalId: confirmationEvidenceId,
      kind: 'confirmation', sourceKey: 'fixture-control', receivedAt: requestAt - 1_000 } })
    for (const [operation, restrictions] of [
      ['remember', { sourceKeys: [requestSourceKey, entryKey, weatherKey] }],
      ['deliver', { sourceKeys: [requestSourceKey], channels: ['local-file'] }],
    ]) {
      await command('grant', { input: { scopeId, id: operation, subjectPersonId: person, grantedByPersonId: person,
        granteeRef: 'kairos', purpose, operation, restrictions, confirmationEvidenceId, validFrom: requestAt - 1_000 } })
    }
    await command('native-bind', { input: { ...shared, ...entryway, sourceKey: entryKey, devicePersonId: person,
      predicateCatalog: [{ ...departure, aliases: ['正准备出门去公司', '我正准备出门去公司', '准备出门去公司', '我准备出门去公司',
        '出门去公司', '正準備出門去公司', '我正準備出門去公司', '準備出門去公司', '我準備出門去公司', '出門去公司'] }] } })
    await command('native-bind', { input: { ...shared, ...weather, sourceKey: weatherKey, devicePersonId: person,
      predicateCatalog: [{ ...rain, aliases: ['公司附近接下来一小时会下雨', '接下来一小时会下雨',
        '公司附近接下來一小時會下雨', '接下來一小時會下雨'] }] } })
    const { token: entryToken } = await command('source-credential-issue', { input: {
      ...entryway, activity: { actorId: person, endpoints: [weather], maxDurationMs: 120_000 },
      evidence: [{ key: departure.key, values: [departure.value] }],
    } })
    const { token: weatherToken } = await command('source-credential-issue', { input: {
      ...weather, evidence: [{ key: rain.key, values: [rain.value] }],
    } })
    return { scopeId, entryway, weather, entryKey, weatherKey, entryToken, weatherToken }
  }

  const primary = await enroll('owner')
  const other = await enroll('other-scope')
  const policy = { sourceKey: requestSourceKey, scopeId: primary.scopeId, timeZone, purpose,
    addressedReminders: { [person]: 'local-file' } }
  if (wav) {
    const room = { source: 'room-dialogue', endpointId: 'personal-fixture-room' }
    await command('grant', { input: { scopeId: primary.scopeId, id: 'room-capture', subjectPersonId: person,
      grantedByPersonId: person, granteeRef: 'kairos', confirmationEvidenceId: 'fixture-confirmation', purpose,
      operation: 'capture', validFrom: requestAt - 1000, restrictions: { sourceKeys: [requestSourceKey], kinds: ['asr'] } } })
    await command('native-bind', { input: { ...policy, ...room, peopleBySender: { [person]: person } } })
    const { token } = await command('source-credential-issue', { input: {
      ...room, speakerKey: person, audio: { addressees: [], addressedRequests: true },
    } })
    const response = await fetch(base + api + '/room-audio', { method: 'POST', body: wav, signal: AbortSignal.timeout(35_000),
      headers: { 'content-type': 'audio/wav', 'x-kairos-source-token': token, 'x-kairos-source-event-id': 'personal-wav-' + runId,
        'x-kairos-captured-from': iso(requestAt), 'x-kairos-captured-to': iso(requestAt + requestDuration) } })
    assert.equal(response.status, 202, 'Authorized room audio')
    assert.deepEqual(await response.json(), { queued: true })
  } else {
    const conversation = 'oc_personal' + runId
    const sender = 'ou_traveler' + runId
    const message = { source: 'feishu', id: 'om_personal' + runId, conversation, sender, chat_type: 'p2p',
      capturedAt: iso(requestAt), text: requestText }
    await command('native-bind', { input: { ...policy, source: 'inbox', endpointId: conversation, peopleBySender: { [sender]: person } } })
    const spool = await writeInboxMessage(join(dir, 'data', 'kairos-inbox'), 'feishu', message)
    assert.equal(spool.created, true)
  }

  memory = new DatabaseSync(join(dir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  dsh = new DatabaseSync(join(dir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  const intents = memory.prepare('SELECT payload FROM v2_notice_intent WHERE scope_id = ? AND state = ?')
  const intent = await waitFor(() => intents.get(primary.scopeId, 'active'), 'real model personal standing reminder').then(row => JSON.parse(row.payload))
  const origins = memory.prepare('SELECT source_key AS sourceKey, kind, occurred_from AS occurredAt, payload_json AS payload FROM memory_evidence WHERE scope_id = ? AND id = ?')
  const basis = origins.get(primary.scopeId, intent.basisEvidenceId)
  assert.equal(basis.sourceKey, requestSourceKey)
  assert.equal(basis.occurredAt, requestAt)
  assert.equal(basis.kind, wav ? 'asr' : 'message')
  const transcript = wav ? JSON.parse(basis.payload).transcript : undefined
  if (wav) assert.match(transcript, umbrella)
  else assert.equal(JSON.parse(basis.payload).text, requestText)
  assert.equal(intent.rule.actor.person_id, person)
  assert.equal(intent.recipientId, person)
  assert.deepEqual(intent.rule.when.map(({ connector }) => [connector?.endpointId, connector?.key, connector?.value]).sort(),
    [[primary.entryway.endpointId, departure.key, departure.value], [primary.weather.endpointId, rain.key, rain.value]].sort())
  assert.deepEqual(intent.rule.exceptions, [])
  assert.deepEqual(intents.all(other.scopeId, 'active'), [])
  assert.match(intent.text, umbrella)

  async function start(scope, activityId) {
    const result = await sourcePost('activity', scope.entryToken, { operation: 'start', activityId, startedAt: Date.now() })
    assert(result.episodeId)
    return result.episodeId
  }
  async function silence(scope) {
    assert.deepEqual(await command('actions', { scopeId: scope.scopeId }), [])
  }
  const latest = memory.prepare('SELECT payload FROM v2_notice_decision WHERE scope_id = ? AND occurrence_id = ? ORDER BY sequence DESC LIMIT 1')
  const decision = (scope, episodeId) => {
    const row = latest.get(scope.scopeId, episodeId)
    return row && JSON.parse(row.payload).result
  }
  assert.deepEqual(await publish(primary.weatherToken, 'outside-episode', rain, true), { status: 'ignored' })

  const rainOnlyActivity = 'rain-before-entryway'
  const rainOnly = await start(primary, rainOnlyActivity)
  assert.deepEqual(await publish(primary.weatherToken, 'owner-rain-without-entryway', rain, true), { status: 'recorded' })
  const beforeEntryway = decision(primary, rainOnly)
  assert.equal(beforeEntryway?.reason, 'evidence_missing')
  assert.deepEqual(beforeEntryway.evidence_ids.map(id => origins.get(primary.scopeId, id).sourceKey), [primary.weatherKey])
  assert.deepEqual(beforeEntryway.predicates.map(predicate => predicate.connector?.endpointId), [primary.entryway.endpointId])
  await silence(primary)
  assert.equal(dsh.prepare(`
    SELECT count(*) AS total FROM outbox WHERE json_extract(value, '$.channel.source') = 'kairos-action'
  `).get().total, 0)
  const closed = await sourcePost('activity', primary.entryToken, {
    operation: 'end', activityId: rainOnlyActivity, endedAt: Date.now(),
  })
  assert.deepEqual(closed, { status: 'closed', episodeId: rainOnly })

  const current = await start(primary, 'morning-commute')
  await start(other, 'other-commute')
  assert.deepEqual(await publish(other.weatherToken, 'same-member-different-scope-rain', rain, true), { status: 'recorded' })
  assert.deepEqual(await publish(primary.entryToken, 'owner-at-entryway', departure, true), { status: 'recorded' })
  assert.equal(decision(primary, current)?.reason, 'evidence_missing')
  await silence(primary)
  await silence(other)

  assert.deepEqual(await publish(primary.weatherToken, 'owner-dry-forecast', rain, false), { status: 'recorded' })
  assert.equal(decision(primary, current)?.reason, 'condition_refuted')
  await silence(primary)

  assert.deepEqual(await publish(primary.weatherToken, 'owner-rain-forecast', rain, true), { status: 'recorded' })
  const supported = decision(primary, current)
  assert.equal(supported?.reason, 'conditions_supported')
  const inputs = supported.evidence_ids.map(id => origins.get(primary.scopeId, id).sourceKey).sort()
  assert.deepEqual(inputs, [primary.entryKey, primary.weatherKey].sort())
  const action = await waitFor(async () => (await command('actions', { scopeId: primary.scopeId }))
    .find(item => item.status === 'sent'), 'personal reminder from actual DSH Outbox')
  assert.equal(action.action.intentId, intent.rule.id)
  assert.equal(action.action.recipientId, person)
  assert.equal(action.action.channel, 'local-file')
  const receipts = dsh.prepare("SELECT json_extract(value, '$.status') AS status, json_extract(value, '$.channel.source') AS source FROM outbox WHERE id = ?")
  assert.deepEqual(receipts.all(action.action.id).map(row => ({ ...row })), [{ status: 'sent', source: 'kairos-action' }])
  const deliveryPath = join(dir, 'data', 'memory-v2', 'deliveries')
  const files = (await readdir(deliveryPath)).filter(name => name.endsWith('.json'))
  assert.equal(files.length, 1)
  assert.deepEqual(JSON.parse(await readFile(join(deliveryPath, files[0]), 'utf8')), {
    id: action.action.id, scopeId: primary.scopeId, recipientId: person, text: intent.text,
  })
  assert.deepEqual(await command('actions', { scopeId: primary.scopeId }), [action])
  await silence(other)
  console.log(JSON.stringify({ scopeId: primary.scopeId, otherScopeId: other.scopeId, model: modelName,
    request: transcript ?? requestText, input: wav ? 'room-audio' : 'private-inbox', ...(wav && { asr: asrName }),
    intentId: intent.rule.id, actionId: action.action.id, inputs, outbox: 'sent',
    controls: { rainOnly: beforeEntryway.reason, otherScope: 'quiet', missingEvidence: 'evidence_missing', dry: 'condition_refuted' } }, null, 2))
} finally {
  dsh?.close()
  memory?.close()
  if (started) await launch('Stop')
}
