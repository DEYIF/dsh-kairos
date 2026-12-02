import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const texts = {
  feishu: '飞书终端测试提醒。',
  unconfirmed: '飞书回执不完整测试提醒。',
  esp32: 'ESP32 终端测试提醒。',
}

export function createTerminalFixture(devDir) {
  const requests = []
  return {
    requests,
    async handle(req, res, readJson) {
      if (req.method !== 'POST' || !['/send', '/say'].includes(req.url)) return false
      const transport = req.url === '/send' ? 'feishu' : 'esp32'
      const token = (await readFile(join(devDir, 'run', `${transport}-terminal-fixture.token`), 'utf8')).trim()
      assert(token.length === 64 && req.headers['x-kairos-token'] === token, 'Invalid terminal fixture credentials.')
      const body = await readJson(req)
      requests.push({ transport, body })
      assert.match(body.id, /^kairos-v2:[a-f0-9]{64}$/u)
      const receipt = transport === 'esp32' ? { status: 'played' } : {
        ok: true, files: [],
        ...(body.text === texts.unconfirmed ? {} : { messageId: 'fixture-feishu-message' }),
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(receipt))
      return true
    },
  }
}

function sqliteRow(filename, sql, id) {
  const db = new DatabaseSync(filename, { readOnly: true })
  try {
    return db.prepare(sql).get(id)
  } finally {
    db.close()
  }
}

export async function terminalSmoke({ command, devDir, deviceId, runId, waitFor, terminalFixture }) {
  const scopeId = `terminal-fixture-${runId}`
  const recipientId = 'terminal-member'
  const feishuId = `ou_terminal${runId}`
  const basisEvidenceId = 'fixture-confirmation'
  const purpose = 'terminal-smoke'
  const now = Date.now()
  await command('scope', { input: { id: scopeId, kind: 'personal', timeZone: 'Asia/Hong_Kong' } })
  await command('person', { input: { scopeId, id: recipientId, displayName: 'Terminal member fixture' } })
  await command('evidence', { input: { scopeId, id: basisEvidenceId, sourceKey: 'terminal-fixture',
    externalId: basisEvidenceId, kind: 'consent', receivedAt: now } })

  async function bind(channel, destination) {
    const terminal = await command('terminal-bind', { input: { scopeId, recipientId, channel, destination } })
    assert.equal(terminal.active, true)
    await command('grant', { input: { scopeId, id: `grant-${channel}`, grantedByPersonId: recipientId,
      subjectPersonId: recipientId, granteeRef: 'kairos', purpose, operation: 'deliver',
      confirmationEvidenceId: basisEvidenceId, validFrom: now,
      restrictions: { channels: [channel], routeIds: [terminal.id] } } })
    return { id: terminal.id, revision: terminal.revision }
  }

  const feishu = await bind('feishu-private', feishuId)
  const esp32 = await bind('esp32', deviceId)
  const dshDb = join(devDir, 'superagent', 'orchestrator.sqlite')
  const memoryDb = join(devDir, 'data', 'memory-v2', 'kairos.sqlite')
  const feishuJournal = actionId => join(devDir, 'data', 'work', 'kairos-feishu',
    createHash('sha256').update(actionId).digest('hex'))

  async function deliver(id, channel, terminal, text, expectedStatus) {
    const dueAt = Date.now()
    const input = { rule: { id, scope_id: scopeId, source: 'explicit_request', due_at: dueAt,
      valid_until: dueAt + 120_000 }, basisEvidenceId, recipientId, purpose, text, channel, revision: 1, state: 'active' }
    assert.deepEqual(await command('intent', { input }), { id })
    const action = await waitFor(async () => {
      const actions = await command('actions', { scopeId })
      return actions.find(row => row.action.intentId === id && row.status === expectedStatus)?.action
    }, `${channel} ${expectedStatus} action`)
    assert.deepEqual(action.terminal, terminal)
    assert.equal(action.channel, channel)
    assert.equal(action.recipientId, recipientId)

    const confirmed = expectedStatus === 'sent'
    const row = await waitFor(() => {
      const receipt = sqliteRow(dshDb, `SELECT json_extract(value, '$.status') AS status,
        json_extract(value, '$.channel.source') AS source, json_extract(value, '$.dropped.reason') AS reason
        FROM outbox WHERE id = ?`, action.id)
      return receipt && receipt.status !== 'pending' ? receipt : undefined
    }, `${channel} DSH receipt`)
    assert.equal(row.source, 'kairos-action')
    assert.equal(row.status, confirmed ? 'sent' : 'dropped')
    assert.equal(row.reason, confirmed ? null : 'channelGone')
    const status = sqliteRow(memoryDb, 'SELECT status, terminal_uncertain FROM v2_notice_action WHERE id = ?', action.id)
    assert.equal(status.status, expectedStatus)
    assert.equal(status.terminal_uncertain, confirmed ? 0 : 1)
    return { action, input, receipt: row.status }
  }

  const feishuResult = await deliver('known-feishu', 'feishu-private', feishu, texts.feishu, 'sent')
  const unknown = await deliver('unknown-feishu', 'feishu-private', feishu, texts.unconfirmed, 'unknown')
  // Replay the same explicit intent before another DSH delivery cycle.
  assert.deepEqual(await command('intent', { input: unknown.input }), { id: unknown.input.rule.id })
  const esp32Result = await deliver('known-esp32', 'esp32', esp32, texts.esp32, 'sent')

  const observed = terminalFixture.requests
  assert.equal(observed.length, 3)
  assert.deepEqual(observed.slice(0, 2), [feishuResult, unknown].map(({ action }) => ({
    transport: 'feishu', body: { id: action.id, userId: feishuId, text: action.text },
  })))
  const { transport, body } = observed[2]
  assert.equal(transport, 'esp32')
  const expiresAt = Date.parse(body.expiresAt)
  assert(expiresAt > esp32Result.input.rule.due_at && expiresAt <= esp32Result.input.rule.valid_until)
  assert.deepEqual(body, { id: esp32Result.action.id, device: deviceId, text: texts.esp32,
    expiresAt: new Date(expiresAt).toISOString() })

  assert.equal(await readFile(join(feishuJournal(feishuResult.action.id), 'receipt.json'), 'utf8'), '"sent"')
  await access(join(feishuJournal(unknown.action.id), 'attempt.json'))
  await assert.rejects(access(join(feishuJournal(unknown.action.id), 'receipt.json')), { code: 'ENOENT' })
  const actions = await command('actions', { scopeId })
  assert.equal(actions.length, 3)
  assert.equal(actions.find(item => item.action.id === unknown.action.id)?.status, 'unknown')

  console.log(JSON.stringify({ scopeId, feishu: { id: feishuResult.action.id, outbox: feishuResult.receipt },
    esp32: { id: esp32Result.action.id, outbox: esp32Result.receipt },
    unconfirmedFeishu: { id: unknown.action.id, action: 'unknown', outbox: unknown.receipt, attempts: 1 },
    terminalRequests: observed.length }, null, 2))
}
