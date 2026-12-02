import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const mother = 'fixture-mother'
const xiaoyu = 'fixture-xiaoyu'
const namesake = 'fixture-xiaoyu-namesake'
const displayName = '小宇'
const timeZone = 'Asia/Hong_Kong'
const purpose = 'family-homework'
const roomEndpoint = { source: 'room-dialogue', endpointId: 'study-room-voice', sourceKey: 'room-dialogue' }
const deskEndpoint = { source: 'connector', endpointId: 'desk-observation', sourceKey: 'desk-observation' }
const namesakeDesk = { source: 'connector', endpointId: 'neighbor-desk', sourceKey: 'neighbor-desk' }
const ownPhone = { source: 'connector', endpointId: 'xiaoyu-phone', sourceKey: 'xiaoyu-digital-state' }
const otherPhone = { source: 'connector', endpointId: 'other-phone', sourceKey: 'other-digital-state' }
const namesakePhone = { source: 'connector', endpointId: 'namesake-phone', sourceKey: 'namesake-digital-state' }
const homework = { key: 'condition', value: '写作业' }
const phoneUse = { key: 'condition', value: '在玩手机' }
const phoneState = { key: 'digital.phone.recreation', value: true }
const deskSession = { key: 'focus.session', value: true }
const agreement = '小宇，以后你写作业的时候如果在玩手机，就先把作业写完再玩。'
const notice = '先把作业写完再玩'
const deskText = '书桌观察显示这位已确认的参与者正在写作业。'
const spoofText = '手机文字事件说这位参与者在玩手机。'
const stamp = value => new Date(value).toISOString()

export function familyStandingFixture(request) {
  assert.deepEqual(request, { interaction: 'ambient_addressee', text: agreement, listenerName: displayName })
  return { rule: { targetQuote: '你', standingQuote: '以后', conditions: [homework.value, phoneUse.value],
    exceptionGroups: [], actionQuote: notice } }
}

export function familyBoundCandidates(evidence, people) {
  assert.equal(evidence.kind, 'connector')
  assert.equal(people.length, 1)
  const actor = people[0].id
  assert([xiaoyu, namesake].includes(actor))
  assert.equal(evidence.observedPersonId, actor)
  assert([deskText, spoofText].includes(evidence.text))
  const predicates = evidence.text === deskText ? [homework] : [phoneUse, phoneState]
  return { intents: [], facts: predicates.map(predicate => ({ ...predicate, evidenceIds: [evidence.id],
    personId: actor, origin: 'observed', truth: true })) }
}

