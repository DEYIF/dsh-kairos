import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

const args = process.argv.slice(2)
assert(args.length === 0 || (args.length === 1 && args[0] === '--automatic'),
  'Usage: node scripts/memory-v2-scheduled-vision-smoke.mjs [--automatic]')
const automatic = args.includes('--automatic')
const runtime = 'scheduled-vision-' + randomUUID().slice(0, 8)
const dir = join('.tmp-dsh', runtime)
const devPort = 3184
const gatewayPort = automatic ? 18890 : 18790
const wssPort = automatic ? 18891 : 18791
const deviceId = 'kairos-vision-test'
const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 4, 0xff, 0xd9])
let visualCalls = 0
let extractionCalls = 0
let captureCalls = 0
const observations = []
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
      content = { summary: 'One person is working at the desk.' }
    } else {
      extractionCalls++
      const { evidence, people } = JSON.parse(body.messages.at(-1).content)
      assert.equal(evidence[0].kind, 'vlm')
      assert.equal(people[0].id, 'member')
      assert.equal(typeof evidence[0].occurredAt, 'number')
      observations.push({ id: evidence[0].id, occurredAt: evidence[0].occurredAt })
      content = { intents: [], facts: [{
        key: 'activity', value: 'desk_work', truth: true, origin: 'observed',
        personId: 'member', evidenceIds: [evidence[0].id],
      }] }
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
  await command({ command: 'person', input: { scopeId, id: 'member' } })
  await command({ command: 'native-bind', input: { source: 'esp32-sense', endpointId: deviceId, sourceKey,
    scopeId, purpose, timeZone: 'Asia/Hong_Kong', devicePersonId: 'member' } })
  await command({ command: 'evidence', input: { scopeId, id: 'approval', sourceKey: 'setup',
    externalId: 'approval', kind: 'confirmation', receivedAt: now } })

  function grant(id, operation, source, kind) {
    return command({ command: 'grant', input: { scopeId, id, grantedByPersonId: 'member',
      subjectPersonId: 'member', granteeRef: 'kairos', purpose, operation, confirmationEvidenceId: 'approval',
      validFrom: now, restrictions: { sourceKeys: [source], kinds: [kind] } } })
  }

  await grant('capture', 'capture', sourceKey, 'vlm')
  await grant('remember', 'remember', sourceKey, 'vlm')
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

  async function verifyAutomatic() {
    const intervalMs = 6_000
    const maxWindowMs = 24_000
    await command({ command: 'native-bind', input: { source: 'connector', endpointId: ownerEndpoint,
      sourceKey: ownerSourceKey, scopeId, purpose, timeZone: 'Asia/Hong_Kong', devicePersonId: 'member' } })
    await grant('remember-owner', 'remember', ownerSourceKey, 'connector')

    function issue(grantId) {
      return command({ command: 'source-credential-issue', input: {
        source: 'connector', endpointId: ownerEndpoint, evidence: [{ key: presence.key, values: [presence.value] }],
        activity: { actorId: 'member', endpoints: [{ source: 'esp32-sense', endpointId: deviceId }],
          maxDurationMs: 48_000, observed: presence, capture: { endpointId: deviceId, grantId, intervalMs, maxWindowMs } },
      } })
    }

    async function report(source, externalId, truth, expectedStatus = 202) {
      const end = Date.now()
      const start = end - 1
      const response = await fetch('http://127.0.0.1:' + devPort + '/kairos/api/memory-v2/connector-evidence', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-kairos-source-token': source.token },
        body: JSON.stringify({ externalId, capturedFrom: new Date(start).toISOString(), capturedTo: new Date(end).toISOString(),
          facts: [{ ...presence, truth }] }), signal: AbortSignal.timeout(5_000),
      })
      assert.equal(response.status, expectedStatus, externalId)
      if (expectedStatus === 202) assert.equal((await response.json()).status, 'recorded', externalId)
      return start
    }

    async function begin(source, event, number) {
      const startsAt = await report(source, event, true)
      const current = activity()
      assert.equal(current?.startsAt, startsAt)
      assert.equal(current?.actorId, 'member')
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

    const original = await issue('capture')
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

    await grant('capture-restored', 'capture', sourceKey, 'vlm')
    const restored = await issue('capture-restored')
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

  if (automatic) {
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
