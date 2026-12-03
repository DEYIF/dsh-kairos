import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { memberPanelControls } from './memory-v2-member-panel-controls-smoke.mjs'

async function browserSession(base, devDir, waitFor) {
  const serverLog = join(devDir, 'run', 'server.out.log')
  const host = new URL(base).host
  const candidate = await waitFor(async () => {
    const log = await readFile(serverLog, 'utf8')
    return log.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/gu)
      ?.findLast(value => new URL(value).host === host)
  }, 'browser login link in the temporary host log')
  const initial = new URL(candidate)
  assert(initial.origin === base && initial.pathname === '/', 'Browser login must use the temporary profile origin.')
  const bootstrap = await fetch(initial, { redirect: 'manual', signal: AbortSignal.timeout(8_000) })
  assert.equal(bootstrap.status, 303)
  const location = new URL(bootstrap.headers.get('location') || '', base)
  assert(location.href === base + '/', 'Browser login should redirect to the clean root.')
  const session = bootstrap.headers.getSetCookie().find(value => /;\s*HttpOnly(?:;|$)/iu.test(value))
  assert(session && /;\s*SameSite=Strict(?:;|$)/iu.test(session), 'Login must issue an HttpOnly and SameSite=Strict browser cookie.')
  await bootstrap.text()
  return session.split(';', 1)[0]
}

