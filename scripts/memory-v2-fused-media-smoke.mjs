import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Temporal } from '@js-temporal/polyfill'
import WebSocket from 'ws'
import { createHomeAssistantRoomPresenceSource } from './home-assistant-room-presence-source.mjs'
import { createRoomTurnSegmenter } from './room-audio-turns.mjs'
import { createRoomSpeakerCapture } from './room-speaker-capture.mjs'
import { createRoomSpeakerMatcher } from './room-speaker-embedding.mjs'
import { createRoomSpeakerSource } from './room-speaker-source.mjs'

const args = process.argv.slice(2)
const sharedCamera = args.includes('--shared-camera')
const temporaryPermission = args.includes('--temporary-permission')
const independentPermission = args.includes('--independent-permission')
const homeAssistantAudience = args.includes('--home-assistant-audience')
const restartAfterAgreement = args.includes('--restart-after-agreement')
const boardReconnect = args.includes('--board-reconnect')
const androidOutageRecovery = args.includes('--android-outage-recovery')
const withdrawCameraProof = args.includes('--withdraw-camera-proof')
const terminalRebind = args.includes('--terminal-rebind')
const fixtureOptions = ['--shared-camera', '--temporary-permission', '--independent-permission', '--home-assistant-audience', '--restart-after-agreement',
  '--board-reconnect', '--android-outage-recovery', '--withdraw-camera-proof', '--terminal-rebind']
const [fixturePath] = args.filter(arg => !fixtureOptions.includes(arg))
assert(fixturePath && args.length === 1 + fixtureOptions.filter(option => args.includes(option)).length,
  'Usage: node scripts/memory-v2-fused-media-smoke.mjs <synthetic-fixture.json> ' + fixtureOptions.map(option => '[' + option + ']').join(' '))
assert(!homeAssistantAudience || sharedCamera, 'Home Assistant audience replay requires --shared-camera.')
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'))
const { wavPath, jpegPath, listenerAlias, phoneAliases, exceptionAliases, homeworkComposition, calendarActivity = false,
  frameCount = 1, androidForeground = false, roomStream, opportunity } = fixture
assert(frameCount === 1 || (calendarActivity && frameCount === 3), 'Only the calendar replay has a three-frame variant')
assert(typeof androidForeground === 'boolean' && (!androidForeground || (calendarActivity && frameCount === 1)))
assert(!androidOutageRecovery || androidForeground, 'Android outage recovery requires the Android foreground fixture.')
const burst = frameCount > 1
assert(typeof listenerAlias === 'string' && listenerAlias.length > 0)
assert(Array.isArray(phoneAliases) && phoneAliases.length > 0)
assert(Array.isArray(exceptionAliases) && (exceptionAliases.length > 0 || opportunity?.exception === null))
assert(typeof calendarActivity === 'boolean' && (!calendarActivity || homeworkComposition))
assert(!temporaryPermission || (roomStream?.temporaryPermissionPath && homeworkComposition),
  'The temporary permission replay requires a third spoken turn and a homework composition.')
assert(!independentPermission || (!temporaryPermission && roomStream?.independentPermissionPath
  && roomStream?.reportedPermissionPath && homeworkComposition), 'An independent permission replay needs its two extra spoken clips.')
assert(!terminalRebind || (sharedCamera && roomStream), 'Terminal rebind requires the shared-camera room-stream fixture.')
if (homeworkComposition) {
  assert(typeof homeworkComposition.withoutWritingJpegPath === 'string' && homeworkComposition.withoutWritingJpegPath.length > 0)
  assert(Array.isArray(homeworkComposition.aliases) && homeworkComposition.aliases.length > 0)
}
for (const model of ['MODEL', 'ASR', 'VLM']) {
  assert(process.env['KAIROS_DEV_' + model + '_NAME'], 'Missing dev model name for ' + model)
  const endpoint = new URL(process.env['KAIROS_DEV_' + model + '_URL'])
  assert.equal(endpoint.origin, 'http://127.0.0.1:' + endpoint.port, 'Use private local model endpoints.')
}
const [wav, jpeg] = await Promise.all([roomStream ? undefined : readFile(wavPath), readFile(jpegPath)])
const withoutWritingJpeg = homeworkComposition && await readFile(homeworkComposition.withoutWritingJpegPath)
const runtime = 'fused-media-' + randomUUID().slice(0, 8)
const dir = join('.tmp-dsh', runtime)
const feedPath = resolve(dir, 'calendar-feeds.json')
const icsPath = resolve(dir, 'fixture-calendar.ics')
const calendarUid = 'approved-test-window@kairos.test'
const calendarSummary = 'Synthetic calendar title for privacy assertion'
const port = 3184
const gatewayPort = 18990
const base = 'http://127.0.0.1:' + port
const api = base + '/kairos/api/memory-v2'
const deviceId = 'kairos-fused-test'
const actor = 'child'
const speaker = 'guardian'
const sibling = 'sibling'
const room = { source: 'room-dialogue', endpointId: roomStream ? deviceId : 'fused-room' }
const camera = { source: 'esp32-sense', endpointId: deviceId }
const audience = { source: 'connector', endpointId: 'fused-room-audience' }
const desk = { source: 'connector', endpointId: opportunity?.contextEndpoint ?? (calendarActivity ? 'fused-calendar' : 'fused-desk') }
const phone = { source: 'connector', endpointId: opportunity?.stateEndpoint ?? 'fused-phone' }
const siblingPhone = { source: 'connector', endpointId: opportunity?.otherStateEndpoint ?? 'fused-sibling-phone' }
const sourceKeys = { room: 'room-audio', camera: 'desk-camera', desk: opportunity?.contextEndpoint
  ?? (calendarActivity ? 'calendar-file' : 'desk-presence'), phone: opportunity?.stateEndpoint ?? 'phone-state' }
const presence = opportunity?.presence ?? { key: calendarActivity ? 'calendar.window_active' : 'desk.session', value: true }
const writing = opportunity?.visible ?? { key: 'visible.action', value: 'writing' }
const homework = opportunity?.context ?? (calendarActivity ? presence : { key: 'activity.purpose', value: 'homework' })
const freeWriting = opportunity?.otherContext ?? { key: 'activity.purpose', value: 'free_writing' }
const androidField = 'digital.phone.foreground_category'
const entertainment = opportunity?.trigger ?? (androidForeground
  ? { key: androidField, value: 'entertainment' } : { key: 'phone.entertainment', value: true })
const exception = opportunity?.exception === null ? undefined : opportunity?.exception ?? (androidForeground
  ? { key: androidField, value: 'research' } : { key: 'phone.research', value: true })
const scopeId = runtime
const timeZone = 'Asia/Hong_Kong'
const purpose = 'assist'
const shared = { scopeId, timeZone, purpose }
const roomPcmBytesPerSecond = 32_000
const roomCaptureSeconds = temporaryPermission ? 16 : roomStream?.seconds

function pcm16Mono(wav) {
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  let formatChecked = false
  for (let offset = 12; offset + 8 <= wav.length;) {
    const size = wav.readUInt32LE(offset + 4)
    const type = wav.toString('ascii', offset, offset + 4)
    const start = offset + 8
    assert(start + size <= wav.length, 'Incomplete synthetic WAV.')
    if (type === 'fmt ') {
      assert(size >= 16)
      assert.equal(wav.readUInt16LE(start), 1)
      assert.equal(wav.readUInt16LE(start + 2), 1)
      assert.equal(wav.readUInt32LE(start + 4), 16_000)
      assert.equal(wav.readUInt16LE(start + 14), 16)
      formatChecked = true
    }
    if (type === 'data') {
      assert(formatChecked && size > 0 && size % 2 === 0)
      return wav.subarray(start, start + size)
    }
    offset = start + size + size % 2
  }
  throw new Error('Missing PCM data in synthetic room WAV.')
}

async function loadRoomFixture(config) {
  assert(Number.isSafeInteger(roomCaptureSeconds) && roomCaptureSeconds >= 4 && roomCaptureSeconds <= 24)
  assert(typeof config.guardianAlias === 'string' && config.guardianAlias.length > 0)
  const pcm = Buffer.alloc(roomCaptureSeconds * roomPcmBytesPerSecond)
  const [guardian, child] = await Promise.all([speaker, actor].map(async speakerId => {
    const { clipPath, offsetMs, enrollmentPaths } = config[speakerId]
    assert(Number.isSafeInteger(offsetMs) && offsetMs >= 200)
    assert(Array.isArray(enrollmentPaths) && enrollmentPaths.length >= 2)
    const [wav, clips] = await Promise.all([readFile(clipPath), Promise.all(enrollmentPaths.map(path => readFile(path)))])
    return { speakerId, start: offsetMs * roomPcmBytesPerSecond / 1_000, audio: pcm16Mono(wav), clips }
  }))
  assert(guardian.start + guardian.audio.length + 400 * roomPcmBytesPerSecond / 1_000 <= child.start,
    'Fixture speakers must be separated by quiet PCM.')
  const turns = [guardian, child]
  if (temporaryPermission) turns.push({ start: child.start + child.audio.length + 800 * roomPcmBytesPerSecond / 1_000,
    audio: pcm16Mono(await readFile(config.temporaryPermissionPath)) })
  const lastTurn = turns.at(-1)
  assert(lastTurn.start + lastTurn.audio.length + 400 * roomPcmBytesPerSecond / 1_000 <= pcm.length,
    'The streamed fixture needs a quiet tail.')
  for (const turn of turns) turn.audio.copy(pcm, turn.start)
  const matchSpeaker = createRoomSpeakerMatcher({
    runtimePath: resolve(config.runtimePath), modelPath: resolve(config.modelPath),
    enrollments: [guardian, child].map(({ speakerId, clips }) => ({ speakerId, clips })),
  })
  return { pcm, matchSpeaker }
}