export async function familyBoundSmoke({ base, command, devDir, runId, waitFor, verifyOutbox, observedRequests, observedActivity }) {
  const scenario = observedActivity ? 'family-observed-activity' : 'family-bound-connector'
  const scopeId = (observedActivity ? 'family-observed-' : 'family-bound-') + runId
  const spokenAt = Date.now() - 60_000
  const memory = new DatabaseSync(join(devDir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  const shared = { scopeId, timeZone, purpose }
  const endpoints = ({ source, endpointId }) => ({ source, endpointId })
  const actions = () => command('actions', { scopeId })
  const decisionFor = episodeId => {
    const row = memory.prepare('SELECT payload FROM v2_notice_decision WHERE scope_id=? AND occurrence_id=? ORDER BY sequence DESC LIMIT 1')
      .get(scopeId, episodeId)
    return row && JSON.parse(row.payload).result
  }

  async function post(path, token, body) {
    const response = await fetch(base + '/kairos/api/memory-v2/' + path, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8_000), body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-kairos-source-token': token },
    })
    assert.equal(response.status, 202, path + ' ' + (body.externalId ?? body.activityId))
    return response.json()
  }

  function issue(endpoint, permissions) {
    return command('source-credential-issue', { input: { ...endpoints(endpoint), ...permissions } })
  }

  function grant(personId, operation, restrictions) {
    return command('grant', { input: { scopeId, id: personId + '-' + operation, grantedByPersonId: personId,
      subjectPersonId: personId, granteeRef: 'kairos', purpose, operation, confirmationEvidenceId: 'fixture-consent',
      validFrom: spokenAt - 1_000, restrictions } })
  }

  async function textual(credential, text, eventId) {
    const baseline = observedRequests.length
    const capturedAt = Date.now()
    assert.deepEqual(await post('ingress', credential.token, {
      source: 'connector', externalId: eventId, capturedFrom: stamp(capturedAt), text,
    }), { queued: true })
    const excerpt = await waitFor(() => observedRequests.slice(baseline).find(item => item.text === text), 'observation content')
    const committed = await waitFor(() => memory.prepare(
      'SELECT e.occurred_from, p.intents_json FROM memory_evidence e JOIN v2_evidence_projection p '
      + 'ON p.evidence_id=e.id AND p.scope_id=e.scope_id WHERE e.scope_id=? AND e.id=? AND p.intents_json IS NOT NULL')
      .get(scopeId, excerpt.id), 'observation projection')
    assert.equal(committed.occurred_from, capturedAt)
    return excerpt.id
  }

  async function record(credential, externalId, fact, truth, expected = 'recorded') {
    const before = observedRequests.length
    const capturedAt = Date.now()
    const payload = { externalId, capturedFrom: stamp(capturedAt - 1), capturedTo: stamp(capturedAt),
      validUntil: stamp(capturedAt + 60_000), facts: [{ ...fact, truth }] }
    assert.equal((await post('connector-evidence', credential.token, payload)).status, expected, externalId)
    assert.equal(observedRequests.length, before, 'Structured reports should skip model extraction.')
    return payload
  }

  function recordPhone(credential, externalId, truth, expected) {
    return record(credential, externalId, phoneState, truth, expected)
  }

  function currentActivity(endpoint) {
    const row = memory.prepare('SELECT payload FROM v2_native_activity WHERE source=? AND endpoint_id=?')
      .get(endpoint.source, endpoint.endpointId)
    return row && JSON.parse(row.payload)
  }

  async function open(credential, activityId, endpoint, actor, phoneEndpoints) {
    if (observedActivity) {
      const observed = await record(credential, activityId + '-active', deskSession, true)
      const active = currentActivity(endpoint)
      assert.equal(active?.actorId, actor)
      assert.equal(active?.startsAt, Date.parse(observed.capturedFrom))
      assert.equal(active?.connectorOwner, endpoint.endpointId)
      for (const phone of phoneEndpoints) assert.equal(currentActivity(phone)?.episodeId, active.episodeId)
      return active.episodeId
    }
    const opened = await post('activity', credential.token, { operation: 'start', activityId, startedAt: Date.now() })
    assert.equal(opened.status, 'opened')
    return opened.episodeId
  }

  async function close(credential, activityId, endpoint, phoneEndpoints) {
    if (observedActivity) {
      const episodeId = currentActivity(endpoint).episodeId
      const observed = await record(credential, activityId + '-inactive', deskSession, false)
      for (const member of [endpoint, ...phoneEndpoints]) assert.equal(currentActivity(member), undefined)
      const closed = memory.prepare('SELECT ended_at FROM v2_episode_closure WHERE scope_id=? AND episode_id=?')
        .get(scopeId, episodeId)
      assert.equal(closed?.ended_at, Date.parse(observed.capturedFrom))
      return observed
    }
    const closed = await post('activity', credential.token, { operation: 'end', activityId, endedAt: Date.now() })
    assert.equal(closed.status, 'closed')
  }

  function deskPermissions(actorId, phoneEndpoints) {
    const activity = { actorId, endpoints: phoneEndpoints.map(endpoints), maxDurationMs: 60_000 }
    return observedActivity
      ? { activity: { ...activity, observed: deskSession }, evidence: [{ key: deskSession.key, values: [deskSession.value] }] }
      : { activity }
  }

  async function sentFor(episodeId, intentId) {
    const delivered = await waitFor(async () => {
      const row = memory.prepare('SELECT id FROM v2_notice_action WHERE scope_id=? AND occurrence_id=? AND status=?')
        .get(scopeId, episodeId, 'sent')
      if (row) return (await actions()).find(item => item.action.id === row.id && item.status === 'sent')
    }, 'household reminder delivery')
    assert.equal(delivered.action.intentId, intentId)
    assert.equal(delivered.action.recipientId, xiaoyu)
    verifyOutbox(delivered.action.id)
    return delivered
  }

  try {
    await command('scope', { input: { id: scopeId, kind: 'household', timeZone } })
    for (const [id, name] of [[mother, '妈妈'], [xiaoyu, displayName], [namesake, displayName]]) {
      await command('person', { input: { scopeId, id, displayName: name } })
    }
    await command('evidence', { input: {
      scopeId, id: 'fixture-consent', sourceKey: 'fixture-control', externalId: 'fixture-consent',
      kind: 'confirmation', receivedAt: spokenAt - 2_000,
    } })
    await grant(mother, 'remember', { sourceKeys: [roomEndpoint.sourceKey] })
    await grant(xiaoyu, 'remember', { sourceKeys: [roomEndpoint.sourceKey, deskEndpoint.sourceKey, ownPhone.sourceKey, otherPhone.sourceKey] })
    await grant(namesake, 'remember', { sourceKeys: [roomEndpoint.sourceKey, namesakeDesk.sourceKey, namesakePhone.sourceKey] })
    await grant(xiaoyu, 'deliver', { channels: ['local-file'], sourceKeys: [roomEndpoint.sourceKey] })
    await command('native-bind', { input: { ...shared, ...roomEndpoint,
      peopleBySender: { 'voice-mother': mother, 'voice-xiaoyu': xiaoyu, 'voice-xiaoyu-namesake': namesake },
      ambientReminders: { [mother]: { [xiaoyu]: 'local-file' } }, futureEpisodeWindowMs: 3_600_000,
    } })
    const predicateCatalog = [{ ...phoneState, aliases: [phoneUse.value] }]
    for (const [endpoint, actor, catalog] of [
      [ownPhone, xiaoyu, predicateCatalog], [otherPhone, xiaoyu, undefined], [namesakePhone, namesake, predicateCatalog],
      [deskEndpoint, xiaoyu, undefined], [namesakeDesk, namesake, undefined],
    ]) {
      await command('native-bind', { input: { ...shared, ...endpoint, devicePersonId: actor, predicateCatalog: catalog } })
    }
    const room = await issue(roomEndpoint, { speakerKey: 'voice-mother', addresseeKey: 'voice-xiaoyu' })
    const mainPhones = [ownPhone, otherPhone]
    const namesakePhones = [namesakePhone]
    const desk = await issue(deskEndpoint, deskPermissions(xiaoyu, mainPhones))
    const otherDesk = await issue(namesakeDesk, deskPermissions(namesake, namesakePhones))
    const typedEvidence = { evidence: [{ key: phoneState.key, values: [phoneState.value] }] }
    const approvedPhone = await issue(ownPhone, typedEvidence)
    const wrongPhone = await issue(otherPhone, typedEvidence)
    const otherMemberPhone = await issue(namesakePhone, typedEvidence)

    assert.deepEqual(await post('ingress', room.token, {
      source: 'room-dialogue', externalId: 'mother-to-xiaoyu', capturedFrom: stamp(spokenAt),
      capturedTo: stamp(spokenAt + 4_000), text: agreement,
    }), { queued: true })
    const rule = await waitFor(() => memory.prepare(
      "SELECT id, payload FROM v2_notice_intent WHERE scope_id=? AND state='active'").get(scopeId), 'standing household intent')
    const saved = JSON.parse(rule.payload)
    assert.equal(saved.rule.source, 'ambient_claim')
    assert.equal(saved.rule.actor.person_id, xiaoyu)
    assert.equal(saved.recipientId, xiaoyu)
    assert.equal(saved.episodeId, undefined)
    const boundPhone = saved.rule.when.find(item => item.key === phoneUse.key && item.value === phoneUse.value)
    assert.deepEqual(boundPhone?.connector, { sourceKey: ownPhone.sourceKey, endpointId: ownPhone.endpointId,
      bindingRevision: 1, ...phoneState })
    assert.deepEqual(saved.rule.when.find(item => item.value === homework.value), homework)

    if (observedActivity) {
      await recordPhone(approvedPhone, 'phone-before-desk-active', true, 'ignored')
      assert.equal(currentActivity(deskEndpoint), undefined)
      assert.deepEqual(await actions(), [])
    }
    const unrelated = await open(otherDesk, 'same-name-child', namesakeDesk, namesake, namesakePhones)
    await textual(otherDesk, deskText, 'same-name-desk')
    await recordPhone(otherMemberPhone, 'same-name-phone', true)
    assert.equal(decisionFor(unrelated)?.reason, 'actor_mismatch')
    assert.deepEqual(await actions(), [])
    await close(otherDesk, 'same-name-child', namesakeDesk, namesakePhones)

    const episodeId = await open(desk, 'xiaoyu-study', deskEndpoint, xiaoyu, mainPhones)
    const visual = await textual(desk, deskText, 'xiaoyu-desk')
    assert.equal(decisionFor(episodeId)?.reason, 'evidence_missing')
    assert.deepEqual(await actions(), [])
    const textEvidence = await textual(approvedPhone, spoofText, 'phone-text-report')
    assert.equal(decisionFor(episodeId)?.reason, 'evidence_missing')
    assert.deepEqual(await actions(), [])
    await recordPhone(wrongPhone, 'wrong-phone-for-xiaoyu', true)
    assert.equal(decisionFor(episodeId)?.reason, 'evidence_missing')
    assert.deepEqual(await actions(), [])

    const inactivePhone = observedActivity ? await recordPhone(approvedPhone, 'approved-phone-idle', false) : undefined
    if (inactivePhone) {
      assert.equal(decisionFor(episodeId)?.reason, 'condition_refuted')
      assert.deepEqual(await actions(), [])
    }
    const acceptedPhoneState = await recordPhone(approvedPhone, 'approved-phone-for-xiaoyu', true)
    if (inactivePhone) assert(Date.parse(acceptedPhoneState.capturedFrom) > Date.parse(inactivePhone.capturedFrom))
    const approved = decisionFor(episodeId)
    assert.equal(approved?.reason, 'conditions_supported')
    assert.equal(approved.evidence_ids.length, 2)
    assert(approved.evidence_ids.includes(visual))
    assert(!approved.evidence_ids.includes(textEvidence))
    const delivered = await sentFor(episodeId, rule.id)
    assert.equal((await post('connector-evidence', approvedPhone.token, acceptedPhoneState)).status, 'duplicate')
    assert.deepEqual(await actions(), [delivered])

    const expectedActions = [delivered]
    const episodeIds = [episodeId]
    if (observedActivity) {
      const closed = await close(desk, 'xiaoyu-study', deskEndpoint, mainPhones)
      await recordPhone(approvedPhone, 'phone-after-desk-inactive', true, 'ignored')
      assert.deepEqual(await actions(), expectedActions)

      const nextEpisode = await open(desk, 'xiaoyu-next-study', deskEndpoint, xiaoyu, mainPhones)
      assert.notEqual(nextEpisode, episodeId)
      assert.equal((await post('connector-evidence', desk.token, closed)).status, 'duplicate')
      assert.equal(currentActivity(deskEndpoint)?.episodeId, nextEpisode)
      const nextPhone = await recordPhone(approvedPhone, 'approved-phone-next-study', true)
      assert(Date.parse(nextPhone.capturedFrom) > Date.parse(closed.capturedFrom))
      assert.equal(decisionFor(nextEpisode)?.reason, 'evidence_missing')
      assert.deepEqual(await actions(), expectedActions)
      const nextVisual = await textual(desk, deskText, 'xiaoyu-next-desk')
      const nextDecision = decisionFor(nextEpisode)
      assert.equal(nextDecision?.reason, 'conditions_supported')
      assert.equal(nextDecision.evidence_ids.length, 2)
      assert(nextDecision.evidence_ids.includes(nextVisual))
      assert(!nextDecision.evidence_ids.some(id => approved.evidence_ids.includes(id)))
      const nextDelivery = await sentFor(nextEpisode, rule.id)
      assert.notEqual(nextDelivery.action.id, delivered.action.id)
      expectedActions.push(nextDelivery)
      episodeIds.push(nextEpisode)
      await close(desk, 'xiaoyu-next-study', deskEndpoint, mainPhones)
    }

    const deliveries = join(devDir, 'data', 'memory-v2', 'deliveries')
    const files = (await readdir(deliveries)).filter(name => name.endsWith('.json'))
    const receipts = await Promise.all(files.map(async file => JSON.parse(await readFile(join(deliveries, file), 'utf8'))))
    assert.deepEqual(receipts.sort((a, b) => a.id.localeCompare(b.id)), expectedActions.map(
      ({ action }) => ({ id: action.id, scopeId, recipientId: xiaoyu, text: notice }),
    ).sort((a, b) => a.id.localeCompare(b.id)))
    assert.equal(observedRequests.length, observedActivity ? 5 : 4)
    console.log(JSON.stringify({ scopeId, scenario, recipient: xiaoyu,
      sameNameMember: 'quiet', wrongEndpoint: 'quiet', phoneText: 'quiet', outbox: 'sent',
      ...(observedActivity && { episodeIds, actions: expectedActions.map(({ action }) => action.id), lifecycle: 'structured-evidence' }),
      actionId: delivered.action.id, evidence: approved.evidence_ids, modelCalls: observedRequests.length }, null, 2))
  } finally {
    memory.close()
  }
}
