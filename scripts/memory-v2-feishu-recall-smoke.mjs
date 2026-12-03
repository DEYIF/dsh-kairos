import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'
import { writeInboxMessage } from './inbox-file.mjs'

const args = process.argv.slice(2)
const expectRollbackLeak = args[0] === '--expect-rollback-leak'
const rollbackPrivacy = args[0] === '--rollback-privacy' || expectRollbackLeak
assert(args.length === 0 || (args.length === 1 && (args[0] === '--manage-reminders' || rollbackPrivacy)),
  'Usage: node scripts/memory-v2-feishu-recall-smoke.mjs [--manage-reminders | --rollback-privacy | --expect-rollback-leak]')
const manageReminders = args.includes('--manage-reminders')

const runId = randomUUID().slice(0, 8)
const runtime = 'feishu-recall-' + runId
const dir = join('.tmp-dsh', runtime)
const port = rollbackPrivacy ? 3185 : 3184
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

async function launch(action, mode = 'active') {
  const args = ['-NoProfile', '-File', 'scripts/kairos-dev.ps1', '-Action', action, '-Port', String(port), '-RuntimeName', runtime]
  if (action === 'Start') args.push('-MemoryV2Mode', mode, '-MemoryFixturePort', String(bridge.address().port), '-DeviceFixture', '-TerminalFixture')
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
async function run() {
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
  await command('member-query-feishu-bind', { input: { conversation, sender, scopeId, principalId, purpose,
    ...(rollbackPrivacy && { manageReminders: true }) } })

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
  if (rollbackPrivacy) {
    await pause(true)
    const queuedBeforeRollback = incoming('queued-before-rollback')
    await spool(queuedBeforeRollback)
    const queued = await waitFor(() => receipts()[1]?.status === 'pending' && receipts()[1], 'existing recall queued for rollback')
    assert.deepEqual(queued.channel.address, { routeId: queued.id })
    assert.equal(queued.text, stub)
    await launch('Stop')
    started = false
    await launch('Start', 'legacy')
    started = true
    await pause(false)

    const query = '私聊保留词-' + runId
    const rollbackRequests = [incoming('during-rollback', { text: '查记忆：' + query }),
      incoming('notice-list-during-rollback', { text: '我的提醒' }),
      incoming('notice-pause-during-rollback', { text: '暂停提醒 abcdef1234' })]
    const ordinary = incoming('ordinary-during-rollback', { text: normalText })
    for (const message of [...rollbackRequests, ordinary]) await spool(message)
    const archive = await waitFor(async () => {
      const state = JSON.parse(await readFile(join(dir, 'data', 'state.json'), 'utf8'))
      const key = expectRollbackLeak ? 'seen' : 'private-recall'
      if (!rollbackRequests.every(message => state['kairos-inbox:' + key + ':feishu:' + message.id] === true)
        || state['kairos-inbox:seen:feishu:' + ordinary.id] !== true) return
      if (!expectRollbackLeak) {
        assert(rollbackRequests.every(message => state['kairos-inbox:seen:feishu:' + message.id] === undefined))
      }
      const text = await readSession()
      return text.includes(normalText) ? text : undefined
    }, 'legacy Router ordinary relay and persisted private route classification')
    for (const fragment of [query, '我的提醒', '暂停提醒 abcdef1234']) assert.equal(archive.includes(fragment), expectRollbackLeak)
    assert.equal(receipts().length, 2)
    assert.equal(requests.length, 1)
    await launch('Stop')
    started = false

    if (!expectRollbackLeak) {
      await launch('Start', 'shadow')
      started = true
      await waitFor(async () => {
        const state = JSON.parse(await readFile(join(dir, 'data', 'state.json'), 'utf8'))
        return state['kairos-inbox:admitted:feishu:' + ordinary.id] === true
      }, 'shadow admitted ordinary input without processing the suspended private commands')
      const shadowState = JSON.parse(await readFile(join(dir, 'data', 'state.json'), 'utf8'))
      assert(rollbackRequests.every(message => shadowState['kairos-inbox:admitted:feishu:' + message.id] === undefined))
      assert.equal(requests.length, 1)
      await launch('Stop')
      started = false

      await launch('Start')
      started = true
      await waitFor(() => receipts().length === 5 && receipts().every(row => row.status === 'sent'), 'private requests resume in active')
      assert.equal(requests.length, 5)
      assert.equal(new Set(requests.map(item => item.id)).size, 5)
      assert(requests.every(item => item.userId === sender))
      assert.equal(requests.find(item => item.id === queued.id)?.text, expectedText)
      assert.equal(requests.filter(item => item.text === neutralText).length, 1)
      const finalArchive = await readSession()
      for (const fragment of [query, '我的提醒', '暂停提醒 abcdef1234']) assert(!finalArchive.includes(fragment))
      assert(receipts().every(row => row.text === stub && Object.keys(row.channel.address).length === 1))
    }
    console.log(JSON.stringify({ runtime, port, legacyArchiveContainedPrivateCommands: expectRollbackLeak,
      legacyOrdinaryRelayed: true, privateEffectsDuringRollback: 0, privateReceiptsAfterRestore: expectRollbackLeak ? null : receipts().length }))
    return
  }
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

  async function memberReminderSmoke() {
    const member = { conversation, sender, scopeId, principalId, purpose, manageReminders: true }
    const sibling = { ...member, conversation: 'oc_sibling_' + runId, sender: 'ou_sibling_' + runId,
      principalId: 'sibling-member' }
    const recallOnly = { ...member, conversation: 'oc_readonly_' + runId, manageReminders: false }
    const own = { id: 'fixture-own-clock', title: '本人的合成提醒', basisId: 'own-reminder-basis', recipientId: principalId }
    const hidden = { id: 'fixture-hidden-clock', title: '没有读取授权的合成标题', basisId: 'hidden-reminder-basis', recipientId: principalId }
    const other = { id: 'fixture-sibling-clock', title: '另一成员的合成提醒', basisId: 'sibling-reminder-basis', recipientId: sibling.principalId }
    const codeFor = (target, recipient = principalId) => createHash('sha256')
      .update(JSON.stringify([scopeId, recipient, purpose, target.id])).digest('hex').slice(0, 10)
    const ownCode = codeFor(own)
    const hiddenCode = codeFor(hidden)
    const otherCode = codeFor(other, sibling.principalId)
    const pauseText = '暂停提醒 ' + ownCode
    const resumeText = '恢复提醒 ' + ownCode
    const collectedReplies = []

    const readReceipt = outbox.prepare('SELECT value FROM outbox WHERE id=?')
    const receiptFor = id => {
      const row = readReceipt.get(id)
      return row && JSON.parse(row.value)
    }
    const memberRequestId = message => 'kairos-recall:' + createHash('sha256')
      .update(JSON.stringify(['feishu', message.id])).digest('hex')
    async function expectReply(message, expectedSender, match) {
      const id = memberRequestId(message)
      const row = await waitFor(() => receiptFor(id)?.status === 'sent' && receiptFor(id), 'private Feishu reminder reply')
      assert.equal(row.channel.source, 'kairos-recall')
      assert.deepEqual(row.channel.address, { routeId: row.id })
      assert.equal(row.text, stub)
      const sent = requests.filter(item => item.id === id)
      assert.equal(sent.length, 1)
      assert.equal(sent[0].userId, expectedSender)
      match(sent[0].text)
      collectedReplies.push(sent[0].text)
      return sent[0].text
    }

    const t = Date.now()
    await command('person', { input: { scopeId, id: sibling.principalId } })
    await command('terminal-bind', { input: { scopeId, recipientId: sibling.principalId, channel: 'feishu-private',
      destination: sibling.sender } })
    for (const binding of [member, sibling, recallOnly]) await command('member-query-feishu-bind', { input: binding })
    for (const fixture of [own, hidden, other]) {
      await command('evidence', { input: { scopeId, id: fixture.basisId, externalId: fixture.basisId,
        sourceKey: fixture === hidden ? 'unapproved-reminder-basis' : sourceKey, kind: 'message', receivedAt: t,
        payload: { text: rawNote }, participants: [{ ref: fixture.recipientId, personId: fixture.recipientId, relation: 'speaker' }] } })
    }
    await command('grant', { input: { scopeId, id: 'read-own-reminder-basis', grantedByPersonId: principalId, subjectPersonId: principalId,
      granteeRef: 'person:' + principalId, purpose, operation: 'read', confirmationEvidenceId: own.basisId, validFrom: t,
      restrictions: { sourceKeys: [sourceKey], kinds: ['message'] } } })
    await command('grant', { input: { scopeId, id: 'deliver-own-reminder', grantedByPersonId: principalId, subjectPersonId: principalId,
      granteeRef: 'kairos', purpose, operation: 'deliver', confirmationEvidenceId: own.basisId, validFrom: t,
      restrictions: { channels: ['local-file'] } } })
    async function putReminder(fixture, dueAt) {
      await command('intent', { input: { rule: { scope_id: scopeId, id: fixture.id, source: 'explicit_request',
        due_at: dueAt, valid_until: dueAt + 120_000 }, recipientId: fixture.recipientId, basisEvidenceId: fixture.basisId,
        channel: 'local-file', revision: 1, state: 'active', text: fixture.title, purpose } })
    }
    await putReminder(hidden, t + 120_000)
    await putReminder(other, t + 120_000)

    const loginLog = await readFile(join(dir, 'run', 'server.out.log'), 'utf8')
    const launchUrl = loginLog.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/gu)?.findLast(value => new URL(value).origin === base)
    assert(launchUrl, 'Expected a login link for the temporary DSH profile')
    const bootstrap = await fetch(launchUrl, { redirect: 'manual', signal: AbortSignal.timeout(8_000) })
    assert.equal(bootstrap.status, 303)
    assert.equal(new URL(bootstrap.headers.get('location') ?? '', base).href, base + '/')
    const cookie = bootstrap.headers.getSetCookie().find(value => /;\s*HttpOnly(?:;|$)/iu.test(value))?.split(';', 1)[0]
    await bootstrap.text()
    assert(cookie)
    const ownerPanel = input => post('/kairos/api/memory-v2/panel',
      { cookie, origin: base, 'x-kairos-panel-request': '1' }, input).then(result => result.result)
    const memory = new DatabaseSync(join(dir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
    const mute = memory.prepare('SELECT muted FROM v2_notice_recipient_mute WHERE scope_id=? AND purpose=? AND recipient_id=? AND intent_id=?')
    const muteState = (fixture = own) => mute.get(scopeId, purpose, fixture.recipientId, fixture.id)?.muted
    try {
      await pause(true)
      await putReminder(own, Date.now())
      const pending = await waitFor(async () => (await command('actions', { scopeId })).find(item =>
        item.action.intentId === own.id && item.status === 'submitted' && receiptFor(item.action.id)?.status === 'pending'),
      'own reminder in the DSH Outbox')
      const list = incoming('member-list', { text: '我的提醒' })
      await spool(list)
      const unauthorized = [
        incoming('member-group-pause', { text: pauseText, chat_type: 'group' }),
        incoming('member-wrong-sender-pause', { text: pauseText, sender: sibling.sender }),
        incoming('member-no-opt-in-pause', { text: pauseText, conversation: recallOnly.conversation }),
      ]
      for (const message of unauthorized) await spool(message)
      const siblingPause = incoming('member-sibling-pause', { text: pauseText, conversation: sibling.conversation, sender: sibling.sender })
      await spool(siblingPause)
      await waitAdmitted([list, siblingPause, ...unauthorized])
      assert.equal(muteState(), undefined)
      assert.equal(muteState(other), undefined)
      assert.equal(receiptFor(pending.action.id)?.status, 'pending')
      for (const message of unauthorized) assert.equal(receiptFor(memberRequestId(message)), undefined)

      const muted = incoming('member-own-pause', { text: pauseText })
      const mutedFile = await spool(muted)
      await waitAdmitted([muted])
      assert.equal(muteState(), 1)
      assert.equal(receiptFor(pending.action.id), undefined)
      assert.equal((await command('actions', { scopeId })).find(item => item.action.id === pending.action.id)?.status, 'canceled')
      await pause(false)
      await expectReply(list, sender, text => {
        assert(text.split('\n').some(line => line.includes(ownCode) && line.includes(own.title) && line.includes('已暂停接收')))
        assert(text.split('\n').some(line => line.includes(hiddenCode)))
        for (const secret of [hidden.title, other.title, otherCode, rawNote]) assert(!text.includes(secret))
      })
      await expectReply(siblingPause, sibling.sender, text => assert.equal(text, '未找到可管理的提醒。'))
      await expectReply(muted, sender, text => assert.equal(text, '已暂停提醒 ' + ownCode + '。'))

      const paused = await ownerPanel({ command: 'intent-state', scopeId, id: own.id, revision: 1, state: 'paused' })
      assert.equal(paused.state, 'paused')
      const resumed = incoming('member-own-resume', { text: resumeText })
      await spool(resumed)
      await expectReply(resumed, sender, text => assert.equal(text, '已恢复接收提醒 ' + ownCode + '。规则仍处于暂停状态。'))
      assert.equal(muteState(), 0)
      await writeFile(mutedFile + '.replay', JSON.stringify({ ...muted, source: 'feishu' }), { flag: 'wx' })
      await rename(mutedFile + '.replay', mutedFile)
      const staleAt = Date.parse(resumed.capturedAt) - 1
      assert(staleAt > Date.parse(muted.capturedAt), 'Late-arriving command must be newer than the original pause and older than the resume')
      const latePause = incoming('member-late-pause', { text: pauseText, capturedAt: new Date(staleAt).toISOString() })
      await spool(latePause)
      await expectReply(latePause, sender, text => assert.equal(text, '提醒设置未变更。当前接收偏好为接收。'))
      assert.equal(muteState(), 0)
      const listAfter = incoming('member-list-after-replay', { text: '我的提醒' })
      await spool(listAfter)
      await expectReply(listAfter, sender, text => assert(text.split('\n').some(line => line.includes(ownCode) && line.includes('规则已暂停'))))
      assert.equal(muteState(), 0)
      assert.equal(requests.filter(item => item.id === memberRequestId(muted)).length, 1)
      const ownAfter = (await ownerPanel({ command: 'overview', scopeId })).intents.find(intent => intent.id === own.id)
      assert.equal(ownAfter.state, 'paused')
      assert.equal(ownAfter.revision, 2)
      assert.equal(receiptFor(pending.action.id), undefined)
      assert.equal((await command('actions', { scopeId })).length, 1)
      assert.equal(receipts().length, 8)
      assert.equal(requests.length, 8)
      return { withdrawn: pending.action.id, memberReplayIgnored: true, lateOlderPauseIgnored: true, ownerStillPaused: true,
        labels: collectedReplies, hiddenTitles: [own.title, hidden.title, other.title], commandText: [pauseText, resumeText] }
    } finally {
      memory.close()
      await pause(false)
    }
  }

  assert.equal(receipts().length, 2)
  assert.equal(requests.length, 2)
  const reminders = manageReminders ? await memberReminderSmoke() : undefined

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
  const reminderSecrets = reminders ? ['我的提醒', ...reminders.labels, ...reminders.hiddenTitles, ...reminders.commandText] : []
  for (const fragment of ['查记忆', expectedText, rawNote, '蓝色台灯', ...reminderSecrets]) assert(!session.includes(fragment))
  for (const row of receipts()) {
    const text = JSON.stringify(row)
    for (const fragment of ['查记忆', expectedText, neutralText, rawNote, ...reminderSecrets]) assert(!text.includes(fragment))
  }
  console.log(JSON.stringify({ runtime, first, second, privateRecipient: true, oneReplyPerMessage: true,
    groupOtherUnboundStaleQuiet: true, rechecksReadAtSend: true, routerPayloadsExcluded: true, outboxRepliesOmitted: true,
    ...(reminders && { memberReminders: { withdrawn: reminders.withdrawn, memberReplayIgnored: reminders.memberReplayIgnored,
      lateOlderPauseIgnored: reminders.lateOlderPauseIgnored, ownerStillPaused: reminders.ownerStillPaused } }) }))
}

try {
  await run()
} finally {
  outbox?.close()
  try {
    if (started) await launch('Stop')
  } finally {
    bridge.closeAllConnections()
    await new Promise(resolve => bridge.close(resolve))
  }
}
