import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const personId = 'fixture-traveler'
const timeZone = 'Asia/Hong_Kong'
const purpose = 'holdout-personal'
const requestText = '以后我准备出门，预报有雨的时候提醒我带伞。'
const seenHeadingOut = '玄关显示刚穿好出门的鞋，手里拿着钥匙。'
const seenRain = '天气服务显示当前位置下一小时有雨。'
const notice = '出门记得带伞。'
const headingOut = { key: 'travel.preparing_to_leave', value: true }
const rain = { key: 'weather.rain_soon', value: true }
const iso = time => new Date(time).toISOString()

export function holdoutCandidates(evidence, people) {
  assert.deepEqual(people.map(person => person.id), [personId])
  assert(Number.isSafeInteger(evidence.occurredAt))
  const { id, text, kind } = evidence
  if (text === requestText) {
    assert.equal(kind, 'message')
    assert.equal(evidence.speakerPersonId, personId)
    return { facts: [], intents: [{ evidenceIds: [id], actor: { personId }, recipientPersonId: personId,
      appliesTo: 'future_episodes', when: [headingOut, rain], exceptions: [], time: null, message: notice }] }
  }
  assert.equal(kind, 'connector')
  assert(text === seenHeadingOut || text === seenRain, 'Unexpected personal holdout activity evidence.')
  return { intents: [], facts: [{ ...(text === seenHeadingOut ? headingOut : rain),
    evidenceIds: [id], personId, origin: 'observed', truth: true }] }
}

