import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'

const runId = randomUUID().slice(0, 8)
const runtime = 'member-query-' + runId
const dir = join('.tmp-dsh', runtime)
const port = 3184
const base = 'http://127.0.0.1:' + port + '/kairos/api/memory-v2'
const timeZone = 'Asia/Hong_Kong'
const home = 'family-' + runId
const personal = 'personal-' + runId
const principal = 'viewer'
const peer = 'peer'
const purpose = 'study-assist'
const otherPurpose = 'interface-prefs'
const sharedSource = 'room-journal'
const hiddenEvidenceText = 'SYNTHETIC_RAW_EVIDENCE_MUST_STAY_PRIVATE'
const anchor = 'shared-entry'
const now = Date.now()
const roomValues = ['蓝色台灯', '备用台灯']
let semanticCalls = 0
let fixtureError

const fixture = createServer(async (request, response) => {
  try {
    assert.equal(request.url, '/v1/chat/completions')
    const bytes = Buffer.concat(await Array.fromAsync(request))
    const body = JSON.parse(bytes.toString())
    const { evidence } = JSON.parse(body.messages.at(-1).content)
    const [source] = evidence
    assert.equal(source.id, anchor)
    assert.equal(source.text, hiddenEvidenceText)
    assert(semanticCalls < roomValues.length)
    const content = { intents: [], facts: [{
      evidenceIds: [anchor], personId: principal, key: 'desk.lamp', value: roomValues[semanticCalls++],
      truth: true, origin: 'reported',
    }] }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }))
  } catch (error) {
    fixtureError = error
    response.writeHead(500).end()
  }
})

async function launch(action) {
  const args = ['-NoProfile', '-File', 'scripts/kairos-dev.ps1', '-Action', action,
    '-RuntimeName', runtime, '-Port', String(port)]
  if (action === 'Start') args.push('-MemoryFixturePort', String(fixture.address().port))
  const child = spawn('pwsh.exe', args, { windowsHide: true, stdio: 'inherit' })
  const [code] = await once(child, 'exit')
  assert.equal(code, 0, 'Kairos dev ' + action)
}

async function request(path, headers, body, expected = 200) {
  const response = await fetch(base + path, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8_000),
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  assert.equal(response.status, expected, 'HTTP ' + path)
  return response.json()
}

