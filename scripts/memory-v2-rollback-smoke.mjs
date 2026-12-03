import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import WebSocket from 'ws'

const nativeShadow = process.argv.length === 3 && process.argv[2] === '--native-shadow'
const legacyWorkAfterRollback = process.argv.length === 3 && process.argv[2] === '--legacy-work-after-rollback'
const legacyWork = (process.argv.length === 3 && process.argv[2] === '--legacy-work') || legacyWorkAfterRollback
const legacyReminderReschedule = process.argv.length === 3 && process.argv[2] === '--legacy-reminder-reschedule'
const legacyAvailability = process.argv.length === 3 && process.argv[2] === '--legacy-availability'
const legacyReminderLostAck = process.argv.length === 3 && process.argv[2] === '--legacy-reminder-lost-ack'
const legacyEventDelete = process.argv.length === 3 && process.argv[2] === '--legacy-event-delete'
const expectStaleDevicePlayback = process.argv.length === 3 && process.argv[2] === '--expect-stale-device-playback'
const legacyDeviceCorrection = (process.argv.length === 3 && process.argv[2] === '--legacy-device-correction') || expectStaleDevicePlayback
const expectStaleFeishuDelivery = process.argv.length === 3 && process.argv[2] === '--expect-stale-feishu-delivery'
const legacyFeishuCorrection = (process.argv.length === 3 && process.argv[2] === '--legacy-feishu-correction') || expectStaleFeishuDelivery
const legacyTest = legacyWork || legacyReminderReschedule || legacyAvailability || legacyReminderLostAck || legacyEventDelete
  || legacyDeviceCorrection || legacyFeishuCorrection
assert(process.argv.length === 2 || nativeShadow || legacyTest,
  'Usage: node scripts/memory-v2-rollback-smoke.mjs [--native-shadow | --legacy-work | --legacy-work-after-rollback'
  + ' | --legacy-reminder-reschedule | --legacy-availability | --legacy-reminder-lost-ack | --legacy-event-delete'
  + ' | --legacy-device-correction | --expect-stale-device-playback | --legacy-feishu-correction | --expect-stale-feishu-delivery]')
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const runtimeName = 'rollback-smoke-' + randomUUID().slice(0, 8)
const dir = join(repo, '.tmp-dsh', runtimeName)
const dataDir = join(dir, 'data')
const dshFile = join(dir, 'superagent', 'orchestrator.sqlite')
const memoryFile = join(dataDir, 'memory-v2', 'kairos.sqlite')
const port = legacyTest ? 3185 : 3184
const gatewayPort = 19275
const gatewayWssPort = 19276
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
const originalRoom = { source: 'kairos-inbox', thread: 'oc_fixture_work', address: { chatId: 'oc_fixture_work' } }
const correctionRoom = { source: 'kairos-inbox', thread: 'oc_fixture_correction', address: { chatId: 'oc_fixture_correction' } }
const workerDir = join(dir, 'fixture-worker')
const reportText = '旧工单私聊完成件。'
const attachmentName = 'approved.md'
const attachmentText = '# Synthetic review notes from the existing Worker'
const peerReceiptPath = join(dir, 'fixture-private-terminal.json')
let acceptedWithoutAck = false
let firstResponseLost = false

