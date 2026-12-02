import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const launch = join(repo, 'scripts', 'kairos-dev.ps1')
const args = process.argv.slice(2)
assert(args.every(arg => arg === '--voice'), 'Usage: node scripts/memory-v2-native-smoke.mjs [--voice]')
const withVoice = args.includes('--voice')
const runId = randomUUID().slice(0, 8)
const runtimeName = `native-smoke-${runId}`
const devDir = join(repo, '.tmp-dsh', runtimeName)
const port = 3184
const base = `http://127.0.0.1:${port}`
const controlUrl = `${base}/kairos/api/memory-v2`
const modelName = 'kairos-memory-fixture'
const sourceKey = 'fixture-inbox'
const voiceSourceKey = 'fixture-esp32'
const purpose = 'native-smoke'
const speaker = 'fixture-member'
const chat = `oc_native${runId}`
const sender = `ou_native${runId}`
const addressedText = '请根据我发这条消息的时间提醒我喝水。'
const ambientText = '我打算喝水，过会儿想起来就好。'
const noticeText = '提醒你喝水。'
const voiceText = '今天喝水以后睡得更好。'
const voicePredicate = 'fixture.hydration_with_sleep'
const deviceId = `fixture-esp32-${runId}`
const observedRequests = []
let deviceHealthRequests = 0

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 128_000) throw new Error('Fixture request exceeds its size limit.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function candidatesFor(excerpt) {
  if (excerpt.text === voiceText) {
    assert.equal(excerpt.kind, 'asr')
    assert.equal(excerpt.speakerPersonId, speaker)
    assert.equal(excerpt.timeOrigin.kind, 'observation')
    assert(Number.isSafeInteger(excerpt.occurredAt), 'Voice should carry the gateway timestamp.')
    return { intents: [], facts: [{ evidenceIds: [excerpt.id], personId: speaker,
      key: voicePredicate, value: true, truth: true, origin: 'reported' }] }
  }
  const isAddressed = excerpt.text === addressedText
  const isAmbient = excerpt.text === ambientText
  assert(isAddressed || isAmbient, 'Fixture accepts only the synthetic texts from this run.')
  assert.equal(excerpt.kind, 'message')
  assert.equal(excerpt.speakerPersonId, speaker)
  assert.equal(excerpt.timeOrigin.kind, 'message')
  assert(Number.isSafeInteger(excerpt.occurredAt), 'Native Inbox should carry its original timestamp.')
  // The model proposes the same reminder for both. The adapter must distinguish their addressing.
  return { facts: [], intents: [{
    evidenceIds: [excerpt.id],
    actor: null,
    recipientPersonId: speaker,
    when: [],
    exceptions: [],
    time: { kind: 'after_source', minutes: 0, origin: excerpt.timeOrigin },
    message: noticeText,
  }] }
}

const fixture = createServer(async (req, res) => {
  try {
    if (withVoice && req.method === 'GET' && req.url === '/health') {
      deviceHealthRequests++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ connected: true, autonomous: false, deviceId }))
      return
    }
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, undefined, 'The dev launcher must discard ambient model credentials.')
    const body = await readJson(req)
    assert.equal(body.model, modelName)
    assert.equal(body.response_format.type, 'json_object')
    const request = JSON.parse(body.messages.find(message => message.role === 'user').content)
    assert.equal(request.evidence.length, 1)
    assert.deepEqual(request.people.map(person => person.id), [speaker])
    const excerpt = request.evidence[0]
    const candidates = candidatesFor(excerpt)
    observedRequests.push(excerpt)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(candidates) } }] }))
  } catch (error) {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: String(error) }))
  }
})

async function runLauncher(action, modelPort) {
  const args = ['-NoProfile', '-File', launch, '-Action', action, '-Port', String(port), '-RuntimeName', runtimeName]
  if (modelPort) args.push('-MemoryFixturePort', String(modelPort))
  if (withVoice && modelPort) args.push('-DeviceFixture')
  const child = spawn('pwsh.exe', args, { cwd: repo, windowsHide: true, stdio: 'inherit' })
  const [exitCode] = await once(child, 'exit')
  if (exitCode !== 0) throw new Error(`Kairos Dev launcher exited with code ${exitCode}.`)
}

