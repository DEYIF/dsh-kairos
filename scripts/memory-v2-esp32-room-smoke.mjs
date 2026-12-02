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
import WebSocket from 'ws'
import { householdCandidates, householdDialogue } from './memory-v2-household-smoke.mjs'
import { createRoomSpeakerFixture, roomAcknowledgementCandidates, roomAudioModel } from './memory-v2-room-audio-smoke.mjs'
import { createRoomSpeakerMatcher } from './room-speaker-embedding.mjs'
import { createRoomSpeakerCapture } from './room-speaker-capture.mjs'
import { createRoomSpeakerSource } from './room-speaker-source.mjs'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
assert(args.length === 0 || (args.length === 1 && ['--turns', '--continuous', '--streaming'].includes(args[0])),
  'Usage: node scripts/memory-v2-esp32-room-smoke.mjs [--turns | --continuous | --streaming]')
const withStreaming = args[0] === '--streaming'
const withContinuous = args[0] === '--continuous' || withStreaming
const withTurns = args.length === 1
const runtime = 'esp32-room-' + randomUUID().slice(0, 8)
const devDir = join(repo, '.tmp-dsh', runtime)
const devPort = 3184
const listeners = [createListener(), createListener()]
await Promise.all(listeners.map(listener => {
  const listening = once(listener, 'listening')
  listener.listen(0, '127.0.0.1')
  return listening
}))
const [gatewayPort, gatewayWssPort] = listeners.map(listener => listener.address().port)
await Promise.all(listeners.map(listener => new Promise(done => listener.close(done))))
const baseUrl = 'http://127.0.0.1:' + devPort
const gatewayUrl = 'http://127.0.0.1:' + gatewayPort
const deviceId = 'esp32-room-fixture'
const caregiver = 'guardian'
const child = 'child'
const speakerKey = 'fixture-guardian'
const addresseeKey = 'fixture-child'
const seconds = withContinuous ? 12 : withTurns ? 8 : 4
const bytesPerSecond = 32_000
const acknowledgement = '我知道了。'

function pcmFromWave(wav) {
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  let pcm
  for (let start = 12; start + 8 <= wav.length;) {
    const name = wav.toString('ascii', start, start + 4)
    const size = wav.readUInt32LE(start + 4)
    const end = start + 8 + size
    assert(end <= wav.length, 'Invalid synthetic WAV chunk.')
    if (name === 'fmt ') {
      assert.equal(wav.readUInt16LE(start + 8), 1)
      assert.equal(wav.readUInt16LE(start + 10), 1)
      assert.equal(wav.readUInt32LE(start + 12), 16_000)
      assert.equal(wav.readUInt16LE(start + 22), 16)
    }
    if (name === 'data') pcm = wav.subarray(start + 8, end)
    start = end + (size % 2)
  }
  assert(pcm?.length && pcm.length % 2 === 0, 'Expected PCM16 samples.')
  return pcm
}

/** Match the gateway's canonical WAV container and retain each clip's original PCM samples. */
function captureWaveFromPcm(pcm, duration = seconds) {
  const canonical = Buffer.alloc(44 + duration * bytesPerSecond)
  assert(pcm.length <= canonical.length - 44 && pcm.length > bytesPerSecond * 2)
  canonical.write('RIFF', 0)
  canonical.writeUInt32LE(canonical.length - 8, 4)
  canonical.write('WAVEfmt ', 8)
  canonical.writeUInt32LE(16, 16)
  canonical.writeUInt16LE(1, 20)
  canonical.writeUInt16LE(1, 22)
  canonical.writeUInt32LE(16_000, 24)
  canonical.writeUInt32LE(bytesPerSecond, 28)
  canonical.writeUInt16LE(2, 32)
  canonical.writeUInt16LE(16, 34)
  canonical.write('data', 36)
  canonical.writeUInt32LE(canonical.length - 44, 40)
  pcm.copy(canonical, 44)
  return canonical
}

