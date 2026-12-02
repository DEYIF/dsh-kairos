import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const nativeShadow = process.argv.length === 3 && process.argv[2] === '--native-shadow'
assert(process.argv.length === 2 || nativeShadow, 'Usage: node scripts/memory-v2-rollback-smoke.mjs [--native-shadow]')
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const runtimeName = 'rollback-smoke-' + randomUUID().slice(0, 8)
const dir = join(repo, '.tmp-dsh', runtimeName)
const dataDir = join(dir, 'data')
const dshFile = join(dir, 'superagent', 'orchestrator.sqlite')
const memoryFile = join(dataDir, 'memory-v2', 'kairos.sqlite')
const port = 3184
const base = 'http://127.0.0.1:' + port
const scopeId = runtimeName
const scope = { id: scopeId, kind: 'personal', timeZone: 'Asia/Hong_Kong' }
const nativeScope = { ...scope, id: scopeId + '-native' }
const person = 'isolated-owner'
const userId = 'ou_fixture_' + runtimeName.replaceAll('-', '_')
const channel = { source: 'kairos-inbox', thread: 'feishu:user:' + userId, address: { userId } }
const purpose = 'isolated-rollback'
const grantId = 'handoff-delivery'
const consentId = 'fixture-confirmation'
const prepared = []

// Keep the only transport in this rehearsal on an ephemeral loopback listener.
const transport = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/send')
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'))
    assert.deepEqual(Object.keys(body).sort(), ['id', 'text', 'userId'])
    assert.equal(body.userId, userId)
    prepared.push(body)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"ok":true}')
  } catch (error) {
    transportError = error
    response.writeHead(400).end()
  }
})
let transportError