async function verifySources() {
  const response = await fetch(`${base}/orchestrator/api/settings`, { headers: { 'x-orchestrator-request': '1' } })
  assert.equal(response.status, 200)
  const { sources } = await response.json()
  assert.equal(sources.find(source => source.id === 'kairos-inbox')?.value.enabled, true)
  assert.equal(sources.find(source => source.id === 'kairos-action')?.value.enabled, true)
  assert(sources.every(source => !['feishu', 'github'].includes(source.id)))
  assert.equal(sources.some(source => source.id === 'kairos-esp32'), withVoice)
}

async function writeInbox({ id, senderId = sender, chatType, text, occurredAt }) {
  const dir = join(devDir, 'data', 'kairos-inbox', 'feishu')
  const target = join(dir, `${id}.json`)
  const temporary = join(dir, `${id}.pending`)
  await mkdir(dir, { recursive: true })
  await writeFile(temporary, JSON.stringify({
    source: 'feishu', id, conversation: chat, sender: senderId,
    capturedAt: new Date(occurredAt).toISOString(), chat_type: chatType, text,
  }), { encoding: 'utf8', flag: 'wx' })
  await rename(temporary, target)
}

async function waitFor(check, label) {
  const deadline = Date.now() + 25_000
  do {
    const value = await check()
    if (value !== undefined) return value
    await delay(300)
  } while (Date.now() < deadline)
  throw new Error(`Timed out while waiting for ${label}.`)
}

