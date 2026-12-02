import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'
import { writeInboxMessage } from './inbox-file.mjs'

const runId = randomUUID().slice(0, 8)
const runtime = 'feishu-recall-' + runId
const dir = join('.tmp-dsh', runtime)
const port = 3184
const base = 'http://127.0.0.1:' + port
const controlPath = '/kairos/api/memory-v2'
const inbox = join(dir, 'data', 'kairos-inbox')
const scopeId = 'recall-home-' + runId
const principalId = 'test-member'
const sender = 'ou_recall_' + runId
const conversation = 'oc_recall_' + runId
const purpose = 'member-recall'
const sourceKey = 'approved-notes'
const rawNote = 'SYNTHETIC_NOTE_NEVER_OUTSIDE_MEMORY_' + runId
const expectedText = '转述记录｜desk.lamp＝蓝色台灯'
const neutralText = '当前没有可显示的相关记忆。'
const normalText = 'SYNTHETIC_NORMAL_ROUTER_RELAY_' + runId
const stub = 'Kairos member memory reply'
const requests = []
let bridgeError

const bridge = createServer(async (request, response) => {
  try {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true, connected: false }))
      return
    }
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/send')
    const token = (await readFile(join(dir, 'run', 'feishu-terminal-fixture.token'), 'utf8')).trim()
    assert(token.length === 64 && request.headers['x-kairos-token'] === token, 'Invalid local Feishu bridge credential.')
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString())
    requests.push(body)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: true, messageId: 'om_recall_fixture_' + requests.length, files: [] }))
  } catch (error) {
    bridgeError = error
    response.writeHead(500).end()
  }
})

async function launch(action) {
  const args = ['-NoProfile', '-File', 'scripts/kairos-dev.ps1', '-Action', action, '-Port', String(port), '-RuntimeName', runtime]
  if (action === 'Start') args.push('-MemoryFixturePort', String(bridge.address().port), '-DeviceFixture', '-TerminalFixture')
  const child = spawn('pwsh.exe', args, { windowsHide: true, stdio: 'inherit' })
  assert.equal((await once(child, 'exit'))[0], 0, 'Kairos dev ' + action)
}

async function post(path, headers, input, expected = 200) {
  const response = await fetch(base + path, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8_000),
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(input),
  })
  assert.equal(response.status, expected, path + ' ' + (input.command ?? ''))
  return response.json()
}

