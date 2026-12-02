import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

const runtime = 'scheduled-vision-' + randomUUID().slice(0, 8)
const dir = join('.tmp-dsh', runtime)
const devPort = 3184
const gatewayPort = 18790
const wssPort = 18791
const deviceId = 'kairos-vision-test'
const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 4, 0xff, 0xd9])
let visualCalls = 0
let extractionCalls = 0
let captureCalls = 0
let observedCapture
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
      observedCapture = evidence[0].occurredAt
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
  const now = Date.now()
  await command({ command: 'scope', input: { id: scopeId, kind: 'household', timeZone: 'Asia/Hong_Kong' } })
  await command({ command: 'person', input: { scopeId, id: 'member' } })
  await command({ command: 'native-bind', input: { source: 'esp32-sense', endpointId: deviceId, sourceKey,
    scopeId, purpose, timeZone: 'Asia/Hong_Kong', devicePersonId: 'member' } })
  await command({ command: 'native-activity', input: { source: 'esp32-sense', endpointId: deviceId,
    episodeId: 'study', startsAt: now, endsAt: now + 45_000 } })
  await command({ command: 'evidence', input: { scopeId, id: 'approval', sourceKey: 'setup',
    externalId: 'approval', kind: 'confirmation', receivedAt: now } })
  for (const operation of ['capture', 'remember']) await command({ command: 'grant', input: { scopeId, id: operation,
    grantedByPersonId: 'member', subjectPersonId: 'member', granteeRef: 'kairos', purpose, operation,
    confirmationEvidenceId: 'approval', validFrom: now, restrictions: { sourceKeys: [sourceKey], kinds: ['vlm'] } } })
  const { id } = await command({ command: 'capture-schedule-arm', input: {
    scopeId, endpointId: deviceId, grantId: 'capture', startsAt: now, endsAt: now + 40_000, intervalMs: 30_000,
  } })
  let claims = []
  for (let attempt = 0; attempt < 40 && claims.length === 0; attempt++) {
    if (boardError) throw boardError
    await delay(300)
    claims = await command({ command: 'claims', scopeId })
  }
  assert(claims.some(claim => claim.predicate === 'activity' && claim.subjectPersonId === 'member'))
  assert(observedCapture >= now && observedCapture < now + 40_000)
  assert.equal(captureCalls, 1)
  assert.equal(visualCalls, 1)
  assert.equal(extractionCalls, 1)
  const status = await command({ command: 'capture-schedule-status', scopeId, id })
  assert.equal(status.result, 'queued')
  assert.equal((await command({ command: 'capture-schedule-stop', scopeId, id })).stopped, true)
  console.log(JSON.stringify({ scopeId, capturedAt: observedCapture, captures: captureCalls, visualCalls, extractionCalls }))
} finally {
  socket?.terminate()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  if (started) await launcher('Stop')
}
