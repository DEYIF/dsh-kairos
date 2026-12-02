import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export async function correctionSmoke({ base, command, devDir, runId, waitFor, verifyOutbox }) {
  const scopeId = 'household-correction-' + runId
  const controlScope = 'unrelated-correction-' + runId
  const guardian = 'guardian'
  const child = 'child'
  const purpose = 'evidence-correction'
  const root = 'recording'
  const derived = 'agreement-transcript'
  const phoneEvidence = 'phone-use'
  const cameraEvidence = 'camera-observation'
  const intentId = 'homework-reminder'
  const correctionText = '家人确认这次视频是作业材料。'
  const oldTranscript = '写作业时先不要看娱乐短视频。'
  const oldNotice = '先写完作业。'
  const controlNotice = '另一场景的独立提醒。'
  const privateRecording = 'synthetic-recording-payload'
  const observedAt = Date.now()
  const dsh = new DatabaseSync(join(devDir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  const memory = new DatabaseSync(join(devDir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })

  async function pauseExecutor(paused) {
    const response = await fetch(base + '/orchestrator/api/executor/pause', {
      method: 'POST', signal: AbortSignal.timeout(8_000),
      headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
      body: JSON.stringify({ paused }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { paused })
  }

  const getActions = scopeId => command('actions', { scopeId })
  const explain = (scopeId, id) => command('action-explain', { scopeId, id })
  const putEvidence = input => command('evidence', { input })
  const evidence = (scopeId, id, kind, payload, parentIds) => ({
    scopeId, id, externalId: id, sourceKey: kind, kind, payload, parentIds,
    receivedAt: observedAt, occurredFrom: observedAt, occurredTo: observedAt + 1,
  })
  const receipt = id => dsh.prepare("SELECT json_extract(value, '$.status') AS status FROM outbox WHERE id = ?").get(id)?.status
  const homework = { key: 'activity', value: 'homework' }
  const entertainment = { key: 'phone_activity', value: 'entertainment' }
  const episode = { id: 'homework-session', scope_id: scopeId, event_at: observedAt,
    actor: { person_id: child, certainty: 'confirmed' } }

  async function enroll(scopeId, household) {
    await command('scope', { input: { id: scopeId, kind: household ? 'household' : 'personal', timeZone: 'Asia/Hong_Kong' } })
    await command('person', { input: { scopeId, id: child } })
    if (household) await command('person', { input: { scopeId, id: guardian } })
    await putEvidence(evidence(scopeId, 'delivery-consent', 'confirmation', { consent: true }))
    await command('grant', { input: {
      scopeId, id: 'delivery', grantedByPersonId: household ? guardian : child, subjectPersonId: child,
      confirmationEvidenceId: 'delivery-consent', granteeRef: 'kairos', purpose,
      operation: 'deliver', validFrom: observedAt, restrictions: { channels: ['local-file'] },
    } })
  }

  function claim(id, evidenceId, value, revision = 1) {
    return command('claim', { input: { scopeId, id, revision, subjectPersonId: child,
      perspectivePersonId: guardian, predicate: 'study.agreement', origin: 'reported',
      state: 'asserted', recordedAt: Date.now(), value, evidence: [{ evidenceId, stance: 'supports' }] } })
  }

  let paused = false
  try {
    await enroll(scopeId, true)
    await enroll(controlScope, false)
    const familyRoot = evidence(scopeId, root, 'audio', { recording: privateRecording })
    const transcript = evidence(scopeId, derived, 'asr', { transcript: oldTranscript }, [root])
    const controlRoot = evidence(controlScope, root, 'message', { text: 'synthetic-independent-scope' })
    await putEvidence(familyRoot)
    await putEvidence(transcript)
    await putEvidence(controlRoot)
    await putEvidence(evidence(scopeId, 'independent-note', 'message', { text: '合成的独立记忆。' }))
    await claim('family-agreement', derived, oldTranscript)
    await claim('independent-claim', 'independent-note', '独立合成事实。')

    await pauseExecutor(true)
    paused = true
    const rule = {
      id: intentId, scope_id: scopeId, source: 'ambient_claim', actor: { person_id: child },
      when: [homework, entertainment], valid_until: Date.now() + 120_000,
    }
    await command('intent', { input: { rule, basisEvidenceId: derived, recipientId: child,
      purpose, text: oldNotice, channel: 'local-file', revision: 1, state: 'active' } })
    await command('observe', { input: evidence(scopeId, cameraEvidence, 'vlm', { summary: '合成的书桌观察。' }),
      episode, facts: [homework] })
    assert.deepEqual(await getActions(scopeId), [])
    await command('observe', { input: evidence(scopeId, phoneEvidence, 'connector', { text: '合成的手机观察。' }),
      episode, facts: [entertainment] })

    const submitted = await waitFor(async () => (await getActions(scopeId)).find(item =>
      item.status === 'submitted' && receipt(item.action.id) === 'pending'), 'Kairos action submitted to the paused DSH Outbox')
    const actionId = submitted.action.id
    const first = await explain(scopeId, actionId)
    assert.equal(first.action.status, 'submitted')
    assert.equal(first.decision.reason, 'conditions_supported')
    assert.deepEqual(first.evidence.map(item => item.id).sort(), [derived, cameraEvidence, phoneEvidence].sort())
    assert(first.evidence.every(item => item.status === 'available'))
    assert.equal(await explain(controlScope, actionId), null)
    for (const privateValue of [oldTranscript, oldNotice, privateRecording]) {
      assert(!JSON.stringify(first).includes(privateValue), 'Explanation contains private text.')
    }

    const withdrawn = await command('evidence-withdraw', { scopeId, evidenceId: root })
    assert.deepEqual(withdrawn.evidenceIds.toSorted(), [root, derived].toSorted())
    assert.deepEqual(withdrawn.actionIds, [actionId])
    assert.equal(receipt(actionId), undefined, 'Withdrawal should remove the pending DSH receipt while paused.')
    const after = await explain(scopeId, actionId)
    assert.equal(after.action.status, 'canceled')
    assert.deepEqual(after.evidence.find(item => item.id === derived),
      { id: derived, relations: ['intent_basis'], status: 'withdrawn' })
    assert(after.evidence.some(item => item.id === phoneEvidence && item.status === 'available'))
    assert(!JSON.stringify(after).includes(oldTranscript))
    const claims = await command('claims', { scopeId })
    assert(!JSON.stringify(claims).includes(oldTranscript))
    assert.equal(claims.find(item => item.id === 'independent-claim')?.state, 'asserted')

    const payload = (scopeId, evidenceId) => memory.prepare('SELECT payload_json AS payload FROM memory_evidence WHERE scope_id = ? AND id = ?')
      .get(scopeId, evidenceId)?.payload
    for (const input of [familyRoot, transcript]) {
      assert.equal(payload(scopeId, input.id), null)
      const duplicate = await putEvidence(input)
      assert.equal(duplicate.status, 'duplicate')
      assert.equal(duplicate.evidence.payload, undefined)
      assert.equal(payload(scopeId, input.id), null)
    }
    await assert.rejects(putEvidence(evidence(scopeId, 'replayed-new-child', 'asr', { transcript: oldTranscript }, [root])),
      /withdrawn evidence/i)
    assert(payload(scopeId, phoneEvidence))
    assert(payload(controlScope, root))

    const replacement = evidence(scopeId, 'corrected-agreement', 'message', { text: correctionText })
    const correction = await command('evidence-correct', { scopeId, evidenceId: root, replacement })
    assert.equal(correction.replacementId, replacement.id)
    assert.deepEqual(correction.evidenceIds.toSorted(), [root, derived].toSorted())
    assert.deepEqual(correction.actionIds, [])
    assert.deepEqual(JSON.parse(payload(scopeId, replacement.id)), { text: correctionText })
    await claim('family-agreement', replacement.id, correctionText, 2)
    const correctedClaim = (await command('claims', { scopeId })).find(item => item.id === 'family-agreement' && item.revision === 2)
    assert.equal(correctedClaim?.value, correctionText)
    const laterEpisode = { ...episode, id: 'later-homework-session', event_at: Date.now() }
    await command('observe', { input: evidence(scopeId, 'later-camera', 'vlm', { summary: '再次观察。' }),
      episode: laterEpisode, facts: [homework] })
    await command('observe', { input: evidence(scopeId, 'later-phone', 'connector', { text: '又一次手机记录。' }),
      episode: laterEpisode, facts: [entertainment] })
    assert.deepEqual((await getActions(scopeId)).map(item => item.action.id), [actionId])

    await command('intent', { input: {
      rule: { id: intentId, scope_id: controlScope, source: 'explicit_request', due_at: Date.now() },
      basisEvidenceId: root, recipientId: child, purpose, text: controlNotice, channel: 'local-file', revision: 1, state: 'active',
    } })
    await pauseExecutor(false)
    paused = false
    const sent = await waitFor(async () => (await getActions(controlScope)).find(item =>
      item.status === 'sent' && receipt(item.action.id) === 'sent'), 'independent action after resuming the DSH executor')
    verifyOutbox(sent.action.id)
    assert.equal(receipt(actionId), undefined)
    const familyActions = await getActions(scopeId)
    assert.deepEqual(familyActions.map(item => [item.action.id, item.status]), [[actionId, 'canceled']])
    const deliveries = join(devDir, 'data', 'memory-v2', 'deliveries')
    const files = (await readdir(deliveries)).filter(name => name.endsWith('.json'))
    assert.equal(files.length, 1)
    assert.equal(JSON.parse(await readFile(join(deliveries, files[0]), 'utf8')).id, sent.action.id)
    console.log(JSON.stringify({ scopeId, actionId, transition: ['submitted', after.action.status],
      outbox: receipt(actionId) ?? 'withdrawn', withdrawn: withdrawn.evidenceIds, correction: correctedClaim.id,
      independentDeliveryId: sent.action.id, replayed: true, laterEpisodeSilent: true }, null, 2))
  } finally {
    try {
      if (paused) await pauseExecutor(false)
    } finally {
      memory.close()
      dsh.close()
    }
  }
}
