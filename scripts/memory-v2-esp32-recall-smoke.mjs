import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createListener } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import WebSocket from 'ws'
import { createRoomSpeakerFixture, roomAudioModel } from './memory-v2-room-audio-smoke.mjs'
import { createRoomSpeakerCapture } from './room-speaker-capture.mjs'
import { createRoomSpeakerMatcher } from './room-speaker-embedding.mjs'
import { createRoomSpeakerSource } from './room-speaker-source.mjs'
import { createRoomPresenceSource } from './room-presence-source.mjs'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const runtime = 'esp32-recall-' + randomUUID().slice(0, 8)
const dir = join(repo, '.tmp-dsh', runtime)
const options = process.argv.slice(2)
assert(options.every(option => ['--whisper', '--shared-audience', '--current-recall', '--manage-reminders'].includes(option))
  && new Set(options).size === options.length,
  'Usage: node scripts/memory-v2-esp32-recall-smoke.mjs [--whisper] [--shared-audience] [--current-recall] [--manage-reminders]')
const sharedAudience = options.includes('--shared-audience')
const currentRecall = options.includes('--current-recall')
const manageReminders = options.includes('--manage-reminders')
const port = sharedAudience && !currentRecall && !manageReminders ? 3186 : 3184
const baseUrl = 'http://127.0.0.1:' + port
const deviceId = 'esp32-recall-fixture'
const scopeId = runtime
const purpose = 'esp32-room-recall'
const speakerKey = 'fixture-speaker'
const listenerKey = 'fixture-listener'
const speakerId = 'speaker'
const listenerId = 'listener'
const roomSource = 'room-fixture'
const noteSource = 'approved-note-fixture'
const query = '凯罗斯，查记忆：台灯'
const rawNote = 'SYNTHETIC_NOTE_ONLY_' + runtime
const stub = 'Kairos room memory reply'
const realAsr = options.includes('--whisper')
assert((!currentRecall && !manageReminders) || realAsr, 'Use --whisper to verify the spoken result.')
const listedValue = realAsr ? '紫色台燈' : '紫色台灯'
const currentValue = '綠色台燈'
const excludedValue = realAsr ? '紅色台燈' : '红色台灯'
const seconds = realAsr ? 6 : 4

function captureWave(wav) {
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  const pcmBytes = seconds * 32_000
  let pcm
  for (let start = 12; start + 8 <= wav.length;) {
    const kind = wav.toString('ascii', start, start + 4)
    const size = wav.readUInt32LE(start + 4)
    const end = start + 8 + size
    assert(end <= wav.length, 'Invalid synthetic WAV chunk.')
    if (kind === 'fmt ') {
      assert.equal(wav.readUInt16LE(start + 8), 1)
      assert.equal(wav.readUInt16LE(start + 10), 1)
      assert.equal(wav.readUInt32LE(start + 12), 16_000)
      assert.equal(wav.readUInt16LE(start + 22), 16)
    }
    if (kind === 'data') pcm = wav.subarray(start + 8, end)
    start = end + (size % 2)
  }
  assert(pcm && pcm.length <= pcmBytes && pcm.length > 32_000)
  const padded = Buffer.alloc(pcmBytes)
  pcm.copy(padded)
  return pcmWave(padded)
}

function pcmWave(pcm) {
  const canonical = Buffer.alloc(44 + pcm.length)
  canonical.write('RIFF', 0)
  canonical.writeUInt32LE(canonical.length - 8, 4)
  canonical.write('WAVEfmt ', 8)
  canonical.writeUInt32LE(16, 16)
  canonical.writeUInt16LE(1, 20)
  canonical.writeUInt16LE(1, 22)
  canonical.writeUInt32LE(16_000, 24)
  canonical.writeUInt32LE(32_000, 28)
  canonical.writeUInt16LE(2, 32)
  canonical.writeUInt16LE(16, 34)
  canonical.write('data', 36)
  canonical.writeUInt32LE(pcm.length, 40)
  pcm.copy(canonical, 44)
  return canonical
}