const roomFixture = roomStream && await loadRoomFixture(roomStream)

async function launch(action) {
  const args = ['-NoProfile', '-File', 'scripts/kairos-dev.ps1', '-Action', action, '-RuntimeName', runtime, '-Port', String(port)]
  if (action === 'Start') args.push('-DeviceGateway', '-DevicePerception', '-RealModel',
    '-GatewayHttpPort', String(gatewayPort), '-GatewayWssPort', String(gatewayPort + 1))
  if (action === 'Start' && roomStream) args.push('-RoomAudioGateway')
  const child = spawn('pwsh.exe', args, {
    windowsHide: true, stdio: 'inherit', env: { ...process.env, KAIROS_DEV_MODEL_RESPONSE_FORMAT: 'json_schema',
      KAIROS_DEV_GROUND_OBSERVATIONS: '1', KAIROS_DEV_COMPACT_STANDING: '1', KAIROS_DEV_MODEL_TIMEOUT_MS: '30000',
      KAIROS_DEV_CALENDAR_FEEDS_FILE: calendarActivity ? feedPath : '' },
  })
  assert.equal((await once(child, 'exit'))[0], 0, 'Dev launcher ' + action)
}

let started = false
let board
let memory
let observedError
let captures = 0
const captureRequests = []
let currentJpeg = jpeg
let omitLastFrame = false
let beforeVisionFrame
let afterVisionFrames
let homeAssistantPeer
let roomCapture
let roomAudio = roomFixture && { seconds: roomCaptureSeconds, pcm: roomFixture.pcm }
const playback = []
const received = new Map()
const at = epoch => new Date(epoch).toISOString()

async function sendRoomCapture(event, socket) {
  assert(!roomCapture || roomCapture.endedAt, 'Expected the earlier authorized capture to have ended.')
  assert.equal(event.frames, 0)
  const { seconds, pcm } = roomAudio
  assert.equal(event.seconds, seconds)
  assert.equal(event.roomPcmClock, true)
  const capture = { id: event.id, startedAt: Date.now() }
  roomCapture = capture
  const frameDurationMs = 20
  const frameBytes = frameDurationMs * roomPcmBytesPerSecond / 1_000
  const header = Buffer.alloc(17)
  header[0] = 7
  header.writeUInt32BE(event.id, 1)
  header.writeUInt32BE(1, 5)
  const began = performance.now()
  for (let offset = 0; offset < pcm.length; offset += frameBytes) {
    if (capture.canceled) return
    header.writeBigUInt64BE(160_000n + BigInt(offset / 2), 9)
    socket.send(Buffer.concat([header, pcm.subarray(offset, offset + frameBytes)]))
    const remaining = (offset + frameBytes) * 1_000 / roomPcmBytesPerSecond - (performance.now() - began)
    await delay(Math.max(0, Math.ceil(remaining)))
  }
  if (capture.canceled) return
  socket.send(JSON.stringify({ type: 'sense.done', id: event.id, status: 'ok' }))
  capture.endedAt = Date.now()
}

function replayFrame(image, index) {
  // Distinct valid JPEG samples of the same synthetic scene for a transport check.
  assert.equal(image.readUInt16BE(0), 0xffd8)
  const comment = Buffer.from([0xff, 0xfe, 0, 3, index])
  return Buffer.concat([image.subarray(0, 2), comment, image.subarray(2)])
}

async function replaceFile(path, value) {
  const staging = path + '.tmp'
  await writeFile(staging, value, { mode: 0o600 })
  await rename(staging, path)
}

const calendarTime = epoch => at(epoch).replace(/[-:]|\.\d{3}/gu, '')
let calendarSequence = 0
let scheduledWindow
async function writeCalendar(window, status = 'CONFIRMED', sequence = calendarSequence++) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Kairos//Synthetic local calendar test//EN']
  if (window) {
    lines.push('BEGIN:VEVENT', 'UID:' + calendarUid, 'DTSTAMP:' + calendarTime(Date.now()),
      'DTSTART:' + calendarTime(window.startsAt), 'DTEND:' + calendarTime(window.endsAt),
      'SEQUENCE:' + sequence, 'STATUS:' + status, 'SUMMARY:' + calendarSummary, 'END:VEVENT')
  }
  await replaceFile(icsPath, [...lines, 'END:VCALENDAR', ''].join('\r\n'))
}

async function waitFor(read, label) {
  const until = Date.now() + 32_000
  do {
    if (observedError) throw observedError
    const value = await read()
    if (value) return value
    await delay(180)
  } while (Date.now() < until)
  throw new Error('Timed out waiting for ' + label)
}

async function connectSimulatedBoard(pair, deviceToken, bootId, destination = deviceId) {
  const socket = new WebSocket('wss://127.0.0.1:' + (gatewayPort + 1) + '/device', {
    ca: await readFile(join(pair, 'server.cert.pem')), headers: { authorization: 'Bearer ' + deviceToken },
  })
  socket.on('message', async (bytes, binary) => {
    try {
      if (binary) {
        assert.equal(bytes[0], 1)
        const id = bytes.readUInt32BE(1)
        received.set(id, (received.get(id) ?? 0) + (bytes.length - 5) / 2)
        return
      }
      const event = JSON.parse(bytes.toString())
      if (roomStream && event.type === 'cancel' && event.id === roomCapture?.id) roomCapture.canceled = true
      if (event.type === 'sense') {
        if (roomStream && event.seconds > 0) return await sendRoomCapture(event, socket)
        assert.equal(event.frames, frameCount)
        assert.equal(event.seconds, 0)
        captures++
        const image = currentJpeg
        const request = { id: event.id, bootId, startedAt: Date.now(), sentAt: [] }
        captureRequests.push(request)
        if (beforeVisionFrame) {
          const beforeFrame = beforeVisionFrame
          beforeVisionFrame = undefined
          await beforeFrame(socket, request)
        }
        const count = frameCount - Number(omitLastFrame)
        for (let index = 0; index < count; index++) {
          const header = Buffer.alloc(5)
          header[0] = 3
          header.writeUInt32BE(event.id, 1)
          request.sentAt.push(Date.now())
          socket.send(Buffer.concat([header, burst ? replayFrame(image, index) : image]))
          if (index + 1 < count) await delay(100)
        }
        if (afterVisionFrames) {
          const afterFrames = afterVisionFrames
          afterVisionFrames = undefined
          await afterFrames(socket, request)
        }
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'sense.done', id: event.id, status: 'ok' }))
        }
      }
      if (event.type === 'play.end') {
        const samples = received.get(event.id)
        assert(samples > 0)
        assert.equal(event.samples, samples)
        socket.send(JSON.stringify({ type: 'play.done', id: event.id, status: 'played', samples }))
        playback.push({ id: event.id, samples, destination })
      }
    } catch (error) { observedError = error }
  })
  await once(socket, 'open')
  const hello = once(socket, 'message')
  socket.send(JSON.stringify({ type: 'hello', version: 2, deviceId: destination, bootId, autonomous: true, audio: true, opus: false,
    ...(roomStream && { roomPcmClock: true }) }))
  assert.equal(JSON.parse((await hello)[0].toString()).type, 'hello.ack')
  return socket
}