function verifyOutbox(id) {
  const db = new DatabaseSync(join(devDir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  try {
    const items = db.prepare("SELECT json_extract(value, '$.status') AS status, json_extract(value, '$.channel.source') AS source FROM outbox WHERE id = ?").all(id)
    assert.equal(items.length, 1)
    assert.equal(items[0].status, 'sent')
    assert.equal(items[0].source, 'kairos-action')
  } finally {
    db.close()
  }
}

function projectedIntents(excerpt, scopeId) {
  const db = new DatabaseSync(join(devDir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  try {
    const projection = db.prepare('SELECT intents_json FROM v2_evidence_projection WHERE scope_id = ? AND evidence_id = ? AND purpose = ?')
      .get(scopeId, excerpt.id, purpose)
    return projection?.intents_json == null ? undefined : JSON.parse(projection.intents_json)
  } finally {
    db.close()
  }
}

async function verifyDelivery(id, scopeId) {
  const dir = join(devDir, 'data', 'memory-v2', 'deliveries')
  const filenames = (await readdir(dir)).filter(file => file.endsWith('.json'))
  assert.equal(filenames.length, 1)
  const deliveryPath = join(dir, filenames[0])
  const delivery = JSON.parse(await readFile(deliveryPath, 'utf8'))
  assert.deepEqual(delivery, { id, scopeId, recipientId: speaker, text: noticeText })
  return deliveryPath
}

async function verifyVoice(command, grant, scopeId, timeZone) {
  await waitFor(() => deviceHealthRequests > 0 || undefined, 'isolated ESP32 health poll')
  await grant('remember', { sourceKeys: [voiceSourceKey], kinds: ['asr'] }, 'voice-remember')
  await command('native-bind', { input: {
    source: 'esp32-voice', endpointId: deviceId, sourceKey: voiceSourceKey, scopeId, timeZone, purpose,
    devicePersonId: speaker,
  } })
  const path = `${base}/kairos/api/esp32/utterance`
  const token = (await readFile(join(devDir, 'run', 'esp32-fixture.token'), 'utf8')).trim()
  const recordedAt = Date.now()
  const body = JSON.stringify({ deviceId, requestId: `voice-${runId}`, turnId: `voice-${runId}`,
    at: new Date(recordedAt).toISOString(), text: voiceText })
  const headers = { 'content-type': 'application/json' }
  assert.equal((await fetch(path, { method: 'POST', headers, body })).status, 401)

  const send = () => fetch(path, { method: 'POST', headers: { ...headers, 'x-kairos-token': token }, body })
  const accepted = await send()
  assert.equal(accepted.status, 200)
  const first = await accepted.json()
  assert.equal(first.status, 'accepted')
  const replay = await send()
  assert.equal(replay.status, 200)
  assert.deepEqual(await replay.json(), { status: 'duplicate', observationId: first.observationId })

  const claim = await waitFor(async () => (await command('claims', { scopeId })).find(item =>
    item.predicate === voicePredicate), 'native ESP32 transcript claim')
  assert.equal(claim.subjectPersonId, speaker)
  assert.equal(claim.perspectivePersonId, speaker)
  assert.equal(claim.origin, 'reported')
  const requests = observedRequests.filter(excerpt => excerpt.text === voiceText)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].occurredAt, recordedAt)
  assert.equal(claim.evidence[0].evidenceId, requests[0].id)
  return { observationId: first.observationId, claimId: claim.id, recordedAt }
}

async function smoke() {
  await verifySources()
  const denied = await fetch(controlUrl)
  assert.equal(denied.status, 401)
  const token = (await readFile(join(devDir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  const headers = { 'x-kairos-control-token': token, 'content-type': 'application/json' }
  const initialized = await fetch(controlUrl, { headers })
  assert.equal((await initialized.json()).mode, 'active')

  async function command(command, content) {
    const response = await fetch(controlUrl, {
      method: 'POST', headers, body: JSON.stringify({ command, ...content }),
      signal: AbortSignal.timeout(8_000),
    })
    const body = await response.json()
    if (!response.ok) throw new Error(`${command} returned HTTP ${response.status}: ${body.error}`)
    return body.result
  }

  const scopeId = `native-office-${runId}`
  const timeZone = 'Asia/Hong_Kong'
  const evidenceId = 'fixture-grant-confirmation'
  const now = Date.now()
  await command('scope', { input: { id: scopeId, kind: 'personal', timeZone } })
  await command('person', { input: { scopeId, id: speaker, displayName: 'Development fixture' } })
  await command('evidence', { input: {
    scopeId, id: evidenceId, sourceKey: 'fixture-control', externalId: evidenceId, kind: 'consent', receivedAt: now,
  } })
  async function grant(operation, restrictions, id = operation) {
    await command('grant', { input: {
      scopeId, id: `fixture-${id}`, grantedByPersonId: speaker, subjectPersonId: speaker,
      granteeRef: 'kairos', purpose, operation, confirmationEvidenceId: evidenceId, validFrom: now, restrictions,
    } })
  }
  await grant('remember', { sourceKeys: [sourceKey], kinds: ['message'] })
  await grant('deliver', { channels: ['local-file'], sourceKeys: [sourceKey] })
  await command('native-bind', { input: {
    source: 'inbox', endpointId: chat, sourceKey, scopeId, timeZone, purpose,
    peopleBySender: { [sender]: speaker }, addressedReminders: { [speaker]: 'local-file' },
  } })

  const capturedAt = Date.now()
  const addressed = { id: `om_addressed${runId}`, chatType: 'p2p', text: addressedText, occurredAt: capturedAt }
  await writeInbox(addressed)
  const sent = await waitFor(async () => {
    const actions = await command('actions', { scopeId })
    assert(actions.length <= 1, 'A single direct request produced multiple actions.')
    return actions.find(item => item.status === 'sent')
  }, 'native Inbox reminder')
  verifyOutbox(sent.action.id)
  assert.equal(observedRequests.find(excerpt => excerpt.text === addressedText)?.occurredAt, capturedAt)
  const delivered = await verifyDelivery(sent.action.id, scopeId)

  await writeInbox(addressed)
  await writeInbox({ id: `om_ambient${runId}`, chatType: 'group', text: ambientText, occurredAt: Date.now() })
  const ambient = await waitFor(() => observedRequests.find(excerpt => excerpt.text === ambientText), 'ambient Inbox inference')
  const ambientIntents = await waitFor(() => projectedIntents(ambient, scopeId), 'ambient Inbox projection commit')
  assert.equal(ambientIntents.length, 1)
  assert.equal(ambientIntents[0].state, 'proposed')
  const voice = withVoice ? await verifyVoice(command, grant, scopeId, timeZone) : undefined
  assert.equal(observedRequests.filter(excerpt => excerpt.text === addressedText).length, 1)
  assert.equal((await command('actions', { scopeId })).length, 1)
  await verifyDelivery(sent.action.id, scopeId)
  console.log(JSON.stringify({ scopeId, actionId: sent.action.id, capturedAt, delivered, modelCalls: observedRequests.length, outbox: 'sent', voice }, null, 2))
}

fixture.listen(0, '127.0.0.1')
try {
  await once(fixture, 'listening')
  await runLauncher('Start', fixture.address().port)
  await smoke()
} finally {
  try {
    await runLauncher('Stop')
  } finally {
    await new Promise((resolve, reject) => fixture.close(error => error ? reject(error) : resolve()))
  }
}