async function createTwoTurnFixture() {
  const cache = resolve(process.env.KAIROS_SPEAKER_FIXTURE_DIR?.trim() || join(repo, '.tmp-dsh', 'speaker-probe'))
  const profiles = [[speakerKey, 'slt'], [addresseeKey, 'rms']]
  const readClip = (voice, index) => readFile(join(cache, `english-${voice}-${index}.wav`))
  const { enrollments, heldOut } = await Promise.all([
    Promise.all(profiles.map(async ([speakerId, voice]) => ({
      speakerId, clips: await Promise.all([0, 1, 2].map(index => readClip(voice, index))),
    }))),
    Promise.all(profiles.map(([, voice]) => readClip(voice, 5))),
  ]).then(([enrollments, heldOut]) => ({ enrollments, heldOut })).catch(error => {
    if (error.code !== 'ENOENT') throw error
    throw new Error('Missing held-out speech in ' + cache + '. Set KAIROS_SPEAKER_FIXTURE_DIR to the CAM++ fixture cache.')
  })
  const matchSpeaker = createRoomSpeakerMatcher({ enrollments,
    runtimePath: join(cache, 'npm', 'node_modules', 'sherpa-onnx-node'),
    modelPath: join(cache, 'campplus-pinned.onnx'),
  })
  const [guardianPcm, childPcm] = heldOut.map(pcmFromWave)
  const silence = ms => Buffer.alloc(ms * bytesPerSecond / 1000)
  const waveBlock = pcm => captureWaveFromPcm(Buffer.concat([silence(350), pcm]), 4).subarray(44)
  // Align the speakers to different four-second blocks when using the microphone sample clock.
  const pcm = withContinuous ? Buffer.concat([waveBlock(guardianPcm), waveBlock(childPcm)])
    : Buffer.concat([silence(350), guardianPcm, silence(800), childPcm])
  const wav = captureWaveFromPcm(pcm)
  const transcripts = [[guardianPcm, householdDialogue], [childPcm, acknowledgement]].map(([pcm, text]) => {
    const middle = Math.floor(pcm.length / 4) * 2
    return { sample: pcm.subarray(middle, middle + 3200), text }
  })
  let requests = 0
  return {
    matchSpeaker,
    createRoomSpeakerSource,
    fixture: {
      wav,
      get requests() { return requests },
      async handle(request, response) {
        if (request.url !== '/v1/audio/transcriptions') return false
        assert.equal(request.method, 'POST')
        const form = await new Response(Buffer.concat(await Array.fromAsync(request)), {
          headers: { 'content-type': request.headers['content-type'] },
        }).formData()
        assert.equal(form.get('model'), roomAudioModel)
        const pcm = pcmFromWave(Buffer.from(await form.get('file').arrayBuffer()))
        assert(pcm.length < guardianPcm.length + childPcm.length, 'The complete two-speaker clip reached ASR.')
        const matches = transcripts.filter(({ sample }) => pcm.includes(sample))
        assert.equal(matches.length, 1, 'Each ASR upload must be an unmodified fragment of one fixture speaker.')
        requests++
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ text: matches[0].text }))
        return true
      },
    },
  }
}

const speaker = withTurns ? await createTwoTurnFixture()
  : await createRoomSpeakerFixture(householdDialogue, repo, wav => captureWaveFromPcm(pcmFromWave(wav)))
const matchSpeaker = withTurns ? speaker.matchSpeaker : await speaker.createMatcher(speakerKey)
const segmenter = withTurns ? (await import('./room-audio-turns.mjs')).createRoomTurnSegmenter() : undefined
let providerError
let boardError
let boardRequests = 0
let completedBoardRequests = 0
let clockedCapture
let nextSampleOffset = 240_000n
let sidecarRequests = 0
let tokenLookups = 0
let nextWave
let injectClockGap = false
let spoken
let childReply
const forwardedTurns = []
const clockResponses = []
let clockCaptureStart
const model = createServer(async (request, response) => {
  try {
    if (await speaker.fixture.handle(request, response)) return
    assert.equal(request.url, '/v1/chat/completions')
    assert.equal(request.method, 'POST')
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)))
    assert.equal(body.model, 'kairos-memory-fixture')
    const { evidence: [evidence], people } = JSON.parse(body.messages.find(entry => entry.role === 'user').content)
    const reciprocal = withTurns ? roomAcknowledgementCandidates(evidence) : undefined
    if (reciprocal) childReply = evidence
    else if (evidence.kind === 'asr') spoken = evidence
    const content = reciprocal ?? householdCandidates(evidence, people)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }))
  } catch (error) {
    providerError = error
    response.writeHead(500).end()
  }
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')
const modelPort = model.address().port