async function waitFor(read, label) {
  const deadline = Date.now() + 75_000
  do {
    if (transportError) throw transportError
    const value = await read()
    if (value) return value
    await delay(160)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

/** Exercise the checkout's own durable serializers while its fixture host is stopped. */
async function fixture(operation, input) {
  const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { JsonState } from './src/data.ts'
    import { FactStore } from './src/facts.ts'
    import { MemoryStore } from './src/memory-v2/store.ts'
    const [operation, payload] = process.argv.slice(1)
    const input = JSON.parse(payload)
    if (operation === 'revoke') {
      const memory = new MemoryStore(input.memoryFile)
      try {
        const now = Date.now()
        assert.equal(memory.revokeGrant(input.scopeId, input.grantId, now)?.revokedAt, now)
      } finally { memory.close() }
    } else {
      const store = new FactStore(new JsonState(input.stateFile))
      if (operation === 'seed') {
        const dueAt = new Date(Date.now() + 600_000).toISOString()
        const facts = ['已接管测试提醒', '普通旧测试提醒'].map(subject => store.record({
          subject, text: subject, dueAt, kind: 'schedule', timing: 'hard', delivery: 'notify',
          audience: 'owner_private', channel: input.channel,
        }))
        console.log(JSON.stringify(facts.map(fact => fact.id)))
      } else if (operation === 'set-due') {
        const dueAt = new Date(Date.now() + 50_000).toISOString()
        for (const id of input.ids) {
          const fact = store.update(id, { dueAt })
          assert.equal(fact.dueAt, dueAt)
        }
      } else throw new Error('Unknown fixture operation')
    }
    `, '--', operation, JSON.stringify(input)], { cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = once(child, 'close')
  const output = Buffer.concat(await Array.fromAsync(child.stdout)).toString('utf8').trim()
  assert.equal((await closed)[0], 0, 'Isolated fixture ' + operation)
  if (output) return JSON.parse(output)
}

let phase
async function launch(action, mode) {
  const args = ['-NoProfile', '-File', join(repo, 'scripts', 'kairos-dev.ps1'),
    '-Action', action, '-Port', String(port), '-RuntimeName', runtimeName]
  if (action === 'Start') args.push('-MemoryV2Mode', mode, '-LegacyInboxFixturePort', String(transport.address().port),
    '-FixtureFeishuUserId', userId)
  const child = spawn('pwsh.exe', args, { cwd: repo, windowsHide: true, stdio: 'inherit' })
  assert.equal((await once(child, 'exit'))[0], 0, 'Isolated Kairos ' + action + ' ' + (mode ?? phase))
  phase = action === 'Start' ? mode : undefined
}

async function overview() {
  const response = await fetch(base + '/kairos/api/overview', { redirect: 'error', signal: AbortSignal.timeout(5_000) })
  assert.equal(response.status, 200)
  return response.json()
}

function post(path, body, headers) {
  return fetch(base + path, {
    method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8_000),
  })
}

async function pause(paused) {
  const response = await post('/orchestrator/api/executor/pause', { paused }, { 'x-orchestrator-request': '1' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { paused })
}

let token
async function command(command, content) {
  const response = await post('/kairos/api/memory-v2', { command, ...content }, { 'x-kairos-control-token': token })
  const envelope = await response.json()
  assert.equal(response.status, 200, command + ' ' + (envelope.error ?? ''))
  return envelope.result
}

function readDatabase(path, sql, ...params) {
  const db = new DatabaseSync(path, { readOnly: true })
  try { return db.prepare(sql).all(...params) } finally { db.close() }
}

function receipts() {
  return readDatabase(dshFile, `SELECT id, json_extract(value,'$.status') AS status,
    json_extract(value,'$.dropped.reason') AS reason FROM outbox
    WHERE json_extract(value,'$.channel.source')='kairos-inbox' ORDER BY rowid`)
}

function nativeReceipt(id) {
  return readDatabase(dshFile, "SELECT json_extract(value,'$.status') AS status FROM outbox WHERE id=?", id)[0]?.status
}

function nextReply(id) {
  return readDatabase(dshFile, "SELECT due FROM effect WHERE kind='reply' AND key=?", id)[0]?.due
}

async function queueNativeNotice() {
  const now = Date.now()
  const { id: scopeId } = nativeScope
  const sourceKey = 'native-fixture'
  const text = '独立的原生待发提醒。'
  await command('scope', { input: nativeScope })
  await command('person', { input: { scopeId, id: person } })
  await command('evidence', { input: { scopeId, id: consentId, externalId: consentId, kind: 'confirmation',
    sourceKey, receivedAt: now, payload: { text } } })
  await command('grant', { input: { scopeId, id: grantId, purpose, operation: 'deliver', subjectPersonId: person,
    grantedByPersonId: person, granteeRef: 'kairos', confirmationEvidenceId: consentId, validFrom: now,
    restrictions: { sourceKeys: [sourceKey], channels: ['local-file'] } } })
  await command('intent', { input: { rule: { id: 'native-due-notice', scope_id: scopeId, source: 'explicit_request',
    actor: { person_id: person }, due_at: now, valid_until: now + 300_000 }, basisEvidenceId: consentId,
    recipientId: person, purpose, channel: 'local-file', revision: 1, state: 'active', text } })
  const pending = await waitFor(async () => (await command('actions', { scopeId }))
    .find(action => action.status === 'submitted' && nativeReceipt(action.action.id) === 'pending'), 'native pending receipt')
  return pending.action
}

function imported() {
  return readDatabase(memoryFile, `SELECT id, max(revision) AS revision FROM memory_claim
    WHERE scope_id=? AND id LIKE 'legacy:fact:%' GROUP BY id ORDER BY id`, scopeId)
}

try {
  // The named directory and ephemeral bridge are created anew for each run.
  await mkdir(join(repo, '.tmp-dsh'), { recursive: true })
  await mkdir(dir)
  await mkdir(dataDir)
  const stateFile = join(dataDir, 'state.json')
  const ids = await fixture('seed', { stateFile, channel })
  assert.equal(ids.length, 2)
  const [protectedFact, ordinaryFact] = ids
  const assertFacts = async () => {
    const view = await overview()
    assert.deepEqual(view.facts.map(fact => fact.id).sort(), [...ids].sort())
    return view.facts
  }
  const listening = once(transport, 'listening')
  transport.listen(0, '127.0.0.1')
  await listening
  assert.notEqual(transport.address().port, 8788)

  await launch('Start', 'legacy')
  const original = await assertFacts()
  await pause(true)
  await launch('Stop')

  await launch('Start', 'shadow')
  token = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  assert.deepEqual(await command('import-legacy', { input: scope }), { observationsInserted: 0, eventRevisions: 2, factRevisions: 2 })
  assert.deepEqual(await command('import-legacy', { input: scope }), { observationsInserted: 0, eventRevisions: 0, factRevisions: 0 })
  const shadowClaims = imported()
  assert.deepEqual(shadowClaims.map(item => item.id), ids.map(id => 'legacy:fact:' + id).sort())
  await launch('Stop')

  await fixture('set-due', { stateFile, ids })
  await launch('Start', 'active')
  assert.equal(await command('import-legacy', { input: scope }).then(result => result.factRevisions), 2)
  assert.deepEqual(imported().map(({ id, revision }) => ({ id, revision })),
    shadowClaims.map(({ id, revision }) => ({ id, revision: revision + 1 })))
  await command('person', { input: { scopeId, id: person } })
  const consentAt = Date.now() - 1_000
  await command('evidence', { input: {
    scopeId, id: consentId, externalId: consentId, kind: 'confirmation', sourceKey: 'fixture', receivedAt: consentAt,
  } })
  await command('grant', { input: { scopeId, id: grantId, purpose, operation: 'deliver', subjectPersonId: person,
    grantedByPersonId: person, granteeRef: 'kairos', confirmationEvidenceId: consentId, validFrom: consentAt,
    restrictions: { channels: ['kairos-inbox'], feishuUserId: userId },
  } })
  const { outboundId: protectedReceipt } = await command('legacy-enroll-reminder', {
    factId: protectedFact, input: { scopeId, recipientId: person, grantId, purpose, channel },
  })
  const pending = await waitFor(() => {
    const rows = receipts()
    return rows.length === 2 && rows.every(item => item.status === 'pending') ? rows : undefined
  }, 'protected and ordinary pending DSH receipts')
  assert(pending.some(item => item.id === protectedReceipt))
  const ordinaryReceipt = pending.find(item => item.id !== protectedReceipt).id
  assert(ordinaryReceipt.startsWith('kairos-reminder:' + ordinaryFact))
  const adopted = await command('legacy-reminder-status', { scopeId, outboundId: protectedReceipt })
  assert.equal(adopted.owner, 'v2')
  assert.equal(adopted.state, 'submitted')
  assert.deepEqual(prepared, [])
  const nativeAction = nativeShadow ? await queueNativeNotice() : undefined
  await launch('Stop')

  // Persist the revocation without running active-mode reconciliation, as after an interrupted shutdown.
  await fixture('revoke', { memoryFile, scopeId, grantId })
  assert.deepEqual(receipts(), pending)
  await launch('Start', 'legacy')
  const rolledBack = await assertFacts()
  assert.deepEqual(rolledBack.map(fact => [fact.id, fact.text]).sort(), original.map(fact => [fact.id, fact.text]).sort())
  assert(rolledBack.every(fact => fact.status === 'done'))
  assert.deepEqual(prepared, [])
  await pause(false)
  const drained = await waitFor(() => {
    const rows = receipts()
    return rows.length === 2 && rows.every(item => item.status !== 'pending') ? rows : undefined
  }, 'legacy-mode outbox drain')
  assert.deepEqual({ ...drained.find(item => item.id === protectedReceipt) },
    { id: protectedReceipt, status: 'dropped', reason: 'channelGone' })
  assert.equal(drained.find(item => item.id === ordinaryReceipt)?.status, 'sent')
  assert.deepEqual(prepared.map(item => item.id), [ordinaryReceipt])
  if (nativeAction) assert.equal(nativeReceipt(nativeAction.id), 'pending')
  await launch('Stop')

  if (nativeAction) {
    const previousRetry = nextReply(nativeAction.id)
    await launch('Start', 'shadow')
    await waitFor(() => nextReply(nativeAction.id) > previousRetry, 'shadow executor to recheck the native receipt')
    assert.equal(nativeReceipt(nativeAction.id), 'pending')
    assert.deepEqual(receipts(), drained)
    assert.deepEqual(prepared.map(item => item.id), [ordinaryReceipt])
    await launch('Stop')
  }

  await launch('Start', 'active')
  await assertFacts()
  const restored = await waitFor(async () => {
    const status = await command('legacy-reminder-status', { scopeId, outboundId: protectedReceipt })
    return status?.state === 'dropped' ? status : undefined
  }, 'active mode reconciliation of the blocked receipt')
  assert.equal(restored.owner, 'v2')
  assert.deepEqual(receipts(), drained)
  assert.deepEqual(readDatabase(dshFile, "SELECT key FROM effect WHERE kind='reply' AND key IN (?,?)", protectedReceipt, ordinaryReceipt), [])
  assert.deepEqual(prepared.map(item => item.id), [ordinaryReceipt])
  assert.deepEqual(imported().map(item => item.id), shadowClaims.map(item => item.id))
  if (nativeAction) {
    await waitFor(() => nativeReceipt(nativeAction.id) === 'sent', 'native receipt delivery after restoring active')
    assert.deepEqual((await command('actions', { scopeId: nativeScope.id })).map(item => [item.action.id, item.status]),
      [[nativeAction.id, 'sent']])
    const deliveries = join(dataDir, 'memory-v2', 'deliveries')
    const files = await readdir(deliveries)
    assert.equal(files.length, 1)
    assert.deepEqual(JSON.parse(await readFile(join(deliveries, files[0]), 'utf8')), {
      id: nativeAction.id, scopeId: nativeScope.id, recipientId: person, text: nativeAction.text,
    })
  }
  console.log(JSON.stringify({ scopeId, modes: ['legacy', 'shadow', 'active', 'legacy', ...(nativeAction ? ['shadow'] : []), 'active'], facts: ids,
    stableLegacyClaims: shadowClaims.length, protectedReceipt, revoked: 'dropped', ordinaryReceipt, ordinary: 'sent once',
    ...(nativeAction && { native: { id: nativeAction.id, legacy: 'pending', shadow: 'pending', active: 'sent once' } }),
    bridgeCalls: prepared.length }, null, 2))
} finally {
  if (phase) await launch('Stop')
  if (transport.listening) {
    transport.closeAllConnections()
    await new Promise((done, reject) => transport.close(error => error ? reject(error) : done()))
  }
}