fixture.listen(0, '127.0.0.1')
await once(fixture, 'listening')
let started = false
try {
  await launch('Start')
  started = true
  const admin = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  const adminHeader = { 'x-kairos-control-token': admin }
  const command = async (command, body = {}) => {
    const result = await request('', adminHeader, { command, ...body })
    assert(Object.hasOwn(result, 'result'))
    return result.result
  }
  const query = (token, body = {}, expected = 200) => request('/query',
    token ? { 'x-kairos-query-token': token } : {}, body, expected)
  const issue = (scopeId, member, use) => command('member-query-issue', {
    input: { scopeId, principalId: member, purpose: use, validUntil: Date.now() + 120_000 },
  })

  function roomEvidence(scopeId, id, subject, sourceKey = sharedSource) {
    return {
      scopeId, id, sourceKey, externalId: id, kind: 'message', receivedAt: now,
      occurredFrom: now - 1000, occurredTo: now - 999, payload: { text: hiddenEvidenceText },
      participants: [{ ref: subject, relation: 'data_subject', personId: subject }],
    }
  }
  async function addClaim(scopeId, subject, id, value, sourceKey = sharedSource) {
    const evidenceId = id + '-basis'
    await command('evidence', { input: roomEvidence(scopeId, evidenceId, subject, sourceKey) })
    await command('claim', { purpose, input: {
      scopeId, id, revision: 1, subjectPersonId: subject, predicate: 'desk.setting', value,
      origin: 'reported', state: 'asserted', recordedAt: now, evidence: [{ evidenceId, stance: 'supports' }],
    } })
    return evidenceId
  }
  function grant(scopeId, id, subject, operation, granteeRef, use, sourceKeys) {
    return command('grant', { input: {
      scopeId, id, grantedByPersonId: subject, subjectPersonId: subject, granteeRef, purpose: use, operation,
      confirmationEvidenceId: 'consent', validFrom: now - 2_000, restrictions: { sourceKeys },
    } })
  }
  async function listHits(token, input) {
    const answer = await query(token, input)
    assert(Array.isArray(answer.hits))
    assert(!JSON.stringify(answer).includes(hiddenEvidenceText))
    for (const hit of answer.hits) {
      assert(Object.keys(hit).every(key => [
        'id', 'revision', 'subjectPersonId', 'perspectivePersonId', 'predicate', 'value',
        'origin', 'state', 'recordedAt', 'validFrom', 'validTo', 'evidence',
      ].includes(key)), 'Member query must only expose the public claim preview.')
      for (const evidence of hit.evidence) {
        assert(Object.keys(evidence).every(key => ['id', 'kind', 'stance', 'occurredFrom', 'occurredTo'].includes(key)),
          'Member query must only expose the public evidence reference.')
      }
    }
    return answer.hits
  }
  async function listValues(token, input) {
    return (await listHits(token, input)).map(hit => hit.value).sort()
  }

  for (const [scopeId, kind] of [[home, 'household'], [personal, 'personal']]) {
    await command('scope', { input: { id: scopeId, kind, timeZone } })
    await command('person', { input: { scopeId, id: principal, displayName: '小雨' } })
    await command('evidence', { input: { ...roomEvidence(scopeId, 'consent', principal, 'setup'), kind: 'confirmation' } })
  }
  await command('person', { input: { scopeId: home, id: peer, displayName: '小雨' } })
  for (const use of [purpose, otherPurpose]) {
    await grant(home, 'remember-' + use, principal, 'remember', 'kairos', use, [sharedSource])
    await grant(home, 'read-' + use, principal, 'read', 'person:' + principal, use, [sharedSource])
    const projected = await command('project', { input: {
      evidence: roomEvidence(home, anchor, principal), kind: 'message', mode: 'ambient', subjectPersonIds: [principal],
    }, policy: { scopeId: home, timeZone, purpose: use, sourceKeys: [sharedSource], acceptFacts: true } })
    if (fixtureError) throw fixtureError
    assert.equal(projected.status, 'projected')
    assert.equal(projected.claims.length, 1)
  }
  assert.equal(semanticCalls, 2)
  await grant(personal, 'read-private', principal, 'read', 'person:' + principal, purpose, [sharedSource])
  const withdrawn = await addClaim(home, principal, 'visible-removable', '白色椅子')
  await addClaim(home, principal, 'unapproved-source', '隐藏书架', 'unapproved-journal')
  await addClaim(home, peer, 'other-person', '另一位成员的桌面')
  await addClaim(personal, principal, 'private-same-name', '个人空间的平板')
  const visualStart = now - 5_000
  const visualEnd = now - 4_000
  await command('evidence', { input: { ...roomEvidence(home, 'historical-visual', principal), kind: 'vlm',
    occurredFrom: visualStart, occurredTo: visualEnd } })
  await command('claim', { purpose, input: {
    scopeId: home, id: 'historical-visual-claim', revision: 1, subjectPersonId: principal,
    predicate: 'desk.setting', value: '荧光蜡笔', origin: 'observed', state: 'asserted', recordedAt: now,
    validFrom: visualStart, validTo: visualEnd, evidence: [{ evidenceId: 'historical-visual', stance: 'supports' }],
  } })

  const main = await issue(home, principal, purpose)
  const other = await issue(home, principal, otherPurpose)
  const isolated = await issue(personal, principal, purpose)
  assert.deepEqual(await listValues(main.token), ['白色椅子', '蓝色台灯'].sort())
  assert.deepEqual(await listValues(other.token), ['备用台灯'])
  assert.deepEqual(await listValues(isolated.token), ['个人空间的平板'])
  assert.deepEqual(await listValues(main.token, { subjectPersonId: peer }), [])
  const hits = await listHits(main.token, { subjectPersonId: principal, query: '台灯', limit: 1 })
  assert.equal(hits.length, 1)
  const [lamp] = hits
  assert.equal(lamp.value, '蓝色台灯')
  assert.equal(lamp.subjectPersonId, principal)
  assert.equal(lamp.predicate, 'desk.lamp')
  assert.deepEqual(lamp.evidence, [{ id: anchor, kind: 'message', stance: 'supports',
    occurredFrom: now - 1000, occurredTo: now - 999 }])
  assert.deepEqual(await listValues(main.token, { query: '台灯', at: now - 1 }), ['蓝色台灯'])
  assert.deepEqual(await listValues(main.token, { query: '台灯', at: now - 1001 }), [])
  assert.deepEqual(await listValues(main.token, { query: '荧光蜡笔', at: visualStart }), ['荧光蜡笔'])
  assert.deepEqual(await listValues(main.token, { query: '荧光蜡笔', at: visualEnd }), [])
  assert.deepEqual(await listValues(main.token, { query: '没有匹配的词' }), [])
  await query(main.token, { scopeId: personal }, 400)
  await query(main.token, { principalId: peer }, 400)
  await query(main.token, { purpose: otherPurpose }, 400)

  await command('native-bind', { input: { source: 'connector', endpointId: 'query-fixture-source',
    sourceKey: 'query-fixture', scopeId: home, timeZone, purpose, devicePersonId: principal } })
  const source = await command('source-credential-issue', { input: { source: 'connector', endpointId: 'query-fixture-source' } })
  await query(undefined, {}, 401)
  await query(admin, {}, 401)
  await query(source.token, {}, 401)
  await request('', { 'x-kairos-control-token': main.token }, { command: 'claims', scopeId: home }, 401)

  await command('evidence-withdraw', { scopeId: home, evidenceId: withdrawn })
  assert.deepEqual(await listValues(main.token), ['蓝色台灯'])
  assert(Number.isSafeInteger((await command('revoke', { scopeId: home, id: 'read-' + purpose })).revokedAt))
  assert.deepEqual(await listValues(main.token), [])
  assert.deepEqual(await listValues(other.token), ['备用台灯'])
  assert.deepEqual(await listValues(isolated.token), ['个人空间的平板'])
  assert.deepEqual(await command('member-query-revoke', { id: main.id }), { revoked: true })
  await query(main.token, {}, 401)
  assert.equal(semanticCalls, 2)

  console.log(JSON.stringify({ runtime, isolatedScopeRead: true, sameNameIsolated: true, distinctPurposes: true,
    lexicalMatch: true, boundedProvenance: true, wrongCredential401: true, declinedScopeOverrides: true, withdrawnHidden: true,
    revokedReadGrantEmpty: true, revokedQueryCredential401: true, semanticCalls }))
} finally {
  if (started) await launch('Stop')
  fixture.closeAllConnections()
  await new Promise(resolve => fixture.close(resolve))
}