export async function memberPanelSmoke({ base, command, devDir, runId, waitFor, verifyOutbox }) {
  const scopeId = 'member-panel-family-' + runId
  const controlScope = 'member-panel-private-' + runId
  const member = 'panel-child'
  const basis = 'fixture-panel-evidence'
  const rawContent = 'SYNTHETIC RAW HOUSEHOLD EVIDENCE'
  const notice = '面板测试提醒。'
  const oldClaimValue = '原家庭约定'
  const correctionText = '修订后的家庭约定。'
  const now = Date.now()
  const marker = { 'x-kairos-panel-request': '1' }
  const request = (path, options) => fetch(base + path, {
    redirect: 'manual', signal: AbortSignal.timeout(8_000), ...options,
  })
  const panel = (body, headers) => request('/kairos/api/memory-v2/panel', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

  async function seed(id, kind, personId, value) {
    await command('scope', { input: { id, kind, timeZone: 'Asia/Hong_Kong' } })
    await command('person', { input: { scopeId: id, id: personId, displayName: personId } })
    await command('evidence', { input: {
      scopeId: id, id: basis, externalId: basis, sourceKey: 'member-panel-fixture', kind: 'message',
      occurredFrom: now, occurredTo: now + 1, receivedAt: now, payload: { text: rawContent },
    } })
    await command('claim', { input: {
      scopeId: id, id: 'panel-claim', revision: 1, subjectPersonId: personId, predicate: 'fixture.panel',
      value, origin: 'reported', state: 'asserted', recordedAt: now, evidence: [{ evidenceId: basis, stance: 'supports' }],
    } })
  }

  assert.equal((await request('/')).status, 401)
  const unauthenticated = await panel({ command: 'scopes' }, { origin: base, ...marker })
  assert.equal(unauthenticated.status, 401)
  const cookie = await browserSession(base, devDir, waitFor)
  assert.equal((await request('/', { headers: { cookie } })).status, 200)
  const oldOverview = await request('/kairos/api/overview', { headers: { cookie } })
  assert.equal(oldOverview.status, 200)
  assert.equal((await oldOverview.json()).stateDir, join(devDir, 'data'))
  const admin = await request('/kairos/api/memory-v2', { headers: { cookie } })
  assert.equal(admin.status, 401)

  await seed(scopeId, 'household', member, oldClaimValue)
  await seed(controlScope, 'personal', 'private-member', '个人记录')
  await command('grant', { input: {
    scopeId, id: 'panel-notify', grantedByPersonId: member, subjectPersonId: member, granteeRef: 'kairos',
    confirmationEvidenceId: basis, purpose: 'member-panel-smoke', operation: 'deliver', validFrom: now,
    restrictions: { channels: ['local-file'] },
  } })
  await command('intent', { input: {
    rule: { id: 'fixture-notice', scope_id: scopeId, source: 'explicit_request', due_at: Date.now() },
    recipientId: member, basisEvidenceId: basis, purpose: 'member-panel-smoke',
    channel: 'local-file', state: 'active', revision: 1, text: notice,
  } })
  const sent = await waitFor(async () => (await command('actions', { scopeId })).find(item => item.status === 'sent'),
    'panel fixture action delivery')
  const actionId = sent.action.id
  verifyOutbox(actionId)

  const legitimate = { cookie, origin: base, ...marker }
  async function query(body) {
    const response = await panel(body, legitimate)
    assert.equal(response.status, 200, 'Panel command ' + body.command)
    const envelope = await response.json()
    assert.equal(envelope.ok, true, 'Panel success must use the browser client response envelope.')
    return envelope.result
  }

  const scopes = await query({ command: 'scopes' })
  assert.equal(scopes.mode, 'active')
  assert.deepEqual(scopes.scopes.map(item => item.id).sort(), [scopeId, controlScope].sort())
  const household = await query({ command: 'overview', scopeId })
  assert.equal(household.selectedScopeId, scopeId)
  assert.deepEqual(household.members.map(item => item.id), [member])
  assert.deepEqual(household.claims.map(item => item.value), [oldClaimValue])
  assert.equal(household.actions[0].action.id, actionId)
  assert.equal(household.actions[0].recipientPersonId, member)
  assert(!JSON.stringify(household).includes(rawContent), 'Panel should not expose raw evidence.')
  const personal = await query({ command: 'overview', scopeId: controlScope })
  assert.deepEqual(personal.members.map(item => item.id), ['private-member'])
  assert.deepEqual(personal.actions, [])
  const explanation = await query({ command: 'action-explain', scopeId, id: actionId })
  assert.equal(explanation.action.status, 'sent')
  assert(explanation.evidence.some(item => item.id === basis && item.status === 'available'))
  assert(!JSON.stringify(explanation).includes(notice), 'Action explanation should have metadata only.')
  assert.equal(await query({ command: 'action-explain', scopeId: controlScope, id: actionId }), null)

  const correct = { command: 'evidence-correct', scopeId, evidenceId: basis, replacementText: correctionText }
  for (const headers of [
    { cookie, ...marker },
    { cookie, origin: 'http://127.0.0.1:3199', ...marker },
    { cookie, origin: base },
  ]) {
    const denied = await panel(correct, headers)
    assert.equal(denied.status, 403, 'Panel must reject invalid mutation provenance.')
    await denied.text()
  }
  assert.deepEqual((await query({ command: 'overview', scopeId })).claims.map(item => item.value), [oldClaimValue])

  const correctedMember = 'corrected-panel-member'
  await command('person', { input: { scopeId, id: correctedMember, displayName: '更正后的测试成员' } })
  const invalidMember = await panel({ ...correct, subjectPersonId: 'private-member' }, legitimate)
  assert.equal(invalidMember.status, 400, 'A person from another scope cannot be assigned to the correction.')
  await invalidMember.text()
  assert.deepEqual((await query({ command: 'overview', scopeId })).claims.map(item => item.value), [oldClaimValue])

  const corrected = await query({ ...correct, subjectPersonId: correctedMember })
  assert(corrected.replacementId && corrected.replacementId !== basis)
  assert.deepEqual(corrected.evidenceIds, [basis])
  const updated = await query({ command: 'overview', scopeId })
  assert.deepEqual(updated.attributionCorrections?.map(({ correctedAt: _time, ...item }) => item),
    [{ evidenceId: basis, replacementId: corrected.replacementId, subjectPersonId: correctedMember }])
  assert(!JSON.stringify(updated).includes(correctionText))
  assert.equal((await query({ command: 'overview', scopeId: controlScope })).attributionCorrections, undefined)
  assert.equal((await query({ command: 'action-explain', scopeId, id: actionId })).action.status, 'sent')
  assert.equal((await query({ command: 'action-explain', scopeId, id: actionId })).evidence.find(item => item.id === basis)?.status,
    'withdrawn')
  const withdrawn = await query({ command: 'evidence-withdraw', scopeId, evidenceId: corrected.replacementId })
  assert.deepEqual(withdrawn.evidenceIds, [corrected.replacementId])
  assert.equal((await query({ command: 'overview', scopeId })).attributionCorrections, undefined)
  assert.deepEqual((await query({ command: 'overview', scopeId: controlScope })).claims.map(item => item.value),
    personal.claims.map(item => item.value))
  verifyOutbox(actionId)

  const controls = await memberPanelControls({ base, scopeId, controlScope, member, devDir, command, query, panel,
    legitimate, waitFor })
  const rulePurpose = 'member-panel-rules'
  const activeRuleId = 'panel-standing-study'
  const activeBasis = 'panel-standing-basis'
  const condition = { key: 'activity', value: 'homework' }
  const exception = { key: 'study.approved_reference', value: true }
  const authoredAt = now - 1_000
  await command('evidence', { input: {
    scopeId, id: activeBasis, externalId: activeBasis, sourceKey: 'member-panel-fixture', kind: 'message',
    occurredFrom: authoredAt, occurredTo: authoredAt + 1, receivedAt: now, payload: { text: rawContent },
    participants: [{ ref: member, personId: member, relation: 'speaker' }],
  } })
  await command('intent', { input: {
    rule: { id: activeRuleId, scope_id: scopeId, source: 'ambient_claim', actor: { person_id: member },
      when: [condition], exceptions: [[exception]], valid_from: authoredAt, valid_until: Date.now() + 60_000 },
    recipientId: member, basisEvidenceId: activeBasis, purpose: rulePurpose, channel: 'local-file',
    revision: 1, state: 'active', text: '先完成作业再娱乐。',
  } })

  // The existing host fixture returns a timing candidate for this synthetic ambient message.
  const proposer = 'fixture-member'
  const proposalEvidenceId = 'panel-proposal-basis'
  const proposalText = '我打算喝水，过会儿想起来就好。'
  const proposalPrivateMarker = 'SYNTHETIC PRIVATE PROPOSAL PAYLOAD'
  const sourceKey = 'panel-rule-fixture'
  await command('person', { input: { scopeId, id: proposer } })
  await command('grant', { input: {
    scopeId, id: 'panel-proposal-remember', grantedByPersonId: proposer, subjectPersonId: proposer, granteeRef: 'kairos',
    confirmationEvidenceId: activeBasis, purpose: rulePurpose, operation: 'remember', validFrom: authoredAt,
    restrictions: { sourceKeys: [sourceKey], kinds: ['message'] },
  } })
  const { intents: [candidate], status: projectionStatus } = await command('project', {
    input: {
      evidence: { scopeId, id: proposalEvidenceId, externalId: proposalEvidenceId, sourceKey, kind: 'message',
        occurredFrom: authoredAt, occurredTo: authoredAt + 1, receivedAt: now,
        payload: { text: proposalText, privateMarker: proposalPrivateMarker },
        participants: [{ ref: proposer, personId: proposer, relation: 'speaker' }] },
      kind: 'message', mode: 'ambient', subjectPersonIds: [proposer], timeOrigin: { kind: 'message', id: proposalEvidenceId },
    },
    policy: { scopeId, timeZone: 'Asia/Hong_Kong', purpose: rulePurpose, sourceKeys: [sourceKey], acceptFacts: true },
  })
  assert.equal(projectionStatus, 'projected')
  assert.equal(candidate?.state, 'proposed')
  assert.equal(candidate.reason, 'party_mismatch', 'The ambient message has a speaker but no verified addressee')

  const db = new DatabaseSync(join(devDir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  try {
    const row = db.prepare(`
      SELECT projection.intents_json AS intentsJson, evidence.payload_json AS payloadJson
      FROM v2_evidence_projection AS projection
      JOIN memory_evidence AS evidence ON evidence.scope_id = projection.scope_id AND evidence.id = projection.evidence_id
      WHERE projection.scope_id = ? AND projection.evidence_id = ? AND projection.purpose = ?
    `).get(scopeId, proposalEvidenceId, rulePurpose)
    assert(row, 'The scoped projection and its original evidence must be persisted')
    const [{ id, state, reason }] = JSON.parse(row.intentsJson)
    assert.deepEqual({ id, state, reason }, { id: candidate.id, state: 'proposed', reason: 'party_mismatch' })
    assert.equal(JSON.parse(row.payloadJson).privateMarker, proposalPrivateMarker)
  } finally {
    db.close()
  }

  const view = await query({ command: 'overview', scopeId })
  const activeRule = view.intents.find(item => item.id === activeRuleId)
  assert.equal(activeRule.state, 'active')
  assert.deepEqual(activeRule.actor, { personId: member })
  assert.deepEqual(activeRule.conditions, [condition])
  assert.deepEqual(activeRule.exceptions, [[exception]])
  assert.deepEqual(activeRule.evidence, { id: activeBasis, status: 'available', kind: 'message',
    occurredFrom: authoredAt, occurredTo: authoredAt + 1 })
  const proposal = view.proposals.find(item => item.id === candidate.id)
  assert.equal(proposal.state, 'proposed')
  assert.equal(proposal.reason, 'party_mismatch')
  assert.equal(proposal.recipientPersonId, proposer)
  assert.deepEqual(proposal.evidence, { id: proposalEvidenceId, status: 'available', kind: 'message',
    occurredFrom: authoredAt, occurredTo: authoredAt + 1 })
  assert(!view.intents.some(item => item.id === proposal.id))
  assert(!view.actions.some(item => item.action.intentId === proposal.id || item.action.intentId === activeRuleId))
  const serializedView = JSON.stringify(view)
  assert(!serializedView.includes(rawContent))
  assert(!serializedView.includes(proposalText))
  assert(!serializedView.includes(proposalPrivateMarker))
  assert(!Object.hasOwn(proposal, 'candidate'), 'Owner overview should only return the proposal summary')

  const outside = await query({ command: 'overview', scopeId: controlScope })
  assert(!outside.intents.some(item => item.id === activeRuleId))
  assert.deepEqual(outside.proposals, [])
  const { token: memberToken } = await command('member-query-issue', {
    input: { scopeId, principalId: member, purpose: rulePurpose, validUntil: Date.now() + 60_000 },
  })
  const memberHeaders = { 'x-kairos-query-token': memberToken }
  const memberQuery = await request('/kairos/api/memory-v2/query', {
    method: 'POST', headers: { ...memberHeaders, 'content-type': 'application/json' }, body: '{}',
  })
  assert.equal(memberQuery.status, 200)
  await memberQuery.text()
  const memberOverview = await panel({ command: 'overview', scopeId }, { ...memberHeaders, origin: base, ...marker })
  assert.equal(memberOverview.status, 401, 'A valid member credential must not open the DSH owner panel')
  await memberOverview.text()

  console.log(JSON.stringify({ scopeId, actionId, browserAuthentication: 'session-cookie',
    legacyOverview: 'available', scopes: scopes.scopes.length, crossScopeExplanation: null,
    rejectedMutations: 3, corrected: true, withdrawn: true, sentReceiptPreserved: true, controls,
    ruleReview: { activeRuleId, proposalId: proposal.id, proposalReason: proposal.reason, diagnosticsPersisted: true,
      privatePayloadOmitted: true, scopeIsolated: true, memberCredentialDenied: true } }, null, 2))
}
