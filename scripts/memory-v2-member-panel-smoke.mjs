import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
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

  const corrected = await query(correct)
  assert(corrected.replacementId && corrected.replacementId !== basis)
  assert.deepEqual(corrected.evidenceIds, [basis])
  assert.equal((await query({ command: 'action-explain', scopeId, id: actionId })).action.status, 'sent')
  assert.equal((await query({ command: 'action-explain', scopeId, id: actionId })).evidence.find(item => item.id === basis)?.status,
    'withdrawn')
  const withdrawn = await query({ command: 'evidence-withdraw', scopeId, evidenceId: corrected.replacementId })
  assert.deepEqual(withdrawn.evidenceIds, [corrected.replacementId])
  assert.deepEqual((await query({ command: 'overview', scopeId: controlScope })).claims.map(item => item.value),
    personal.claims.map(item => item.value))
  verifyOutbox(actionId)

  const controls = await memberPanelControls({ base, scopeId, controlScope, member, devDir, command, query, panel,
    legitimate, waitFor })
  console.log(JSON.stringify({ scopeId, actionId, browserAuthentication: 'session-cookie',
    legacyOverview: 'available', scopes: scopes.scopes.length, crossScopeExplanation: null,
    rejectedMutations: 3, corrected: true, withdrawn: true, sentReceiptPreserved: true, controls }, null, 2))
}
