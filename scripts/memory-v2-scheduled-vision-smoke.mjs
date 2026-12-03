import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

const args = process.argv.slice(2)
const modes = ['--automatic', '--family', '--family-android', '--family-implicit', '--family-source-scoped']
assert(args.length === 0 || (args.length === 1 && modes.includes(args[0])),
  'Usage: node scripts/memory-v2-scheduled-vision-smoke.mjs [' + modes.join('|') + ']')
const automatic = args.includes('--automatic')
const android = args.includes('--family-android')
const implicit = args.includes('--family-implicit')
const sourceScoped = args.includes('--family-source-scoped')
const family = args.includes('--family') || android || implicit || sourceScoped
const runtime = 'scheduled-vision-' + randomUUID().slice(0, 8)
const dir = join('.tmp-dsh', runtime)
const devPort = 3184
const gatewayPort = family ? 18990 : automatic ? 18890 : 18790
const wssPort = gatewayPort + 1
const deviceId = 'kairos-vision-test'
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAIAAgBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAv/EABkQAAEFAAAAAAAAAAAAAAAAAAAEByQxov/aAAgBAQAAPwAo2eqNk//Z',
  'base64',
)
const personId = family ? 'xiaoyu' : 'member'
const deskWork = family && !implicit ? '在写作业' : '写作业'
const phoneUse = implicit ? '玩手机' : '刷娱乐视频'
const notice = implicit ? '不要玩手机' : '先把作业写完再玩'
const agreement = implicit ? '小宇，写作业的时候不要玩手机。查资料可以。'
  : '小宇，以后你在写作业时如果手机在刷娱乐视频，就先把作业写完再玩。'
const episodeBoundAgreement = '小宇，这次写作业不要玩手机。查资料可以。'
const researchException = '查资料'
const researchState = { key: 'digital.phone.research', value: true }
const phoneState = android
  ? { key: 'digital.phone.foreground_category', value: 'short-video' }
  : { key: 'digital.phone.recreation', value: true }
const playerPackage = 'org.fixture.player'
const studyPackage = 'org.fixture.study'
const packageCategories = { [playerPackage]: 'short-video', [studyPackage]: 'study' }
let visualCalls = 0
let extractionCalls = 0
let standingCalls = 0
let episodeBoundCalls = 0
let captureCalls = 0
const observations = []
const scopedConnectorCalls = []
const phoneText = '手机应用状态显示，小宇的前台正在播放娱乐视频。'
const unrelatedText = '辅助桌面状态只报告座椅传感器被压下。'
const deskContext = { key: 'condition', value: deskWork }
const phoneContext = { key: 'condition', value: phoneUse }
const unrelatedContext = { key: 'condition', value: '坐在书桌前' }

async function assertNoScheduledMediaFiles() {
  // This runtime gives the gateway and Kairos the same isolated data root.
  const entries = await readdir(join(dir, 'data'), { recursive: true, withFileTypes: true })
  assert.deepEqual(entries.filter(entry => entry.isFile() && /\.(?:jpe?g|wav)$/i.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name)), [])
}