try {
  await launch('Start')
  started = true
  const controlToken = (await readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8')).trim()
  const pair = join(dir, 'data', 'device-gateway', '127.0.0.1')
  const deviceToken = (await readFile(join(pair, 'device.token'), 'utf8')).trim()
  board = await connectSimulatedBoard(pair, deviceToken, runtime)

  async function command(command, body) {
    const response = await fetch(api, { method: 'POST', headers: { 'content-type': 'application/json', 'x-kairos-control-token': controlToken },
      body: JSON.stringify({ command, ...body }), signal: AbortSignal.timeout(8_000) })
    const data = await response.json()
    assert.equal(response.status, 200, command + ': ' + data.error)
    return data.result
  }

  async function sourcePost(path, token, body, headers = { 'content-type': 'application/json' }) {
    const response = await fetch(api + '/' + path, { method: 'POST', headers: { ...headers, 'x-kairos-source-token': token },
      body, signal: AbortSignal.timeout(50_000) })
    assert.equal(response.status, 202, path + ': ' + response.status)
    return response.json()
  }
  async function pauseExecutor(paused) {
    const response = await fetch(base + '/orchestrator/api/executor/pause', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
      body: JSON.stringify({ paused }), signal: AbortSignal.timeout(8_000),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { paused })
  }

  const now = Date.now()
  await command('scope', { input: { id: scopeId, kind: 'household', timeZone } })
  await command('person', { input: { scopeId, id: speaker, displayName: '家长' } })
  await command('person', { input: { scopeId, id: actor, displayName: listenerAlias } })
  await command('person', { input: { scopeId, id: sibling, displayName: '另一位成员' } })
  await command('evidence', { input: { scopeId, id: 'fixture-consent', sourceKey: 'fixture', externalId: 'fixture-consent',
    kind: 'confirmation', receivedAt: now - 60_000 } })
  function grant(id, personId, operation, restrictions) {
    return command('grant', { input: { scopeId, id, grantedByPersonId: personId, subjectPersonId: personId,
      granteeRef: 'kairos', purpose, operation, confirmationEvidenceId: 'fixture-consent', validFrom: now - 60_000, restrictions } })
  }
  for (const person of [speaker, actor]) {
    for (const operation of ['capture', 'remember']) {
      await grant(person + '-' + operation, person, operation, { sourceKeys: [sourceKeys.room], kinds: ['asr'] })
    }
  }
  await grant('camera-capture', actor, 'capture', {
    sourceKeys: [sourceKeys.camera], kinds: ['vlm'], ...(burst && { maxFrames: frameCount }),
  })
  await grant('camera-remember', actor, 'remember', { sourceKeys: [sourceKeys.camera], kinds: ['vlm'] })
  for (const source of ['desk', 'phone']) {
    await grant(source + '-remember', actor, 'remember', { sourceKeys: [sourceKeys[source]], kinds: ['connector'] })
  }
  const siblingSource = 'sibling-phone-state'
  await grant('sibling-phone-remember', sibling, 'remember', { sourceKeys: [siblingSource], kinds: ['connector'] })
  const bindMember = (endpoint, sourceKey, options = {}) => command('native-bind', { input: {
    ...shared, ...endpoint, sourceKey, devicePersonId: actor, ...options,
  } })
  let audienceAuth
  if (sharedCamera) {
    await bindMember(audience, audience.endpointId, { audienceDeviceId: deviceId })
    await grant('audience-remember', actor, 'remember', { sourceKeys: [audience.endpointId], kinds: ['room-audience'] })
    audienceAuth = await command('source-credential-issue', { input: { ...audience,
      evidence: [{ key: 'room.recipient_alone', values: [true, false] }] } })
  }
  const route = await command('terminal-bind', { input: { scopeId, recipientId: actor, channel: 'esp32', destination: deviceId,
    ...(terminalRebind && { audienceEndpointId: audience.endpointId }) } })
  await grant('play', actor, 'deliver', { sourceKeys: [sourceKeys.room], channels: ['esp32'], routeIds: [route.id] })
  let pollHomeAssistant
  let roster
  if (homeAssistantAudience) {
    const entityId = 'sensor.fused_room_roster'
    const token = randomUUID()
    const endpoint = '/api/states/' + entityId
    homeAssistantPeer = createServer((request, response) => {
      if (request.method !== 'GET' || request.url !== endpoint
        || request.headers.authorization !== 'Bearer ' + token) return response.writeHead(403).end()
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        entity_id: entityId, state: 'tracking', last_reported: at(Date.now()), attributes: { kairos_roster: roster },
      }))
    })
    for (let attempt = 1; ; attempt++) {
      try {
        const listening = once(homeAssistantPeer, 'listening')
        homeAssistantPeer.listen(randomInt(49_152, 65_536), '127.0.0.1')
        await listening
        break
      } catch (error) {
        if (attempt === 8 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
      }
    }
    pollHomeAssistant = createHomeAssistantRoomPresenceSource({
      homeAssistantUrl: 'http://127.0.0.1:' + homeAssistantPeer.address().port, homeAssistantTokenEnv: 'HA_FIXTURE_TOKEN',
      entityId, baseUrl: base, roomId: scopeId, recipients: [{ recipientId: actor, tokenEnv: 'KAIROS_FIXTURE_AUDIENCE_TOKEN' }],
    }, { env: { HA_FIXTURE_TOKEN: token, KAIROS_FIXTURE_AUDIENCE_TOKEN: audienceAuth.token } })
  }
  async function reportRoomAudience(recipientAlone, observedAt = Date.now()) {
    if (pollHomeAssistant) {
      roster = { roomId: scopeId, observedAt: at(observedAt), complete: recipientAlone !== null,
        occupants: [recipientAlone === true ? actor : recipientAlone === false ? sibling : null] }
      return pollHomeAssistant()
    }
    const { status } = await sourcePost('room-audience', audienceAuth.token,
      JSON.stringify({ observedAt: at(observedAt), recipientAlone }))
    assert.equal(status, 'recorded')
  }
  const bindCamera = options => bindMember(camera, sourceKeys.camera, {
    ...options, ...(sharedCamera && { audienceEndpointId: audience.endpointId }),
  })
  await bindMember(desk, sourceKeys.desk, calendarActivity ? { providerActivityWindow: true } : {})
  if (homeworkComposition) {
    await bindCamera({
      observationPredicates: [writing],
      observationCompositions: [{
        aliases: homeworkComposition.aliases,
        observation: writing,
        context: { endpointId: desk.endpointId, ...homework },
      }],
    })
  }
  await bindMember(phone, sourceKeys.phone, { predicateCatalog: [
    { ...entertainment, aliases: phoneAliases }, ...(exception ? [{ ...exception, aliases: exceptionAliases }] : []),
  ] })
  await bindMember(siblingPhone, siblingSource, { devicePersonId: sibling })
  await command('native-bind', { input: { ...shared, ...room, sourceKey: sourceKeys.room,
    peopleBySender: { [speaker]: speaker, [actor]: actor }, ambientReminders: { [speaker]: { [actor]: 'esp32' } },
    futureEpisodeWindowMs: 600_000 } })
  function issueRoomCredential(speakerKey, addresseeKey, aliases) {
    return command('source-credential-issue', { input: { ...room, speakerKey, addresseeKey,
      audio: { addressees: [{ key: addresseeKey, aliases }] } } })
  }
  const credentials = await issueRoomCredential(speaker, actor, independentPermission ? [listenerAlias, '小宇'] : [listenerAlias])
  const from = now - 15_000
  memory = new DatabaseSync(join(dir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  let streamedRoom
  let captureIndependentTurn
  let captureNewAgreement
  if (roomStream) {
    const childCredentials = await issueRoomCredential(actor, speaker, [roomStream.guardianAlias])
    const tokens = new Map([[speaker, credentials.token], [actor, childCredentials.token]])
    const source = createRoomSpeakerSource({ baseUrl: base, matchSpeaker: roomFixture.matchSpeaker, tokenFor: id => tokens.get(id) })
    const createCapture = seconds => createRoomSpeakerCapture({ baseUrl: base, gatewayUrl: 'http://127.0.0.1:' + gatewayPort,
      gatewayToken: deviceToken, captureToken: credentials.token, deviceId, seconds,
      continuousAudio: true, streamAudio: true, source, segmenter: createRoomTurnSegmenter(),
    })
    const result = await createCapture(roomCaptureSeconds).sample()
    assert.equal(result.status, 'segmented')
    assert.deepEqual(result.turns.map(({ status, speakerId }) => ({ status, speakerId })), [
      { status: 'queued', speakerId: speaker }, { status: 'queued', speakerId: actor },
      ...(temporaryPermission ? [{ status: 'queued', speakerId: speaker }] : []),
    ])
    assert(roomCapture.endedAt, 'The streaming board must finish the authorized capture.')
    const evidenceFor = externalId => 'native:' + createHash('sha256').update(JSON.stringify(
      [scopeId, room.source, room.endpointId, externalId, 'asr'])).digest('hex')
    if (terminalRebind) {
      captureNewAgreement = async () => {
        roomAudio = { seconds: roomCaptureSeconds, pcm: roomFixture.pcm }
        const captured = await createCapture(roomCaptureSeconds).sample()
        assert.equal(captured.status, 'segmented')
        assert.deepEqual(captured.turns.map(({ status, speakerId }) => ({ status, speakerId })),
          [{ status: 'queued', speakerId: speaker }, { status: 'queued', speakerId: actor }])
        return evidenceFor(captured.turns[0].externalId)
      }
    }
    const [guardianEvidenceId, replyEvidenceId, permissionEvidenceId] = result.turns.map(turn => evidenceFor(turn.externalId))
    const linked = memory.prepare('SELECT parent_id AS parentId FROM memory_evidence_parent WHERE scope_id = ? AND evidence_id = ?')
    const parent = await waitFor(() => linked.get(scopeId, replyEvidenceId), 'durable child conversation reply')
    assert.equal(parent.parentId, guardianEvidenceId)
    const spokenEvidence = memory.prepare(`SELECT evidence.payload_json AS payload, participants.person_id AS speaker,
      evidence.occurred_to AS endedAt
      FROM memory_evidence AS evidence JOIN memory_evidence_participant AS participants
        ON evidence.scope_id = participants.scope_id AND evidence.id = participants.evidence_id
      WHERE evidence.scope_id = ? AND evidence.id = ? AND participants.relation = 'speaker'`)
    const reply = spokenEvidence.get(scopeId, replyEvidenceId)
    assert.equal(reply.speaker, actor)
    streamedRoom = { guardianEvidenceId, replyEvidenceId, reply: JSON.parse(reply.payload).transcript, seconds: roomCaptureSeconds }
    if (independentPermission) {
      captureIndependentTurn = async path => {
        const seconds = 6
        const offset = 0.35 * roomPcmBytesPerSecond
        const pcm = Buffer.alloc(seconds * roomPcmBytesPerSecond)
        const voice = pcm16Mono(await readFile(path))
        assert(voice.length + offset + roomPcmBytesPerSecond * 0.4 <= pcm.length)
        voice.copy(pcm, offset)
        roomAudio = { seconds, pcm }
        const result = await createCapture(seconds).sample()
        assert.equal(result.status, 'segmented')
        assert.deepEqual(result.turns.map(({ status, speakerId }) => ({ status, speakerId })), [{ status: 'queued', speakerId: speaker }])
        const evidenceId = evidenceFor(result.turns[0].externalId)
        await waitFor(() => memory.prepare(`SELECT 1 FROM v2_evidence_projection
          WHERE scope_id=? AND evidence_id=? AND purpose=? AND intents_json IS NOT NULL`).get(scopeId, evidenceId, purpose),
        'independent spoken turn projection')
        const observed = spokenEvidence.get(scopeId, evidenceId)
        assert.equal(observed.speaker, speaker)
        assert.equal(linked.get(scopeId, evidenceId), undefined, 'This recording must stand on its own.')
        const addressee = memory.prepare(`SELECT person_id FROM memory_evidence_participant
          WHERE scope_id=? AND evidence_id=? AND relation='addressee'`).get(scopeId, evidenceId)
        assert.equal(addressee?.person_id, actor)
        return { evidenceId, transcript: JSON.parse(observed.payload).transcript, endedAt: observed.endedAt }
      }
    }
    if (permissionEvidenceId) {
      const permission = await waitFor(() => spokenEvidence.get(scopeId, permissionEvidenceId), 'verified spoken permission')
      assert.equal(permission.speaker, speaker)
      assert.equal(linked.get(scopeId, permissionEvidenceId)?.parentId, replyEvidenceId)
      const original = JSON.parse(spokenEvidence.get(scopeId, guardianEvidenceId).payload).transcript
      const permissionTranscript = JSON.parse(permission.payload).transcript
      console.log(JSON.stringify({ scopeId, original, reply: streamedRoom.reply, permissionTranscript }))
      streamedRoom.permission = { evidenceId: permissionEvidenceId, transcript: permissionTranscript, endedAt: permission.endedAt }
    }
  } else {
    assert.deepEqual(await sourcePost('room-audio', credentials.token, wav, { 'content-type': 'audio/wav',
      'x-kairos-source-event-id': 'approved-synthetic-wav', 'x-kairos-captured-from': at(from),
      'x-kairos-captured-to': at(from + 8_000) }), { queued: true })
  }
  const payload = (sql, ...values) => {
    const row = memory.prepare(sql).get(...values)
    return row && JSON.parse(row.payload)
  }
  const intent = await waitFor(() => payload(
    "SELECT payload FROM v2_notice_intent WHERE scope_id=? AND state='active'", scopeId), 'active intent from the WAV')
  const basis = memory.prepare('SELECT source_key,kind,occurred_from,payload_json FROM memory_evidence WHERE scope_id=? AND id=?')
    .get(scopeId, intent.basisEvidenceId)
  assert.equal(basis.source_key, sourceKeys.room)
  assert.equal(basis.kind, 'asr')
  if (streamedRoom) {
    assert.equal(intent.basisEvidenceId, streamedRoom.guardianEvidenceId)
    assert(basis.occurred_from >= now && basis.occurred_from < roomCapture.endedAt)
  } else assert.equal(basis.occurred_from, from)
  const { transcript } = JSON.parse(basis.payload_json)
  assert(transcript.includes(listenerAlias))
  assert.equal(intent.rule.source, 'ambient_claim')
  assert.equal(intent.rule.actor.person_id, actor)
  assert.equal(intent.recipientId, actor)
  assert(intent.rule.when.some(item => item.connector?.key === entertainment.key
    && item.connector.value === entertainment.value), JSON.stringify(intent.rule))
  if (exception) assert(intent.rule.exceptions.flat().some(item => item.connector?.key === exception.key
    && item.connector.value === exception.value), JSON.stringify(intent.rule))
  else assert.deepEqual(intent.rule.exceptions, [])
  const visualConditions = intent.rule.when.filter(item => !item.connector)
  assert.equal(visualConditions.length, 1, JSON.stringify(intent.rule))
  if (homeworkComposition) {
    assert(intent.rule.when.some(item => item.connector?.endpointId === desk.endpointId
      && item.connector.key === homework.key && item.connector.value === homework.value), JSON.stringify(intent.rule))
    assert(visualConditions.some(item => item.observation?.endpointId === camera.endpointId
      && item.key === writing.key && item.value === writing.value), JSON.stringify(intent.rule))
  } else {
    await bindCamera({ observationPredicates: visualConditions.map(({ key, value }) => ({ key, value })) })
  }
  const deskPermissions = [{ key: presence.key, values: [true] }]
  if (homeworkComposition && !calendarActivity) deskPermissions.push({ key: homework.key, values: [homework.value, freeWriting.value] })
  const deskAuth = await command('source-credential-issue', { input: { ...desk, evidence: deskPermissions,
    activity: { actorId: actor, endpoints: [camera, phone], maxDurationMs: 65_000, observed: presence,
      capture: { endpointId: deviceId, grantId: 'camera-capture', intervalMs: 30_000, maxWindowMs: 34_000,
        ...(burst && { frameCount }) } } } })
  if (calendarActivity) {
    await writeCalendar(undefined)
    await replaceFile(feedPath, JSON.stringify([{
      filePath: icsPath, uid: calendarUid, endpointId: desk.endpointId, scopeId, actorId: actor, purpose, token: deskAuth.token,
    }]))
  }
  const phonePermissions = androidForeground ? [{ key: androidField, values: [entertainment.value, exception.value] }]
    : [entertainment, ...(exception ? [exception] : [])].map(({ key, value }) => ({ key, values: [value] }))
  const issuePhone = endpoint => command('source-credential-issue', { input: { ...endpoint, evidence: phonePermissions } })
  const phoneAuth = await issuePhone(phone)
  const otherPhoneAuth = await issuePhone(siblingPhone)
  const event = (externalId, facts) => ({ externalId, capturedFrom: at(Date.now() - 1), facts })
  const submit = (token, evidence) => sourcePost('connector-evidence', token, JSON.stringify(evidence))
  const getDecision = id => payload(
    'SELECT payload FROM v2_notice_decision WHERE scope_id=? AND occurrence_id=? ORDER BY sequence DESC LIMIT 1', scopeId, id)?.result
  const actions = () => command('actions', { scopeId })
  const android = androidForeground ? await import('./android-foreground-source.mjs') : undefined
  const androidPackages = { entertainment: 'org.fixture.player', research: 'org.fixture.lookup', unknown: 'org.fixture.unmapped' }
  const androidConfig = {
    baseUrl: base, tokenEnv: 'KAIROS_ANDROID_FIXTURE_TOKEN', serial: 'fixture-android', adbPath: 'adb.exe',
    pollIntervalMs: 1_000, evidenceTtlMs: 12_000, fieldKey: androidField,
    packageCategories: { [androidPackages.entertainment]: 'entertainment', [androidPackages.research]: 'research' },
  }
  async function publishPhone(token, id, category = 'entertainment', observedAt) {
    if (android) {
      const packageName = androidPackages[category]
      assert(packageName || category === 'offline')
      const result = await android.sampleAndPublish(androidConfig, { token, ...(observedAt !== undefined && { now: () => observedAt }),
        queryForeground: async () => {
          if (category === 'offline') throw new Error('Fixture Android disconnected')
          return [
            'ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)',
            '  mResumedActivity: ActivityRecord{7d9900 u0 ' + packageName + '/.MainActivity t41}',
          ].join('\n')
        } })
      assert(result.event, 'Every fixture sample, including unknown, must be sent through the Android adapter')
      assert(!JSON.stringify(result.event).includes('org.fixture.'))
      if (category === 'unknown' || category === 'offline') {
        assert.equal(result.status, 'unknown')
        assert.deepEqual(result.event.unknownKeys, [androidField])
        assert.deepEqual(result.event.facts, [])
      } else {
        assert.deepEqual(result.event.facts, [
          { ...entertainment, truth: category === 'entertainment' },
          { ...exception, truth: category === 'research' },
        ])
      }
      return { status: result.receiptStatus ?? result.status, event: result.event }
    }
    const evidence = event(id, [{ ...entertainment, truth: category !== 'neutral' },
      ...(exception ? [{ ...exception, truth: category === 'research' }] : [])])
    return { ...await submit(token, evidence), event: evidence }
  }
  let continuity
  const memoryPath = join(dir, 'data', 'memory-v2', 'kairos.sqlite')
  const roomEvidence = () => memory.prepare('SELECT id FROM memory_evidence WHERE scope_id=? AND source_key=? AND kind=? ORDER BY id')
    .all(scopeId, sourceKeys.room, 'asr').map(row => row.id)
  if (restartAfterAgreement) {
    const readPid = async server => JSON.parse(await readFile(join(dir, 'run', server + '.json'), 'utf8')).pid
    const asrEvidenceBefore = roomEvidence()
    const previousPids = await Promise.all(['server', 'gateway'].map(readPid))
    const disconnected = once(board, 'close')
    board.terminate()
    await disconnected
    board = undefined
    memory.close()
    memory = undefined
    await launch('Stop')
    started = false
    await assert.rejects(fetch(base + '/kairos/api/overview', { signal: AbortSignal.timeout(2_000) }))
    await launch('Start')
    started = true
    const restartedPids = await Promise.all(['server', 'gateway'].map(readPid))
    for (const [index, pid] of restartedPids.entries()) assert.notEqual(pid, previousPids[index])
    board = await connectSimulatedBoard(pair, deviceToken, runtime + '-reconnected')
    memory = new DatabaseSync(memoryPath, { readOnly: true })
    assert.deepEqual(payload('SELECT payload FROM v2_notice_intent WHERE scope_id=? AND id=?', scopeId, intent.rule.id), intent)
    assert.deepEqual(roomEvidence(), asrEvidenceBefore)
    assert.deepEqual(await actions(), [])
    continuity = { previousPids, restartedPids, evidence: asrEvidenceBefore, intentId: intent.rule.id }
  }
  assert.equal((await publishPhone(phoneAuth.token, 'phone-before-activity')).status, 'ignored')
  const visualForEpisode = memory.prepare(
    'SELECT o.payload, e.payload_json, e.occurred_from AS capturedFrom, e.occurred_to AS capturedTo '
    + 'FROM v2_semantic_observation o JOIN memory_evidence e '
    + 'ON e.scope_id=o.scope_id AND e.id=o.evidence_id WHERE o.scope_id=? AND o.episode_id=? AND e.source_key=?'
  )
  const cameraActivity = () => payload("SELECT payload FROM v2_native_activity WHERE source='esp32-sense' AND endpoint_id=?", deviceId)
  const calendarClosures = []
  let earlierCancellation
  if (calendarActivity) {
    const response = await fetch(api + '/connector-evidence', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kairos-source-token': deskAuth.token },
      body: JSON.stringify(event('public-calendar-window', [{ ...presence, truth: true }])),
      signal: AbortSignal.timeout(8_000),
    })
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: 'Use the enrolled local provider for this activity' })
    assert.equal(cameraActivity(), undefined)
    assert.equal(captures, 0)
  }
  let homeAssistantHeartbeat
  let boardContinuity
  async function startEpisode(name, frame, contextFacts = [],
    { incomplete = false, roomState = true, inFlightChange = false, staleRoomState = false, refreshRoomState = false,
      reconnectDuringCapture = false, replayOldRequest = false } = {}) {
    currentJpeg = frame
    omitLastFrame = incomplete
    if (sharedCamera) {
      const observedAt = Date.now() - (staleRoomState ? 16_000 : 0)
      const result = await reportRoomAudience(roomState, observedAt)
      if (homeAssistantAudience) {
        assert.deepEqual(result, staleRoomState ? { status: 'ignored' }
          : { status: 'polled', recorded: 1, duplicate: 0, ignored: 0, failed: 0 })
      }
      beforeVisionFrame = inFlightChange ? () => reportRoomAudience(false) : undefined
      afterVisionFrames = refreshRoomState ? async () => {
        await delay(50)
        const refreshedAt = Date.now()
        const heartbeat = await reportRoomAudience(true, refreshedAt)
        assert.deepEqual(heartbeat, { status: 'polled', recorded: 1, duplicate: 0, ignored: 0, failed: 0 })
        homeAssistantHeartbeat = { observedAt, refreshedAt }
      } : undefined
    }
    if (reconnectDuringCapture) {
      afterVisionFrames = async (oldSocket, request) => {
        const disconnected = once(oldSocket, 'close')
        const newBootId = runtime + '-new-capture'
        board = await connectSimulatedBoard(pair, deviceToken, newBootId)
        await disconnected
        assert.equal(oldSocket.readyState, WebSocket.CLOSED)
        boardContinuity = { oldRequestId: request.id, oldBootId: request.bootId, newBootId,
          oldFramesSent: request.sentAt.length }
      }
    }
    if (replayOldRequest) {
      beforeVisionFrame = (socket, request) => {
        assert.equal(request.bootId, boardContinuity.newBootId)
        assert.notEqual(request.id, boardContinuity.oldRequestId)
        // A delayed reply for the interrupted request cannot complete this request.
        const header = Buffer.alloc(5)
        header[0] = 3
        header.writeUInt32BE(boardContinuity.oldRequestId, 1)
        socket.send(Buffer.concat([header, jpeg]))
        socket.send(JSON.stringify({ type: 'sense.done', id: boardContinuity.oldRequestId, status: 'ok' }))
        boardContinuity.newRequestId = request.id
      }
    }
    const previousCaptures = captureRequests.length
    let activity
    if (calendarActivity) {
      const previous = cameraActivity()?.episodeId
      const startsAt = Math.floor(Date.now() / 1000) * 1000 - 1_000
      scheduledWindow = { startsAt, endsAt: startsAt + 55_000 }
      await writeCalendar(scheduledWindow)
      activity = await waitFor(() => {
        const active = cameraActivity()
        return active?.episodeId && active.episodeId !== previous ? active : undefined
      }, 'calendar activity ' + name)
      assert.equal(activity.startsAt, scheduledWindow.startsAt)
      assert.equal(activity.endsAt, scheduledWindow.endsAt)
    } else {
      const facts = [{ ...presence, truth: true }, ...contextFacts]
      assert.equal((await submit(deskAuth.token, event(name + '-start', facts))).status, 'recorded')
      activity = cameraActivity()
    }
    assert(activity?.episodeId, name)
    if (incomplete || roomState !== true || inFlightChange || staleRoomState || reconnectDuringCapture) {
      const expectedResult = incomplete || reconnectDuringCapture ? 'unavailable' : 'denied'
      await waitFor(() => payload(
        "SELECT json_object('result',result) AS payload FROM v2_capture_schedule "
        + "WHERE scope_id=? AND json_extract(target,'$.episodeId')=? AND result=?",
        scopeId, activity.episodeId, expectedResult), 'scheduled camera outcome for ' + name)
      const expectedRequests = Number(incomplete || inFlightChange || reconnectDuringCapture)
      assert.equal(captureRequests.length, previousCaptures + expectedRequests)
      if (expectedRequests) assert.equal(captureRequests.at(-1).sentAt.length, frameCount - Number(incomplete))
      assert.deepEqual(visualForEpisode.all(scopeId, activity.episodeId, sourceKeys.camera), [])
      return { activity, captureResult: expectedResult, cameraRequests: expectedRequests }
    }
    const visual = await waitFor(() => visualForEpisode.get(scopeId, activity.episodeId, sourceKeys.camera),
      'grounded actual JPEG for ' + name)
    if (burst) {
      const request = captureRequests[previousCaptures]
      assert.equal(captureRequests.length, previousCaptures + 1)
      assert.equal(request.sentAt.length, frameCount)
      assert(visual.capturedFrom >= request.startedAt - 250)
      assert(visual.capturedTo >= request.sentAt.at(-1))
      assert(visual.capturedTo - visual.capturedFrom >= 100, 'Expected an evidence interval spanning the frame burst')
      assert(visual.capturedFrom >= activity.startsAt && visual.capturedTo <= activity.endsAt)
      assert.equal(visualForEpisode.all(scopeId, activity.episodeId, sourceKeys.camera).length, 1)
    }
    return { activity, visual }
  }
  async function endEpisode(name) {
    if (!calendarActivity) {
      assert.equal((await submit(deskAuth.token, event(name + '-end', [{ ...presence, truth: false }]))).status, 'recorded')
      return
    }
    const episodeId = cameraActivity()?.episodeId
    assert(episodeId)
    const operation = name === 'study' ? 'removed' : 'canceled'
    if (operation === 'canceled') {
      earlierCancellation = { window: scheduledWindow, sequence: calendarSequence }
      await writeCalendar(scheduledWindow, 'CANCELLED')
    } else {
      await writeCalendar(undefined)
    }
    await waitFor(() => {
      const row = memory.prepare('SELECT closed_at FROM v2_connector_activity WHERE scope_id=? AND episode_id=?')
        .get(scopeId, episodeId)
      return row?.closed_at
    }, 'calendar activity ' + operation + ' for ' + name)
    assert.equal((await publishPhone(phoneAuth.token, name + '-after-' + operation)).status, 'ignored')
    calendarClosures.push(operation)
  }
  const countVisualEvidence = () => memory.prepare("SELECT count(*) AS total FROM memory_evidence WHERE scope_id=? AND source_key=? AND kind='vlm'")
    .get(scopeId, sourceKeys.camera).total
  if (independentPermission) {
    const ordinary = await captureIndependentTurn(roomStream.reportedPermissionPath)
    assert.match(ordinary.transcript, /(?:老师|老師)\s*[说說]/u)
    assert.equal(memory.prepare('SELECT 1 FROM v2_temporary_standing_permission WHERE scope_id=?').get(scopeId), undefined)
    assert.deepEqual(payload('SELECT payload FROM v2_notice_intent WHERE scope_id=? AND id=?', scopeId, intent.rule.id), intent)
    streamedRoom.reportedPermission = ordinary
    streamedRoom.permission = await captureIndependentTurn(roomStream.independentPermissionPath)
    streamedRoom.permission.independent = true
    console.log(JSON.stringify({ scopeId, ordinary, permission: streamedRoom.permission }))
  }
  if (temporaryPermission || independentPermission) {
    const permission = streamedRoom.permission
    const row = memory.prepare(`SELECT valid_from AS startsAt, valid_until AS endsAt FROM v2_temporary_standing_permission
      WHERE scope_id=? AND intent_id=? AND evidence_id=?`)
    const window = await waitFor(() => row.get(scopeId, intent.rule.id, permission.evidenceId), 'temporary permission from verified audio')
    assert.equal(window.startsAt, permission.endedAt)
    const captureDay = Temporal.Instant.fromEpochMilliseconds(permission.endedAt).toZonedDateTimeISO(timeZone)
    const midnight = captureDay.add({ days: 1 }).startOfDay().epochMilliseconds
    assert.equal(window.endsAt, Math.min(midnight, intent.rule.valid_until))
    const episodeName = 'allowed-today'
    const { activity, visual } = await startEpisode(episodeName, jpeg, [{ ...homework, truth: true }])
    // While today's permission applies, the rule does not request visual predicate grounding.
    const { summary: visualSummary } = JSON.parse(visual.payload_json)
    assert(visualSummary, 'The vision provider must describe the same JPEG used after withdrawal.')
    assert.equal((await publishPhone(phoneAuth.token, episodeName + '-entertainment')).status, 'recorded')
    const decision = getDecision(activity.episodeId)
    assert.deepEqual(decision, { kind: 'silent', reason: 'temporary_exception_applies', evidence_ids: [permission.evidenceId] })
    assert.deepEqual(await actions(), [])
    assert.equal(playback.length, 0)
    await endEpisode(episodeName)
    const withdrawal = await command('evidence-withdraw', { scopeId, evidenceId: permission.evidenceId })
    assert.deepEqual(withdrawal.evidenceIds, [permission.evidenceId])
    assert.equal(row.get(scopeId, intent.rule.id, permission.evidenceId), undefined)
    assert.deepEqual(payload("SELECT payload FROM v2_notice_intent WHERE scope_id=? AND id=?", scopeId, intent.rule.id), intent)
    Object.assign(permission, { ...window, visualSummary, decision: decision.reason, withdrawal: 'restored standing rule' })
  }
  let incompleteBurst
  if (burst) {
    const { activity } = await startEpisode('incomplete-vision', jpeg, [], { incomplete: true })
    assert.deepEqual(await actions(), [])
    assert.equal(countVisualEvidence(), 0)
    await endEpisode('incomplete-vision')
    incompleteBurst = { episodeId: activity.episodeId, frames: frameCount - 1, evidence: 0 }
  }
  const audienceControls = []
  if (sharedCamera) {
    const cases = [
      { name: 'camera-audience-unknown', roomState: null },
      { name: 'camera-audience-other', roomState: false },
      { name: 'camera-audience-changed-in-flight', roomState: true, inFlightChange: true },
      ...(homeAssistantAudience ? [{ name: 'camera-audience-stale', roomState: true, staleRoomState: true }] : []),
    ]
    for (const { name, ...options } of cases) {
      const before = countVisualEvidence()
      const context = homeworkComposition ? [{ ...homework, truth: true }] : []
      const { activity, captureResult, cameraRequests } = await startEpisode(name, jpeg, context, options)
      assert.equal((await publishPhone(phoneAuth.token, name + '-phone')).status, 'recorded')
      const decision = getDecision(activity.episodeId)?.reason
      assert.equal(decision, 'evidence_missing')
      assert.equal(countVisualEvidence(), before)
      assert.deepEqual(await actions(), [])
      assert.equal(playback.length, 0)
      audienceControls.push({ name, captureResult, cameraRequests, visualEvidence: 0, decision })
      await endEpisode(name)
      await delay(15)
    }
  }
  const controls = []
  if (boardReconnect) {
    const name = 'camera-board-reconnect'
    const before = countVisualEvidence()
    const context = homeworkComposition ? [{ ...homework, truth: true }] : []
    const { activity, captureResult, cameraRequests } = await startEpisode(name, jpeg, context, { reconnectDuringCapture: true })
    await waitFor(() => boardContinuity, 'replacement board acknowledgment')
    assert.equal(boardContinuity.oldFramesSent, frameCount)
    const health = await fetch('http://127.0.0.1:' + gatewayPort + '/health').then(response => response.json())
    assert.equal(health.bootId, boardContinuity.newBootId)
    assert.equal((await publishPhone(phoneAuth.token, name + '-phone')).status, 'recorded')
    assert.equal(getDecision(activity.episodeId)?.reason, 'evidence_missing')
    assert.equal(countVisualEvidence(), before)
    assert.deepEqual(await actions(), [])
    assert.equal(playback.length, 0)
    Object.assign(boardContinuity, { captureResult, cameraRequests, visualEvidence: 0, interruptedEpisode: activity.episodeId })
    await endEpisode(name)
    await delay(15)
  }
  if (homeworkComposition) {
    const cases = [
      { name: opportunity?.withoutVisualCase ?? 'homework-without-writing', frame: withoutWritingJpeg,
        context: [{ ...homework, truth: true }], expectsWriting: false },
    ]
    if (!calendarActivity) {
      cases.push({ name: opportunity?.otherContextCase ?? 'free-writing', frame: jpeg,
        context: [{ ...homework, truth: false }, { ...freeWriting, truth: true }], expectsWriting: true })
    }
    for (const control of cases) {
      const { activity, visual } = await startEpisode(control.name, control.frame, control.context)
      const { facts } = JSON.parse(visual.payload)
      const caption = JSON.parse(visual.payload_json)
      console.log(JSON.stringify({ scopeId, control: control.name, visual: caption, facts }))
      const assertedWriting = facts.some(fact => fact.key === writing.key && fact.value === writing.value && fact.truth === true)
      assert.equal(assertedWriting, control.expectsWriting, control.name)
      assert.equal((await publishPhone(phoneAuth.token, control.name + '-phone')).status, 'recorded')
      const result = getDecision(activity.episodeId)
      assert(result && ['condition_refuted', 'evidence_missing'].includes(result.reason), JSON.stringify(result))
      if (control.expectsWriting) assert.equal(result.reason, 'condition_refuted')
      assert.deepEqual(await actions(), [], control.name)
      assert.equal(playback.length, 0, control.name)
      controls.push({ name: control.name, decision: result.reason, writing: assertedWriting })
      await endEpisode(control.name)
      await delay(15)
    }
  }
  let cameraWithdrawal
  if (withdrawCameraProof) {
    const name = 'camera-proof-withdrawal'
    const context = homeworkComposition ? [{ ...homework, truth: true }] : []
    const { activity: affected, visual: observed } = await startEpisode(name, jpeg, context)
    const evidenceId = JSON.parse(observed.payload).id
    const outbox = new DatabaseSync(join(dir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
    const receipt = outbox.prepare("SELECT json_extract(value, '$.status') AS status FROM outbox WHERE id=?")
    try {
      await pauseExecutor(true)
      const firstPhone = await publishPhone(phoneAuth.token, name + '-phone')
      assert.equal(firstPhone.status, 'recorded')
      const pending = await waitFor(async () => (await actions()).find(row =>
        row.status === 'submitted' && receipt.get(row.action.id)?.status === 'pending'), 'reminder queued with camera proof')
      const approved = getDecision(affected.episodeId)
      assert.equal(approved?.reason, 'conditions_supported')
      assert(approved.evidence_ids.includes(evidenceId))
      const actionId = pending.action.id
      assert.deepEqual(await command('evidence-withdraw', { scopeId, evidenceId }), { evidenceIds: [evidenceId], actionIds: [actionId] })
      assert.equal(receipt.get(actionId), undefined)
      const canceled = await command('action-explain', { scopeId, id: actionId })
      assert.equal(canceled.action.status, 'canceled')
      assert.deepEqual(canceled.evidence.find(item => item.id === evidenceId),
        { id: evidenceId, relations: ['approval'], status: 'withdrawn' })
      assert.deepEqual(visualForEpisode.all(scopeId, affected.episodeId, sourceKeys.camera), [])
      assert.equal(memory.prepare('SELECT payload_json FROM memory_evidence WHERE scope_id=? AND id=?')
        .get(scopeId, evidenceId)?.payload_json, null)
      assert.deepEqual(payload('SELECT payload FROM v2_notice_intent WHERE scope_id=? AND id=?', scopeId, intent.rule.id), intent)
      await delay(15)
      assert.equal((await publishPhone(phoneAuth.token, name + '-phone-recheck')).status, 'recorded')
      const reevaluated = getDecision(affected.episodeId)
      assert.equal(reevaluated?.reason, 'evidence_missing')
      assert(!reevaluated.evidence_ids.includes(evidenceId))
      assert.equal((await submit(phoneAuth.token, firstPhone.event)).status, 'duplicate')
      assert.equal(receipt.get(actionId), undefined)
      assert.equal(playback.length, 0)
      await endEpisode(name)
      cameraWithdrawal = { evidenceId, actionId, affectedEpisode: affected.episodeId, decision: reevaluated.reason, receipt: 'withdrawn' }
    } finally {
      outbox.close()
      await pauseExecutor(false)
    }
  }
  const studyActions = async () => (await actions()).filter(row => row.action.id !== cameraWithdrawal?.actionId)
  const { activity, visual } = await startEpisode('study', jpeg, homeworkComposition ? [{ ...homework, truth: true }] : [],
    { refreshRoomState: homeAssistantAudience, replayOldRequest: boardReconnect })
  if (boardReconnect) {
    assert(boardContinuity.newRequestId)
    assert.equal(visualForEpisode.all(scopeId, activity.episodeId, sourceKeys.camera).length, 1)
    assert.equal(visualForEpisode.all(scopeId, boardContinuity.interruptedEpisode, sourceKeys.camera).length, 0)
    Object.assign(boardContinuity, { recoveredEpisode: activity.episodeId, recoveredEvidenceId: JSON.parse(visual.payload).id })
  }
  if (homeAssistantAudience) {
    const lease = memory.prepare('SELECT observed_at AS observedAt, alone_since AS aloneSince FROM v2_room_audience WHERE endpoint_id=?')
      .get(audience.endpointId)
    assert.equal(lease.observedAt, homeAssistantHeartbeat.refreshedAt)
    assert(lease.aloneSince <= homeAssistantHeartbeat.observedAt)
    assert(homeAssistantHeartbeat.observedAt <= visual.capturedFrom)
    assert(visual.capturedFrom < lease.observedAt, 'Heartbeat must arrive after the first frame without discarding it.')
    Object.assign(homeAssistantHeartbeat, { aloneSince: lease.aloneSince, capturedFrom: visual.capturedFrom })
  }
  console.log(JSON.stringify({ scopeId, transcript, rule: intent.rule, visual: JSON.parse(visual.payload_json), facts: JSON.parse(visual.payload).facts }))
  assert(JSON.parse(visual.payload).facts.some(fact => fact.truth === true), 'VLM observation did not support the activity')
  if (calendarActivity) {
    const currentSequence = calendarSequence - 1
    await writeCalendar(earlierCancellation.window, 'CANCELLED', earlierCancellation.sequence)
    await delay(1_500)
    assert.equal(cameraActivity()?.episodeId, activity.episodeId, 'An older calendar cancellation must not close the active revision')
    await writeCalendar(scheduledWindow, 'CONFIRMED', currentSequence)
  }
  assert.equal((await publishPhone(otherPhoneAuth.token, 'other-member')).status, 'ignored')
  assert.deepEqual(await studyActions(), [])
  let neutralDecision
  if (roomStream) {
    assert.equal((await publishPhone(phoneAuth.token, 'no-entertainment', 'neutral')).status, 'recorded')
    neutralDecision = getDecision(activity.episodeId)?.reason
    assert.equal(neutralDecision, 'condition_refuted')
    assert.deepEqual(await studyActions(), [])
    await delay(15)
  }
  let researchDecision
  if (exception) {
    assert.equal((await publishPhone(phoneAuth.token, 'research-permitted', 'research')).status, 'recorded')
    researchDecision = getDecision(activity.episodeId)?.reason
    assert.equal(researchDecision, androidForeground ? 'condition_refuted' : 'exception_applies')
    assert.deepEqual(await studyActions(), [])
    await delay(15)
  }
  const recreation = await publishPhone(phoneAuth.token, 'entertainment')
  assert.equal(recreation.status, 'recorded')
  const decision = getDecision(activity.episodeId)
  assert.equal(decision?.reason, 'conditions_supported')
  const sourceForEvidence = memory.prepare('SELECT source_key FROM memory_evidence WHERE scope_id=? AND id=?')
  const origins = new Map(decision.evidence_ids.map(id => [sourceForEvidence.get(scopeId, id)?.source_key, id]))
  assert.equal(decision.evidence_ids.length, homeworkComposition ? 3 : 2)
  assert.equal(origins.get(sourceKeys.camera), JSON.parse(visual.payload).id)
  assert(origins.has(sourceKeys.phone))
  if (calendarActivity) {
    assert(origins.has(sourceKeys.desk))
    const calendarBasis = memory.prepare('SELECT payload_json FROM memory_evidence WHERE scope_id=? AND id=?')
      .get(scopeId, origins.get(sourceKeys.desk))
    assert(!calendarBasis.payload_json.includes(calendarSummary))
    assert(!calendarBasis.payload_json.includes(calendarUid))
    assert(JSON.parse(calendarBasis.payload_json).facts.some(fact =>
      fact.key === presence.key && fact.value === presence.value && fact.truth === true))
  } else if (homeworkComposition) {
    const expectedDeskId = 'native:' + createHash('sha256').update(JSON.stringify(
      [scopeId, desk.source, desk.endpointId, 'study-start', 'connector'])).digest('hex')
    assert.equal(origins.get(sourceKeys.desk), expectedDeskId)
    const deskBasis = memory.prepare('SELECT external_id,payload_json FROM memory_evidence WHERE scope_id=? AND id=?')
      .get(scopeId, expectedDeskId)
    assert.equal(deskBasis.external_id, expectedDeskId)
    assert(JSON.parse(deskBasis.payload_json).facts.some(
      fact => fact.key === homework.key && fact.value === homework.value && fact.truth === true))
  }
  const delivery = await waitFor(async () => (await actions()).find(entry => entry.status === 'sent'), 'simulated board playback receipt')
  assert.equal(delivery.action.intentId, intent.rule.id)
  assert.equal(delivery.action.channel, 'esp32')
  assert.equal(delivery.action.recipientId, actor)
  const explanation = await command('action-explain', { scopeId, id: delivery.action.id })
  assert.equal(explanation.decision.reason, 'conditions_supported')
  const expectedEvidence = [
    ['asr', ['intent_basis'], intent.basisEvidenceId],
    ['connector', ['approval'], origins.get(sourceKeys.phone)],
    ['vlm', ['approval'], origins.get(sourceKeys.camera)],
  ]
  if (homeworkComposition) expectedEvidence.push(['connector', ['approval'], origins.get(sourceKeys.desk)])
  assert.deepEqual(explanation.evidence.map(item => [item.kind, item.relations, item.id]).sort(), expectedEvidence.sort())
  if (cameraWithdrawal) {
    assert.notEqual(origins.get(sourceKeys.camera), cameraWithdrawal.evidenceId)
    assert(!decision.evidence_ids.includes(cameraWithdrawal.evidenceId))
    assert.equal((await actions()).find(row => row.action.id === cameraWithdrawal.actionId)?.status, 'canceled')
    Object.assign(cameraWithdrawal, { newEvidenceId: origins.get(sourceKeys.camera), recoveredEpisode: activity.episodeId,
      recoveredActionId: delivery.action.id })
  }
  assert.equal((await submit(phoneAuth.token, recreation.event)).status, 'duplicate')
  await endEpisode('study')
  assert.equal((await publishPhone(phoneAuth.token, 'outside-activity')).status, 'ignored')
  assert.equal((await studyActions()).length, 1)
  assert.equal(playback.length, 1)
  if (continuity) {
    assert.deepEqual(roomEvidence(), continuity.evidence, 'The new episode must reuse the original room agreement.')
    continuity.episodeId = activity.episodeId
  }
  if (burst) assert.equal(countVisualEvidence(), 2 + Number(withdrawCameraProof), 'One raw visual Evidence per complete camera burst')
  const storedFiles = await readdir(join(dir, 'data'), { recursive: true, withFileTypes: true })
  assert.deepEqual(storedFiles.filter(entry => entry.isFile() && /\.(?:jpe?g|wav)$/i.test(entry.name)), [])
  const dsh = new DatabaseSync(join(dir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  let androidUnknown
  let androidRecovery
  let changedTerminal
  try {
    const receipt = dsh.prepare("SELECT json_extract(value, '$.status') status FROM outbox WHERE json_extract(value, '$.channel.source')='kairos-action' AND id=?")
    assert.deepEqual(receipt.all(delivery.action.id).map(row => row.status), ['sent'])
    if (cameraWithdrawal) assert.equal(receipt.get(cameraWithdrawal.actionId), undefined)
    if (androidForeground) {
      const { activity: unknownEpisode } = await startEpisode('android-unknown', jpeg)
      await pauseExecutor(true)
      try {
        const initial = await publishPhone(phoneAuth.token, 'android-before-unknown')
        assert.equal(initial.status, 'recorded')
        const pending = await waitFor(async () => (await actions()).find(entry => entry.action.id !== delivery.action.id
          && entry.status === 'submitted' && receipt.get(entry.action.id)?.status === 'pending'),
        'Android entertainment while DSH delivery is paused')
        assert.equal(getDecision(unknownEpisode.episodeId)?.reason, 'conditions_supported')

        const unknown = await publishPhone(phoneAuth.token, 'android-unknown-sample', androidOutageRecovery ? 'offline' : 'unknown')
        assert.equal(unknown.status, 'recorded')
        assert(Date.parse(unknown.event.capturedFrom) > Date.parse(initial.event.capturedFrom))
        assert(Date.parse(unknown.event.capturedFrom) < Date.parse(initial.event.validUntil),
          'Unknown must supersede an app reading before it would otherwise expire')
        assert.equal(getDecision(unknownEpisode.episodeId)?.reason, 'evidence_missing')
        await waitFor(async () => (await actions()).find(entry => entry.action.id === pending.action.id
          && entry.status === 'canceled'), 'pending reminder canceled by unknown phone state')
        assert.equal(receipt.get(pending.action.id), undefined, 'Withdraw the pending Outbox row before unpausing')
        if (androidOutageRecovery) {
          const delayedAt = Date.parse(unknown.event.capturedFrom) - 1
          assert(delayedAt > Date.parse(initial.event.capturedFrom))
          const delayed = await publishPhone(phoneAuth.token, 'android-delayed-entertainment', 'entertainment', delayedAt)
          assert.equal(delayed.status, 'recorded')
          assert.equal(getDecision(unknownEpisode.episodeId)?.reason, 'evidence_missing')
          assert.equal(receipt.get(pending.action.id), undefined)
          assert.equal((await submit(phoneAuth.token, delayed.event)).status, 'duplicate')
          await delay(15)
          const fresh = await publishPhone(phoneAuth.token, 'android-reconnected-same-activity')
          assert.equal(fresh.status, 'recorded')
          assert(Date.parse(fresh.event.capturedFrom) > Date.parse(unknown.event.capturedFrom))
          assert.equal(getDecision(unknownEpisode.episodeId)?.reason, 'conditions_supported')
          assert.equal((await actions()).find(entry => entry.action.id === pending.action.id)?.status, 'canceled')
          assert.equal(receipt.get(pending.action.id), undefined)
          androidRecovery = { outage: unknown.event.capturedFrom, lateSample: delayed.event.capturedFrom,
            sameEpisodeFreshSample: fresh.event.capturedFrom, sameEpisodeDecision: 'conditions_supported', earlierReceipt: 'withdrawn' }
        }
        await pauseExecutor(false)
        await endEpisode('android-unknown')
        assert.equal(receipt.get(pending.action.id), undefined, 'The withdrawn Outbox row must remain absent')
        assert.equal(playback.length, 1)
        androidUnknown = { appReport: unknown.status, decision: 'evidence_missing', actionId: pending.action.id, receipt: 'withdrawn' }
      } finally { await pauseExecutor(false) }
      if (androidOutageRecovery) {
        const name = 'android-reconnected-new-activity'
        const { activity: recoveryEpisode } = await startEpisode(name, jpeg)
        const fresh = await publishPhone(phoneAuth.token, name)
        assert.equal(fresh.status, 'recorded')
        const recoveredDecision = getDecision(recoveryEpisode.episodeId)
        const expectedEvidence = 'native:' + createHash('sha256').update(JSON.stringify(
          [scopeId, phone.source, phone.endpointId, fresh.event.externalId, 'connector'])).digest('hex')
        assert.equal(recoveredDecision?.reason, 'conditions_supported')
        assert(recoveredDecision.evidence_ids.includes(expectedEvidence))
        const recovered = await waitFor(async () => (await actions()).find(entry => entry.action.id !== delivery.action.id
          && entry.status === 'sent'), 'reminder using recovered Android source in a new activity')
        assert.equal(receipt.get(recovered.action.id)?.status, 'sent')
        assert.equal((await submit(phoneAuth.token, fresh.event)).status, 'duplicate')
        assert.equal(playback.length, 2)
        Object.assign(androidRecovery, { newEpisode: recoveryEpisode.episodeId, freshEvidence: expectedEvidence,
          actionId: recovered.action.id, playbackCount: playback.length })
        await endEpisode(name)
      }
      const phoneEvidence = memory.prepare("SELECT payload_json FROM memory_evidence WHERE scope_id=? AND source_key=?")
        .all(scopeId, sourceKeys.phone)
      assert(phoneEvidence.length > 0)
      assert(phoneEvidence.every(evidence => !evidence.payload_json.includes('org.fixture.')))
    }
    if (terminalRebind) {
      const name = 'before-terminal-change'
      const context = homeworkComposition ? [{ ...homework, truth: true }] : []
      const { activity: beforeChange } = await startEpisode(name, jpeg, context)
      const pendingPlaybackCount = playback.length
      const newDestination = deviceId + '-successor'
      const newAudience = { source: 'connector', endpointId: audience.endpointId + '-successor' }
      let replacement
      let blocked
      let newAudienceAuth
      await pauseExecutor(true)
      try {
        assert.equal((await publishPhone(phoneAuth.token, name + '-phone')).status, 'recorded')
        blocked = await waitFor(async () => (await actions()).find(row => row.status === 'submitted'
          && receipt.get(row.action.id)?.status === 'pending'), 'pending DSH action on old recipient terminal')
        assert.deepEqual(blocked.action.terminal, { id: route.id, revision: route.revision })
        await bindMember(newAudience, newAudience.endpointId, { audienceDeviceId: newDestination })
        await grant('replacement-audience-remember', actor, 'remember', { sourceKeys: [newAudience.endpointId], kinds: ['room-audience'] })
        newAudienceAuth = await command('source-credential-issue', { input: { ...newAudience,
          evidence: [{ key: 'room.recipient_alone', values: [true, false] }] } })
        replacement = await command('terminal-bind', { input: { scopeId, recipientId: actor, channel: 'esp32',
          destination: newDestination, audienceEndpointId: newAudience.endpointId } })
        assert.notEqual(replacement.id, route.id)
        await grant('replacement-play', actor, 'deliver', { sourceKeys: [sourceKeys.room], channels: ['esp32'], routeIds: [replacement.id] })
        const retired = memory.prepare('SELECT active FROM v2_terminal_route WHERE id=?').get(route.id)
        assert.equal(retired?.active, 0)
      } finally { await pauseExecutor(false) }
      await waitFor(async () => {
        const status = receipt.get(blocked.action.id)?.status
        return status === 'dropped' || status === undefined && (await actions()).find(row => row.action.id === blocked.action.id)?.status === 'canceled'
      }, 'old terminal action dropped')
      assert.equal(playback.length, pendingPlaybackCount)
      assert.equal(playback.at(-1)?.destination, deviceId)
      await endEpisode(name)

      const nextBasis = await captureNewAgreement()
      const revised = await waitFor(() => payload('SELECT payload FROM v2_notice_intent WHERE scope_id=? AND state=? '
        + 'AND json_extract(payload,\'$.basisEvidenceId\')=?', scopeId, 'active', nextBasis), 'agreement authorized on the new terminal')
      assert.deepEqual(revised.terminal, { id: replacement.id, revision: replacement.revision })
      assert.notEqual(revised.rule.id, intent.rule.id)
      const later = 'after-terminal-change'
      const { activity: afterChange } = await startEpisode(later, jpeg, context)
      const closed = once(board, 'close')
      board.terminate()
      await closed
      board = await connectSimulatedBoard(pair, deviceToken, runtime + '-successor', newDestination)
      assert.deepEqual(await sourcePost('room-audience', newAudienceAuth.token,
        JSON.stringify({ observedAt: at(Date.now()), recipientAlone: true })), { status: 'recorded' })
      const freshPhone = await publishPhone(phoneAuth.token, later + '-phone')
      assert.equal(freshPhone.status, 'recorded')
      const sent = await waitFor(async () => (await actions()).find(row => row.action.intentId === revised.rule.id
        && row.status === 'sent' && receipt.get(row.action.id)?.status === 'sent'), 'sent to the new recipient terminal')
      assert.deepEqual(sent.action.terminal, revised.terminal)
      assert.equal(playback.length, pendingPlaybackCount + 1)
      assert.equal(playback.at(-1)?.destination, newDestination)
      assert.notEqual(beforeChange.episodeId, afterChange.episodeId)
      assert.equal((await submit(phoneAuth.token, freshPhone.event)).status, 'duplicate')
      changedTerminal = { oldDestination: deviceId, newDestination, oldActionId: blocked.action.id,
        oldReceipt: receipt.get(blocked.action.id)?.status ?? 'removed', newActionId: sent.action.id, newReceipt: 'sent' }
      await endEpisode(later)
    }
  } finally { dsh.close() }
  console.log(JSON.stringify({ scopeId, models: ['ASR', 'VLM', 'MODEL'].map(model => process.env['KAIROS_DEV_' + model + '_NAME']),
    basis: intent.basisEvidenceId, evidence: decision.evidence_ids, captures, playbackSamples: playback[0].samples,
    actionId: delivery.action.id, outbox: 'sent', ...(exception && (opportunity ? { exception: 'quiet' } : { researchException: 'quiet' })),
    wrongMember: 'quiet', duplicate: 'suppressed', board: 'simulated',
    ...(homeworkComposition && { [opportunity ? 'opportunity' : 'homeworkComposition']: {
      ...(opportunity && { name: opportunity.name, visible: writing }), controls, approvalSources: [...origins.keys()].sort(),
    } }),
    ...(calendarActivity && { calendarActivity: { initialContext: 'calendar-file', closures: calendarClosures,
      staleCancellation: 'ignored', publicConnectorEvidence: 403 } }),
    ...(streamedRoom && { streamedRoom, neutralDecision, researchDecision }),
    ...(continuity && { continuity }),
    ...(boardContinuity && { boardReconnect: boardContinuity }),
    ...(cameraWithdrawal && { cameraWithdrawal }),
    ...(changedTerminal && { terminalRebind: changedTerminal }),
    ...(sharedCamera && { sharedCamera: { controls: audienceControls, recipientAlone: { completed: true,
      evidenceId: origins.get(sourceKeys.camera), recipientId: delivery.action.recipientId } } }),
    ...(homeAssistantHeartbeat && { homeAssistantAudience: homeAssistantHeartbeat }),
    ...(androidForeground && { androidForeground: { observation: 'synthetic dumpsys via the Android adapter',
      fieldKey: androidField, researchDecision, unknown: androidUnknown, ...(androidRecovery && { recovery: androidRecovery }) } }),
    ...(burst && { visionBurst: { frameCount, framesPerRequest: captureRequests.map(request => request.sentAt.length),
      incompleteBurst, evidenceForStudy: visualForEpisode.all(scopeId, activity.episodeId, sourceKeys.camera).length,
      sourceIntervalMs: visual.capturedTo - visual.capturedFrom, scene: 'synthetic still replay' } }) }, null, 2))
} finally {
  board?.terminate()
  memory?.close()
  if (homeAssistantPeer) {
    await new Promise(resolve => { homeAssistantPeer.close(resolve); homeAssistantPeer.closeAllConnections() })
  }
  try {
    if (started) await launch('Stop')
  } finally {
    if (calendarActivity) {
      await rm(feedPath, { force: true })
      await rm(feedPath + '.tmp', { force: true })
    }
  }
}