// Keep the only transport in this rehearsal on an ephemeral loopback listener.
const transport = createServer(async (request, response) => {
  try {
    if (legacyWork && request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"connected":false}')
      return
    }
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/send')
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'))
    if (legacyFeishuCorrection) {
      assert.deepEqual(Object.keys(body).sort(), ['chatId', 'id', 'text'])
      assert.equal(body.chatId, correctionRoom.address.chatId)
    } else {
      assert.deepEqual(Object.keys(body).sort(), legacyWork ? ['files', 'id', 'text', 'userId'] : ['id', 'text', 'userId'])
      assert.equal(body.userId, userId)
    }
    prepared.push(body)
    if (legacyReminderLostAck) {
      if (prepared.length === 1) {
        response.once('close', () => { firstResponseLost = !response.writableEnded })
        await writeFile(peerReceiptPath, JSON.stringify(body), { flag: 'wx' })
        acceptedWithoutAck = true
        return
      }
      const accepted = JSON.parse(await readFile(peerReceiptPath, 'utf8'))
      assert.deepEqual(body, accepted, 'The same delivery ID and payload must reach the idempotent terminal')
    }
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
    import { EventStore } from './src/events.ts'
    import { UnitStore } from './src/units.ts'
    import { MemoryGateway } from './src/memory.ts'
    import { reminderOutboundId, reminderText } from './src/source.ts'
    import { AvailabilityStore } from './src/availability.ts'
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
      const state = new JsonState(input.stateFile)
      const store = new FactStore(state)
      if (operation === 'seed') {
        const dueAt = new Date(Date.now() + 600_000).toISOString()
        const facts = ['已接管测试提醒', '普通旧测试提醒'].map(subject => store.record({
          subject, text: subject, dueAt, kind: 'schedule', timing: 'hard', delivery: 'notify',
          audience: 'owner_private', channel: input.channel,
        }))
        console.log(JSON.stringify(facts.map(fact => fact.id)))
      } else if (operation === 'seed-work') {
        const fact = store.record({ subject: '合成评审工单', text: '整理评审事项', kind: 'schedule', timing: 'hard',
          delivery: 'ticket', dueAt: new Date(Date.now() - 1000).toISOString(), channel: input.channel, reportId: 'fixture-report' })
        console.log(JSON.stringify(fact.id))
      } else if (operation === 'set-due') {
        const dueAt = new Date(Date.now() + 50_000).toISOString()
        for (const id of input.ids) {
          const fact = store.update(id, { dueAt })
          assert.equal(fact.dueAt, dueAt)
        }
      } else if (operation === 'apply-reminder') {
        const gateway = new MemoryGateway(new EventStore(state), new UnitStore(state), store)
        const text = input.text ?? '合成评审提醒。'
        const result = state.transaction(() => gateway.apply({ event: { eventKey: input.eventKey ?? 'rollback-reschedule-test', title: '合成评审', time: input.dueAt },
          fallbackChannel: input.channel,
          services: [{ serviceKey: 'reminder', subject: '合成评审', text, kind: 'schedule', timing: 'hard', delivery: 'notify',
            audience: input.audience ?? 'owner_private', dueIntent: { kind: 'before_event', minutes: 0 } }],
        }))
        assert.equal(result.facts.length, 1)
        const [fact] = result.facts
        console.log(JSON.stringify({ factId: fact.id, eventId: result.event.id, eventRevision: result.event.revision,
          deliveryVersion: fact.deliveryVersion, dueAt: fact.dueAt, outboundId: reminderOutboundId(fact), text: reminderText(fact) }))
      } else if (operation === 'seed-availability') {
        const seeded = state.transaction(() => {
          const availability = new AvailabilityStore(state)
          const busy = availability.record({ title: '合成忙碌区间', startAt: input.busyFrom, endAt: input.busyTo, source: 'manual' })
          const facts = Object.fromEntries([['hard', '准点提醒'], ['flexible', '可延后的提醒']].map(([timing, subject]) => {
            const fact = store.record({ subject, text: '合成评审资料', dueAt: input.dueAt, kind: 'schedule', timing,
              delivery: 'notify', audience: 'owner_private', interruptionPolicy: 'direct', channel: input.channel })
            return [timing, { id: fact.id, outboundId: reminderOutboundId(fact), text: reminderText(fact) }]
          }))
          return { busyId: busy.id, ...facts }
        })
        console.log(JSON.stringify(seeded))
      } else if (operation === 'cancel-availability') {
        const busy = new AvailabilityStore(state).cancel(input.busyId)
        assert.equal(busy?.status, 'cancelled')
      } else if (operation === 'cancel-reminder') {
        assert.equal(store.cancel(input.factId)?.status, 'cancelled')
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
  if (action === 'Start' && mode === 'active' && legacyWork) {
    args.push('-MemoryFixturePort', String(transport.address().port), '-DeviceFixture', '-TerminalFixture')
  }
  if (action === 'Start' && legacyDeviceCorrection) args.push('-DeviceGateway',
    '-GatewayHttpPort', String(gatewayPort), '-GatewayWssPort', String(gatewayWssPort))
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

async function workerTransition(operation, values) {
  assert.equal(phase, undefined, 'Open the fixture store exclusively with the Desktop host stopped.')
  const upstream = process.env.KAIROS_DSH_SOURCE_DIR ?? 'E:/dsh-superagent-prototype/src'
  const moduleUrl = pathToFileURL(join(upstream, 'index.ts')).href
  const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { inboxKind } from './src/inbox-kind.ts'
    import { memoryKind } from './src/kind.ts'
    const [moduleUrl, operation, raw] = process.argv.slice(1)
    const input = JSON.parse(raw)
    const load = path => import(new URL(path, moduleUrl).href)
    const [{Effects},{Outbox},{Store},{Engine},{Commands},{HealthBoard},{settingsPolicy},{SourceRegistry}] = await Promise.all([
      load('app/effects.ts'),load('app/outbox.ts'),load('app/store.ts'),load('core/engine.ts'),
      load('infra/commands.ts'),load('infra/health.ts'),load('policy.ts'),load('sources/registry.ts'),
    ])
    const store = new Store(input.dshFile)
    try {
      assert.equal(store.settings().paused, true)
      const health = new HealthBoard()
      const sources = new SourceRegistry(() => store.settings(), health)
      sources.register(memoryKind)
      sources.register(inboxKind)
      const effects = new Effects(store, health)
      const commands = new Commands(() => ({stateDir:input.dir}), {}, new AbortController().signal)
      const outbox = new Outbox({store,effects,sources,commands,paused:()=>true})
      const launches = []
      const engine = new Engine({ repo:store,scope:sources,policy:()=>settingsPolicy(store.settings(),sources),outbox,
        assessor:{request(){},release(){}},executor:{start(...args){launches.push(args)},deliver(){},stop(){}},
        prepareTicket: ticket => ({...ticket,execution:{name:'fixture',directory:input.workerDir,assignment:'Write review notes'}}),
      })
      if (operation === 'start') {
        const settings = store.settings()
        store.saveSettings({ ...settings, eval: { ...settings.eval, mode: 'auto' }, policy: { ...settings.policy,
          sources: { ...settings.policy.sources, [memoryKind.kind]: {
            allowed: [], admission: { memory: { unlistedUnaddressed: 'inferred' } },
          } },
          rules: [{ id:'fixture-review', name:'Review', enabled:true, instruction:'Summarize synthetic review notes.' }],
        } })
        const accepted = engine.decide(input.triggerId, {kind:'accept',title:'Synthetic review',scope:'review notes',
          reason:'Fixture acceptance',rules:['fixture-review']})
        const ticket = store.tickets.get(accepted.ticketId)
        assert.equal(launches.length, 1)
        const assignmentId = ticket.assignments[0].id
        engine.assignmentStarted(ticket.id, assignmentId)
        console.log(JSON.stringify({ticketId:ticket.id,assignmentId}))
      } else {
        const ticket = store.tickets.get(input.ticketId)
        assert.equal(ticket.assignments[0].id, input.originalAssignmentId)
        const assignment = ticket.assignments.at(-1)
        assert.equal(assignment.id, input.assignmentId)
        if (assignment.state === 'pending') engine.assignmentStarted(ticket.id, assignment.id)
        assert.equal(store.tickets.get(ticket.id).assignments.at(-1).state, 'running')
        engine.report(ticket.id, {state:'ready',summary:input.reportText})
        const reply = engine.reply({purpose:'result',ticketId:ticket.id,text:'Unapproved original-group result'})
        assert.equal(launches.length, 0)
        console.log(JSON.stringify({nativeReplyId:reply.id}))
      }
    } finally { store.close() }
    `, '--', moduleUrl, operation, JSON.stringify({ ...values, dshFile, dir, workerDir, reportText })],
  { cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = once(child, 'close')
  const output = Buffer.concat(await Array.fromAsync(child.stdout)).toString('utf8').trim()
  assert.equal((await closed)[0], 0, 'Synthetic Worker transition ' + operation)
  return JSON.parse(output)
}

async function verifyLegacyWork(stateFile) {
  const factId = await fixture('seed-work', { stateFile, channel: originalRoom })
  await mkdir(workerDir)
  await launch('Start', 'legacy')
  await pause(true)
  const thread = 'kairos-memory:fact:' + factId
  const trigger = await waitFor(() => readDatabase(dshFile, 'SELECT id FROM trigger_thread WHERE thread=?', thread)[0],
    'Legacy watcher trigger for the pre-existing work')
  await launch('Stop')
  const assignment = await workerTransition('start', { triggerId: trigger.id })
  const { ticketId, assignmentId: originalAssignmentId } = assignment
  const readTicket = () => JSON.parse(readDatabase(dshFile, 'SELECT value FROM ticket WHERE id=?', ticketId)[0].value)
  const resultId = 'kairos-result:' + ticketId
  await launch('Start', 'active')
  token = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  await command('scope', { input: scope })
  await command('person', { input: { scopeId, id: person } })
  const now = Date.now() - 500
  await command('evidence', { input: { scopeId, id: consentId, externalId: consentId, kind: 'confirmation', sourceKey: 'fixture',
    receivedAt: now, participants: [{ ref: person, personId: person, relation: 'speaker' }] } })
  const grant = (id, operation, restrictions) => command('grant', { input: { scopeId, id, purpose, operation,
    subjectPersonId: person, grantedByPersonId: person, granteeRef: 'kairos', confirmationEvidenceId: consentId,
    validFrom: now, restrictions } })
  const route = await command('terminal-bind', { input: { scopeId, recipientId: person, channel: 'feishu-private', destination: userId } })
  await grant('read-original-ticket', 'read', { actions: ['dsh_work'], ticketIds: [ticketId] })
  await grant(grantId, 'deliver', { actions: ['report_result'], ticketIds: [ticketId],
    channels: ['feishu-private'], routeIds: [route.id] })
  await command('legacy-adopt-work', { factId, input: { scopeId, requesterId: person, purpose, grantId: 'read-original-ticket', ticketId } })
  const approved = await command('legacy-work-approve-delivery', { scopeId, ticketId, grantId })
  assert.deepEqual(approved, { ticketId, resultId, routeId: route.id, routeRevision: route.revision })
  const recovered = readTicket()
  assert.equal(recovered.origin.triggerId, trigger.id)
  assert.equal(recovered.assignments[0].id, originalAssignmentId)
  const activeAssignment = recovered.assignments.at(-1)
  assert(['pending', 'running'].includes(activeAssignment.state))
  await launch('Stop')
  await writeFile(join(workerDir, attachmentName), attachmentText)
  const { nativeReplyId } = await workerTransition('complete', { ticketId, originalAssignmentId, assignmentId: activeAssignment.id })
  const readReceipt = id => {
    const row = readDatabase(dshFile, 'SELECT value FROM outbox WHERE id=?', id)[0]
    return row && JSON.parse(row.value)
  }
  assert.equal(readReceipt(nativeReplyId)?.status, 'pending')
  assert.equal(readReceipt(resultId), undefined, 'The Worker callback does not stage the canonical receipt')
  assert.deepEqual(prepared, [])
  await launch('Start', legacyWorkAfterRollback ? 'legacy' : 'active')
  const canonical = await waitFor(() => readReceipt(resultId), `actual Desktop staging canonical report and receipt in ${phase}`)
  assert.equal(canonical.status, 'pending')
  assert.deepEqual(canonical.channel, channel)
  assert.equal(canonical.attachments.length, 1)
  const { path, name } = canonical.attachments[0]
  assert.equal(name, attachmentName)
  assert.equal(await readFile(path, 'utf8'), attachmentText)
  assert.deepEqual(prepared, [])
  const preparedIn = phase
  if (phase === 'active') {
    await launch('Stop')
    await launch('Start', 'legacy')
  }
  await pause(false)
  await waitFor(() => readReceipt(resultId)?.status === 'sent' && readReceipt(nativeReplyId)?.status === 'dropped',
    'active to legacy draining the original and canonical receipts')
  assert.equal(readReceipt(nativeReplyId).dropped.reason, 'channelGone')
  assert.deepEqual(prepared, [{ id: resultId, userId, text: reportText, files: [path] }])
  const ticket = readTicket()
  assert.equal(ticket.origin.triggerId, trigger.id)
  assert.deepEqual(ticket.assignments.map(item => item.id), recovered.assignments.map(item => item.id))
  assert(ticket.assignments.every(item => item.state === 'ended'))
  assert.equal(readDatabase(dshFile, 'SELECT count(*) AS count FROM ticket')[0].count, 1)
  assert.equal(readDatabase(dshFile, 'SELECT count(*) AS count FROM trigger')[0].count, 1)
  console.log(JSON.stringify({ scopeId, triggerId: trigger.id, ticketId, originalAssignmentId, completedAssignmentId: activeAssignment.id, nativeReplyId,
    nativeStatus: 'dropped', resultId, canonicalPreparedIn: preparedIn, resultStatus: 'sent', privateBridgeCalls: prepared.length }, null, 2))
}

async function enrollFixtureReminder(factId) {
  token = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  await pause(true)
  await command('scope', { input: scope })
  await command('person', { input: { scopeId, id: person } })
  const consentAt = Date.now() - 1_000
  await command('evidence', { input: { scopeId, id: consentId, externalId: consentId, kind: 'confirmation',
    sourceKey: 'fixture', receivedAt: consentAt } })
  const grant = id => command('grant', { input: { scopeId, id, purpose, operation: 'deliver', subjectPersonId: person,
    grantedByPersonId: person, granteeRef: 'kairos', confirmationEvidenceId: consentId, validFrom: consentAt,
    restrictions: { channels: ['kairos-inbox'], feishuUserId: userId },
  } })
  const enrollInput = id => ({ factId, input: { scopeId, recipientId: person, grantId: id, purpose, channel } })
  await grant(grantId)
  const { outboundId } = await command('legacy-enroll-reminder', enrollInput(grantId))
  return { grant, enrollInput, outboundId }
}

async function verifyLegacyReminderReschedule(stateFile) {
  const apply = dueAt => fixture('apply-reminder', { stateFile, channel, dueAt: new Date(dueAt).toISOString() })
  const original = await apply(Date.now() + 55_000)
  assert.equal(original.deliveryVersion, undefined)
  await launch('Start', 'active')
  const { grant, enrollInput, outboundId } = await enrollFixtureReminder(original.factId)
  assert.equal(outboundId, original.outboundId)
  await waitFor(() => nativeReceipt(original.outboundId) === 'pending', 'original actual DSH pending receipt')
  const approved = await command('legacy-reminder-status', { scopeId, outboundId: original.outboundId })
  assert.equal(approved.owner, 'v2')
  assert.equal(approved.state, 'submitted')
  assert.deepEqual(prepared, [])
  await launch('Stop')

  // Persist the edit in a stopped profile to model an interruption before the old Outbox withdrawal.
  const revised = await apply(Date.now() + 4_000)
  assert.equal(revised.eventId, original.eventId)
  assert.equal(revised.eventRevision, original.eventRevision + 1)
  assert.equal(revised.factId, original.factId)
  assert.equal(revised.deliveryVersion, 1)
  assert.equal(revised.outboundId, original.outboundId + ':v1')
  assert.notEqual(revised.text, original.text)
  assert.equal(nativeReceipt(original.outboundId), 'pending')
  await fixture('revoke', { memoryFile, scopeId, grantId })

  const absentRevision = async label => {
    await waitFor(() => Date.now() >= Date.parse(revised.dueAt) + 2_500, 'new due time ' + label)
    await delay(2_250)
    const current = (await overview()).facts.find(fact => fact.id === original.factId)
    assert(current?.status === 'waiting' || current?.status === 'due', label + ' current Fact stays available to approve')
    assert.equal(current.dueAt, revised.dueAt)
    assert.equal(nativeReceipt(revised.outboundId), undefined, label + ' current revision remains unqueued')
    assert.deepEqual(prepared, [], label + ' private delivery remains quiet')
  }

  await launch('Start', 'legacy')
  await pause(false)
  await waitFor(() => nativeReceipt(original.outboundId) === 'dropped', 'old version denied on rollback')
  assert.equal(receipts().find(row => row.id === original.outboundId)?.reason, 'channelGone')
  await absentRevision('legacy')
  await launch('Stop')
  await launch('Start', 'active')
  token = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  await absentRevision('active')

  const staleApproval = await post('/kairos/api/memory-v2', { command: 'legacy-enroll-reminder', ...enrollInput(grantId) },
    { 'x-kairos-control-token': token })
  assert.equal(staleApproval.status, 400, 'A revoked grant cannot approve the new delivery version')
  const freshGrant = 'reschedule-delivery'
  await grant(freshGrant)
  await absentRevision('active with fresh grant before enrollment')
  await pause(true)
  assert.equal((await command('legacy-enroll-reminder', enrollInput(freshGrant))).outboundId, revised.outboundId)
  await waitFor(() => nativeReceipt(revised.outboundId) === 'pending', 'fresh exact enrollment submitted to DSH')
  assert.deepEqual(prepared, [])
  await launch('Stop')
  await launch('Start', 'legacy')
  await pause(false)
  await waitFor(() => nativeReceipt(revised.outboundId) === 'sent', 'approved revised receipt sent after rollback')
  assert.deepEqual(prepared, [{ id: revised.outboundId, userId, text: revised.text }])
  assert.deepEqual(receipts().map(row => [row.id, row.status]), [[original.outboundId, 'dropped'], [revised.outboundId, 'sent']])
  console.log(JSON.stringify({ scopeId, factId: revised.factId, oldReceipt: original.outboundId, oldStatus: 'dropped',
    heldWithoutExactEnrollment: ['active', 'legacy'], heldWithRevokedGrant: true,
    revisedReceipt: revised.outboundId, revisedStatus: 'sent', revisedDeliveredIn: 'legacy', privateBridgeCalls: prepared.length }, null, 2))
}

async function verifyLegacyAvailability(stateFile) {
  const ms = Date.now()
  const iso = value => new Date(value).toISOString()
  const busyFrom = iso(ms - 60_000)
  const busyTo = iso(ms + 30 * 60_000)
  const dueAt = iso(ms + 15_000)
  const expectedAvailableAt = iso(Date.parse(busyTo) + 10 * 60_000)
  await writeFile(stateFile, '{}\n', { flag: 'wx' })
  const { hard, flexible, busyId } = await fixture('seed-availability', { stateFile, channel, busyFrom, busyTo, dueAt })
  const deferred = async () => {
    const view = await overview()
    const fact = view.facts.find(row => row.id === flexible.id)
    if (fact?.availableAt !== expectedAvailableAt || nativeReceipt(hard.outboundId) !== 'sent') return
    assert.equal(fact.status, 'waiting')
    assert(Date.parse(view.generatedAt) >= Date.parse(dueAt))
    assert.equal(fact.dueAt, dueAt)
    assert.deepEqual(view.availability.items.map(item => item.id), [busyId])
    assert.equal(view.availability.busy, true)
    assert.equal(view.availability.nextAvailableAt, expectedAvailableAt)
    assert.equal(nativeReceipt(flexible.outboundId), undefined)
    return fact
  }
  const delivered = fact => ({ id: fact.outboundId, userId, text: fact.text })

  await launch('Start', 'active')
  await waitFor(deferred, 'DSH hard send with a flexible reminder deferred during busy time')
  assert.deepEqual(prepared, [delivered(hard)])
  await launch('Stop')

  await launch('Start', 'legacy')
  await waitFor(deferred, 'busy interval and deferred fact survive active to legacy rollback')
  assert.deepEqual(prepared, [delivered(hard)])
  await launch('Stop')

  await fixture('cancel-availability', { stateFile, busyId })
  await launch('Start', 'legacy')
  const released = await waitFor(async () => {
    const view = await overview()
    assert.deepEqual(view.availability.items, [])
    assert.equal(view.availability.busy, false)
    const fact = view.facts.find(row => row.id === flexible.id)
    return fact?.status === 'done' && nativeReceipt(flexible.outboundId) === 'sent' ? fact : undefined
  }, 'flexible reminder released by cancellation of persisted busy interval')
  assert.equal(released.dueAt, dueAt)
  assert.equal(released.availableAt, undefined)
  assert.deepEqual(prepared, [delivered(hard), delivered(flexible)])
  assert.deepEqual(receipts().map(row => [row.id, row.status]), [[hard.outboundId, 'sent'], [flexible.outboundId, 'sent']])
  console.log(JSON.stringify({ scopeId, dueAt, busyTo, expectedAvailableAt, hard: { id: hard.id, sentIn: 'active' },
    flexible: { id: flexible.id, heldIn: ['active', 'legacy'], sentIn: 'legacy', dueAtAfterCancellation: released.dueAt },
    privateBridgeCalls: prepared.length }, null, 2))
}

async function verifyLegacyReminderLostAck(stateFile) {
  await writeFile(stateFile, '{}\n', { flag: 'wx' })
  const reminder = await fixture('apply-reminder', { stateFile, channel, dueAt: new Date(Date.now() + 25_000).toISOString() })
  await launch('Start', 'active')
  const { outboundId } = await enrollFixtureReminder(reminder.factId)
  assert.equal(outboundId, reminder.outboundId)
  await waitFor(() => nativeReceipt(outboundId) === 'pending', 'new managed reminder queued before sending')
  await pause(false)
  await waitFor(() => acceptedWithoutAck, 'private terminal persisted the reminder without acknowledging it')
  const expected = { id: outboundId, userId, text: reminder.text }
  const readPeerReceipt = async () => JSON.parse(await readFile(peerReceiptPath, 'utf8'))
  assert.deepEqual(await readPeerReceipt(), expected)
  assert.deepEqual(prepared, [expected])
  assert.equal(nativeReceipt(outboundId), 'pending')
  const managed = () => command('legacy-reminder-status', { scopeId, outboundId })
  assert.equal((await managed()).state, 'submitted')
  await launch('Stop')
  await waitFor(() => firstResponseLost, 'original host disconnected with HTTP acknowledgement outstanding')
  assert.equal(nativeReceipt(outboundId), 'pending')
  assert.equal(await readPeerReceipt().then(entry => entry.id), outboundId)
  assert.deepEqual(prepared, [expected])

  await launch('Start', 'legacy')
  await waitFor(() => nativeReceipt(outboundId) === 'sent', 'same legacy Outbox row resettled after the lost acknowledgement')
  assert.deepEqual(prepared, [expected, expected])
  assert.deepEqual(await readPeerReceipt(), expected)
  assert.deepEqual(receipts().map(row => [row.id, row.status]), [[outboundId, 'sent']])
  assert.equal(nextReply(outboundId), undefined)
  await launch('Stop')

  await launch('Start', 'active')
  token = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  const reconciled = await waitFor(async () => {
    const notice = await managed()
    return notice.state === 'sent' ? notice : undefined
  }, 'V2 reactivated and reconciled the same sent receipt')
  assert.equal(reconciled.owner, 'v2')
  assert.deepEqual(prepared, [expected, expected])
  console.log(JSON.stringify({ scopeId, factId: reminder.factId, outboundId, interruptedAfterTerminalAccepted: true,
    receiptAtInterruption: 'pending', wireAttempts: prepared.length, terminalEffects: 1, finalReceipt: 'sent',
    restoredV2: reconciled.state }, null, 2))
}

async function verifyLegacyEventDelete(stateFile) {
  await writeFile(stateFile, '{}\n', { flag: 'wx' })
  const dueAt = new Date(Date.now() + 30_000).toISOString()
  const target = await fixture('apply-reminder', { stateFile, channel, dueAt, eventKey: 'deleted-fixture-event' })
  const neighbor = await fixture('apply-reminder', { stateFile, channel, dueAt, eventKey: 'retained-fixture-event' })
  assert.notEqual(target.eventId, neighbor.eventId)
  assert.notEqual(target.factId, neighbor.factId)

  await launch('Start', 'active')
  assert.equal((await enrollFixtureReminder(target.factId)).outboundId, target.outboundId)
  const scopes = [scope, { ...scope, id: scopeId + '-second-import' }]
  for (const item of scopes) {
    assert.deepEqual(await command('import-legacy', { input: item }), { observationsInserted: 0, eventRevisions: 2, factRevisions: 2 })
  }
  const claims = (item, reminder) => readDatabase(memoryFile, `SELECT id,state FROM memory_claim
    WHERE scope_id=? AND id IN (?,?) ORDER BY id`, item.id, 'legacy:event:' + reminder.eventId, 'legacy:fact:' + reminder.factId)
  for (const item of scopes) {
    for (const reminder of [target, neighbor]) assert.deepEqual(claims(item, reminder).map(row => row.state), ['asserted', 'asserted'])
  }
  await waitFor(() => [target, neighbor].every(item => nativeReceipt(item.outboundId) === 'pending'), 'both real pending reminder receipts')
  assert.deepEqual(prepared, [])
  await launch('Stop')

  await launch('Start', 'legacy')
  const loginUrl = await waitFor(async () => {
    const log = await readFile(join(dir, 'run', 'server.out.log'), 'utf8')
    return log.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/gu)?.findLast(value => new URL(value).origin === base)
  }, 'temporary owner session login')
  const login = await fetch(loginUrl, { redirect: 'manual', signal: AbortSignal.timeout(8_000) })
  assert.equal(login.status, 303)
  const session = login.headers.getSetCookie().find(value => /;\s*HttpOnly(?:;|$)/iu.test(value))
  assert(session && /;\s*SameSite=Strict(?:;|$)/iu.test(session))
  const cookie = session.split(';', 1)[0]
  const checkWorkbench = async expected => {
    const response = await fetch(base + '/kairos/api/overview', { headers: { cookie }, signal: AbortSignal.timeout(8_000) })
    assert.equal(response.status, 200)
    const view = await response.json()
    assert.equal(view.canDeleteEvents, true)
    assert.deepEqual(view.events.map(event => event.id).sort(), expected.map(item => item.eventId).sort())
    assert.deepEqual(view.facts.map(fact => fact.id).sort(), expected.map(item => item.factId).sort())
  }
  const removeEvent = origin => post('/kairos/api/events/delete', { eventId: target.eventId }, { cookie, origin, 'x-kairos-request': '1' })
  await checkWorkbench([target, neighbor])
  const wrongOrigin = await removeEvent('http://127.0.0.1:3199')
  assert.equal(wrongOrigin.status, 403)
  await wrongOrigin.text()
  assert.equal(nativeReceipt(target.outboundId), 'pending')
  for (const deleted of [true, false]) {
    const response = await removeEvent(base)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, deleted })
  }
  await checkWorkbench([neighbor])
  assert.equal(nativeReceipt(target.outboundId), undefined)
  assert.equal(nativeReceipt(neighbor.outboundId), 'pending')
  assert.deepEqual(prepared, [])
  await launch('Stop')

  await launch('Start', 'active')
  token = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  await waitFor(() => scopes.every(item => claims(item, target).every(row => row.state === 'retracted')),
    'legacy deletion reconciled by the reactivated host')
  for (const item of scopes) {
    assert.deepEqual(claims(item, target).map(row => row.state), ['retracted', 'retracted'])
    assert.deepEqual(claims(item, neighbor).map(row => row.state), ['asserted', 'asserted'])
    const withdrawn = readDatabase(memoryFile, `SELECT source_key,payload_json FROM memory_evidence AS evidence
      JOIN memory_evidence_withdrawal AS withdrawal ON withdrawal.scope_id=evidence.scope_id AND withdrawal.evidence_id=evidence.id
      WHERE evidence.scope_id=? AND external_id IN (?,?) ORDER BY source_key`, item.id, target.eventId, target.factId)
    assert.deepEqual(withdrawn.map(row => [row.source_key, row.payload_json]), [['legacy:event', null], ['legacy:fact', null]])
  }
  assert.equal(nativeReceipt(neighbor.outboundId), 'pending')
  await pause(false)
  await waitFor(() => nativeReceipt(neighbor.outboundId) === 'sent', 'only the retained event reminder is delivered')
  assert.deepEqual(prepared, [{ id: neighbor.outboundId, userId, text: neighbor.text }])
  assert.deepEqual(receipts().map(row => [row.id, row.status]), [[neighbor.outboundId, 'sent']])
  console.log(JSON.stringify({ scopeId, deletedEvent: target.eventId, retainedEvent: neighbor.eventId, browserOriginRejected: true,
    removedPendingReceipt: target.outboundId, withdrawnImportedScopes: scopes.length,
    retainedReceipt: neighbor.outboundId, privateBridgeCalls: prepared.length }, null, 2))
}

async function stageLegacyCorrection(stateFile, destination, tag) {
  await writeFile(stateFile, '{}\n', { flag: 'wx' })
  const apply = (eventKey, text, dueAt) => fixture('apply-reminder', { stateFile, channel: destination,
    audience: 'origin_thread', eventKey: tag + '-' + eventKey, text, dueAt: new Date(dueAt).toISOString() })
  const due = Date.now() + 25_000
  const original = await apply('reschedule', '旧版本。', due)
  const canceled = await apply('cancel', '已取消。', due)
  await launch('Start', 'active')
  await pause(true)
  await waitFor(() => [original, canceled].every(item => nativeReceipt(item.outboundId) === 'pending'), 'original reminders pending')
  await launch('Stop')

  // Keep pre-existing Outbox rows to model a correction whose companion withdrawals did not survive.
  const revised = await apply('reschedule', '新版本。', Date.now() + 2_000)
  assert.equal(revised.factId, original.factId)
  assert.equal(revised.outboundId, original.outboundId + ':v1')
  await fixture('cancel-reminder', { stateFile, factId: canceled.factId })
  assert.equal(nativeReceipt(original.outboundId), 'pending')
  assert.equal(nativeReceipt(canceled.outboundId), 'pending')
  return { original, canceled, revised }
}

async function verifyLegacyDeviceCorrection(stateFile) {
  const device = 'fixture-correction-board'
  const deviceChannel = { source: 'kairos-esp32', thread: 'esp32:' + device, address: { device } }
  const { original, canceled, revised } = await stageLegacyCorrection(stateFile, deviceChannel, 'device')
  await launch('Start', 'legacy')
  const pairing = join(dataDir, 'device-gateway', '127.0.0.1')
  const [tokenFile, ca] = await Promise.all([readFile(join(pairing, 'device.token'), 'utf8'), readFile(join(pairing, 'server.cert.pem'))])
  const board = new WebSocket('wss://127.0.0.1:' + gatewayWssPort + '/device', {
    ca, headers: { authorization: 'Bearer ' + tokenFile.trim() },
  })
  try {
    const frames = new Map()
    const completed = []
    let boardError
    board.on('error', error => { boardError = error })
    board.on('message', (bytes, binary) => {
      try {
        if (binary) {
          assert.equal(bytes[0], 1)
          const id = bytes.readUInt32BE(1)
          frames.set(id, (frames.get(id) ?? 0) + (bytes.length - 5) / 2)
          return
        }
        const event = JSON.parse(bytes.toString())
        if (event.type !== 'play.end') return
        assert(event.samples > 0)
        assert.equal(frames.get(event.id), event.samples)
        completed.push(event.id)
        board.send(JSON.stringify({ type: 'play.done', id: event.id, status: 'played', samples: event.samples }))
      } catch (error) { boardError = error }
    })
    await once(board, 'open')
    const hello = once(board, 'message')
    board.send(JSON.stringify({ type: 'hello', version: 2, deviceId: device, bootId: runtimeName, autonomous: true, audio: true, opus: false }))
    assert.equal(JSON.parse((await hello)[0].toString()).type, 'hello.ack')
    await pause(false)
    const staleStatus = expectStaleDevicePlayback ? 'sent' : 'dropped'
    await waitFor(() => {
      if (boardError) throw boardError
      return [original, canceled].every(item => nativeReceipt(item.outboundId) === staleStatus)
        && nativeReceipt(revised.outboundId) === 'sent'
    }, 'corrected device receipts and real TLS playback results')
    assert.equal(completed.length, expectStaleDevicePlayback ? 3 : 1)
    const ledgerFiles = (await readdir(join(dataDir, 'esp32-delivery'))).sort()
    const expected = expectStaleDevicePlayback ? [original, canceled, revised] : [revised]
    assert.deepEqual(ledgerFiles, expected.map(item => createHash('sha256').update(item.outboundId).digest('hex') + '.json').sort())
    assert.deepEqual(prepared, [])
    console.log(JSON.stringify({ scopeId, oldVersion: staleStatus, canceled: staleStatus,
      revised: nativeReceipt(revised.outboundId), devicePlaybacks: completed.length, mode: 'legacy' }, null, 2))
  } finally { board.terminate() }
}

async function verifyLegacyFeishuCorrection(stateFile) {
  const { original, canceled, revised } = await stageLegacyCorrection(stateFile, correctionRoom, 'feishu')
  await launch('Start', 'legacy')
  await pause(false)
  const staleStatus = expectStaleFeishuDelivery ? 'sent' : 'dropped'
  const expected = expectStaleFeishuDelivery ? [original, canceled, revised] : [revised]
  await waitFor(() => [original, canceled].every(item => nativeReceipt(item.outboundId) === staleStatus)
    && nativeReceipt(revised.outboundId) === 'sent', 'corrected Feishu receipts')
  const actual = prepared.map(body => [body.id, body.text]).sort(([a], [b]) => a.localeCompare(b))
  const envelopes = expected.map(item => [item.outboundId, item.text]).sort(([a], [b]) => a.localeCompare(b))
  assert.deepEqual(actual, envelopes)
  console.log(JSON.stringify({ scopeId, oldVersion: staleStatus, canceled: staleStatus,
    revised: nativeReceipt(revised.outboundId), feishuBridgeCalls: actual.length, mode: 'legacy' }, null, 2))
}

try {
  // The named directory and ephemeral bridge are created anew for each run.
  await mkdir(join(repo, '.tmp-dsh'), { recursive: true })
  await mkdir(dir)
  await mkdir(dataDir)
  const stateFile = join(dataDir, 'state.json')
  const listening = once(transport, 'listening')
  transport.listen(0, '127.0.0.1')
  await listening
  assert.notEqual(transport.address().port, 8788)
  if (legacyWork) await verifyLegacyWork(stateFile)
  else if (legacyReminderReschedule) await verifyLegacyReminderReschedule(stateFile)
  else if (legacyAvailability) await verifyLegacyAvailability(stateFile)
  else if (legacyReminderLostAck) await verifyLegacyReminderLostAck(stateFile)
  else if (legacyEventDelete) await verifyLegacyEventDelete(stateFile)
  else if (legacyDeviceCorrection) await verifyLegacyDeviceCorrection(stateFile)
  else if (legacyFeishuCorrection) await verifyLegacyFeishuCorrection(stateFile)
  else await verifyReminders(stateFile)
} finally {
  if (phase) await launch('Stop')
  if (transport.listening) {
    transport.closeAllConnections()
    await new Promise((done, reject) => transport.close(error => error ? reject(error) : done()))
  }
}

async function verifyReminders(stateFile) {
  const ids = await fixture('seed', { stateFile, channel })
  assert.equal(ids.length, 2)
  const [protectedFact, ordinaryFact] = ids
  const assertFacts = async () => {
    const view = await overview()
    assert.deepEqual(view.facts.map(fact => fact.id).sort(), [...ids].sort())
    return view.facts
  }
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
}