async function speakerAssets() {
  if (!realAsr) {
    const asset = await createRoomSpeakerFixture(query, repo, captureWave)
    return { asrFixture: asset.fixture, known: asset.fixture.wav, unknown: asset.unknown,
      matchSpeaker: await asset.createMatcher(speakerKey) }
  }
  const assets = resolve(process.env.KAIROS_SPOKEN_RECALL_FIXTURE_DIR?.trim() || join(repo, '.tmp-dsh', 'spoken-recall'))
  const cached = resolve(process.env.KAIROS_SPEAKER_FIXTURE_DIR?.trim() || join(repo, '.tmp-dsh', 'speaker-probe'))
  const [known, unknown, enrollment, comparison] = await Promise.all([
    readFile(join(assets, 'recall-huihui-zh-lamp-gap-400-6s.wav')),
    readFile(join(assets, 'recall-zira-distinct-voice-6s.wav')),
    Promise.all(['huihui-enrollment-notebook.wav', 'huihui-enrollment-desk.wav'].map(file => readFile(join(assets, file)))),
    Promise.all([0, 1, 2].map(index => readFile(join(cached, 'english-slt-' + index + '.wav')))),
  ]).catch(error => {
    if (error.code !== 'ENOENT') throw error
    throw new Error('Missing synthetic Mandarin recall or CAM++ enrollment clips. Set KAIROS_SPOKEN_RECALL_FIXTURE_DIR and KAIROS_SPEAKER_FIXTURE_DIR.')
  })
  const matchSpeaker = createRoomSpeakerMatcher({
    runtimePath: join(cached, 'npm', 'node_modules', 'sherpa-onnx-node'),
    modelPath: join(cached, 'campplus-pinned.onnx'),
    enrollments: [{ speakerId: speakerKey, clips: enrollment }, { speakerId: 'comparison-speaker', clips: comparison }],
  })
  const commands = manageReminders ? await Promise.all(['pause', 'resume'].map(async command =>
    captureWave(await readFile(join(assets, 'notice-huihui-' + command + '-6s.wav'))))) : undefined
  return { known: captureWave(known), unknown: captureWave(unknown), matchSpeaker, commands }
}

async function gatewayPorts() {
  const listeners = [createListener(), createListener()]
  await Promise.all(listeners.map(listener => {
    listener.listen(0, '127.0.0.1')
    return once(listener, 'listening')
  }))
  const ports = listeners.map(listener => listener.address().port)
  await Promise.all(listeners.map(listener => new Promise(done => listener.close(done))))
  return ports
}

async function readArchive() {
  const root = join(dir, 'home', 'sessions')
  const files = await readdir(root, { recursive: true, withFileTypes: true })
    .catch(error => { if (error.code !== 'ENOENT') throw error; return [] })
  return (await Promise.all(files.filter(file => file.isFile() && /\.jsonl(?:\.zstd)?$/u.test(file.name)).map(async file => {
    const bytes = await readFile(join(file.parentPath, file.name))
    if (!file.name.endsWith('.zstd')) return bytes.toString()
    const frames = []
    for (let offset = 0; offset < bytes.length;) {
      const { buffer, engine } = zstdDecompressSync(bytes.subarray(offset), { info: true })
      assert(engine.bytesWritten > 0)
      frames.push(buffer)
      offset += engine.bytesWritten
    }
    return Buffer.concat(frames).toString()
  }))).join('\n')
}

const [asset, [gatewayPort, gatewayWssPort]] = await Promise.all([
  speakerAssets(), currentRecall || manageReminders ? [18990, 18991] : gatewayPorts(),
])
const gatewayUrl = 'http://127.0.0.1:' + gatewayPort
const asrUrl = realAsr ? 'http://127.0.0.1:19097/v1' : undefined
if (asrUrl) {
  const health = await fetch(new URL('/health', asrUrl), { signal: AbortSignal.timeout(5000) })
  assert(health.ok && (await health.json()).model === 'whisper-base', 'Start the synthetic local Whisper base fixture on 127.0.0.1:19097.')
}

