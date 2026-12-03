import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { writeInboxMessage } from './inbox-file.mjs'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const runtimeName = 'wechat-smoke-' + randomUUID().slice(0, 8)
const root = join(repo, '.tmp-dsh', runtimeName)
const data = join(root, 'data')
const inbox = join(data, 'kairos-inbox')
const port = 3186
const base = 'http://127.0.0.1:' + port
const control = base + '/kairos/api/memory-v2'
const suffix = runtimeName.replaceAll('-', '_')
const scopeId = runtimeName
const sourceKey = 'fixture-verified-feishu'
const purpose = 'wechat-legacy-regression'
const personId = 'fixture-person'
const id = 'om_' + suffix
const conversation = 'oc_' + suffix
const sender = 'ou_' + suffix
const text = { wechat: '微信入口兼容性夹具。', feishu: '飞书授权入口兼容性夹具。' }
const bridgeToken = randomUUID()
const timestamp = Date.now() - 10_000
const wechatAt = new Date(timestamp + 8 * 60 * 60 * 1_000).toISOString().replace('Z', '+08:00')
const feishuAt = new Date(timestamp + 500).toISOString()
const modelRequests = []
let fixtureFailure
let bridge
let bridgeClosed
let launcherStarted = false
let database

const model = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/v1/chat/completions')
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'))
    assert.equal(body.model, 'kairos-memory-fixture')
    const input = JSON.parse(body.messages.find(message => message.role === 'user').content)
    assert.equal(input.interactionMode, 'addressed_to_agent')
    assert.equal(input.evidence.length, 1)
    const [evidence] = input.evidence
    assert.equal(evidence.text, text.feishu)
    assert.equal(evidence.speakerPersonId, personId)
    assert.equal(evidence.occurredAt, Date.parse(feishuAt))
    modelRequests.push(evidence.id)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ intents: [], facts: [] }) } }] }))
  } catch (error) {
    fixtureFailure = error
    response.writeHead(400).end()
  }
})

