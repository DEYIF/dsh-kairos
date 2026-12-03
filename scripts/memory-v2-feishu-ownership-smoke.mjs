import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { writeInboxMessage } from './inbox-file.mjs'

const args = process.argv.slice(2)
const correction = args[0] === '--correction'
assert(args.length === 0 || (args.length === 1 && correction),
  'Usage: node scripts/memory-v2-feishu-ownership-smoke.mjs [--correction]')
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const install = process.env.KAIROS_DSH_INSTALL_DIR ?? 'D:/deepseekharness'
const runId = randomUUID().slice(0, 8)
const runtime = 'feishu-ownership-' + runId
const dir = join(repo, '.tmp-dsh', runtime)
const home = join(dir, 'home')
const fixturePackage = join(dir, 'fixture')
const fixtureName = 'kairos-feishu-ownership-fixture'
const fixtureKey = randomUUID()
const port = 3185
const base = 'http://127.0.0.1:' + port
const sender = 'ou_fixture_ownership_' + runId
const conversation = 'oc_fixture_ownership_' + runId
const person = 'fixture-member'
const purpose = 'personal-assist'
const sourceKey = 'fixture-feishu'
const scopeId = 'fixture-personal'
const timeZone = 'Asia/Hong_Kong'
const inbox = join(dir, 'data', 'kairos-inbox')
const directText = '一分钟后提醒我检查合成交接清单。'
const directNotice = '检查合成交接清单'
const fallbackNotice = '检查合成借阅清单'
const cancelNotice = '检查合成调试清单'
const receipts = []
let extractionRequests = 0
let bridgeFault

const peer = createServer(async (request, response) => {
  try {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"connected":false}')
      return
    }
    assert.equal(request.method, 'POST')
    const input = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString())
    if (request.url === '/send') {
      assert.equal(input.userId, sender)
      const owner = input.id.startsWith('kairos-v2:') ? 'v2' : 'legacy'
      if (owner === 'v2') {
        const token = (await readFile(join(dir, 'run', 'feishu-terminal-fixture.token'), 'utf8')).trim()
        assert.equal(request.headers['x-kairos-token'], token)
        assert(input.text.includes(directNotice))
      } else {
        assert(input.id.startsWith('kairos-reminder:'))
        assert(input.text.includes(fallbackNotice))
      }
      receipts.push({ id: input.id, owner, userId: input.userId })
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ ok: true, messageId: 'om_fixture_receipt_' + receipts.length, files: [] }))
      return
    }
    assert.equal(request.url, '/v1/chat/completions')
    extractionRequests++
    const candidateRequest = JSON.parse(input.messages.find(message => message.role === 'user').content)
    const [evidence] = candidateRequest.evidence ?? []
    const rule = evidence?.text === directText ? [{
      evidenceIds: [evidence.id], actor: null, recipientPersonId: person, when: [], exceptions: [],
      time: { kind: 'after_source', minutes: 1, origin: evidence.timeOrigin }, message: directNotice,
    }] : []
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ facts: [], intents: rule }) } }],
    }))
  } catch (error) {
    bridgeFault = error
    response.writeHead(500).end()
  }
})

async function run(executable, args, env = {}, quietStdout = false) {
  const child = spawn(executable, args, { cwd: repo, windowsHide: true, stdio: ['ignore', quietStdout ? 'ignore' : 'inherit', 'inherit'],
    env: { ...process.env, ...env } })
  assert.equal((await once(child, 'exit'))[0], 0, executable + ' ' + args.at(-1))
}