async function waitFor(read, label) {
  const deadline = Date.now() + 25_000
  do {
    if (bridgeError) throw bridgeError
    const result = await read()
    if (result) return result
    await delay(220)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

async function readSession() {
  const root = join(dir, 'home', 'sessions')
  const items = await readdir(root, { recursive: true, withFileTypes: true })
  const files = items.filter(item => item.isFile() && /\.jsonl(?:\.zstd)?$/u.test(item.name))
  if (!files.length) return ''
  return (await Promise.all(files.map(async file => {
    const bytes = await readFile(join(file.parentPath, file.name))
    if (!file.name.endsWith('.zstd')) return bytes.toString()
    // DSH appends independent frames and Node's zstd decoder consumes one frame per call.
    const frames = []
    for (let offset = 0; offset < bytes.length;) {
      const { buffer, engine } = zstdDecompressSync(bytes.subarray(offset), { info: true })
      assert(engine.bytesWritten > 0, 'Empty session archive frame')
      frames.push(buffer)
      offset += engine.bytesWritten
    }
    return Buffer.concat(frames).toString()
  }))).join('\n')
}

bridge.listen(0, '127.0.0.1')
await once(bridge, 'listening')
let started = false
let outbox
try {
  await launch('Start')
  started = true
  const credential = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  const command = async (command, body = {}) =>
    (await post(controlPath, { 'x-kairos-control-token': credential }, { command, ...body })).result
  async function pause(paused) {
    assert.deepEqual(await post('/orchestrator/api/executor/pause', { 'x-orchestrator-request': '1' }, { paused }), { paused })
  }
  const now = Date.now()
  await command('scope', { input: { id: scopeId, kind: 'household', timeZone: 'Asia/Hong_Kong' } })
  await command('person', { input: { scopeId, id: principalId, displayName: '小雨' } })
  await command('evidence', { input: { scopeId, id: 'recall-consent', externalId: 'recall-consent',
    sourceKey, kind: 'confirmation', receivedAt: now } })
  await command('evidence', { input: { scopeId, id: 'lamp-basis', externalId: 'lamp-basis', sourceKey, kind: 'message',
    receivedAt: now, occurredFrom: now - 1000, occurredTo: now - 999, payload: { text: rawNote },
    participants: [{ ref: principalId, personId: principalId, relation: 'data_subject' }] } })
  await command('claim', { purpose, input: {
    scopeId, id: 'lamp', revision: 1, subjectPersonId: principalId, predicate: 'desk.lamp', value: '蓝色台灯',
    origin: 'reported', state: 'asserted', recordedAt: now, evidence: [{ evidenceId: 'lamp-basis', stance: 'supports' }],
  } })
  await command('grant', { input: { scopeId, id: 'recall-reader', grantedByPersonId: principalId, subjectPersonId: principalId,
    granteeRef: 'person:' + principalId, purpose, operation: 'read', confirmationEvidenceId: 'recall-consent', validFrom: now,
    restrictions: { sourceKeys: [sourceKey] } } })
  await command('terminal-bind', { input: { scopeId, recipientId: principalId, channel: 'feishu-private', destination: sender } })
  await command('member-query-feishu-bind', { input: { conversation, sender, scopeId, principalId, purpose } })

  function incoming(label, overrides = {}) {
    return { id: 'om_recall_' + label + '_' + runId, conversation, sender, chat_type: 'p2p', message_type: 'text',
      capturedAt: new Date(Date.now() + 20).toISOString(), text: '查记忆：台灯', ...overrides }
  }
  async function spool(message) {
    const result = await writeInboxMessage(inbox, 'feishu', message)
    assert.equal(result.created, true)
    return result.file
  }
  async function waitAdmitted(messages) {
    await waitFor(async () => {
      const state = JSON.parse(await readFile(join(dir, 'data', 'state.json'), 'utf8'))
      return messages.every(message => state['kairos-inbox:admitted:feishu:' + message.id] === true)
    }, 'Feishu inbox admission')
  }

  outbox = new DatabaseSync(join(dir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  const receipts = () => outbox.prepare("SELECT value FROM outbox WHERE json_extract(value, '$.channel.source')=? ORDER BY rowid")
    .all('kairos-recall').map(row => JSON.parse(row.value))
  async function checkReceipt(index, expectedText) {
    const row = await waitFor(() => receipts()[index]?.status === 'sent' ? receipts()[index] : undefined, 'DSH recall receipt')
    assert.deepEqual(row.channel.address, { routeId: row.id })
    assert.equal(row.text, stub)
    assert.deepEqual(requests[index], { id: row.id, userId: sender, text: expectedText })
    return row.id
  }

  const direct = incoming('valid')
  const directFile = await spool(direct)
  const first = await checkReceipt(0, expectedText)
  const replay = await writeInboxMessage(inbox, 'feishu', direct)
  assert.deepEqual(replay, { file: directFile, created: false })
  // Replenish the identical spool entry to force the new poll to use durable message identity.
  await writeFile(directFile + '.next', JSON.stringify({ ...direct, source: 'feishu' }), { flag: 'wx' })
  await rename(directFile + '.next', directFile)
  const silent = [
    incoming('group', { chat_type: 'group', text: '查记忆：群聊回忆' }),
    incoming('stranger', { sender: 'ou_other_' + runId, text: '查记忆：其他成员' }),
    incoming('unbound', { conversation: 'oc_unbound_' + runId, text: '查记忆：未绑定会话' }),
    incoming('stale', { capturedAt: new Date(Date.now() - 6 * 60_000).toISOString(), text: '查记忆：历史消息' }),
  ]
  for (const message of silent) await spool(message)
  await waitAdmitted([direct, ...silent])
  assert.equal(receipts().length, 1)
  assert.equal(requests.length, 1)

  await pause(true)
  const pending = incoming('send-after-revocation')
  await spool(pending)
  const queued = await waitFor(() => receipts()[1]?.status === 'pending' ? receipts()[1] : undefined, 'pending private recall')
  assert.equal(queued.text, stub)
  assert.equal(requests.length, 1)
  await command('revoke', { scopeId, id: 'recall-reader' })
  await pause(false)
  const second = await checkReceipt(1, neutralText)
  assert.notEqual(first, second)

  const normal = incoming('normal', { text: normalText })
  await spool(normal)
  await waitFor(async () => {
    const state = JSON.parse(await readFile(join(dir, 'data', 'state.json'), 'utf8'))
    return state['kairos-inbox:seen:feishu:' + normal.id] === true
  }, 'ordinary Router relay state')
  const session = await waitFor(async () => {
    const text = await readSession()
    return text.includes(normalText) ? text : undefined
  }, 'ordinary Router relay as a positive control')
  for (const fragment of ['查记忆', expectedText, rawNote, '蓝色台灯']) assert(!session.includes(fragment))
  for (const row of receipts()) {
    const text = JSON.stringify(row)
    for (const fragment of ['查记忆', expectedText, neutralText, rawNote]) assert(!text.includes(fragment))
  }
  assert.equal(receipts().length, 2)
  assert.equal(requests.length, 2)
  console.log(JSON.stringify({ runtime, first, second, privateRecipient: true, oneReplyPerMessage: true,
    groupOtherUnboundStaleQuiet: true, rechecksReadAtSend: true, routerPayloadsExcluded: true, outboxRepliesOmitted: true }))
} finally {
  outbox?.close()
  try {
    if (started) await launch('Stop')
  } finally {
    bridge.closeAllConnections()
    await new Promise(resolve => bridge.close(resolve))
  }
}