async function waitFor(check, label) {
  const deadline = Date.now() + 25_000
  do {
    if (fixtureFailure) throw fixtureFailure
    const result = await check()
    if (result) return result
    await delay(200)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

async function launcher(action, modelPort) {
  const args = ['-NoProfile', '-File', join(repo, 'scripts', 'kairos-dev.ps1'), '-Action', action,
    '-Port', String(port), '-RuntimeName', runtimeName]
  if (modelPort !== undefined) args.push('-MemoryV2Mode', 'active', '-MemoryFixturePort', String(modelPort))
  const child = spawn('pwsh.exe', args, { cwd: repo, windowsHide: true, stdio: 'inherit' })
  const [code] = await once(child, 'exit')
  assert.equal(code, 0, 'Isolated Kairos launcher ' + action)
}

try {
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  launcherStarted = true
  await launcher('Start', model.address().port)
  const adminToken = (await readFile(join(root, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  const adminHeaders = { 'content-type': 'application/json', 'x-kairos-control-token': adminToken }
  const mode = await fetch(control, { headers: adminHeaders, signal: AbortSignal.timeout(5_000) })
  assert.deepEqual(await mode.json(), { mode: 'active' })

  async function command(command, params) {
    const response = await fetch(control, { method: 'POST', headers: adminHeaders, signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({ command, ...params }) })
    assert.equal(response.status, 200, command)
    return (await response.json()).result
  }

  await command('scope', { input: { id: scopeId, kind: 'personal', timeZone: 'Asia/Hong_Kong' } })
  await command('person', { input: { scopeId, id: personId } })
  await command('evidence', { input: { scopeId, id: 'consent', sourceKey: 'setup', externalId: 'consent',
    kind: 'confirmation', receivedAt: timestamp - 1 } })
  await command('grant', { input: { scopeId, id: 'read-inbox', subjectPersonId: personId, grantedByPersonId: personId,
    granteeRef: 'kairos', confirmationEvidenceId: 'consent', purpose, operation: 'remember', validFrom: timestamp - 1,
    restrictions: { sourceKeys: [sourceKey], kinds: ['message'] } } })
  await command('native-bind', { input: { source: 'inbox', endpointId: conversation, sourceKey, scopeId, purpose,
    timeZone: 'Asia/Hong_Kong', peopleBySender: { [sender]: personId } } })

  bridge = spawn(process.execPath, [join(repo, 'scripts', 'wechat-bridge.mjs'), '--host', '127.0.0.1', '--port', '0',
    '--inbox', inbox], { cwd: repo, windowsHide: true, env: { ...process.env, WECHAT_BRIDGE_TOKEN: bridgeToken },
    stdio: ['ignore', 'pipe', 'inherit'] })
  bridgeClosed = once(bridge, 'close')
  let startup = ''
  bridge.stdout.on('data', chunk => { startup = (startup + chunk).slice(-8_000) })
  const bridgePort = await waitFor(() => /http:\/\/127\.0\.0\.1:(\d+)\/message/u.exec(startup)?.[1], 'WeChat bridge')
  function post(body, authorized = true) {
    return fetch('http://127.0.0.1:' + bridgePort + '/message', { method: 'POST', signal: AbortSignal.timeout(5_000),
      headers: { 'content-type': 'application/json', ...(authorized && { 'x-kairos-token': bridgeToken }) },
      body: JSON.stringify(body) })
  }

  const wechat = { id, conversation, sender, text: text.wechat, capturedAt: wechatAt, at: feishuAt, chat_type: 'p2p' }
  assert.equal((await post(wechat, false)).status, 401)
  const received = await post(wechat)
  assert.equal(received.status, 200)
  assert.deepEqual(await received.json(), { ok: true, duplicate: false, id })
  const replayed = await post({ ...wechat, capturedAt: feishuAt })
  assert.equal(replayed.status, 200)
  assert.deepEqual(await replayed.json(), { ok: true, duplicate: true, id })
  const previousFormatId = id + '_previous'
  const unknownTimeId = id + '_unknown'
  assert.equal((await post({ id: previousFormatId, conversation, sender, text: '旧版来源时间字段。', at: wechatAt })).status, 200)
  assert.equal((await post({ id: unknownTimeId, conversation, sender, text: '明确未知的采集时间。', capturedAt: null, at: wechatAt,
    chat_type: 'unknown' })).status, 200)
  const fromSpool = async id => JSON.parse(await readFile(join(inbox, 'wechat', id + '.json'), 'utf8'))
  const stored = await fromSpool(id)
  assert.equal(stored.source, 'wechat')
  assert.equal(stored.capturedAt, wechatAt)
  assert.equal(stored.chat_type, 'p2p')
  assert.equal((await fromSpool(previousFormatId)).capturedAt, wechatAt)
  const unknown = await fromSpool(unknownTimeId)
  assert.equal(unknown.capturedAt, null)
  assert(!Object.hasOwn(unknown, 'chat_type'))
  assert.equal((await readdir(join(inbox, 'wechat'))).length, 3)

  const state = async () => JSON.parse(await readFile(join(data, 'state.json'), 'utf8'))
  const originKey = (provider, id) => 'kairos-inbox:source-time:' + provider + ':' + id
  await waitFor(async () => {
    const seen = await state()
    return [id, previousFormatId, unknownTimeId].every(id => seen['kairos-inbox:seen:wechat:' + id] === true) && seen
  }, 'legacy Router accepting the WeChat messages').then(seen => {
    assert.equal(seen[originKey('wechat', id)], new Date(timestamp).toISOString())
    assert.equal(seen[originKey('wechat', previousFormatId)], new Date(timestamp).toISOString())
    assert.equal(seen[originKey('wechat', unknownTimeId)], null)
    assert(!Object.hasOwn(seen, 'kairos-inbox:admitted:wechat:' + id))
  })
  assert.equal(modelRequests.length, 0)

  await writeInboxMessage(inbox, 'feishu', { id, conversation, sender, text: text.feishu, capturedAt: feishuAt, chat_type: 'p2p' })
  database = new DatabaseSync(join(data, 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  await waitFor(() => {
    if (modelRequests.length !== 1) return
    return database.prepare(`SELECT 1 FROM v2_evidence_projection WHERE scope_id=? AND evidence_id=? AND intents_json IS NOT NULL`)
      .get(scopeId, modelRequests[0])
  }, 'sole Feishu projection')
  await waitFor(async () => (await state())[originKey('feishu', id)] === feishuAt, 'independent Feishu legacy origin')
  const signals = database.prepare('SELECT source_key,external_id,payload_json FROM memory_evidence WHERE scope_id=? AND kind=?')
    .all(scopeId, 'message')
  assert.equal(signals.length, 1)
  assert.equal(signals[0].source_key, sourceKey)
  assert.equal(signals[0].external_id, modelRequests[0])
  assert.equal(JSON.parse(signals[0].payload_json).text, text.feishu)
  assert.equal(modelRequests.length, 1)
  console.log(JSON.stringify({ runtimeName, legacyWechatMessages: 3, duplicateSuppressed: true, feishuProjections: 1,
    sameMessageIdStayedProviderScoped: true }))
} finally {
  database?.close()
  if (bridge && bridge.exitCode === null) {
    bridge.kill()
    await bridgeClosed
  }
  try {
    if (launcherStarted) await launcher('Stop')
  } finally {
    await new Promise(resolve => model.close(resolve))
  }
}