async function launcher(action) {
  const args = ['-NoProfile', '-File', join(repo, 'scripts', 'kairos-dev.ps1'),
    '-Action', action, '-RuntimeName', runtime, '-Port', String(devPort)]
  if (action === 'Start') args.push('-DeviceGateway', '-RoomAudioGateway', '-DevicePerception', '-GatewayHttpPort', String(gatewayPort),
    '-GatewayWssPort', String(gatewayWssPort), '-MemoryFixturePort', String(modelPort))
  const child = spawn('pwsh.exe', args, {
    cwd: repo, windowsHide: true, stdio: 'inherit', env: {
      ...process.env, KAIROS_DEV_ASR_URL: 'http://127.0.0.1:' + modelPort + '/v1',
      KAIROS_DEV_ASR_NAME: roomAudioModel, KAIROS_DEV_ASR_API_KEY: '',
      KAIROS_DEV_VLM_URL: '', KAIROS_DEV_VLM_NAME: '', KAIROS_DEV_VLM_API_KEY: '',
    },
  })
  assert.equal((await once(child, 'exit'))[0], 0, 'Isolated Kairos ' + action)
}

async function waitFor(check, label) {
  const deadline = Date.now() + 25_000
  do {
    if (providerError || boardError) throw providerError ?? boardError
    const result = await check()
    if (result) return result
    await delay(250)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

let board
let active = false
try {
  await launcher('Start')
  active = true
  const pairing = join(devDir, 'data', 'device-gateway', '127.0.0.1')
  const [controlToken, gatewayTokenFile, ca] = await Promise.all([
    readFile(join(devDir, 'run', 'memory-v2-control.token'), 'utf8'),
    readFile(join(pairing, 'device.token'), 'utf8'),
    readFile(join(pairing, 'server.cert.pem')),
  ])
  const gatewayToken = gatewayTokenFile.trim()
  board = new WebSocket('wss://127.0.0.1:' + gatewayWssPort + '/device', {
    ca, headers: { authorization: 'Bearer ' + gatewayToken },
  })
  board.on('message', async (bytes, binary) => {
    if (binary) return
    const message = JSON.parse(bytes.toString())
    if (withStreaming && message.type === 'cancel' && clockedCapture?.id === message.id) {
      clockedCapture.canceled = true
      return
    }
    if (message.type !== 'sense') return
    const run = { id: message.id, startedAt: Date.now(), canceled: false }
    if (withStreaming) clockedCapture = run
    try {
      boardRequests++
      assert.equal(message.frames, 0)
      assert.equal(message.seconds, seconds)
      assert.equal(message.roomPcmClock === true, withContinuous)
      assert(nextWave, 'Unexpected board capture.')
      const pcm = nextWave.subarray(44)
      nextWave = undefined
      const gap = injectClockGap
      injectClockGap = false
      const header = Buffer.alloc(withContinuous ? 17 : 5)
      header[0] = withContinuous ? 7 : 2
      header.writeUInt32BE(message.id, 1)
      const startOffset = nextSampleOffset
      if (withContinuous) {
        header.writeUInt32BE(3, 5)
        nextSampleOffset += BigInt(pcm.length / 2)
      }
      const started = performance.now()
      for (let cursor = 0; cursor < pcm.length; cursor += 640) {
        if (run.canceled) return
        if (withContinuous) {
          const skippedSamples = gap && cursor >= 4 * bytesPerSecond ? 320n : 0n
          header.writeBigUInt64BE(startOffset + BigInt(cursor / 2) + skippedSamples, 9)
        }
        board.send(Buffer.concat([header, pcm.subarray(cursor, cursor + 640)]))
        if (withTurns) {
          const remaining = (cursor + 640) * 1000 / bytesPerSecond - (performance.now() - started)
          await delay(Math.max(0, Math.ceil(remaining)))
        }
      }
      if (!run.canceled) board.send(JSON.stringify({ type: 'sense.done', id: message.id, status: 'ok' }))
    } catch (error) {
      boardError = error
    } finally {
      if (clockedCapture === run) clockedCapture = undefined
      completedBoardRequests++
    }
  })
  await once(board, 'open')
  const reply = once(board, 'message')
  board.send(JSON.stringify({ type: 'hello', version: 2, deviceId, bootId: runtime, autonomous: true, audio: true,
    ...(withContinuous && { roomPcmClock: true }) }))
  assert.equal(JSON.parse((await reply)[0]).type, 'hello.ack')
  const spontaneousId = 9001
  board.send(JSON.stringify({ type: 'speech.start', id: spontaneousId }))
  const spontaneousFrame = Buffer.alloc(645)
  spontaneousFrame[0] = 4
  spontaneousFrame.writeUInt32BE(spontaneousId, 1)
  board.send(spontaneousFrame)
  board.send(JSON.stringify({ type: 'speech.end', id: spontaneousId, status: 'ok' }))

  async function command(command, input) {
    const response = await fetch(baseUrl + '/kairos/api/memory-v2', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-kairos-control-token': controlToken.trim() },
      body: JSON.stringify({ command, ...input }), signal: AbortSignal.timeout(8_000),
    })
    const envelope = await response.json()
    assert.equal(response.status, 200, command + ': ' + (envelope.error ?? ''))
    return envelope.result
  }

  const scopeId = runtime
  const timeZone = 'Asia/Hong_Kong'
  const purpose = 'esp32-room-help'
  const roomSource = 'fixture-room-audio'
  const now = Date.now()
  const shared = { scopeId, timeZone, purpose }
  await command('scope', { input: { id: scopeId, kind: 'household', timeZone } })
  for (const id of [caregiver, child]) await command('person', { input: { scopeId, id } })
  await command('evidence', { input: { scopeId, id: 'approval', externalId: 'approval',
    sourceKey: 'fixture-control', kind: 'confirmation', receivedAt: now } })
  async function grant(person, operation, restrictions) {
    await command('grant', { input: { scopeId, id: person + '-' + operation, grantedByPersonId: person,
      subjectPersonId: person, granteeRef: 'kairos', purpose, operation, confirmationEvidenceId: 'approval',
      validFrom: now, restrictions } })
  }
  for (const person of [caregiver, child]) {
    await grant(person, 'capture', { sourceKeys: [roomSource], kinds: ['asr'] })
    await grant(person, 'remember', { sourceKeys: [roomSource, 'fixture-desk', 'fixture-phone'] })
  }
  await grant(child, 'deliver', { channels: ['local-file'], sourceKeys: [roomSource] })
  await command('native-bind', { input: { ...shared, source: 'room-dialogue', endpointId: deviceId,
    sourceKey: roomSource, peopleBySender: { [speakerKey]: caregiver, [addresseeKey]: child },
    ambientReminders: { [caregiver]: { [child]: 'local-file' } }, futureEpisodeWindowMs: 60_000 } })
  for (const sourceKey of ['fixture-desk', 'fixture-phone']) {
    await command('native-bind', { input: { ...shared, source: 'connector', endpointId: sourceKey, sourceKey } })
  }
  async function roomCredential(talkerKey = speakerKey, listenerKey = addresseeKey, alias = '苗苗') {
    return command('source-credential-issue', { input: {
      source: 'room-dialogue', endpointId: deviceId, speakerKey: talkerKey, addresseeKey: listenerKey,
      audio: { addressees: [{ key: listenerKey, aliases: [alias] }] },
    } })
  }
  const capture = await roomCredential()
  const talker = await roomCredential()
  const childTalker = withTurns ? await roomCredential(addresseeKey, speakerKey, '妈妈') : undefined
  const source = speaker.createRoomSpeakerSource({ baseUrl, matchSpeaker,
    tokenFor(id) {
      tokenLookups++
      return id === speakerKey ? talker.token : id === addresseeKey ? childTalker?.token : undefined
    },
    fetchImpl(url, init) {
      sidecarRequests++
      if (withTurns) {
        const headers = new Headers(init.headers)
        forwardedTurns.push({
          externalId: headers.get('x-kairos-source-event-id'),
          conversationId: headers.get('x-kairos-conversation-id'),
          previousId: headers.get('x-kairos-previous-event-id'),
          capturedFrom: Date.parse(headers.get('x-kairos-captured-from')),
          capturedTo: Date.parse(headers.get('x-kairos-captured-to')),
        })
      }
      return fetch(url, init)
    },
  })
  let revokeAfterCapture = false
  const captureBound = createRoomSpeakerCapture({ baseUrl, gatewayUrl, gatewayToken, captureToken: capture.token,
    deviceId, seconds, source, segmenter, ...(withContinuous && { continuousAudio: true }),
    ...(withStreaming && { streamAudio: true }),
    async fetchImpl(url, options) {
      const response = await fetch(url, options)
      const capturePath = withStreaming ? '/sense/room-audio-stream' : '/sense/room-audio'
      if (new URL(url).pathname === capturePath) {
        if (withContinuous) {
          assert.deepEqual(JSON.parse(options.body), withStreaming ? { deviceId, seconds } : { deviceId, seconds, roomPcmClock: true })
          clockResponses.push(response.status)
          if (withStreaming && response.ok) {
            assert.equal(response.headers.get('content-type'), 'application/x-ndjson')
          } else if (clockResponses.length === 1 && response.ok) {
            clockCaptureStart = Date.parse(response.headers.get('x-kairos-captured-from'))
          }
        }
        if (revokeAfterCapture && response.ok) {
          const { revoked } = await command('source-credential-revoke', { id: capture.id })
          assert.equal(revoked, true)
        }
      }
      return response
    },
  })

  if (!withTurns) {
    nextWave = speaker.unknown
    assert.deepEqual(await captureBound.sample(), { status: 'unattributed' })
    assert.equal(speaker.fixture.requests, 0)
    assert.equal(sidecarRequests, 0)
    assert.equal(tokenLookups, 0)
    assert.equal(boardRequests, 1)
  }

  nextWave = speaker.fixture.wav
  let earlyEvidenceId
  let earlyAfterMs
  const sample = await (withStreaming ? Promise.all([
    captureBound.sample(),
    (async () => {
      const earlyMemory = new DatabaseSync(join(devDir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
      try {
        const lookup = earlyMemory.prepare('SELECT id FROM memory_evidence WHERE scope_id = ? AND id = ?')
        const early = await waitFor(() => spoken && lookup.get(scopeId, spoken.id), 'first streamed turn in SQLite')
        assert.equal(boardRequests, 1)
        assert.equal(completedBoardRequests, 0, 'The first turn must be durable while the board is still capturing.')
        assert.equal(speaker.fixture.requests, 1)
        earlyEvidenceId = early.id
        earlyAfterMs = Date.now() - clockedCapture.startedAt
      } finally {
        earlyMemory.close()
      }
    })(),
  ]).then(([result]) => result) : captureBound.sample())
  const expectedUploads = withTurns ? 2 : 1
  if (withTurns) {
    if (providerError || boardError) throw providerError ?? boardError
    assert.equal(boardRequests, 1, 'A single simulated board capture must contain both turns.')
    assert.equal(sample.status, 'segmented')
    assert.deepEqual(sample.turns.map(({ status, speakerId }) => ({ status, speakerId })), [
      { status: 'queued', speakerId: speakerKey }, { status: 'queued', speakerId: addresseeKey },
    ])
    const [first, second] = forwardedTurns
    assert(first.externalId && second.externalId && first.externalId !== second.externalId)
    assert.deepEqual(sample.turns.map(turn => turn.externalId), [first.externalId, second.externalId])
    assert.equal(first.previousId, null)
    assert.equal(first.conversationId, first.externalId)
    assert.equal(second.previousId, first.externalId)
    assert.equal(second.conversationId, first.conversationId)
    assert(first.capturedFrom >= now && first.capturedFrom < first.capturedTo && first.capturedTo <= second.capturedFrom
      && second.capturedFrom < second.capturedTo && second.capturedTo <= Date.now())
    if (withContinuous) {
      assert.equal(clockResponses.length, 1)
      assert.equal(clockResponses[0], 200)
      if (!withStreaming) {
        const blockBoundary = clockCaptureStart + 4_000
        assert(first.capturedFrom >= clockCaptureStart && first.capturedTo <= blockBoundary
          && second.capturedFrom >= blockBoundary && second.capturedTo <= blockBoundary + 4_000,
        'The speakers must come from different four-second blocks.')
      }
    }
  } else assert.deepEqual(sample, { status: 'queued', speakerId: speakerKey })
  const memory = new DatabaseSync(join(devDir, 'data', 'memory-v2', 'kairos.sqlite'), { readOnly: true })
  const dsh = new DatabaseSync(join(devDir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  try {
    const notice = await waitFor(() => memory.prepare(
      "SELECT id, payload FROM v2_notice_intent WHERE scope_id=? AND state='active'").get(scopeId), 'active recorded agreement')
    const firstEvidenceId = spoken.id
    let replyEvidenceId
    assert.equal(JSON.parse(notice.payload).basisEvidenceId, spoken.id)
    if (withStreaming) assert.equal(firstEvidenceId, earlyEvidenceId)
    assert(spoken.occurredAt >= now && spoken.occurredAt <= Date.now())
    if (withTurns) {
      const parent = memory.prepare(`
        SELECT parent_id AS parentId FROM memory_evidence_parent WHERE scope_id = ? AND evidence_id = ?
      `)
      const stored = await waitFor(() => childReply && parent.get(scopeId, childReply.id), 'durable linkage of reciprocal room turn')
      assert.equal(stored.parentId, spoken.id)
      replyEvidenceId = childReply.id
      assert.equal(spoken.occurredAt, forwardedTurns[0].capturedFrom)
      assert.equal(childReply.occurredAt, forwardedTurns[1].capturedFrom)
    }
    assert.equal(speaker.fixture.requests, expectedUploads)
    assert.equal(sidecarRequests, expectedUploads)
    assert.equal(tokenLookups, expectedUploads)
    assert.equal(boardRequests, withTurns ? 1 : 2)
    assert.deepEqual(await command('actions', { scopeId }), [])

    const studyAt = Date.now()
    await command('native-activity-group', { input: { episodeId: 'fixture-study', actorId: child,
      startsAt: studyAt - 500, endsAt: studyAt + 45_000,
      endpoints: ['fixture-desk', 'fixture-phone'].map(endpointId => ({ source: 'connector', endpointId })) } })
    async function observation(endpointId, text) {
      assert.deepEqual(await command('connector-event', { input: { endpointId, externalId: endpointId,
        capturedFrom: new Date().toISOString(), text } }), { queued: true })
    }
    await observation('fixture-desk', '书桌观察记录。参与者在写作业。')
    await waitFor(() => memory.prepare("SELECT 1 FROM v2_notice_decision WHERE scope_id=? AND occurrence_id=? AND json_extract(payload,'$.result.reason')='evidence_missing'")
      .get(scopeId, 'fixture-study'), 'one-observation quiet decision')
    assert.deepEqual(await command('actions', { scopeId }), [])
    await observation('fixture-phone', '手机状态记录。娱乐短视频正在播放。课程查阅状态为关闭。')
    const delivery = await waitFor(async () => (await command('actions', { scopeId })).find(item => item.status === 'sent'), 'local reminder')
    assert.equal(delivery.action.intentId, notice.id)
    assert.equal(delivery.action.recipientId, child)
    await waitFor(() => dsh.prepare("SELECT 1 FROM outbox WHERE id=? AND json_extract(value,'$.status')='sent'")
      .get(delivery.action.id), 'DSH delivery receipt')

    let acceptedPrefix
    if (withStreaming) {
      nextWave = speaker.fixture.wav
      injectClockGap = true
      await assert.rejects(captureBound.sample(), /Room audio stream failed/)
      await waitFor(() => completedBoardRequests === 2, 'truncated stream capture completion')
      assert.deepEqual(clockResponses, [200, 200], 'The failed stream must start as a legitimate recording.')
      const getPrefix = memory.prepare('SELECT id FROM memory_evidence WHERE scope_id = ? AND id = ?')
      acceptedPrefix = await waitFor(() => spoken.id !== firstEvidenceId && getPrefix.get(scopeId, spoken.id),
        'valid prefix before the stream gap')
      const third = forwardedTurns[2]
      assert.equal(third.previousId, null)
      assert.equal(third.conversationId, third.externalId)
      assert.equal(childReply.id, replyEvidenceId)
      assert.equal(speaker.fixture.requests, 3)
      assert.equal(sidecarRequests, 3)
      assert.equal(tokenLookups, 3)
    } else if (withContinuous) {
      nextWave = speaker.fixture.wav
      injectClockGap = true
      await assert.rejects(captureBound.sample(), /Room audio capture failed/)
      await waitFor(() => completedBoardRequests === 2, 'clock-gap capture completion')
      assert(clockResponses[1] >= 400)
      assert.equal(sidecarRequests, expectedUploads, 'An incomplete sample clock must not forward a partial conversation.')
      assert.equal(speaker.fixture.requests, expectedUploads)
    }
    if (!withStreaming) {
      nextWave = speaker.fixture.wav
      revokeAfterCapture = true
      await assert.rejects(captureBound.sample(), /Room audio capture is not authorized/)
      assert.equal(boardRequests, withTurns && !withContinuous ? 2 : 3)
      assert.equal(speaker.fixture.requests, expectedUploads)
      assert.equal(sidecarRequests, expectedUploads)
      assert.equal(tokenLookups, expectedUploads)
    }
    assert.deepEqual(await command('actions', { scopeId }), [delivery])
    assert.deepEqual(await readdir(join(devDir, 'data', 'voice', 'esp32')), [])
    const delivered = join(devDir, 'data', 'memory-v2', 'deliveries')
    const files = (await readdir(delivered)).filter(file => file.endsWith('.json'))
    assert.equal(files.length, 1)
    assert.deepEqual(JSON.parse(await readFile(join(delivered, files[0]), 'utf8')),
      { id: delivery.action.id, scopeId, recipientId: child, text: '先把作业写完。' })
    console.log(JSON.stringify({ scopeId, captures: boardRequests, verifiedSpeaker: speakerKey,
      ...(withTurns ? { turnsFromFirstCapture: sample.turns.length, verifiedReplySpeaker: addresseeKey,
        firstEvidenceId, replyEvidenceId, priorEvidenceLinked: true } : { unknown: 'local only' }),
      ...(withContinuous && { seconds, clockResponses }),
      ...(withStreaming ? { earlyEvidenceId, earlyAfterMs, gapCapture: 'submitted valid prefix and stopped',
        prefixEvidenceId: acceptedPrefix.id } : {
        ...(withContinuous && { gapCapture: 'rejected before ASR' }), revokedAfterCapture: 'blocked before ASR',
      }),
      asrCalls: speaker.fixture.requests, outbox: 'sent', actionId: delivery.action.id }, null, 2))
  } finally {
    dsh.close()
    memory.close()
  }
} finally {
  board?.terminate()
  model.closeAllConnections()
  await new Promise(resolveClose => model.close(resolveClose))
  if (active) await launcher('Stop')
}