const server = createServer(async (request, response) => {
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    let content
    if (body.model === 'kairos-scheduled-vision-fixture') {
      visualCalls++
      assert.equal(request.url, '/v1/chat/completions')
      assert(JSON.stringify(body.messages).includes(jpeg.toString('base64')))
      if (family) await assertNoScheduledMediaFiles()
      content = { summary: family ? '这个人在书桌前写作业。' : 'One person is working at the desk.' }
    } else {
      const input = JSON.parse(body.messages.at(-1).content)
      if (input.interaction === 'ambient_addressee') {
        assert(family)
        standingCalls++
        assert.deepEqual(input, { interaction: 'ambient_addressee', text: agreement, listenerName: '小宇' })
        content = { rule: { targetQuote: implicit ? '小宇' : '你', standingQuote: implicit ? '写作业的时候' : '以后',
          conditions: [deskWork, phoneUse], exceptionGroups: implicit ? [[researchException]] : [], actionQuote: notice } }
      } else if (implicit && input.evidence?.[0]?.text === episodeBoundAgreement) {
        const [basis] = input.evidence
        assert.equal(basis.kind, 'asr')
        assert.equal(basis.addresseePersonId, personId)
        episodeBoundCalls++
        content = { facts: [], intents: [{ evidenceIds: [basis.id], actor: { personId }, recipientPersonId: personId,
          appliesTo: 'future_episodes', when: [deskWork, phoneUse].map(value => ({ key: 'condition', value })),
          exceptions: [], time: null, message: '这次不要玩手机' }] }
      } else if (sourceScoped) {
        const [evidence] = input.evidence
        const foundPredicates = (input.predicateHints ?? []).map(({ key, value }) => ({ key, value }))
        let facts
        if (evidence.kind === 'vlm') {
          assert.deepEqual(foundPredicates, [deskContext])
          extractionCalls++
          observations.push({ id: evidence.id, occurredAt: evidence.occurredAt })
          facts = [{ ...deskContext, truth: true }, { ...phoneContext, truth: true }]
        } else {
          assert.equal(evidence.kind, 'connector')
          scopedConnectorCalls.push(evidence.id)
          assert.equal(evidence.text, phoneText)
          assert.deepEqual(foundPredicates, [phoneContext])
          facts = [{ ...deskContext, truth: false }, { ...phoneContext, truth: true }]
        }
        assert.equal(input.people.length, 1)
        assert.equal(input.people[0].id, personId)
        assert.equal(evidence.observedPersonId, personId)
        content = { intents: [], facts: facts.map(fact => ({ ...fact, origin: 'observed', personId, evidenceIds: [evidence.id] })) }
      } else {
        extractionCalls++
        const { evidence, people } = input
        assert.equal(evidence[0].kind, 'vlm')
        assert.equal(people[0].id, personId)
        assert.equal(typeof evidence[0].occurredAt, 'number')
        observations.push({ id: evidence[0].id, occurredAt: evidence[0].occurredAt })
        content = { intents: [], facts: [{
          key: family ? 'condition' : 'activity', value: family ? deskWork : 'desk_work', truth: true,
          origin: 'observed', personId, evidenceIds: [evidence[0].id],
        }] }
      }
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }))
  } catch (error) {
    response.writeHead(500)
    response.end(String(error))
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const modelPort = server.address().port

function launcher(action) {
  const args = ['-NoProfile', '-File', 'scripts/kairos-dev.ps1', '-Action', action, '-RuntimeName', runtime]
  if (action === 'Start') args.push('-Port', String(devPort), '-DeviceGateway', '-DevicePerception',
    '-GatewayHttpPort', String(gatewayPort), '-GatewayWssPort', String(wssPort), '-MemoryFixturePort', String(modelPort))
  return new Promise((resolve, reject) => {
    const child = spawn('pwsh.exe', args, {
      windowsHide: true, stdio: 'inherit', env: {
        ...process.env, KAIROS_DEV_VLM_URL: 'http://127.0.0.1:' + modelPort + '/v1',
        KAIROS_DEV_VLM_NAME: 'kairos-scheduled-vision-fixture', KAIROS_DEV_VLM_API_KEY: '',
        KAIROS_DEV_ASR_URL: '', KAIROS_DEV_ASR_NAME: '', KAIROS_DEV_ASR_API_KEY: '',
        ...(family && { KAIROS_DEV_COMPACT_STANDING: '1' }),
      },
    })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve() : reject(new Error('Launcher exited ' + code)))
  })
}