export async function holdoutSmoke({ base, command, devDir, runId, waitFor, verifyOutbox, observedRequests, structured = false }) {
  const deliveries = join(devDir, 'data', 'memory-v2', 'deliveries')
  const memory = new DatabaseSync(join(devDir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  const dsh = new DatabaseSync(join(devDir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  const receipt = id => dsh.prepare("SELECT json_extract(value, '$.status') AS status FROM outbox WHERE id = ?").get(id)?.status
  const actions = scopeId => command('actions', { scopeId })
  const decision = (scopeId, episodeId) => {
    const row = memory.prepare('SELECT payload FROM v2_notice_decision WHERE scope_id=? AND occurrence_id=? ORDER BY sequence DESC LIMIT 1')
      .get(scopeId, episodeId)
    return row && JSON.parse(row.payload).result
  }
  const observedProjection = (scopeId, id) => memory.prepare(
    'SELECT occurred_from AS capturedAt FROM memory_evidence WHERE scope_id=? AND id=? AND EXISTS ('
      + 'SELECT 1 FROM v2_evidence_projection WHERE scope_id=? AND evidence_id=? AND intents_json IS NOT NULL)',
  ).get(scopeId, id, scopeId, id)
  const request = (path, body, headers) => fetch(base + path, {
    method: 'POST', signal: AbortSignal.timeout(8_000), redirect: 'manual',
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })

  async function pause(paused) {
    const response = await request('/orchestrator/api/executor/pause', { paused }, { 'x-orchestrator-request': '1' })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { paused })
  }

  async function enroll(label) {
    const scopeId = label + '-' + runId
    const entryway = { source: 'connector', endpointId: label + '-entryway' }
    const weather = { source: 'connector', endpointId: label + '-weather' }
    const now = Date.now()
    const requestAt = now - 60_000
    const sourceKeys = ['personal-message', 'entryway-events', 'local-weather']
    await command('scope', { input: { id: scopeId, kind: 'personal', timeZone } })
    await command('person', { input: { id: personId, scopeId } })
    await command('evidence', { input: { id: 'fixture-consent', scopeId, sourceKey: 'fixture-control',
      externalId: 'fixture-consent', kind: 'confirmation', receivedAt: requestAt - 1 } })
    for (const [operation, restrictions] of [
      ['remember', { sourceKeys }], ['deliver', { channels: ['local-file'], sourceKeys: ['personal-message'] }],
    ]) await command('grant', { input: {
      scopeId, id: operation, grantedByPersonId: personId, subjectPersonId: personId, granteeRef: 'kairos',
      confirmationEvidenceId: 'fixture-consent', purpose, operation, validFrom: requestAt - 1, restrictions,
    } })
    for (const [endpoint, sourceKey] of [[entryway, sourceKeys[1]], [weather, sourceKeys[2]]]) {
      await command('native-bind', { input: { ...endpoint, sourceKey, scopeId, purpose, timeZone } })
    }

    const activity = { actorId: personId, endpoints: [weather], maxDurationMs: 120_000 }
    const owner = await command('source-credential-issue', { input: { ...entryway, activity } })
    const other = await command('source-credential-issue', { input: weather })
    const typedWeather = structured ? await command('source-credential-issue', {
      input: { ...weather, evidence: [{ key: rain.key, values: [rain.value] }] },
    }) : undefined
    const basis = 'standing-personal-request'
    await command('project', { input: { mode: 'addressed_to_agent', kind: 'message', subjectPersonIds: [personId],
      requesterPersonId: personId, evidence: { scopeId, id: basis, externalId: basis, sourceKey: sourceKeys[0],
        kind: 'message', receivedAt: now, occurredFrom: requestAt, occurredTo: requestAt + 1, payload: { text: requestText } },
    }, policy: { scopeId, timeZone, purpose, sourceKeys, acceptFacts: true,
      addressedReminders: { channelsByRecipient: { [personId]: 'local-file' } } } })
    const stored = memory.prepare('SELECT state, payload FROM v2_notice_intent WHERE scope_id=?').all(scopeId)
    assert.equal(stored.length, 1)
    assert.equal(stored[0].state, 'active')
    const intent = JSON.parse(stored[0].payload)
    assert.equal(intent.basisEvidenceId, basis)
    assert.equal(intent.episodeId, undefined)
    return { scopeId, owner: owner.token, weather: other.token, intentId: intent.rule.id, typedWeather }
  }

  const sourceHeaders = token => ({ 'x-kairos-source-token': token })
  async function transition(token, input) {
    const response = await request('/kairos/api/memory-v2/activity', input, sourceHeaders(token))
    assert.equal(response.status, 202, 'Authorized source activity ' + input.operation)
    const result = await response.json()
    assert(typeof result.episodeId === 'string' && result.episodeId.length > 0)
    return result
  }

  async function emit(scope, token, externalId, text, expectedQueued = true) {
    const before = observedRequests.length
    const capturedAt = Date.now()
    const response = await request('/kairos/api/memory-v2/ingress', {
      source: 'connector', externalId, text, capturedFrom: iso(capturedAt),
    }, sourceHeaders(token))
    assert.equal(response.status, 202)
    assert.deepEqual(await response.json(), { queued: expectedQueued })
    if (!expectedQueued) return
    const excerpt = await waitFor(() => observedRequests.slice(before).find(item => item.text === text), 'provider output for ' + externalId)
    const committed = await waitFor(() => observedProjection(scope.scopeId, excerpt.id), 'projection of ' + externalId)
    assert.equal(committed.capturedAt, capturedAt)
    return excerpt.id
  }

  async function submitEpisode(scope, activityId) {
    const startedAt = Date.now()
    const activity = await transition(scope.owner, { operation: 'start', activityId, startedAt })
    const entryway = await emit(scope, scope.owner, 'entry-' + activityId, seenHeadingOut)
    assert.deepEqual(await actions(scope.scopeId), [])
    assert.equal(decision(scope.scopeId, activity.episodeId)?.reason, 'evidence_missing')
    const weather = await emit(scope, scope.weather, 'rain-' + activityId, seenRain)
    const pending = await waitFor(async () => (await actions(scope.scopeId)).find(item =>
      item.status === 'submitted' && receipt(item.action.id) === 'pending'), 'pending DSH notice for ' + activityId)
    assert.equal(pending.action.intentId, scope.intentId)
    assert.equal(pending.action.recipientId, personId)
    assert.equal(pending.action.text, notice)
    assert.deepEqual(decision(scope.scopeId, activity.episodeId),
      { kind: 'deliver', reason: 'conditions_supported', evidence_ids: [entryway, weather].sort() })
    return { episodeId: activity.episodeId, pending }
  }

  async function verifyStructuredWeather(scope) {
    const { scopeId, typedWeather } = scope
    const connectorPath = '/kairos/api/memory-v2/connector-evidence'

    function reading(externalId, truth) {
      const capturedAt = Date.now()
      return { externalId, capturedFrom: iso(capturedAt - 1), capturedTo: iso(capturedAt),
        validUntil: iso(capturedAt + 60_000), facts: [{ ...rain, truth }] }
    }

    async function record(input, { status = 202, outcome, token = typedWeather.token } = {}) {
      const before = observedRequests.length
      const response = await request(connectorPath, input, token ? sourceHeaders(token) : {})
      assert.equal(response.status, status, input.externalId)
      if (status === 202) assert.equal((await response.json()).status, outcome, input.externalId)
      else await response.text()
      assert.equal(observedRequests.length, before, 'Structured evidence must bypass model extraction.')
    }

    const beforeEpisode = reading('unattached-report', true)
    await record(beforeEpisode, { outcome: 'ignored' })
    await record({ ...beforeEpisode, externalId: 'anonymous-report' }, { status: 401, token: null })
    await record({ ...beforeEpisode, externalId: 'text-capability-report' }, { status: 401, token: scope.weather })
    await record({ ...beforeEpisode, externalId: 'unknown-field-report', scopeId }, { status: 400 })
    await record({ ...beforeEpisode, externalId: 'unknown-value-report', facts: [{ ...rain, value: false, truth: true }] },
      { status: 400 })

    async function start(id) {
      const { episodeId } = await transition(scope.owner, { operation: 'start', activityId: id, startedAt: Date.now() })
      const entryway = await emit(scope, scope.owner, 'entry-' + id, seenHeadingOut)
      assert.equal(decision(scopeId, episodeId)?.reason, 'evidence_missing')
      return { id, episodeId, entryway }
    }

    async function close(activity) {
      await transition(scope.owner, { operation: 'end', activityId: activity.id, endedAt: Date.now() })
    }

    const dry = await start('dry-departure')
    await record(reading('initial-dry', false), { outcome: 'recorded' })
    assert.equal(decision(scopeId, dry.episodeId)?.reason, 'condition_refuted')
    assert.deepEqual(await actions(scopeId), [])
    await close(dry)

    const canceled = await start('changed-forecast-departure')
    await pause(true)
    paused = true
    const firstRain = reading('initial-rain', true)
    await record(firstRain, { outcome: 'recorded' })
    const pending = await waitFor(async () => (await actions(scopeId)).find(item =>
      item.status === 'submitted' && receipt(item.action.id) === 'pending'), 'structured-rain candidate pending delivery')
    await record(firstRain, { outcome: 'duplicate' })
    const revisedDry = reading('revised-dry', false)
    assert(Date.parse(revisedDry.capturedFrom) > Date.parse(firstRain.capturedFrom))
    await record(revisedDry, { outcome: 'recorded' })
    assert.equal(decision(scopeId, canceled.episodeId)?.reason, 'condition_refuted')
    const canceledId = pending.action.id
    await waitFor(async () => (await actions(scopeId)).find(item =>
      item.action.id === canceledId && item.status === 'canceled'), 'latest dry report cancels pending rain reminder')
    await close(canceled)

    const rainy = await start('rainy-departure')
    await record(reading('confirmed-rain', true), { outcome: 'recorded' })
    const approved = decision(scopeId, rainy.episodeId)
    assert.equal(approved?.reason, 'conditions_supported')
    assert.equal(approved?.evidence_ids.length, 2)
    assert(approved.evidence_ids.includes(rainy.entryway))
    await pause(false)
    paused = false
    const delivered = await waitFor(async () => (await actions(scopeId)).find(item => item.status === 'sent'),
      'structured rain reminder in DSH Outbox')
    assert.equal(delivered.action.intentId, scope.intentId)
    assert.equal(delivered.action.recipientId, personId)
    assert.equal(delivered.action.text, notice)
    verifyOutbox(delivered.action.id)
    await waitFor(() => [undefined, 'dropped'].includes(receipt(canceledId)) || undefined, 'obsolete DSH receipt discarded')
    await close(rainy)

    const { episodeId: legacyEpisode } = await transition(scope.owner, {
      operation: 'start', activityId: 'legacy-text-departure', startedAt: Date.now(),
    })
    await emit(scope, scope.weather, 'legacy-text-rain', seenRain)
    assert.equal(decision(scopeId, legacyEpisode)?.reason, 'evidence_missing')
    assert.deepEqual(await command('source-credential-revoke', { id: typedWeather.id }), { revoked: true })
    await record(reading('revoked-report', false), { status: 401 })
    assert.equal(observedRequests.length, 5)
    const recordedActions = await actions(scopeId)
    assert.equal(recordedActions.length, 2)
    assert.equal(recordedActions.filter(item => item.status === 'sent').length, 1)
    const deliveryFiles = (await readdir(deliveries)).filter(name => name.endsWith('.json'))
    assert.equal(deliveryFiles.length, 1)
    assert.deepEqual(JSON.parse(await readFile(join(deliveries, deliveryFiles[0]), 'utf8')),
      { id: delivered.action.id, scopeId, recipientId: personId, text: notice })
    console.log(JSON.stringify({ scenario: 'structured-connector', scopeId, dry: 'condition_refuted', actionId: delivered.action.id,
      revisedRainAction: 'canceled', outbox: 'sent', structuredModelCalls: 0, legacyTextModelCalls: 5 }, null, 2))
  }

  let paused = false
  try {
    const primary = await enroll('heading-out')
    if (structured) return await verifyStructuredWeather(primary)
    const parallel = await enroll('another-personal-scope')
    await emit(primary, primary.weather, 'unattached-weather', seenRain, false)
    assert.deepEqual(await actions(primary.scopeId), [])
    await pause(true)
    paused = true
    const skipped = await submitEpisode(primary, 'cancelable-departure')
    const independent = await submitEpisode(parallel, 'independent-departure')

    const end = { operation: 'end', activityId: 'cancelable-departure', endedAt: Date.now() }
    const ended = await transition(primary.owner, end)
    assert.equal(ended.episodeId, skipped.episodeId)
    const canceledId = skipped.pending.action.id
    const canceled = await waitFor(async () => (await actions(primary.scopeId)).find(item =>
      item.action.id === canceledId && item.status === 'canceled'), 'canceled household-independent personal notice')
    assert.equal((await actions(parallel.scopeId))[0].status, 'submitted')
    assert.equal(receipt(independent.pending.action.id), 'pending')
    await emit(primary, primary.weather, 'rain-after-closure', seenRain, false)
    await pause(false)
    paused = false

    const delivered = await waitFor(async () => (await actions(parallel.scopeId)).find(item => item.status === 'sent'),
      'unaffected personal-scope delivery')
    verifyOutbox(delivered.action.id)
    await waitFor(() => [undefined, 'dropped'].includes(receipt(canceledId)) || undefined, 'canceled DSH receipt settlement')
    assert.deepEqual(await actions(primary.scopeId), [canceled])
    const files = (await readdir(deliveries)).filter(name => name.endsWith('.json'))
    assert.equal(files.length, 1)
    assert.deepEqual(JSON.parse(await readFile(join(deliveries, files[0]), 'utf8')),
      { id: delivered.action.id, scopeId: parallel.scopeId, recipientId: personId, text: notice })
    console.log(JSON.stringify({ scenario: 'heading-out-weather', scopeId: primary.scopeId, episodeId: skipped.episodeId,
      transition: ['submitted', 'canceled'], canceledReceipt: receipt(canceledId) ?? 'withdrawn',
      independentDelivery: delivered.action.id, modelFixtureCalls: observedRequests.length }, null, 2))
  } finally {
    try {
      if (paused) await pause(false)
    } finally {
      memory.close()
      dsh.close()
    }
  }
}