let fixtureError
const provider = createServer(async (request, response) => {
  try {
    if (await asset.asrFixture?.handle(request, response)) return
    assert.fail('Unexpected model request in explicit recall: ' + request.url)
  } catch (error) {
    fixtureError = error
    response.writeHead(500).end()
  }
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
const modelPort = provider.address().port

async function launch(action) {
  const args = ['-NoProfile', '-File', join(repo, 'scripts', 'kairos-dev.ps1'),
    '-Action', action, '-RuntimeName', runtime, '-Port', String(port)]
  if (action === 'Start') args.push('-DeviceGateway', '-RoomAudioGateway', '-DevicePerception',
    '-GatewayHttpPort', String(gatewayPort), '-GatewayWssPort', String(gatewayWssPort), '-MemoryFixturePort', String(modelPort))
  const child = spawn('pwsh.exe', args, {
    cwd: repo, windowsHide: true, stdio: 'inherit',
    env: { ...process.env, KAIROS_DEV_ASR_URL: asrUrl ?? 'http://127.0.0.1:' + modelPort + '/v1',
      KAIROS_DEV_ASR_NAME: realAsr ? 'whisper-base' : roomAudioModel, KAIROS_DEV_ASR_API_KEY: '',
      KAIROS_DEV_VLM_URL: '', KAIROS_DEV_VLM_NAME: '', KAIROS_DEV_VLM_API_KEY: '' },
  })
  assert.equal((await once(child, 'exit'))[0], 0, 'Kairos dev ' + action)
}

async function post(path, headers, input) {
  const response = await fetch(baseUrl + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(input), signal: AbortSignal.timeout(12_000),
  })
  const body = await response.json()
  assert.equal(response.status, 200, (input.command ?? path) + ': ' + (body.error ?? ''))
  return body
}

async function waitFor(check, label) {
  const deadline = Date.now() + 35_000
  do {
    if (fixtureError) throw fixtureError
    const matched = await check()
    if (matched) return matched
    await delay(180)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

let board
let outbox
let started = false
try {
  await launch('Start')
  started = true
  const pairing = join(dir, 'data', 'device-gateway', '127.0.0.1')
  const [control, gateway, ca] = await Promise.all([
    readFile(join(dir, 'run', 'memory-v2-control.token'), 'utf8'),
    readFile(join(pairing, 'device.token'), 'utf8'),
    readFile(join(pairing, 'server.cert.pem')),
  ])
  const gatewayToken = gateway.trim()
  let nextWave
  let captures = 0
  let holdPlaybackReceipt = false
  const playback = new Map()
  board = new WebSocket('wss://127.0.0.1:' + gatewayWssPort + '/device', {
    ca, headers: { authorization: 'Bearer ' + gatewayToken },
  })
  board.on('message', (bytes, binary) => {
    try {
      if (binary) {
        assert.equal(bytes[0], 1)
        const current = playback.get(bytes.readUInt32BE(1))
        assert(current)
        assert(!current.canceled, 'Audio must stop after the device receives a cancel command')
        current.bytes += bytes.length - 5
        if (currentRecall) current.pcm.push(bytes.subarray(5))
        current.nonSilent ||= bytes.subarray(5).some(byte => byte !== 0)
        return
      }
      const message = JSON.parse(bytes.toString())
      if (message.type === 'sense') {
        assert.equal(message.frames, 0)
        assert.equal(message.seconds, seconds)
        assert(nextWave, 'Unrequested room capture')
        captures++
        const pcm = nextWave.subarray(44)
        nextWave = undefined
        const header = Buffer.alloc(5)
        header[0] = 2
        header.writeUInt32BE(message.id, 1)
        for (let cursor = 0; cursor < pcm.length; cursor += 640) {
          board.send(Buffer.concat([header, pcm.subarray(cursor, cursor + 640)]))
        }
        board.send(JSON.stringify({ type: 'sense.done', id: message.id, status: 'ok' }))
      } else if (message.type === 'play') {
        assert(!playback.has(message.id))
        playback.set(message.id, { bytes: 0, nonSilent: false, ended: false, canceled: false, ...(currentRecall && { pcm: [] }) })
      } else if (message.type === 'play.end') {
        const current = playback.get(message.id)
        assert(current?.nonSilent)
        assert.equal(current.bytes, message.samples * 2)
        current.ended = true
        if (!holdPlaybackReceipt) {
          board.send(JSON.stringify({ type: 'play.done', id: message.id, status: 'played', samples: message.samples }))
        }
      } else if (message.type === 'cancel' && playback.has(message.id)) {
        playback.get(message.id).canceled = true
        board.send(JSON.stringify({ type: 'play.done', id: message.id, status: 'interrupted' }))
      }
    } catch (error) { fixtureError = error }
  })
  await once(board, 'open')
  board.on('error', error => { fixtureError = error })
  const hello = once(board, 'message')
  board.send(JSON.stringify({ type: 'hello', version: 2, deviceId, bootId: runtime, autonomous: true, audio: true }))
  assert.equal(JSON.parse((await hello)[0]).type, 'hello.ack')

  const command = async (command, body = {}) => (await post('/kairos/api/memory-v2',
    { 'x-kairos-control-token': control.trim() }, { command, ...body })).result
  const now = Date.now()
  await command('scope', { input: { id: scopeId, kind: 'household', timeZone: 'Asia/Hong_Kong' } })
  for (const id of [speakerId, listenerId]) await command('person', { input: { scopeId, id } })
  await command('evidence', { input: { scopeId, id: 'approval', externalId: 'approval', sourceKey: noteSource,
    kind: 'confirmation', receivedAt: now } })
  async function grant(person, operation, restrictions, granteeRef = 'kairos', id = person + '-' + operation) {
    await command('grant', { input: { scopeId, id, grantedByPersonId: person, subjectPersonId: person, granteeRef, purpose,
      operation, confirmationEvidenceId: 'approval', validFrom: now, restrictions } })
  }
  for (const [person, value] of [[speakerId, listedValue], [listenerId, excludedValue]]) {
    await grant(person, 'capture', { sourceKeys: [roomSource], kinds: ['asr'] })
    await grant(person, 'remember', { sourceKeys: [roomSource], kinds: ['asr'] })
    await grant(person, 'read', { sourceKeys: [noteSource] }, 'person:' + speakerId)
    const evidenceId = person + '-note'
    await command('evidence', { input: { scopeId, id: evidenceId, externalId: evidenceId, sourceKey: noteSource,
      kind: 'message', receivedAt: now, occurredFrom: now - 1000, occurredTo: now - 999, payload: { text: rawNote },
      participants: [{ ref: person, personId: person, relation: 'data_subject' }] } })
    await command('claim', { purpose, input: { scopeId, id: person + '-lamp', revision: 1, subjectPersonId: person,
      predicate: 'desk.lamp', value, origin: 'reported', state: 'asserted', recordedAt: now,
      evidence: [{ evidenceId, stance: 'supports' }] } })
  }
  await command('native-bind', { input: { scopeId, timeZone: 'Asia/Hong_Kong', purpose, source: 'room-dialogue', endpointId: deviceId,
    sourceKey: roomSource, peopleBySender: { [speakerKey]: speakerId, [listenerKey]: listenerId },
    ...(manageReminders && { addressedReminders: { [speakerId]: 'esp32' } }) } })
  const audienceEndpointId = 'fixture-room-presence'
  let audienceCredential
  if (sharedAudience) {
    await command('native-bind', { input: { scopeId, timeZone: 'Asia/Hong_Kong', purpose, source: 'connector',
      endpointId: audienceEndpointId, sourceKey: audienceEndpointId, devicePersonId: speakerId, audienceDeviceId: deviceId } })
    await grant(speakerId, 'remember', { sourceKeys: [audienceEndpointId], kinds: ['room-audience'] }, 'kairos', 'audience-remember')
    audienceCredential = await command('source-credential-issue', { input: { source: 'connector', endpointId: audienceEndpointId,
      evidence: [{ key: 'room.recipient_alone', values: [true, false] }] } })
  }
  const terminal = await command('terminal-bind', { input: { scopeId, recipientId: speakerId, channel: 'esp32', destination: deviceId,
    ...(sharedAudience && { audienceEndpointId }) } })
  const reportAudience = async (recipientAlone, observedAt = Date.now(), expected = 'recorded', status = 202) => {
    const response = await fetch(baseUrl + '/kairos/api/memory-v2/room-audience', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-kairos-source-token': audienceCredential.token },
      body: JSON.stringify({ recipientAlone, observedAt: new Date(observedAt).toISOString() }), signal: AbortSignal.timeout(8_000),
    })
    assert.equal(response.status, status, await response.clone().text())
    if (status === 202) assert.equal((await response.json()).status, expected)
  }
  async function roomCredential(recall) {
    return command('source-credential-issue', { input: { source: 'room-dialogue', endpointId: deviceId, speakerKey,
      addresseeKey: listenerKey, audio: { addressees: [{ key: listenerKey, aliases: ['苗苗'] }], ...(recall ? { recall: true } : {}) } } })
  }

  const capture = await roomCredential(false)
  const withoutRecall = await roomCredential(false)
  const withRecall = await roomCredential(true)
  let roomToken = withoutRecall.token
  let uploads = 0
  let lastClip
  const source = createRoomSpeakerSource({
    baseUrl, matchSpeaker: asset.matchSpeaker, tokenFor: id => id === speakerKey ? roomToken : undefined,
    fetchImpl(url, init) {
      uploads++
      return fetch(url, init)
    },
  })
  const captureSource = createRoomSpeakerCapture({
    baseUrl, gatewayUrl, gatewayToken, captureToken: capture.token, deviceId, seconds,
    source: { submit(clip, options) {
      lastClip = clip
      return source.submit(clip, options)
    } },
  })
  async function sample(wave, status) {
    nextWave = wave
    const result = await captureSource.sample()
    assert.deepEqual(result, status === 'unattributed' ? { status } : { status, speakerId: speakerKey })
    if (fixtureError) throw fixtureError
  }

  outbox = new DatabaseSync(join(dir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  const receipts = () => outbox.prepare("SELECT value FROM outbox WHERE json_extract(value, '$.channel.source')=? ORDER BY rowid")
    .all('kairos-room-recall').map(row => JSON.parse(row.value))
  const pause = paused => post('/orchestrator/api/executor/pause', { 'x-orchestrator-request': '1' }, { paused })

  await sample(asset.unknown, 'unattributed')
  assert.equal(uploads, 0)
  await sample(asset.known, 'quiet')
  assert.equal(uploads, 1)
  assert.equal(receipts().length, 0)
  roomToken = withRecall.token
  await sample(asset.known, 'quiet')
  assert.equal(receipts().length, 0)

  const restrictions = { channels: ['esp32'], routeIds: [terminal.id], sourceKeys: [roomSource], roomRecall: true }
  await grant(speakerId, 'deliver', restrictions)
  if (currentRecall) await pause(true)
  if (sharedAudience) await reportAudience(true)
  await sample(asset.known, 'queued')
  if (currentRecall) {
    await waitFor(() => receipts()[0]?.status === 'pending', 'spoken recall queued before memory changes')
    const changedAt = Date.now()
    await command('evidence', { input: { scopeId, id: 'corrected-lamp-note', externalId: 'corrected-lamp-note',
      sourceKey: noteSource, kind: 'message', receivedAt: changedAt, occurredFrom: changedAt - 1, occurredTo: changedAt,
      payload: { text: rawNote }, participants: [{ ref: speakerId, personId: speakerId, relation: 'data_subject' }] } })
    await command('claim', { purpose, input: { scopeId, id: speakerId + '-lamp', revision: 2, subjectPersonId: speakerId,
      predicate: 'desk.lamp', value: currentValue, origin: 'reported', state: 'asserted', recordedAt: changedAt,
      evidence: [{ evidenceId: 'corrected-lamp-note', stance: 'supports' }] } })
    assert.equal(playback.size, 0)
    if (sharedAudience) await reportAudience(true)
    await pause(false)
  }
  const first = await waitFor(() => receipts()[0]?.status === 'sent' ? receipts()[0] : undefined, 'real ESP32 playback receipt')
  assert.equal(first.text, stub)
  assert.deepEqual(first.channel.address, { routeId: first.id })
  assert.equal(playback.size, 1)
  const played = [...playback.values()][0]
  assert(played.ended && played.nonSilent && played.bytes > 0)
  let spokenReply
  if (currentRecall) {
    const transcript = new FormData()
    transcript.set('file', new Blob([pcmWave(Buffer.concat(played.pcm))], { type: 'audio/wav' }), 'synthetic-reply.wav')
    transcript.set('model', 'whisper-base')
    const response = await fetch(asrUrl + '/audio/transcriptions', { method: 'POST', body: transcript,
      redirect: 'error', signal: AbortSignal.timeout(15_000) })
    assert.equal(response.status, 200)
    spokenReply = (await response.json()).text
    assert.match(spokenReply, /[綠绿]色.{0,4}[台臺][灯燈]/u)
    assert.doesNotMatch(spokenReply, /(?:紫|[紅红])色|SYNTHETIC_NOTE_ONLY/u)
  }
  assert.deepEqual(await source.submit(lastClip), { status: 'quiet', speakerId: speakerKey })

  await pause(true)
  await sample(asset.known, 'queued')
  const second = await waitFor(() => receipts()[1]?.status === 'pending' ? receipts()[1] : undefined, 'queued authorization recheck')
  assert.equal(second.text, stub)
  assert.deepEqual(second.channel.address, { routeId: second.id })
  if (sharedAudience) await reportAudience(false)
  else await command('revoke', { scopeId, id: speakerId + '-deliver' })
  await pause(false)
  const final = await waitFor(() => receipts()[1]?.status === 'dropped' ? receipts()[1] : undefined, 'blocked room playback')
  assert.equal(final.id, second.id)
  assert.equal(playback.size, 1)
  assert.equal(receipts().length, 2)

  let audienceControls
  if (sharedAudience) {
    await grant(speakerId, 'deliver', { channels: ['esp32'], routeIds: [terminal.id], sourceKeys: [noteSource] },
      'kairos', 'notice-deliver')
    const createNotice = id => command('intent', { input: {
      rule: { id, scope_id: scopeId, source: 'explicit_request', due_at: Date.now() }, basisEvidenceId: 'approval',
      recipientId: speakerId, purpose, text: 'Synthetic private reminder', channel: 'esp32', revision: 1, state: 'active',
    } })
    const action = async id => (await command('actions', { scopeId })).find(row => row.action.intentId === id)
    const noticeReceipt = id => outbox.prepare("SELECT json_extract(value, '$.status') AS status FROM outbox WHERE id=?")
      .get(id)?.status
    async function waitNotice(id, status) {
      return waitFor(async () => {
        const row = await action(id)
        return row && noticeReceipt(row.action.id) === status ? row : undefined
      }, id + ' notice receipt ' + status)
    }
    await pause(true)
    await createNotice('becomes-unknown')
    await waitNotice('becomes-unknown', 'pending')
    const knownAt = Date.now()
    await reportAudience(true, knownAt)
    await reportAudience(null, knownAt)
    await pause(false)
    await waitNotice('becomes-unknown', 'dropped')
    assert.equal(playback.size, 1)

    await pause(true)
    await createNotice('credential-revoked')
    await waitNotice('credential-revoked', 'pending')
    const confirmedAt = Date.now()
    await reportAudience(true, confirmedAt)
    await reportAudience(false, confirmedAt - 10, 'ignored')
    await command('source-credential-revoke', { id: audienceCredential.id })
    await reportAudience(true, Date.now(), undefined, 401)
    await pause(false)
    await waitNotice('credential-revoked', 'dropped')
    assert.equal(playback.size, 1)

    audienceCredential = await command('source-credential-issue', { input: { source: 'connector', endpointId: audienceEndpointId,
      evidence: [{ key: 'room.recipient_alone', values: [true, false] }] } })
    await reportAudience(true)
    await createNotice('recognized-alone')
    await waitNotice('recognized-alone', 'sent')
    assert.equal(playback.size, 2)

    holdPlaybackReceipt = true
    await reportAudience(true)
    await createNotice('visitor-during-output')
    const reading = await waitFor(() => {
      const captures = [...playback.values()]
      return captures.length === 3 && captures[2].ended ? captures[2] : undefined
    }, 'simulation retaining the board playback receipt')
    assert(reading.bytes > 0)
    assert(!reading.canceled)
    const playingAction = await action('visitor-during-output')
    assert.equal(noticeReceipt(playingAction.action.id), 'pending')
    const publishPresence = createRoomPresenceSource({ baseUrl, tokenEnv: 'KAIROS_FIXTURE_AUDIENCE_TOKEN',
      roomId: deviceId, recipientId: speakerId }, { token: audienceCredential.token })
    const visitorAt = Date.now()
    assert.deepEqual(await publishPresence({ roomId: deviceId, observedAt: new Date(visitorAt).toISOString(),
      complete: true, occupants: [speakerId, listenerId] }), { status: 'recorded' })
    await waitFor(() => reading.canceled, 'ESP32 cancellation after a visitor arrives during playback')
    const interrupted = await waitNotice('visitor-during-output', 'dropped')
    assert.equal(interrupted.status, 'unknown')
    assert.equal(playback.size, 3)
    assert(Date.now() - visitorAt < 4_000, 'The simulator must be canceled well before its playback timeout')
    audienceControls = { visitorBeforeRecall: 'dropped', uncertainBeforeNotice: 'dropped',
      revokedBeforeNotice: 'dropped', knownAloneNotice: 'sent', visitorAfterFinalFrame: 'interrupted',
      playedCompletely: 2, playbackCount: playback.size }
  }

  const memory = new DatabaseSync(join(dir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  let voiceControls
  try {
    if (manageReminders) {
      holdPlaybackReceipt = false
      const playedBefore = playback.size
      if (!sharedAudience) await grant(speakerId, 'deliver', { channels: ['esp32'], routeIds: [terminal.id], sourceKeys: [noteSource] },
        'kairos', 'notice-deliver')
      const issueCredential = options => command('source-credential-issue', { input: { source: 'room-dialogue', endpointId: deviceId,
        speakerKey, audio: { addressees: [], addressedRequests: true, ...options } } })
      const ordinary = await issueCredential({})
      const control = await issueCredential({ manageReminders: true })
      const [pauseWav, resumeWav] = asset.commands
      const preferences = () => memory.prepare('SELECT recipient_id, purpose, muted, muted_at FROM v2_notice_recipient_purpose_mute WHERE scope_id=?')
        .all(scopeId)
      const createNotice = id => command('intent', { input: {
        rule: { id, scope_id: scopeId, source: 'explicit_request', due_at: Date.now() }, basisEvidenceId: 'approval',
        recipientId: speakerId, purpose, text: 'Synthetic member reminder', channel: 'esp32', revision: 1, state: 'active',
      } })
      const action = async id => (await command('actions', { scopeId })).find(row => row.action.intentId === id)
      const status = id => outbox.prepare("SELECT json_extract(value, '$.status') AS status FROM outbox WHERE id=?").get(id)?.status

      roomToken = ordinary.token
      await sample(pauseWav, 'quiet')
      assert.deepEqual(preferences(), [])
      await pause(true)
      try {
        await createNotice('voice-withdraws-pending')
        const pending = await waitFor(async () => {
          const row = await action('voice-withdraws-pending')
          return row && status(row.action.id) === 'pending' ? row : undefined
        }, 'reminder queued before voice pause')
        roomToken = control.token
        await sample(pauseWav, 'queued')
        const paused = preferences()
        assert.equal(paused.length, 1)
        assert.equal(paused[0].recipient_id, speakerId)
        assert.equal(paused[0].purpose, purpose)
        assert.equal(paused[0].muted, 1)
        assert.equal((await action('voice-withdraws-pending')).status, 'canceled')
        await waitFor(() => status(pending.action.id) === undefined, 'pending reminder removed from DSH')
        const pauseClip = lastClip

        await sample(resumeWav, 'queued')
        const resumed = preferences()
        assert.equal(resumed.length, 1)
        assert.equal(resumed[0].muted, 0)
        assert(resumed[0].muted_at > paused[0].muted_at)
        assert.deepEqual(await source.submit(pauseClip), { status: 'quiet', speakerId: speakerKey })
        assert.deepEqual(preferences(), resumed)
        assert.equal(playback.size, playedBefore)
        await pause(false)
        if (sharedAudience) await reportAudience(true)
        await createNotice('voice-resumes-delivery')
        const sent = await waitFor(async () => {
          const row = await action('voice-resumes-delivery')
          return row && status(row.action.id) === 'sent' ? row : undefined
        }, 'new reminder after voice resume')
        assert.equal(playback.size, playedBefore + 1)
        voiceControls = { paused: paused[0].muted === 1, resumed: resumed[0].muted === 0, oldReceipt: 'withdrawn',
          currentReceipt: sent.action.id, replayQuiet: true }
      } finally { await pause(false) }
    }
    const roomEvidence = memory.prepare('SELECT count(*) AS count FROM memory_evidence WHERE scope_id=? AND source_key=?').get(scopeId, roomSource)
    assert.equal(roomEvidence.count, 0)
  } finally { memory.close() }
  const archive = await readArchive()
  const store = JSON.stringify(receipts())
  for (const fragment of [query, '查記憶', '台灯', '台燈', rawNote, listedValue, excludedValue, currentValue]) {
    assert(!archive.includes(fragment))
    assert(!store.includes(fragment))
  }
  if (voiceControls) assert.doesNotMatch(archive, /(?:暂停|暫停|恢复|恢復)我的主[动動]提醒/u)
  assert.deepEqual(await readdir(join(dir, 'data', 'voice', 'esp32')), [])
  console.log(JSON.stringify({ runtime, asr: realAsr ? 'local Whisper base' : 'loopback transcript fixture',
    speakerMatcher: 'CAM++', captures, uploads, playedSamples: played.bytes / 2, receipt: first.id, blockedReceipt: final.id,
    replayQuiet: true, unknownStayedLocal: true, noRoomEvidence: true, sharedArchiveExcluded: true,
    ...(spokenReply && { spokenReply, queryDelivery: 'read the latest scoped revision' }),
    ...(voiceControls && { voiceControls }),
    ...(sharedAudience ? { audienceControls } : voiceControls ? { recallPlaybacks: 1, totalPlaybacks: playback.size } : { onePlayback: true }) }))
} finally {
  outbox?.close()
  board?.terminate()
  try {
    if (started) await launch('Stop')
  } finally {
    provider.closeAllConnections()
    await new Promise(done => provider.close(done))
  }
}
