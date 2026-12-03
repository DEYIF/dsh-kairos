import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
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
const upgrade = args.length === 1 && args[0] === '--upgrade'
const colloquial = upgrade || (args.length === 1 && args[0] === '--colloquial')
const withAudio = args[0] === '--audio' && (args.length === 2
  || (args.length === 4 && args[2] === '--address-alias' && args[3].trim()))
const addressAlias = withAudio && args[3]
assert(args.length === 0 || colloquial || withAudio,
  'Usage: node scripts/memory-v2-personal-proactive-smoke.mjs [--colloquial | --upgrade | --audio <synthetic-wav> [--address-alias <name>]]')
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
const memoryPath = join(dir, 'data', 'memory-v2', 'kairos.sqlite')
const dshPath = join(dir, 'superagent', 'orchestrator.sqlite')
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

const hashId = (prefix, parts) => prefix + createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/** Recreate the prior rain-only rule and receipt keys inside a stopped synthetic profile. */
function stageOldPrerequisite(intent, pending, episodeId) {
  const fixture = new DatabaseSync(memoryPath)
  const { scope_id: scopeId, id: currentId } = intent.rule
  try {
    fixture.prepare('ATTACH DATABASE ? AS dsh').run(dshPath)
    fixture.exec('BEGIN IMMEDIATE')
    const projection = fixture.prepare('SELECT intents_json FROM v2_evidence_projection WHERE scope_id=? AND evidence_id=? AND purpose=?')
      .get(scopeId, intent.basisEvidenceId, purpose)
    const [stored] = JSON.parse(projection.intents_json)
    assert.equal(stored.id, currentId)
    assert.equal(stored.state, 'active')
    const when = stored.candidate.when.filter(item => item.value.includes('下雨'))
    assert.equal(when.length, 1)
    const candidate = { ...stored.candidate, when }
    const id = hashId('intent:', [intent.basisEvidenceId, purpose, candidate])
    assert.notEqual(id, currentId)
    const actionId = hashId('kairos-v2:', [scopeId, id, episodeId, intent.recipientId, intent.channel])
    const oldWhen = intent.rule.when.filter(item => item.connector?.key === rain.key)
    assert.equal(oldWhen.length, 1)
    const { valid_from: _validFrom, future_episodes_only: _futureEpisodesOnly, ...oldRule } = intent.rule
    const old = { ...intent, rule: { ...oldRule, id, when: oldWhen } }
    const action = { ...pending.action, id: actionId, intentId: id }
    const change = (sql, ...params) => assert.equal(fixture.prepare(sql).run(...params).changes, 1)
    change('UPDATE v2_evidence_projection SET intents_json=? WHERE scope_id=? AND evidence_id=? AND purpose=?',
      JSON.stringify([{ ...stored, id, candidate }]), scopeId, intent.basisEvidenceId, purpose)
    change('UPDATE v2_notice_intent SET id=?, payload=? WHERE scope_id=? AND id=?', id, JSON.stringify(old), scopeId, currentId)
    assert(fixture.prepare('UPDATE v2_notice_decision SET intent_id=? WHERE scope_id=? AND intent_id=? AND occurrence_id=?')
      .run(id, scopeId, currentId, episodeId).changes > 0)
    change('UPDATE v2_notice_action SET id=?, intent_id=?, payload=? WHERE id=? AND status=?',
      actionId, id, JSON.stringify(action), pending.action.id, 'submitted')
    change(`UPDATE dsh.outbox SET id=?,value=json_set(value,'$.id',?,'$.channel.thread',?,'$.channel.address.routeId',?)
      WHERE id=? AND json_extract(value,'$.status')='pending'`, actionId, actionId, actionId, actionId, pending.action.id)
    change("UPDATE dsh.effect SET key=? WHERE kind='reply' AND key=?", actionId, pending.action.id)
    fixture.exec('COMMIT')
    return { id, actionId }
  } catch (error) {
    if (fixture.isTransaction) fixture.exec('ROLLBACK')
    throw error
  } finally {
    fixture.close()
  }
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
  const oldActivityId = 'departure-before-request'
  const oldEpisodeId = await start(primary, oldActivityId, requestAt - 500)
  const policy = { sourceKey: requestSourceKey, scopeId: primary.scopeId, timeZone, purpose,
    addressedReminders: { [person]: 'local-file' } }
  if (wav) {
    const room = { source: 'room-dialogue', endpointId: 'personal-fixture-room' }
    await command('grant', { input: { scopeId: primary.scopeId, id: 'room-capture', subjectPersonId: person,
      grantedByPersonId: person, granteeRef: 'kairos', confirmationEvidenceId: 'fixture-confirmation', purpose,
      operation: 'capture', validFrom: requestAt - 1000, restrictions: { sourceKeys: [requestSourceKey], kinds: ['asr'] } } })
    await command('native-bind', { input: { ...policy, ...room, peopleBySender: { [person]: person } } })
    async function submitAudio(suffix, aliases) {
      const { token } = await command('source-credential-issue', { input: {
        ...room, speakerKey: person, audio: { addressees: [], addressedRequests: true, ...(aliases && { addressAliases: aliases }) },
      } })
      const response = await fetch(base + api + '/room-audio', { method: 'POST', body: wav, signal: AbortSignal.timeout(35_000),
        headers: { 'content-type': 'audio/wav', 'x-kairos-source-token': token, 'x-kairos-source-event-id': 'personal-wav-' + runId + suffix,
          'x-kairos-captured-from': iso(requestAt), 'x-kairos-captured-to': iso(requestAt + requestDuration) } })
      assert.equal(response.status, 202, 'Authorized room audio')
      return response.json()
    }
    if (addressAlias) assert.deepEqual(await submitAudio('-without-alias'), { queued: false })
    assert.deepEqual(await submitAudio('', addressAlias ? [addressAlias] : undefined), { queued: true })
  } else {
    const conversation = 'oc_personal' + runId
    const sender = 'ou_traveler' + runId
    const message = { source: 'feishu', id: 'om_personal' + runId, conversation, sender, chat_type: 'p2p',
      capturedAt: iso(requestAt), text: requestText }
    await command('native-bind', { input: { ...policy, source: 'inbox', endpointId: conversation, peopleBySender: { [sender]: person } } })
    const spool = await writeInboxMessage(join(dir, 'data', 'kairos-inbox'), 'feishu', message)
    assert.equal(spool.created, true)
  }

  function openDatabases() {
    memory = new DatabaseSync(memoryPath, { readOnly: true })
    dsh = new DatabaseSync(dshPath, { readOnly: true })
  }
  function receipt(id) {
    return dsh.prepare("SELECT json_extract(value, '$.status') AS status FROM outbox WHERE id=?").get(id)?.status
  }
  async function pauseExecutor(paused) {
    const response = await post('/orchestrator/api/executor/pause', { paused }, { 'x-orchestrator-request': '1' })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { paused })
  }
  openDatabases()
  let intent = await waitFor(() => memory.prepare("SELECT payload FROM v2_notice_intent WHERE scope_id=? AND state='active'")
    .get(primary.scopeId), 'real model personal standing reminder').then(row => JSON.parse(row.payload))
  assert.equal(intent.rule.valid_from, requestAt)
  assert.equal(intent.rule.future_episodes_only, true)
  assert.deepEqual(await publish(primary.entryToken, 'late-evidence-old-departure', departure, true), { status: 'recorded' })
  assert.deepEqual(await publish(primary.weatherToken, 'late-evidence-old-forecast', rain, true), { status: 'recorded' })
  assert.equal(decision(primary, oldEpisodeId)?.reason, 'episode_outside_validity')
  assert.deepEqual(await command('actions', { scopeId: primary.scopeId }), [])
  assert.deepEqual(await sourcePost('activity', primary.entryToken, {
    operation: 'end', activityId: oldActivityId, endedAt: Date.now(),
  }), { status: 'closed', episodeId: oldEpisodeId })
  let restored
  if (upgrade) {
    await pauseExecutor(true)
    const activityId = 'pre-upgrade-pending'
    const episodeId = await start(primary, activityId)
    assert.deepEqual(await publish(primary.entryToken, 'before-upgrade-entryway', departure, true), { status: 'recorded' })
    assert.deepEqual(await publish(primary.weatherToken, 'before-upgrade-rain', rain, true), { status: 'recorded' })
    const pending = await waitFor(async () => (await command('actions', { scopeId: primary.scopeId }))
      .find(item => item.status === 'submitted' && receipt(item.action.id) === 'pending'), 'actual pending DSH receipt')
    assert.equal(pending.action.intentId, intent.rule.id)
    memory.close()
    memory = undefined
    dsh.close()
    dsh = undefined
    await launch('Stop')
    started = false
    restored = stageOldPrerequisite(intent, pending, episodeId)
    await launch('Start')
    started = true
    openDatabases()
    const repaired = memory.prepare('SELECT payload FROM v2_notice_intent WHERE scope_id=? AND id=?').get(primary.scopeId, restored.id)
    intent = JSON.parse(repaired.payload)
    assert.equal(intent.rule.id, restored.id)
    assert.equal(intent.revision, pending.action.revision + 1)
    assert.equal(intent.prerequisiteReview, 'repaired')
    assert.equal(intent.state, 'active')
    assert.equal(intent.rule.valid_from, requestAt)
    assert.equal(intent.rule.future_episodes_only, true)
    restored.action = (await command('actions', { scopeId: primary.scopeId })).find(item => item.action.id === restored.actionId)
    assert.equal(restored.action?.status, 'canceled')
    assert.equal(receipt(restored.actionId), undefined)
    assert.equal(dsh.prepare("SELECT 1 FROM effect WHERE kind='reply' AND key=?").get(restored.actionId), undefined)
    const closed = await sourcePost('activity', primary.entryToken, { operation: 'end', activityId, endedAt: Date.now() })
    assert.deepEqual(closed, { status: 'closed', episodeId })
    await pauseExecutor(false)
  }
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
  assert.deepEqual(memory.prepare("SELECT id FROM v2_notice_intent WHERE scope_id=? AND state='active'").all(other.scopeId), [])
  assert.match(intent.text, umbrella)

  async function start(scope, activityId, startedAt = Date.now()) {
    const result = await sourcePost('activity', scope.entryToken, { operation: 'start', activityId, startedAt })
    assert(result.episodeId)
    return result.episodeId
  }
  async function silence(scope) {
    assert.deepEqual(await command('actions', { scopeId: scope.scopeId }),
      restored && scope.scopeId === primary.scopeId ? [restored.action] : [])
  }
  function decision(scope, episodeId) {
    const row = memory.prepare('SELECT payload FROM v2_notice_decision WHERE scope_id = ? AND occurrence_id = ? ORDER BY sequence DESC LIMIT 1')
      .get(scope.scopeId, episodeId)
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
  assert.deepEqual(await command('actions', { scopeId: primary.scopeId }), restored ? [restored.action, action] : [action])
  await silence(other)
  console.log(JSON.stringify({ scopeId: primary.scopeId, otherScopeId: other.scopeId, model: modelName,
    request: transcript ?? requestText, input: wav ? 'room-audio' : 'private-inbox', ...(wav && { asr: asrName }),
    ...(addressAlias && { addressAlias, withoutAlias: 'quiet' }),
    intentId: intent.rule.id, actionId: action.action.id, inputs, outbox: 'sent',
    ...(restored && { upgrade: { revision: intent.revision, prerequisiteReview: intent.prerequisiteReview,
      previousPending: restored.actionId, previousReceipt: 'withdrawn' } }),
    controls: { earlierEpisode: 'episode_outside_validity', rainOnly: beforeEntryway.reason, otherScope: 'quiet',
      missingEvidence: 'evidence_missing', dry: 'condition_refuted' } }, null, 2))
} finally {
  dsh?.close()
  memory?.close()
  if (started) await launch('Stop')
}