async function prepareRouterFixture() {
  await mkdir(fixturePackage, { recursive: true })
  await writeFile(join(fixturePackage, 'package.json'), JSON.stringify({
    name: fixtureName, version: '0.0.0', type: 'module', main: './index.mjs',
  }))
  const entry = [
    'export const inject = ["orchestrator", "webServer", "agents"]',
    'export function apply(ctx) {',
    '  ctx.effect(() => ctx.webServer.register({ kind:"exact", path:"/kairos-feishu-ownership-fixture", async handler(req, res) {',
    '    if (req.method !== "POST" || req.headers["x-fixture-token"] !== ' + JSON.stringify(fixtureKey) + ') { res.writeHead(403).end(); return }',
    '    try {',
    '      const chunks = []',
    '      for await (const chunk of req) chunks.push(chunk)',
    '      const input = JSON.parse(Buffer.concat(chunks).toString())',
    '      await ctx.orchestrator.ready',
    '      const agent = ctx.agents.get(ctx.orchestrator.masterId)',
    '      const tool = agent.ctx.tools.get("kairos_memory_apply", agent)',
    '      if (!tool) throw Error("Kairos Router tool not registered")',
    '      const result = await tool.execute(input, { signal: new AbortController().signal })',
    '      res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify(result))',
    '    } catch (error) { res.writeHead(500).end(String(error.stack ?? error)) }',
    '  } }))',
    '}',
  ].join('\n')
  await writeFile(join(fixturePackage, 'index.mjs'), entry)
  const electronicHost = join(install, 'DeepSeek Harness.exe')
  const cli = join(install, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  const env = { ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }
  await run(electronicHost, ['--expose-internals', cli, '--profile', 'kairos-dev', '--from-default-profile', 'web', '--dump-config'], env, true)
  await run(electronicHost, ['--expose-internals', cli, 'plugin', '--profile', 'kairos-dev', 'add',
    'link:' + fixturePackage.replaceAll('\\', '/')], env)
  await writeFile(join(home, 'profiles', 'kairos-dev', 'cordis.patch.yml'),
    '- insert:\n    - id: ' + fixtureName + '\n      name: ' + fixtureName + '\n')
}

async function listen() {
  for (let attempt = 1; ; attempt++) {
    try {
      const listening = once(peer, 'listening')
      peer.listen(randomInt(49_152, 65_536), '127.0.0.1')
      await listening
      return
    } catch (error) {
      if (attempt === 8 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
    }
  }
}

let started = false
async function launch(action, mode = 'active') {
  const args = ['-NoProfile', '-File', join(repo, 'scripts', 'kairos-dev.ps1'), '-Action', action,
    '-RuntimeName', runtime, '-Port', String(port), '-DshInstallDir', install]
  if (action === 'Start') args.push('-MemoryV2Mode', mode, '-MemoryFixturePort', String(peer.address().port),
    '-LegacyInboxFixturePort', String(peer.address().port), '-FixtureFeishuUserId', sender, '-DeviceFixture', '-TerminalFixture')
  await run('pwsh.exe', args)
  started = action === 'Start'
}

async function post(path, headers, body) {
  const response = await fetch(base + path, { method: 'POST', body: JSON.stringify(body), redirect: 'error',
    headers: { 'content-type': 'application/json', ...headers }, signal: AbortSignal.timeout(10_000) })
  const text = await response.text()
  assert.equal(response.status, 200, path + ' ' + text)
  return JSON.parse(text)
}

async function waitFor(check, label) {
  const deadline = Date.now() + 35_000
  do {
    if (bridgeFault) throw bridgeFault
    const result = await check()
    if (result) return result
    await delay(125)
  } while (Date.now() < deadline)
  throw Error('Timed out waiting for ' + label)
}

const state = async () => JSON.parse(await readFile(join(dir, 'data', 'state.json'), 'utf8'))
const wasSeen = (snapshot, message) => snapshot['kairos-inbox:seen:feishu:' + message.id] === true
const wasAdmitted = (snapshot, message) => snapshot['kairos-inbox:admitted:feishu:' + message.id] === true
const pause = async paused => assert.deepEqual(await post('/orchestrator/api/executor/pause',
  { 'x-orchestrator-request': '1' }, { paused }), { paused })
const incoming = (label, text, capturedAt, extra = {}) => ({ id: 'om_ownership_' + label + '_' + runId,
  conversation, sender, chat_type: 'p2p', text, capturedAt: new Date(capturedAt).toISOString(), ...extra })

async function forceSpool(message) {
  const { file, created } = await writeInboxMessage(inbox, 'feishu', message)
  if (!created) {
    await writeFile(file + '.next', JSON.stringify({ ...message, source: 'feishu' }), { flag: 'wx' })
    await rename(file + '.next', file)
  }
}

let dsh
let memory
try {
  await prepareRouterFixture()
  await listen()
  await launch('Start')
  const token = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  const command = async (command, input) =>
    (await post('/kairos/api/memory-v2', { 'x-kairos-control-token': token }, { command, input })).result
  const past = Date.now() - 20 * 60_000
  await command('scope', { id: scopeId, kind: 'personal', timeZone })
  await command('person', { scopeId, id: person })
  const basis = { scopeId, id: 'confirmation', sourceKey: 'fixture-admin', externalId: 'confirmation',
    kind: 'consent', receivedAt: past }
  await command('evidence', basis)
  const channel = 'feishu-private'
  const terminal = await command('terminal-bind', { scopeId, recipientId: person, channel, destination: sender })
  for (const [operation, restrictions] of [
    ['remember', { sourceKeys: [sourceKey], kinds: ['message'] }],
    ['deliver', { sourceKeys: [sourceKey], channels: [channel], routeIds: [terminal.id] }],
  ]) await command('grant', { scopeId, id: operation, subjectPersonId: person, grantedByPersonId: person, granteeRef: 'kairos',
    purpose, operation, confirmationEvidenceId: basis.id, validFrom: past, restrictions })
  await command('native-bind', { source: 'inbox', endpointId: conversation, sourceKey, scopeId, timeZone, purpose,
    peopleBySender: { [sender]: person }, addressedReminders: { [person]: channel } })

  dsh = new DatabaseSync(join(dir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  memory = new DatabaseSync(join(dir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  const outbox = id => dsh.prepare("SELECT json_extract(value,'$.status') status, json_extract(value,'$.channel.source') source FROM outbox WHERE id=?").get(id)
  const intents = () => memory.prepare('SELECT id,due_at,payload FROM v2_notice_intent WHERE scope_id=?').all(scopeId)
  const activity = () => memory.prepare('SELECT id,intent_id,status,payload FROM v2_notice_action WHERE scope_id=?').all(scopeId)
  const owner = message => {
    const sourceId = createHash('sha256').update(JSON.stringify(['feishu', message.conversation, message.id])).digest('hex')
    return memory.prepare('SELECT owner,scope_id,intent_id,evidence_id FROM v2_inbox_reminder_owner WHERE source_id=?').get(sourceId)
  }

  await pause(true)
  const capturedAt = Date.now() - 49_000
  const direct = incoming('direct', directText, capturedAt)
  await forceSpool(direct)
  await waitFor(async () => wasAdmitted(await state(), direct), 'native direct Feishu admission')
  const original = await waitFor(() => intents()[0], 'direct Feishu intent')
  assert.equal(original.due_at, capturedAt + 60_000)
  assert.equal(JSON.parse(original.payload).recipientId, person)
  const ownerBefore = owner(direct)
  assert.equal(ownerBefore?.owner, 'v2')
  assert.equal(ownerBefore.scope_id, scopeId)
  assert.equal(ownerBefore.intent_id, original.id)
  assert.equal(ownerBefore.evidence_id, JSON.parse(original.payload).basisEvidenceId)
  const queued = await waitFor(() => activity().find(action => action.status === 'submitted'
    && outbox(action.id)?.status === 'pending'), 'one pending DSH receipt for the direct reminder')
  assert.equal(queued.intent_id, original.id)
  assert.equal(receipts.length, 0)
  assert.equal(wasSeen(await state(), direct), false)

  let edited = original
  let edits
  let editOwners
  let canceled
  let pendingCancellation
  if (correction) {
    const wrongSender = incoming('wrong_sender_edit', '取消' + directNotice + '提醒。', Date.now(),
      { sender: 'ou_fixture_other_' + runId })
    await forceSpool(wrongSender)
    await waitFor(async () => wasSeen(await state(), wrongSender), 'wrong-sender correction left to the legacy Router')
    assert.equal(owner(wrongSender)?.owner, 'legacy')
    assert.deepEqual(intents().find(item => item.id === original.id), original)
    assert.equal(outbox(queued.id)?.status, 'pending')

    const cancelBase = incoming('cancel_base', '一分钟后提醒我' + cancelNotice + '。', Date.now() - 54_000)
    await forceSpool(cancelBase)
    await waitFor(async () => wasAdmitted(await state(), cancelBase), 'second native direct Feishu admission')
    const originalCancellation = await waitFor(() => intents().find(item => item.id === owner(cancelBase)?.intent_id),
      'second reminder before cancellation')
    pendingCancellation = await waitFor(() => activity().find(action => action.intent_id === originalCancellation.id
      && action.status === 'submitted' && outbox(action.id)?.status === 'pending'), 'pending second DSH receipt before cancellation')
    const cancel = incoming('cancel', '取消' + cancelNotice + '提醒。', Date.now())
    await forceSpool(cancel)
    await waitFor(async () => wasAdmitted(await state(), cancel), 'native cancellation')
    canceled = intents().find(item => item.id === originalCancellation.id)
    assert.equal(JSON.parse(canceled.payload).state, 'canceled')
    assert.equal(JSON.parse(canceled.payload).revision, JSON.parse(originalCancellation.payload).revision + 1)
    assert.equal(activity().find(action => action.id === pendingCancellation.id)?.status, 'canceled')
    assert.equal(outbox(pendingCancellation.id), undefined)
    assert.equal(wasSeen(await state(), cancel), false)

    const correctionAt = Date.now() - 32_000
    const reschedule = incoming('reschedule', '把' + directNotice + '提醒改到一分钟后。', correctionAt)
    await forceSpool(reschedule)
    await waitFor(async () => wasAdmitted(await state(), reschedule), 'native reschedule')
    edited = intents().find(item => item.id === original.id)
    assert.equal(edited.due_at, correctionAt + 60_000)
    assert(edited.due_at > Date.now())
    assert.equal(JSON.parse(edited.payload).revision, JSON.parse(original.payload).revision + 1)
    assert.equal(JSON.parse(edited.payload).state, 'active')
    assert.equal(activity().find(action => action.id === queued.id)?.status, 'canceled')
    assert.equal(outbox(queued.id), undefined)
    assert.equal(wasSeen(await state(), reschedule), false)
    edits = [reschedule, cancel]
    editOwners = edits.map(message => owner(message))
    for (const [index, intentId] of [original.id, canceled.id].entries()) {
      assert.equal(editOwners[index]?.owner, 'v2')
      assert.equal(editOwners[index].scope_id, scopeId)
      assert.equal(editOwners[index].intent_id, intentId)
      assert(editOwners[index].evidence_id)
    }
  }

  const replay = async () => {
    await forceSpool(direct)
    if (edits) for (const message of edits) await forceSpool(message)
  }
  await launch('Stop')
  await replay()
  await launch('Start')
  await pause(false)
  const delivered = await waitFor(() => {
    if (receipts.length !== 1) return
    const action = activity().find(item => item.id === receipts[0].id)
    return action?.intent_id === original.id && outbox(action.id)?.status === 'sent' && action
  }, 'Feishu bridge receipt after active restart')
  assert.deepEqual(receipts[0], { owner: 'v2', id: delivered.id, userId: sender })
  if (edits) {
    assert.notEqual(delivered.id, queued.id)
    assert.equal(JSON.parse(delivered.payload).revision, JSON.parse(edited.payload).revision)
    assert.deepEqual(intents().find(item => item.id === original.id), edited)
  } else assert.equal(delivered.id, queued.id)
  assert.equal(wasSeen(await state(), direct), false)
  assert.deepEqual(owner(direct), ownerBefore)

  const mixed = incoming('mixed', '一分钟后提醒我检查合成借阅清单，另外把合成借阅记录整理出来。', Date.now() - 49_000)
  const unauthorized = incoming('unauthorized', '一分钟后提醒我查看合成标签。', Date.now() - 30_000,
    { conversation: 'oc_fixture_unbound_' + runId })
  const historical = incoming('historical', '一分钟后提醒我查看合成旧标签。', Date.now() - 10 * 60_000)
  for (const message of [mixed, unauthorized, historical]) await forceSpool(message)
  await waitFor(async () => {
    const snapshot = await state()
    return [mixed, unauthorized, historical].every(message => wasSeen(snapshot, message))
  }, 'legacy fallback for mixed, unauthorized and historical input')
  const fallbackOwners = [mixed, unauthorized, historical].map(message => owner(message)?.owner)
  assert.deepEqual(fallbackOwners, ['legacy', 'legacy', 'legacy'])
  assert.equal(intents().length, correction ? 2 : 1)
  const origin = { kind: 'message', id: 'feishu:' + mixed.id }
  const applied = await post('/kairos-feishu-ownership-fixture', { 'x-fixture-token': fixtureKey }, {
    event: { eventKey: 'legacy-ownership-check', title: fallbackNotice, timeIntent: { kind: 'after_source', minutes: 1, origin } },
    services: [{ serviceKey: 'notice', subject: fallbackNotice, text: fallbackNotice, delivery: 'notify', timing: 'hard',
      audience: 'owner_private', dueIntent: { kind: 'before_event', minutes: 0 } }],
  })
  assert.equal(applied.ok, true, JSON.stringify(applied))
  await waitFor(() => receipts.length === 2 && outbox(receipts[1].id)?.status === 'sent', 'legacy fallback Feishu bridge receipt')
  assert.equal(receipts[1].owner, 'legacy')

  await launch('Stop')
  await replay()
  await launch('Start', 'legacy')
  const legacyFence = incoming('legacy_fence', '今天的合成日志已经整理完成。', Date.now())
  await forceSpool(legacyFence)
  await waitFor(async () => wasSeen(await state(), legacyFence), 'ordinary legacy Router admission after rollback')
  const rollbackState = await state()
  assert.equal(wasSeen(rollbackState, direct), false)
  if (edits) {
    assert(edits.every(message => !wasSeen(rollbackState, message)))
    assert.deepEqual(edits.map(message => owner(message)), editOwners)
  }
  assert.deepEqual(owner(direct), ownerBefore)
  assert.equal(receipts.length, 2)

  await launch('Stop')
  await replay()
  await launch('Start')
  const activeFence = incoming('active_fence', '今天的合成设备保持待机。', Date.now())
  await forceSpool(activeFence)
  await waitFor(async () => wasSeen(await state(), activeFence), 'ordinary Router admission after active restore')
  const finalState = await state()
  assert.equal(wasAdmitted(finalState, direct), true)
  assert.equal(wasSeen(finalState, direct), false)
  assert.deepEqual(owner(direct), ownerBefore)
  assert.deepEqual(intents().map(item => item.id).sort(), (canceled ? [original.id, canceled.id] : [original.id]).sort())
  if (edits) {
    assert(edits.every(message => !wasSeen(finalState, message)))
    assert.deepEqual(edits.map(message => owner(message)), editOwners)
    assert.deepEqual(intents().find(item => item.id === original.id), edited)
    assert.deepEqual(intents().find(item => item.id === canceled.id), canceled)
    assert.deepEqual(activity().map(item => [item.id, item.status]).sort(), [
      [queued.id, 'canceled'], [pendingCancellation.id, 'canceled'], [delivered.id, 'sent'],
    ].sort())
    assert.equal(outbox(queued.id), undefined)
    assert.equal(outbox(pendingCancellation.id), undefined)
  } else assert.deepEqual(activity().map(item => item.id), [queued.id])
  assert.equal(receipts.length, 2)
  assert(receipts.every(receipt => outbox(receipt.id)?.status === 'sent'))
  console.log(JSON.stringify({ runtime, receiver: sender, dueAt: new Date(original.due_at).toISOString(), receipts,
    legacyFallback: { mixed: fallbackOwners[0], unauthorized: fallbackOwners[1], historical: fallbackOwners[2] },
    replayAcrossRestartAndRollback: 'no duplicate', extractionRequests,
    ...(edits && { correction: { originalDueAt: new Date(original.due_at).toISOString(), revisedDueAt: new Date(edited.due_at).toISOString(),
      withdrawnRescheduleAction: queued.id, withdrawnCancelAction: pendingCancellation.id, latestAction: delivered.id,
      unauthorizedCorrection: 'legacy' } }) }, null, 2))
} finally {
  dsh?.close()
  memory?.close()
  try {
    if (started) await launch('Stop')
  } finally {
    if (peer.listening) {
      peer.closeAllConnections()
      await new Promise(done => peer.close(done))
    }
  }
}