let socket
let memory
let started = false
try {
  await launcher('Start')
  started = true
  const credential = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  const pairing = join(dir, 'data', 'device-gateway', '127.0.0.1')
  const deviceToken = (await readFile(join(pairing, 'device.token'), 'utf8')).trim()
  socket = new WebSocket('wss://127.0.0.1:' + wssPort + '/device', {
    ca: await readFile(join(pairing, 'server.cert.pem')), headers: { authorization: 'Bearer ' + deviceToken },
  })
  let boardError
  socket.on('message', (bytes, binary) => {
    if (binary) return
    const message = JSON.parse(bytes.toString())
    if (message.type !== 'sense') return
    try {
      captureCalls++
      assert.equal(message.frames, 1)
      assert.equal(message.seconds, 0)
      const frame = Buffer.alloc(5)
      frame[0] = 3
      frame.writeUInt32BE(message.id, 1)
      socket.send(Buffer.concat([frame, jpeg]))
      socket.send(JSON.stringify({ type: 'sense.done', id: message.id, status: 'ok' }))
    } catch (error) { boardError = error }
  })
  await once(socket, 'open')
  const hello = once(socket, 'message')
  socket.send(JSON.stringify({ type: 'hello', version: 2, deviceId, bootId: runtime, autonomous: true }))
  assert.equal(JSON.parse((await hello)[0].toString()).type, 'hello.ack')

  async function command(body) {
    const response = await fetch('http://127.0.0.1:' + devPort + '/kairos/api/memory-v2', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-kairos-control-token': credential },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
    })
    const data = await response.json()
    assert.equal(response.status, 200, data.error)
    return data.result
  }

  const scopeId = runtime
  const purpose = 'household-help'
  const sourceKey = 'vision-desk'
  const ownerEndpoint = 'study-desk-presence'
  const ownerSourceKey = 'study-desk-sensor'
  const presence = { key: 'focus.session', value: true }
  const now = Date.now()
  await command({ command: 'scope', input: { id: scopeId, kind: 'household', timeZone: 'Asia/Hong_Kong' } })
  await command({ command: 'person', input: { scopeId, id: personId, ...(family && { displayName: '小宇' }) } })
  await command({ command: 'native-bind', input: { source: 'esp32-sense', endpointId: deviceId, sourceKey,
    scopeId, purpose, timeZone: 'Asia/Hong_Kong', devicePersonId: personId,
    ...(sourceScoped && { observationPredicates: [deskContext] }) } })
  await command({ command: 'evidence', input: { scopeId, id: 'approval', sourceKey: 'setup',
    externalId: 'approval', kind: 'confirmation', receivedAt: now } })

  function grant(id, operation, restrictions, subject = personId) {
    return command({ command: 'grant', input: { scopeId, id, grantedByPersonId: subject,
      subjectPersonId: subject, granteeRef: 'kairos', purpose, operation, confirmationEvidenceId: 'approval', validFrom: now, restrictions } })
  }

  const memoryGrant = (id, operation, source, kind, subject) =>
    grant(id, operation, { sourceKeys: [source], kinds: [kind] }, subject)
  await memoryGrant('capture', 'capture', sourceKey, 'vlm')
  await memoryGrant('remember', 'remember', sourceKey, 'vlm')
  memory = new DatabaseSync(join(dir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })

  function activity() {
    const row = memory.prepare('SELECT payload FROM v2_native_activity WHERE source=? AND endpoint_id=?')
      .get('esp32-sense', deviceId)
    return row && JSON.parse(row.payload)
  }

  async function verifyCapture(captureNumber, current, endsAt) {
    const lookup = memory.prepare(
      'SELECT e.scope_id, e.source_key, e.kind, e.occurred_from, observation.episode_id '
      + 'FROM memory_evidence e JOIN v2_semantic_observation observation '
      + 'ON observation.scope_id=e.scope_id AND observation.evidence_id=e.id WHERE e.scope_id=? AND e.id=?',
    )
    let observed
    let stored
    const deadline = Date.now() + 12_000
    do {
      if (boardError) throw boardError
      observed = observations[captureNumber - 1]
      if (observed) {
        stored = lookup.get(scopeId, observed.id)
        if (stored) break
      }
      await delay(200)
    } while (Date.now() < deadline)
    assert(stored, 'Expected scheduled vision to become scoped semantic evidence.')
    assert.deepEqual({ ...stored }, { scope_id: scopeId, source_key: sourceKey, kind: 'vlm',
      occurred_from: observed.occurredAt, episode_id: current.episodeId })
    assert(observed.occurredAt >= current.startsAt && observed.occurredAt < endsAt)
    assert.equal(captureCalls, captureNumber)
    assert.equal(visualCalls, captureNumber)
    assert.equal(extractionCalls, captureNumber)
    return observed.occurredAt
  }

  const intervalMs = 6_000
  const maxWindowMs = 24_000

  async function enrollDesk() {
    await command({ command: 'native-bind', input: { source: 'connector', endpointId: ownerEndpoint,
      sourceKey: ownerSourceKey, scopeId, purpose, timeZone: 'Asia/Hong_Kong', devicePersonId: personId } })
    await memoryGrant('remember-owner', 'remember', ownerSourceKey, 'connector')
  }

  function issueDesk(grantId, additionalEndpoints = []) {
    return command({ command: 'source-credential-issue', input: {
      source: 'connector', endpointId: ownerEndpoint, evidence: [{ key: presence.key, values: [presence.value] }],
      activity: { actorId: personId, endpoints: [{ source: 'esp32-sense', endpointId: deviceId }, ...additionalEndpoints],
        maxDurationMs: 48_000, observed: presence, capture: { endpointId: deviceId, grantId, intervalMs, maxWindowMs } },
    } })
  }

  function timedEvidence(externalId, payload, end = Date.now()) {
    return { externalId, capturedFrom: new Date(end - 1).toISOString(), capturedTo: new Date(end).toISOString(), ...payload }
  }

  async function sourcePost(path, source, body, expectedStatus = 202) {
    const response = await fetch('http://127.0.0.1:' + devPort + '/kairos/api/memory-v2/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-kairos-source-token': source.token },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
    })
    assert.equal(response.status, expectedStatus, body.externalId)
    return response.json()
  }

  async function report(source, externalId, truth, expectedStatus = 202) {
    const body = timedEvidence(externalId, { facts: [{ ...presence, truth }] })
    const response = await sourcePost('connector-evidence', source, body, expectedStatus)
    if (expectedStatus === 202) assert.equal(response.status, 'recorded', externalId)
    return Date.parse(body.capturedFrom)
  }

  async function begin(source, event, number) {
    const startsAt = await report(source, event, true)
    const current = activity()
    assert.equal(current?.startsAt, startsAt)
    assert.equal(current?.actorId, personId)
    assert.equal(current?.connectorOwner, ownerEndpoint)
    const capturedAt = await verifyCapture(number, current, startsAt + maxWindowMs)
    return { id: current.episodeId, capturedAt }
  }

  async function staysQuiet(captures) {
    await delay(intervalMs + 1_000)
    if (boardError) throw boardError
    assert.equal(captureCalls, captures)
    assert.equal(visualCalls, captures)
    assert.equal(extractionCalls, captures)
  }

  async function verifyAutomatic() {
    await enrollDesk()
    const original = await issueDesk('capture')
    assert.equal(captureCalls, 0)
    const first = await begin(original, 'study-start', 1)
    await report(original, 'study-ended', false)
    assert.equal(activity(), undefined)
    await staysQuiet(1)

    const second = await begin(original, 'second-study-start', 2)
    assert.notEqual(second.id, first.id)
    const revokedGrant = await command({ command: 'revoke', scopeId, id: 'capture' })
    assert.equal(typeof revokedGrant.revokedAt, 'number')
    assert.equal(activity()?.episodeId, second.id)
    await staysQuiet(2)
    await report(original, 'second-study-ended', false)
    assert.equal(activity(), undefined)

    await memoryGrant('capture-restored', 'capture', sourceKey, 'vlm')
    const restored = await issueDesk('capture-restored')
    const third = await begin(restored, 'third-study-start', 3)
    assert.notEqual(third.id, first.id)
    assert.notEqual(third.id, second.id)
    assert(first.capturedAt < second.capturedAt && second.capturedAt < third.capturedAt)
    assert.equal((await command({ command: 'source-credential-revoke', id: restored.id })).revoked, true)
    await report(restored, 'revoked-source-state', false, 401)
    assert.equal(activity()?.episodeId, third.id)
    await staysQuiet(3)
    await report(original, 'third-study-ended', false)
    assert.equal(activity(), undefined)
    console.log(JSON.stringify({ scopeId, mode: 'automatic', episodes: [first, second, third], captures: captureCalls,
      visualCalls, extractionCalls, framesPerCapture: 1, audioSeconds: 0,
      stoppedBy: ['activity-end', 'capture-grant-revoke', 'source-credential-revoke'] }))
  }

  async function verifyFamily() {
    const room = { source: 'room-dialogue', endpointId: 'family-room' }
    const phone = { source: 'connector', endpointId: 'xiaoyu-phone' }
    const auxiliary = { source: 'connector', endpointId: 'auxiliary-desk' }
    const auxiliarySource = 'auxiliary-desk-state'
    const phoneSource = 'xiaoyu-digital-state'
    const shared = { scopeId, purpose, timeZone: 'Asia/Hong_Kong' }
    const actions = () => command({ command: 'actions', scopeId })
    function toTyped(externalId, truth, researching = false) {
      const facts = [{ ...phoneState, truth }]
      if (implicit) facts.push({ ...researchState, truth: researching })
      return timedEvidence(externalId, { facts })
    }

    function decision(episodeId) {
      const row = memory.prepare('SELECT payload FROM v2_notice_decision WHERE scope_id=? AND occurrence_id=? ORDER BY sequence DESC LIMIT 1')
        .get(scopeId, episodeId)
      return row && JSON.parse(row.payload).result
    }

    async function waitFor(read, label) {
      const deadline = Date.now() + 12_000
      do {
        const value = await read()
        if (value) return value
        await delay(200)
      } while (Date.now() < deadline)
      throw new Error('Timed out waiting for ' + label)
    }

    async function confirmDelivery(action) {
      const dsh = new DatabaseSync(join(dir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
      try {
        const receipts = dsh.prepare("SELECT json_extract(value, '$.status') AS status, json_extract(value, '$.channel.source') AS source FROM outbox WHERE id=?")
          .all(action.id)
        assert.deepEqual(receipts.map(item => ({ ...item })), [{ status: 'sent', source: 'kairos-action' }])
      } finally {
        dsh.close()
      }
      const deliveryDir = join(dir, 'data', 'memory-v2', 'deliveries')
      const files = (await readdir(deliveryDir)).filter(name => name.endsWith('.json'))
      assert.equal(files.length, 1)
      assert.deepEqual(JSON.parse(await readFile(join(deliveryDir, files[0]), 'utf8')),
        { id: action.id, scopeId, recipientId: personId, text: notice })
      await assertNoScheduledMediaFiles()
    }

    await command({ command: 'person', input: { scopeId, id: 'mother', displayName: '妈妈' } })
    await enrollDesk()
    const predicateCatalog = [{ ...phoneState, aliases: [phoneUse] }]
    if (implicit) predicateCatalog.push({ ...researchState, aliases: [researchException] })
    await command({ command: 'native-bind', input: { ...shared, ...phone, sourceKey: phoneSource,
      devicePersonId: personId, ...(sourceScoped ? { observationPredicates: [phoneContext] } : { predicateCatalog }) } })
    if (sourceScoped) {
      await command({ command: 'native-bind', input: { ...shared, ...auxiliary, sourceKey: auxiliarySource,
        devicePersonId: personId, observationPredicates: [unrelatedContext] } })
      await memoryGrant('remember-auxiliary', 'remember', auxiliarySource, 'connector')
    }
    await command({ command: 'native-bind', input: { ...shared, ...room, sourceKey: room.source,
      peopleBySender: { 'voice-mother': 'mother', 'voice-xiaoyu': personId },
      ambientReminders: { mother: { [personId]: 'local-file' } }, futureEpisodeWindowMs: 3_600_000 } })
    await memoryGrant('remember-phone', 'remember', phoneSource, 'connector')
    await memoryGrant('remember-mother-room', 'remember', room.source, 'asr', 'mother')
    await memoryGrant('remember-xiaoyu-room', 'remember', room.source, 'asr')
    await grant('deliver-xiaoyu-room', 'deliver', { sourceKeys: [room.source], channels: ['local-file'] })

    const desk = await issueDesk('capture', sourceScoped ? [phone, auxiliary] : [phone])
    const evidencePermissions = [{ key: phoneState.key, values: android ? Object.values(packageCategories) : [phoneState.value] }]
    if (implicit) evidencePermissions.push({ key: researchState.key, values: [researchState.value] })
    const enrolledPhone = await command({ command: 'source-credential-issue', input: {
      ...phone, ...(!sourceScoped && { evidence: evidencePermissions }),
    } })
    const adapter = android ? await import('./android-foreground-source.mjs') : undefined
    const androidConfig = {
      baseUrl: 'http://127.0.0.1:' + devPort, tokenEnv: 'KAIROS_DEV_ANDROID_SOURCE_TOKEN',
      serial: 'fixture-android-serial', adbPath: 'adb.exe', pollIntervalMs: 1_000,
      evidenceTtlMs: 5_000, fieldKey: phoneState.key, packageCategories,
    }
    let androidReports = 0
    const checkAndroid = token => adapter.checkAndroidConnector(androidConfig, { token, probeUser: async () => 0 })
    if (adapter) {
      assert.deepEqual(await checkAndroid(enrolledPhone.token), { ready: false, android: 'ready', endpoint: 'waiting_for_activity' })
      assert.deepEqual(await checkAndroid('kairos-src-' + 'a'.repeat(43)),
        { ready: false, android: 'ready', endpoint: 'unauthorized' })
      assert.equal(memory.prepare('SELECT count(*) AS count FROM memory_evidence WHERE scope_id=? AND source_key=?')
        .get(scopeId, phoneSource).count, 0)
    }

    function sampleAndroid(packageName) {
      return adapter.sampleAndPublish(androidConfig, {
        token: enrolledPhone.token,
        queryForeground: async () => [
          'ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)',
          '  mResumedActivity: ActivityRecord{7d9900 u0 ' + packageName + '/.MainActivity t41}',
        ].join('\n'),
        fetchImpl: (...request) => {
          androidReports++
          return fetch(...request)
        },
      })
    }

    async function publishPhone(externalId, playing, researching = false) {
      if (adapter) {
        const result = await sampleAndroid(playing ? playerPackage : studyPackage)
        assert(result.event, 'A recognized foreground app must produce typed source evidence.')
        const { facts } = result.event
        assert.deepEqual([...facts].sort((a, b) => a.value.localeCompare(b.value)),
          [{ ...phoneState, truth: playing }, { key: phoneState.key, value: 'study', truth: !playing }])
        assert(!JSON.stringify(result.event).includes('org.fixture.'))
        return result
      }
      const event = toTyped(externalId, playing, researching)
      const response = await sourcePost('connector-evidence', enrolledPhone, event)
      return { ...response, event }
    }

    const enrolledRoom = await command({ command: 'source-credential-issue', input: {
      ...room, speakerKey: 'voice-mother', addresseeKey: 'voice-xiaoyu',
    } })
    let earlierEpisode
    if (implicit) {
      const oneTime = timedEvidence('mother-to-xiaoyu-this-time', { source: room.source, text: episodeBoundAgreement })
      assert.deepEqual(await sourcePost('ingress', enrolledRoom, oneTime), { queued: true })
      const proposed = await waitFor(() => {
        if (episodeBoundCalls === 0) return
        return memory.prepare(
          'SELECT p.intents_json FROM memory_evidence e JOIN v2_evidence_projection p '
          + 'ON p.evidence_id=e.id AND p.scope_id=e.scope_id WHERE e.scope_id=? AND e.source_key=? '
          + "AND json_extract(e.payload_json, '$.transcript')=? AND p.intents_json IS NOT NULL",
        ).get(scopeId, room.source, episodeBoundAgreement)
      }, 'one-time ambient agreement')
      assert.equal(episodeBoundCalls, 1)
      assert.equal(standingCalls, 0)
      const candidates = JSON.parse(proposed.intents_json)
      assert.equal(candidates.length, 1)
      assert.equal(candidates[0].state, 'proposed')
      assert.equal(candidates[0].candidate.appliesTo, 'future_episodes')
      assert.equal(memory.prepare("SELECT count(*) AS count FROM v2_notice_intent WHERE scope_id=? AND state='active'")
        .get(scopeId).count, 0)
      earlierEpisode = await begin(desk, 'one-time-agreement-later-study', 1)
      assert.equal((await publishPhone('one-time-later-recreation', true)).status, 'recorded')
      assert.equal(decision(earlierEpisode.id), undefined)
      assert.deepEqual(await actions(), [])
      await report(desk, 'one-time-later-study-end', false)
      assert.equal(activity(), undefined)
    }
    const utterance = timedEvidence('mother-to-xiaoyu', { source: room.source, text: agreement })
    assert.deepEqual(await sourcePost('ingress', enrolledRoom, utterance), { queued: true })
    const intent = await waitFor(() => memory.prepare(
      "SELECT payload FROM v2_notice_intent WHERE scope_id=? AND state='active'").get(scopeId), 'standing family agreement')
    const standing = JSON.parse(intent.payload)
    assert.equal(standing.rule.source, 'ambient_claim')
    assert.equal(standing.rule.actor.person_id, personId)
    assert.equal(standing.recipientId, personId)
    assert.equal(standing.episodeId, undefined)
    if (sourceScoped) {
      assert.deepEqual(standing.rule.when, [deskContext, phoneContext])
      assert.equal(standingCalls, 1)
      const enrolledAuxiliary = await command({ command: 'source-credential-issue', input: auxiliary })
      const episode = await begin(desk, 'source-scoped-study-start', 1)
      const cameraEvidenceId = observations[0].id
      const claimsFor = evidenceId => memory.prepare(
        'SELECT claim.predicate, claim.value_json, claim.subject_person_id, link.stance '
        + 'FROM memory_claim claim JOIN memory_claim_evidence link ON link.scope_id=claim.scope_id '
        + 'AND link.claim_id=claim.id AND link.claim_revision=claim.revision WHERE link.scope_id=? AND link.evidence_id=?',
      ).all(scopeId, evidenceId).map(row => ({ key: row.predicate, value: JSON.parse(row.value_json),
        subject: row.subject_person_id, stance: row.stance }))
      const factsFor = evidenceId => {
        const row = memory.prepare('SELECT payload FROM v2_semantic_observation WHERE scope_id=? AND episode_id=? AND evidence_id=?')
          .get(scopeId, episode.id, evidenceId)
        return row && JSON.parse(row.payload).facts
      }
      async function submitText(source, origin, eventId, text) {
        const event = timedEvidence(eventId, { source: 'connector', text })
        assert.deepEqual(await sourcePost('ingress', source, event), { queued: true })
        const row = await waitFor(() => memory.prepare(
          'SELECT e.id FROM memory_evidence e JOIN v2_evidence_projection p ON p.scope_id=e.scope_id AND p.evidence_id=e.id '
          + "WHERE e.scope_id=? AND e.source_key=? AND json_extract(e.payload_json, '$.text')=? AND p.intents_json IS NOT NULL",
        ).get(scopeId, origin, text), eventId + ' projection')
        return { evidenceId: row.id, event }
      }

      assert.deepEqual(factsFor(cameraEvidenceId), [{ ...deskContext, truth: true }])
      assert.deepEqual(claimsFor(cameraEvidenceId), [{ ...deskContext, subject: personId, stance: 'supports' }])
      assert.equal(decision(episode.id)?.reason, 'evidence_missing')
      assert.deepEqual(await actions(), [])
      const extra = await submitText(enrolledAuxiliary, auxiliarySource, 'out-of-scope-phone-assertion', unrelatedText)
      assert.deepEqual(scopedConnectorCalls, [])
      assert.deepEqual(factsFor(extra.evidenceId), [])
      assert.deepEqual(claimsFor(extra.evidenceId), [])
      assert.equal(decision(episode.id)?.reason, 'evidence_missing')
      assert.deepEqual(await actions(), [])

      const digital = await submitText(enrolledPhone, phoneSource, 'approved-phone-assertion', phoneText)
      assert.deepEqual(scopedConnectorCalls, [digital.evidenceId])
      assert.deepEqual(factsFor(digital.evidenceId), [{ ...phoneContext, truth: true }])
      assert.deepEqual(claimsFor(digital.evidenceId), [{ ...phoneContext, subject: personId, stance: 'supports' }])
      const reasoning = decision(episode.id)
      assert.equal(reasoning?.reason, 'conditions_supported')
      assert.deepEqual([...reasoning.evidence_ids].sort(), [cameraEvidenceId, digital.evidenceId].sort())
      const delivery = await waitFor(async () => (await actions()).find(item => item.status === 'sent'), 'scoped source delivery')
      assert.equal(delivery.action.intentId, standing.rule.id)
      assert.equal(delivery.action.recipientId, personId)
      assert.equal(delivery.action.channel, 'local-file')
      assert.deepEqual(await sourcePost('ingress', enrolledPhone, digital.event), { queued: false })
      await report(desk, 'source-scoped-study-end', false)
      assert.deepEqual(await actions(), [delivery])
      await confirmDelivery(delivery.action)
      console.log(JSON.stringify({ scopeId, mode: 'family-source-scoped', episode, evidence: reasoning.evidence_ids,
        cameraHints: [deskContext], phoneHints: [phoneContext], auxiliaryModelCalls: 0, outOfScope: 'quiet',
        crossSourceFacts: 'discarded', actionId: delivery.action.id, outbox: 'sent' }))
      return
    }
    assert.deepEqual(standing.rule.when.find(item => item.value === phoneUse)?.connector,
      { ...phoneState, sourceKey: phoneSource, endpointId: phone.endpointId, bindingRevision: 1 })
    if (implicit) assert.deepEqual(standing.rule.exceptions, [[{ key: 'condition', value: researchException,
      connector: { ...researchState, sourceKey: phoneSource, endpointId: phone.endpointId, bindingRevision: 1 } }]])
    assert.equal(standingCalls, 1)
    const previousCaptures = implicit ? 1 : 0
    assert.equal(captureCalls, previousCaptures)
    assert.deepEqual(await actions(), [])
    assert.equal((await publishPhone('phone-without-activity', true)).status, 'ignored')

    const first = await begin(desk, 'quiet-study-start', previousCaptures + 1)
    if (adapter) assert.deepEqual(await checkAndroid(enrolledPhone.token), { ready: true, android: 'ready', endpoint: 'ready' })
    assert.equal(decision(first.id)?.reason, 'evidence_missing')
    assert.equal((await publishPhone('phone-idle', false)).status, 'recorded')
    assert.equal(decision(first.id)?.reason, 'condition_refuted')
    assert.deepEqual(await actions(), [])
    await report(desk, 'quiet-study-end', false)
    assert.equal(activity(), undefined)
    assert.equal((await publishPhone('phone-after-closure', true)).status, 'ignored')
    await staysQuiet(previousCaptures + 1)
    assert.deepEqual(await actions(), [])

    const second = await begin(desk, 'active-study-start', previousCaptures + 2)
    assert.notEqual(second.id, first.id)
    assert.equal(decision(second.id)?.reason, 'evidence_missing')
    assert.deepEqual(await actions(), [])
    if (adapter) {
      const before = androidReports
      const unknown = await sampleAndroid('org.fixture.unmapped')
      assert.equal(unknown.status, 'unknown')
      assert.equal(unknown.receiptStatus, 'recorded')
      assert.deepEqual(unknown.event.unknownKeys, [phoneState.key])
      assert.deepEqual(unknown.event.facts, [])
      assert.equal(androidReports, before + 1)
      assert.equal(decision(second.id)?.reason, 'evidence_missing')
      assert.deepEqual(await actions(), [])
      assert.equal((await sourcePost('connector-evidence', enrolledPhone, unknown.event)).status, 'duplicate')
      await delay(15)
    }
    let exceptionEvent
    if (implicit) {
      const result = await publishPhone('phone-research-permitted', true, true)
      assert.equal(result.status, 'recorded')
      exceptionEvent = result.event
      assert.equal(decision(second.id)?.reason, 'exception_applies')
      assert.deepEqual(await actions(), [])
    }
    const { status: phoneStatus, event: recreation } = await publishPhone('phone-recreation', true)
    assert.equal(phoneStatus, 'recorded')
    if (exceptionEvent) assert(Date.parse(recreation.capturedFrom) > Date.parse(exceptionEvent.capturedFrom))
    const reasoning = decision(second.id)
    assert.equal(reasoning?.reason, 'conditions_supported')
    assert.equal(reasoning.evidence_ids.length, 2)
    assert(reasoning.evidence_ids.includes(observations.at(-1).id))
    const evidence = reasoning.evidence_ids.map(id => memory.prepare(
      'SELECT source_key, kind, occurred_from FROM memory_evidence WHERE scope_id=? AND id=?').get(scopeId, id))
    assert.deepEqual(evidence.map(({ source_key, kind }) => [source_key, kind]).sort(),
      [[sourceKey, 'vlm'], [phoneSource, 'connector']].sort())
    assert.equal(evidence.find(item => item.kind === 'connector').occurred_from, Date.parse(recreation.capturedFrom))

    const delivery = await waitFor(async () => (await actions()).find(item => item.status === 'sent'), 'DSH delivery')
    const { action } = delivery
    assert.equal(action.intentId, standing.rule.id)
    assert.equal(action.recipientId, personId)
    assert.equal(action.channel, 'local-file')
    assert.equal(action.text, notice)
    assert.equal((await sourcePost('connector-evidence', enrolledPhone, recreation)).status, 'duplicate')
    await report(desk, 'active-study-end', false)
    assert.equal(activity(), undefined)
    await staysQuiet(previousCaptures + 2)
    assert.deepEqual(await actions(), [delivery])

    await confirmDelivery(action)
    if (adapter) assert.equal(androidReports, 5)
    const mode = implicit ? 'family-implicit' : android ? 'family-android' : 'family'
    console.log(JSON.stringify({ scopeId, mode, standingIntent: standing.rule.id, episodes: [first, second],
      phoneFalse: 'quiet', closedWindow: 'quiet', evidence: reasoning.evidence_ids, captures: captureCalls,
      ...(android && { androidReports, androidUnmapped: 'quiet', androidPreflight: ['waiting_for_activity', 'unauthorized', 'ready'] }),
      ...(implicit && { episodeLimited: 'quiet', narrowPermission: 'quiet', earlierEpisode }),
      framesPerCapture: 1, audioSeconds: 0, persistedMediaFiles: 0, standingCalls, actionId: action.id, outbox: 'sent' }))
  }

  if (family) {
    await verifyFamily()
  } else if (automatic) {
    await verifyAutomatic()
  } else {
    await command({ command: 'native-activity', input: { source: 'esp32-sense', endpointId: deviceId,
      episodeId: 'study', startsAt: now, endsAt: now + 45_000 } })
    const { id } = await command({ command: 'capture-schedule-arm', input: {
      scopeId, endpointId: deviceId, grantId: 'capture', startsAt: now, endsAt: now + 40_000, intervalMs: 30_000,
    } })
    const capturedAt = await verifyCapture(1, activity(), now + 40_000)
    const claims = await command({ command: 'claims', scopeId })
    assert(claims.some(claim => claim.predicate === 'activity' && claim.subjectPersonId === 'member'))
    const status = await command({ command: 'capture-schedule-status', scopeId, id })
    assert.equal(status.result, 'queued')
    assert.equal((await command({ command: 'capture-schedule-stop', scopeId, id })).stopped, true)
    console.log(JSON.stringify({ scopeId, capturedAt, captures: captureCalls, visualCalls, extractionCalls }))
  }
} finally {
  socket?.terminate()
  memory?.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  if (started) await launcher('Stop')
}
