import { spawn } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import OpusScript from 'opusscript'
import { WebSocket, WebSocketServer } from 'ws'
import { qwenRealtimeTts, qwenTtsUrl } from './qwen-realtime-tts.mjs'
import { createOmniRealtimeClient, omniRealtimeUrl } from './qwen-omni-realtime.mjs'

const SAMPLE_RATE = 16000
const PCM_BYTES_PER_SECOND = SAMPLE_RATE * 2
const AUDIO_FRAME_MS = 20
const AUDIO_FRAME_BYTES = PCM_BYTES_PER_SECOND * AUDIO_FRAME_MS / 1000
const OPUS_MAX_PACKET_BYTES = 1275
const MAX_JPEG_BYTES = 256 * 1024
const MAX_SPEECH_BYTES = 30 * PCM_BYTES_PER_SECOND
const MAX_PLAY_BYTES = 25 * PCM_BYTES_PER_SECOND
const PLAYBACK_LEAD_FRAMES = 6
const PLAYBACK_LEAD_MS = (PLAYBACK_LEAD_FRAMES - 1) * AUDIO_FRAME_MS
const STREAM_START_BYTES = PLAYBACK_LEAD_FRAMES * AUDIO_FRAME_BYTES
const MAX_BODY_BYTES = 16 * 1024
const MAX_SENSE_SECONDS = 8
const ENROLLMENT_VOICE_SECONDS = 4
const ENROLLMENT_TIMEOUT_MS = 35_000
const SPEECH_WINDOW_MS = 2500
const FOREGROUND_TURN_MS = 75_000
const LATEST_FRAME_MAX_AGE_MS = 10_000
const INTERRUPTION_RECEIPT_MS = 1000
const DEFAULT_UTTERANCE_URL = 'http://127.0.0.1:3083/kairos/api/esp32/utterance'
const LOG_PREFIX = '[esp32-device-gateway]'
const media = { play: 1, sensePcm: 2, senseJpeg: 3, speechPcm: 4, playOpus: 5, speechOpus: 6 }

class GatewayError extends Error {
  constructor(message, status = 502, result = 'failed', retryable = true) {
    super(message)
    Object.assign(this, { status, result, retryable })
  }
}

async function pruneObservationsDir(observationsDir, maxEntries = 200) {
  if (maxEntries <= 0) return
  try {
    const entries = await readdir(observationsDir, { withFileTypes: true })
    const targets = entries.filter(
      entry => entry.isDirectory() && (entry.name.startsWith('ambient-') || entry.name.startsWith('sense-')),
    )
    if (targets.length <= maxEntries) return
    const withMtime = await Promise.all(
      targets.map(async entry => {
        const fullPath = join(observationsDir, entry.name)
        const info = await stat(fullPath).catch(() => undefined)
        return { fullPath, mtimeMs: info?.mtimeMs ?? 0 }
      }),
    )
    withMtime.sort((a, b) => a.mtimeMs - b.mtimeMs)
    const removeCount = withMtime.length - maxEntries
    await Promise.all(
      withMtime.slice(0, removeCount).map(item => rm(item.fullPath, { recursive: true, force: true }).catch(() => undefined)),
    )
  } catch {
    // Non-critical retention pruning
  }
}

function autonomyDisabled() {
  return new GatewayError('ESP32 autonomous mode is off', 409, 'disabled', false)
}

function observationIsolatedError() {
  return new GatewayError('Observation is isolated', 409, 'disabled', false)
}

function observationBusy() {
  return new GatewayError('ESP32 is busy with a foreground request', 503, 'busy')
}

function lengthSafeEqual(a, b) {
  const aa = Buffer.from(a)
  const bb = Buffer.from(b)
  return aa.length === bb.length && timingSafeEqual(aa, bb)
}

function wireId(value) {
  return Number.isInteger(value) && value > 0 && value <= 0xffffffff
}

function name(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value)
}

function reason(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.slice(0, 240) : fallback
}

function compactTime() {
  return new Date().toISOString().replace(/[-:.]/g, '')
}

function json(res, code, value) {
  if (res.destroyed) return
  const payload = JSON.stringify(value)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

async function requestBody(req) {
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
    req.resume()
    throw new GatewayError('request body too large', 413, 'invalid', false)
  }
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length <= MAX_BODY_BYTES) chunks.push(chunk)
  }
  if (length > MAX_BODY_BYTES) throw new GatewayError('request body too large', 413, 'invalid', false)
  try {
    const body = length ? JSON.parse(Buffer.concat(chunks, length)) : {}
    if (body && typeof body === 'object' && !Array.isArray(body)) return body
  } catch {}
  throw new GatewayError('expected JSON object', 400, 'invalid', false)
}

function send(socket, payload) {
  return new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error('device connection closed'))
      return
    }
    socket.send(typeof payload === 'object' && !Buffer.isBuffer(payload) ? JSON.stringify(payload) : payload,
      (error) => error ? reject(error) : resolve())
  })
}

function binary(type, id, bytes) {
  const result = Buffer.allocUnsafe(5 + bytes.length)
  result[0] = type
  result.writeUInt32BE(id, 1)
  bytes.copy(result, 5)
  return result
}

function validJpeg(bytes) {
  return bytes.length >= 4 && bytes.length <= MAX_JPEG_BYTES
    && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9
}

function wavFromPcm(pcm) {
  const header = Buffer.alloc(44)
  header.write('RIFF')
  header.writeUInt32LE(pcm.length + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(PCM_BYTES_PER_SECOND, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function pcmFromWav(wav) {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Windows TTS returned invalid WAV')
  }
  let validFormat = false
  let pcm
  for (let offset = 12; offset + 8 <= wav.length;) {
    const kind = wav.toString('ascii', offset, offset + 4)
    const size = wav.readUInt32LE(offset + 4)
    const start = offset + 8
    if (size > wav.length - start) break
    if (kind === 'fmt ' && size >= 16) {
      validFormat = wav.readUInt16LE(start) === 1 && wav.readUInt16LE(start + 2) === 1
        && wav.readUInt32LE(start + 4) === SAMPLE_RATE && wav.readUInt16LE(start + 14) === 16
    }
    if (kind === 'data') pcm = wav.subarray(start, start + size)
    offset = start + size + size % 2
  }
  if (!validFormat || !pcm?.length || pcm.length % 2 !== 0) {
    throw new Error('Windows TTS requires 16 kHz mono PCM16')
  }
  return pcm
}

const ttsScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $text = [IO.File]::ReadAllText($env:KAIROS_TTS_INPUT, [Text.Encoding]::UTF8)
  if ($env:KAIROS_TTS_VOICE) { $synth.SelectVoice($env:KAIROS_TTS_VOICE) }
  elseif ($env:KAIROS_TTS_CULTURE) {
    $preferred = $synth.GetInstalledVoices() | Where-Object {
      $_.Enabled -and $_.VoiceInfo.Culture.Name -eq $env:KAIROS_TTS_CULTURE
    } | Select-Object -First 1
    if ($preferred) { $synth.SelectVoice($preferred.VoiceInfo.Name) }
  }
  $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(
    16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
    [System.Speech.AudioFormat.AudioChannel]::Mono)
  $synth.SetOutputToWaveFile($env:KAIROS_TTS_OUTPUT, $format)
  $synth.Speak($text)
} finally {
  $synth.Dispose()
}
`

async function windowsTts(text, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-tts-'))
  const input = join(dir, 'text')
  const output = join(dir, 'speech.wav')
  try {
    await writeFile(input, text, 'utf8')
    const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ttsScript, 'utf16le').toString('base64')]
    const env = {
      ...process.env, KAIROS_TTS_INPUT: input, KAIROS_TTS_OUTPUT: output,
      KAIROS_TTS_CULTURE: /\p{Script=Han}/u.test(text) ? 'zh-CN' : 'en-US',
    }
    delete env.KAIROS_TTS_API_KEY
    const child = spawn('powershell.exe', args, {
      env,
      stdio: 'ignore', windowsHide: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    })
    await new Promise((resolve, reject) => {
      let spawnError
      child.once('error', error => { spawnError = error })
      child.once('close', (code) => {
        if (code === 0) resolve()
        else reject(spawnError ?? new Error(`Windows TTS exited with code ${code}`))
      })
    })
    return pcmFromWav(await readFile(output))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function* playbackFrames(chunks, startBytes) {
  let bytes = 0
  let remainder = Buffer.alloc(0)
  for await (const chunk of chunks) {
    bytes += chunk.length
    if (bytes > MAX_PLAY_BYTES) throw new GatewayError('speech audio is too long', 422, 'failed', false)
    const pcm = remainder.length ? Buffer.concat([remainder, chunk]) : chunk
    let offset = 0
    if (pcm.length >= startBytes) {
      startBytes = AUDIO_FRAME_BYTES
      for (; offset + AUDIO_FRAME_BYTES <= pcm.length; offset += AUDIO_FRAME_BYTES) {
        yield pcm.subarray(offset, offset + AUDIO_FRAME_BYTES)
      }
    }
    remainder = pcm.subarray(offset)
  }
  if (!bytes || remainder.length % 2) throw new GatewayError('speech audio is empty or malformed', 422, 'failed', false)
  for (let offset = 0; offset < remainder.length; offset += AUDIO_FRAME_BYTES) {
    yield remainder.subarray(offset, offset + AUDIO_FRAME_BYTES)
  }
}

function createPending(session, id, kind, timeoutMs, fields) {
  const entry = { id, kind, ...fields }
  entry.promise = new Promise(resolve => { entry.resolve = resolve })
  entry.finish = (result) => {
    if (session.pending.get(id) !== entry) return
    clearTimeout(entry.timer)
    session.pending.delete(id)
    entry.resolve(result)
  }
  entry.cancel = (result) => {
    if (session.pending.get(id) !== entry) return
    entry.finish(result)
    void send(session.socket, { type: 'cancel', id }).catch(() => {})
  }
  entry.timer = setTimeout(() => {
    entry.cancel({ status: 'timeout', error: `device ${kind} timed out` })
  }, timeoutMs).unref()
  session.pending.set(id, entry)
  return entry
}

function collectPcm(bucket, bytes, limit) {
  if (!bytes.length || bytes.length % 2 !== 0 || bucket.bytes + bytes.length > limit) return false
  bucket.chunks.push(bytes)
  bucket.bytes += bytes.length
  return true
}

function createOpus() {
  return new OpusScript(SAMPLE_RATE, 1, OpusScript.Application.VOIP)
}

function opusFrame(codec, pcm) {
  let frame = pcm
  if (pcm.length < AUDIO_FRAME_BYTES) {
    frame = Buffer.alloc(AUDIO_FRAME_BYTES)
    pcm.copy(frame)
  }
  return codec.encode(frame, AUDIO_FRAME_BYTES / 2)
}

function clearSpeech(session) {
  const speech = session.speech
  session.speech = undefined
  speech?.decoder?.delete()
  return speech
}

async function writeRecording(dir, filename, bucket) {
  const pcm = Buffer.concat(bucket.chunks, bucket.bytes)
  const wav = wavFromPcm(pcm)
  const path = join(dir, filename)
  await writeFile(path, wav)
  return {
    path, bytes: wav.length, audioBytes: pcm.length, sampleRate: SAMPLE_RATE,
    durationMs: Math.round(pcm.length / PCM_BYTES_PER_SECOND * 1000),
  }
}

function waitForListen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      resolve(server.address())
    })
  })
}

export async function createDeviceGateway({
  host, token, dataDir, port = 8790, wsPort = 8791, tls,
  utteranceUrl = DEFAULT_UTTERANCE_URL, observationAuthorizationUrl, bargeInUrl,
  tts = windowsTts, qwenTts, omniRealtime, log = console.log,
}) {
  if (typeof host !== 'string' || !host || typeof token !== 'string' || token.length < 16) {
    throw new Error('An explicit device bind address and a gateway token of at least 16 characters are required')
  }
  dataDir = resolve(dataDir)
  const effectiveBargeInUrl = bargeInUrl
  const ledgerDir = join(dataDir, 'esp32-delivery')
  const revocationDir = join(dataDir, 'observation-playback-revoked')
  const voiceDir = join(dataDir, 'voice', 'esp32')
  const observationFrames = join(dataDir, 'observation-frames')
  const isolationFile = join(dataDir, 'observation-isolated')
  await Promise.all([ledgerDir, voiceDir, revocationDir].map(path => mkdir(path, { recursive: true })))
  let observationIsolated = await readFile(isolationFile).then(() => true).catch(error => {
    if (error.code === 'ENOENT') return false
    throw error
  })
  let isolationChange = Promise.resolve()
  const observationBoot = randomUUID()
  let observationRevision = 0
  const observationEpoch = () => `${observationBoot}:${observationRevision}`
  const trace = (event, fields = {}) => log(LOG_PREFIX, JSON.stringify({ event, ...fields }))
  const omniClient = omniRealtime?.apiKey ? createOmniRealtimeClient({
    url: omniRealtime.url,
    apiKey: omniRealtime.apiKey,
    voice: omniRealtime.voice ?? 'Tina',
    loadInstructions: omniRealtime.loadInstructions,
    onTrace: trace,
  }) : undefined
  const ws = new WebSocketServer({ noServer: true, maxPayload: MAX_JPEG_BYTES + 5, perMessageDeflate: false })
  const rejectPublicHttp = (_req, res) => json(res, 404, { error: 'not found' })
  const network = tls ? createHttpsServer(tls, rejectPublicHttp) : createHttpServer(rejectPublicHttp)
  const inFlight = new Map()
  const revoking = new Set()
  let nextId = 1
  let board
  let closing = false

  function cancelObservation(session, error) {
    if (!session) return
    if (session.play?.requireAutonomous) session.play.abort.abort(error)
    for (const pending of session.pending.values()) {
      if (!pending.requireAutonomous) continue
      if (pending.kind === 'play') {
        interruptObservationPlayback(session, pending)
      } else pending.cancel({ status: error.result, error: error.message })
    }
  }

  function interruptObservationPlayback(session, pending) {
    if (pending.interruptionRequested) return
    pending.interruptionRequested = true
    clearTimeout(pending.timer)
    pending.timer = setTimeout(() => {
      session.latePlayback.set(pending.id, pending)
      if (session.latePlayback.size > 128) session.latePlayback.delete(session.latePlayback.keys().next().value)
      pending.finish({ status: 'uncertain', error: 'ESP32 did not confirm playback interruption' })
    }, INTERRUPTION_RECEIPT_MS).unref()
    void send(session.socket, { type: 'cancel', id: pending.id }).catch(() => {
      pending.finish({ status: 'uncertain', error: 'ESP32 disconnected before confirming playback interruption' })
    })
  }

  async function revokeObservationPlayback(id) {
    revoking.add(id)
    const error = new GatewayError('Observation playback is no longer authorized', 409, 'revoked', false)
    try {
      if (board?.play?.requireAutonomous && board.play.deliveryId === id) {
        board.play.abort.abort(error)
      }
      for (const pending of board?.pending.values() ?? []) {
        if (pending.kind === 'play' && pending.requireAutonomous && pending.deliveryId === id) {
          interruptObservationPlayback(board, pending)
        }
      }
      await writeFile(join(revocationDir, deliveryHash(id)), '')
    } finally {
      revoking.delete(id)
    }
  }

  function foregroundBusy(session) {
    return Boolean(session.speech || session.turnExpiresAt > Date.now() || session.play && !session.play.requireAutonomous
      || [...session.pending.values()].some(pending => pending.kind === 'sense' && !pending.requireAutonomous))
  }

  function enrolling(session) {
    return [...session.pending.values()].some(pending => pending.enrollment)
  }

  function finishTurn(session, turnId) {
    if (turnId !== undefined && session.turnId === turnId) {
      session.turnId = undefined
      session.turnExpiresAt = undefined
    }
  }

  function setObservationIsolation(isolated) {
    const update = isolationChange.catch(() => {}).then(async () => {
      if (isolated) {
        observationIsolated = true
        observationRevision++
        cancelObservation(board, observationIsolatedError())
        await writeFile(isolationFile, '')
        await rm(observationFrames, { recursive: true, force: true })
      } else {
        await rm(isolationFile, { force: true })
        observationIsolated = false
      }
      return { observationProtocol: 1, observationIsolated, observationEpoch: observationEpoch() }
    })
    isolationChange = update
    return update
  }

  function getActive(deviceId) {
    if (!board || board.socket.readyState !== WebSocket.OPEN) {
      throw new GatewayError('ESP32 is offline', 503, 'offline')
    }
    const defaultAddress = deviceId === 'local' || (deviceId === 'kairos-szpi' && board.deviceId === 'lckfb-szpi')
    if (deviceId && deviceId !== board.deviceId && !defaultAddress) {
      throw new GatewayError('Requested ESP32 is offline', 503, 'offline')
    }
    return board
  }

  function allocateId() {
    const id = nextId
    nextId = nextId === 0xffffffff ? 1 : nextId + 1
    return id
  }

  function acceptControl(socket, payload) {
    let message
    try { message = JSON.parse(payload) } catch { socket.close(1007, 'invalid JSON'); return }
    if (!message || typeof message !== 'object') { socket.close(1007, 'invalid control message'); return }
    if (!socket.session) {
      if (message.type !== 'hello' || message.version !== 2 || !name(message.deviceId)
        || !name(message.bootId) || typeof message.autonomous !== 'boolean') {
        socket.close(1008, 'invalid device hello')
        return
      }
      if (board && board.deviceId !== message.deviceId) {
        socket.close(1008, 'another device is connected')
        return
      }
      if (board) {
        const previous = board
        releaseBoard(previous)
        previous.socket.terminate()
      }
      clearTimeout(socket.helloTimeout)
      const session = {
        socket, deviceId: message.deviceId, bootId: message.bootId, autonomous: message.autonomous,
        opus: message.opus === true, epoch: randomUUID(), autonomyRevision: 0, pending: new Map(), latePlayback: new Map(),
        ingress: Promise.resolve(),
        capabilities: Object.fromEntries(['camera', 'audio', 'display', 'personEnrollment'].filter(
          key => typeof message[key] === 'boolean').map(key => [key, message[key]])),
      }
      board = socket.session = session
      trace('device.connected', {
        deviceId: session.deviceId, bootId: session.bootId, autonomous: session.autonomous, opus: session.opus,
      })
      void send(socket, { type: 'hello.ack', version: 2, epoch: session.epoch, opus: session.opus }).catch(() => socket.terminate())
      return
    }
    const session = socket.session
    if (session !== board) return
    if (message.type === 'state') {
      if (typeof message.autonomous === 'boolean' && session.autonomous !== message.autonomous) {
        session.autonomous = message.autonomous
        if (!message.autonomous) {
          session.autonomyRevision++
          observationRevision++
          if (!session.speech?.override) {
            clearSpeech(session)
            finishTurn(session, session.turnId)
          }
          cancelObservation(session, autonomyDisabled())
        }
        trace('device.mode', { deviceId: session.deviceId, autonomous: session.autonomous })
      }
      return
    }
    if (!wireId(message.id)) return
    if (message.type === 'speech.start') {
      if (enrolling(session)) return
      const override = Boolean(session.play || session.speechAllowedUntil > Date.now())
      if ((!session.autonomous && !override) || session.speech?.id === message.id) return
      clearSpeech(session)
      cancelObservation(session, observationBusy())
      session.turnId = `${session.epoch}-${message.id}`
      session.turnExpiresAt = Date.now() + FOREGROUND_TURN_MS
      session.speech = {
        id: message.id, turnId: session.turnId, override, chunks: [], bytes: 0, at: new Date().toISOString(),
        observationEpoch: observationEpoch(), duringPlayback: Boolean(session.play),
      }
      trace('speech.start', { deviceId: session.deviceId, turnId: session.turnId, override })
      omniClient?.beginSpeech()
      const cachedFrame = session.latestFrame
      if (cachedFrame && (Date.now() - cachedFrame.receivedAtMs) <= LATEST_FRAME_MAX_AGE_MS) {
        omniClient?.attachImage(cachedFrame.bytes)
      }
      return
    }
    if (message.type === 'speech.end' || message.type === 'speech.cancel') {
      if (session.speech?.id === message.id) {
        const speech = clearSpeech(session)
        const completed = message.status === undefined || message.status === 'ok'
        if (message.type === 'speech.end' && completed && speech.bytes && !speech.invalid) {
          speech.endedAt = new Date().toISOString()
          speech.duringPlayback ||= Boolean(session.play)
          session.ingress = session.ingress.then(() =>
            omniClient ? handleOmniSpeech(session, speech) : forwardSpeech(session, speech)
          ).catch(error => {
            finishTurn(session, speech.turnId)
            trace('speech.failed', { deviceId: session.deviceId, turnId: speech.turnId, error: String(error) })
          })
        } else {
          omniClient?.cancelSpeech()
          finishTurn(session, speech.turnId)
        }
      }
      return
    }
    const pending = session.pending.get(message.id)
    if (!pending) {
      const late = session.latePlayback.get(message.id)
      if (!late || !['play.done', 'interrupt'].includes(message.type)) return
      const status = message.type === 'interrupt' ? 'interrupted' : message.status
      const played = status === 'played' && late.endSent && (message.samples === undefined || message.samples === late.samplesSent)
      if (status !== 'interrupted' && !played) return
      session.latePlayback.delete(message.id)
      const result = { status, ...(Number.isInteger(message.samples) ? { samples: message.samples } : {}) }
      void late.ledgerSaved.promise.then(saved => saved && writeFile(late.ledger, JSON.stringify(result))).catch(error => {
        trace('play.receipt.failed', { id: late.deliveryId, error: String(error) })
      })
      return
    }
    if (pending.enrollment && message.type === 'enroll.confirm') {
      if (message.status === 'ok') pending.confirmed = true
      else pending.finish({ status: 'cancelled', error: 'Enrollment was not confirmed on the ESP32' })
      return
    }
    if (pending.kind === 'sense' && message.type === 'sense.done' && (!pending.enrollment || pending.confirmed)) {
      const status = ['ok', 'partial', 'failed', 'interrupted'].includes(message.status) ? message.status : 'failed'
      pending.finish({ status, error: reason(message.error) })
    }
    if (pending.kind === 'play') {
      if (message.type === 'play.started') trace('play.started', {
        id: pending.deliveryId, deviceId: session.deviceId,
        elapsedMs: Math.round(performance.now() - pending.synthesisStarted),
      })
      if (message.type === 'play.done' || message.type === 'interrupt') {
        const status = message.type === 'interrupt' ? 'interrupted' : message.status
        if (status === 'interrupted') {
          session.speechAllowedUntil = Date.now() + SPEECH_WINDOW_MS
          if (pending.isProactive) reportProactiveBargeIn(session, pending.deliveryId)
        }
        if (status === 'played' && !pending.endSent) {
          pending.finish({ status: 'failed', error: 'ESP32 acknowledged playback before the end of the stream' })
          void send(socket, { type: 'cancel', id: message.id }).catch(() => {})
          return
        }
        if (status === 'played' && message.samples !== undefined && message.samples !== pending.samplesSent) {
          const actual = Number.isInteger(message.samples) ? message.samples : 'an invalid number of'
          pending.finish({ status: 'failed', error: `ESP32 played ${actual} of ${pending.samplesSent} samples` })
          return
        }
        pending.finish({
          status: ['played', 'interrupted', 'failed'].includes(status) ? status : 'failed',
          error: reason(message.error),
          ...(Number.isInteger(message.samples) ? { samples: message.samples } : {}),
        })
      }
    }
  }

  function acceptMedia(socket, payload) {
    const session = socket.session
    if (!session || session !== board || payload.length <= 5) return
    const id = payload.readUInt32BE(1)
    const bytes = payload.subarray(5)
    const speech = session.speech
    if (speech?.id === id && [media.speechPcm, media.speechOpus].includes(payload[0])) {
      if (speech.invalid) return
      try {
        const expected = session.opus ? media.speechOpus : media.speechPcm
        if (payload[0] !== expected) throw new Error('unexpected speech format')
        let pcm = bytes
        if (session.opus) {
          if (bytes.length > OPUS_MAX_PACKET_BYTES) throw new Error('Opus packet too large')
          speech.decoder ??= createOpus()
          pcm = speech.decoder.decode(bytes)
          if (pcm.length !== AUDIO_FRAME_BYTES) throw new Error('Opus packet needs one 20ms frame')
        }
        if (!collectPcm(speech, pcm, MAX_SPEECH_BYTES)) {
          speech.invalid = true
        } else {
          omniClient?.appendAudio(pcm)
        }
      } catch {
        speech.invalid = true
      }
      return
    }
    const pending = session.pending.get(id)
    if (pending?.kind !== 'sense') return
    if (pending.enrollment && !pending.confirmed) return
    if (payload[0] === media.sensePcm) {
      if (pending.enrollment && !pending.seconds) return
      if (!collectPcm(pending.audio, bytes, pending.seconds * PCM_BYTES_PER_SECOND + AUDIO_FRAME_BYTES)) pending.invalidAudio = true
    } else if (payload[0] === media.senseJpeg && pending.frames.length < pending.frameLimit) {
      if (validJpeg(bytes)) pending.frames.push({ bytes, capturedAt: new Date().toISOString() })
      else pending.invalidFrame = true
    }
  }

  function reportProactiveBargeIn(session, playbackId) {
    if (!effectiveBargeInUrl) return
    void fetch(effectiveBargeInUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kairos-token': token },
      body: JSON.stringify({
        deviceId: session.deviceId,
        playbackId,
        reason: 'user_voice_barge_in',
        at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(5000),
    }).then(() => trace('barge_in.reported', { deviceId: session.deviceId, playbackId })).catch(error => {
      trace('barge_in.report_failed', { deviceId: session.deviceId, playbackId, error: String(error) })
    })
  }

  async function postUtterancePayload(payload) {
    const result = await fetch(utteranceUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kairos-token': token },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(FOREGROUND_TURN_MS),
    })
    if (!result.ok) throw new Error(`Kairos utterance ingress returned HTTP ${result.status}`)
    return await result.json().catch(() => undefined)
  }

  async function streamAudioChunks(session, chunks, { deliveryId, timeoutMs, abort, isProactive, onDispatch }) {
    const frames = playbackFrames(chunks, STREAM_START_BYTES)
    let codec
    try {
      const first = (await frames.next()).value
      abort.signal.throwIfAborted()
      if (chunks.errored) throw chunks.errored
      if (!first) return { status: 'failed', error: 'empty audio stream' }
      onDispatch?.()
      if (session.opus) {
        codec = createOpus()
        codec.setBitrate(24_000)
      }
      const id = allocateId()
      const entry = createPending(session, id, 'play', timeoutMs, {
        deliveryId, synthesisStarted: performance.now(), requireAutonomous: false, isProactive,
        ledger: join(ledgerDir, `stream-${id}.json`),
        ledgerSaved: { promise: Promise.resolve(false), resolve() {} },
        samplesSent: 0, framesSent: 0, endSent: false,
      })
      const stillPlaying = () => session.pending.has(id) && !abort.signal.aborted
      if (session.speech) session.speech.duringPlayback = true
      const transmitting = (async () => {
        try {
          await send(session.socket, { type: 'play', id })
          let frame = first
          let nextFrameAt = performance.now() - PLAYBACK_LEAD_MS
          while (frame && stillPlaying()) {
            const now = performance.now()
            nextFrameAt = Math.max(nextFrameAt, now - PLAYBACK_LEAD_MS)
            const waitMs = Math.ceil(nextFrameAt - now)
            if (waitMs > 0) await delay(waitMs, undefined, { signal: abort.signal })
            if (!stillPlaying()) return
            const bytes = codec ? opusFrame(codec, frame) : frame
            await send(session.socket, binary(codec ? media.playOpus : media.play, id, bytes))
            entry.framesSent++
            entry.samplesSent += (codec ? AUDIO_FRAME_BYTES : frame.length) / 2
            nextFrameAt += AUDIO_FRAME_MS
            if (chunks.errored) throw chunks.errored
            frame = (await frames.next()).value
          }
          if (stillPlaying()) {
            entry.endSent = true
            await send(session.socket, { type: 'play.end', id, samples: entry.samplesSent })
          }
        } catch (error) {
          if (!stillPlaying()) return
          entry.finish({ status: 'failed', error: error.message })
          void send(session.socket, { type: 'cancel', id }).catch(() => {})
        }
      })()
      const result = await entry.promise
      abort.abort()
      await transmitting
      return result
    } finally {
      codec?.delete()
      await frames.return().catch(() => {})
    }
  }

  async function handleOmniSpeech(session, speech) {
    if (board !== session || session.turnId !== speech.turnId || closing) return
    const abort = new AbortController()
    const active = { abort, deliveryId: speech.turnId, requireAutonomous: false }
    session.play = active
    let dispatched = false
    try {
      const omniTurn = await omniClient.commitSpeech(abort.signal)
      const [playResult, transcript, frontReply] = await Promise.all([
        streamAudioChunks(session, omniTurn.audioStream, {
          deliveryId: speech.turnId,
          timeoutMs: MAX_PLAY_BYTES / PCM_BYTES_PER_SECOND * 1000 + 10_000,
          abort,
          isProactive: false,
          onDispatch: () => { dispatched = true },
        }).catch(error => ({ status: 'failed', error: String(error) })),
        omniTurn.transcriptPromise.catch(() => ''),
        omniTurn.frontReplyPromise.catch(() => ''),
      ])
      if (board !== session || closing) return
      const cleanTranscript = typeof transcript === 'string' ? transcript.trim() : ''
      if (!cleanTranscript && !dispatched) {
        await forwardSpeech(session, speech)
        return
      }
      if (!cleanTranscript) {
        finishTurn(session, speech.turnId)
        return
      }
      const cleanFrontReply = typeof frontReply === 'string' ? frontReply.trim() : ''
      await postUtterancePayload({
        text: cleanTranscript,
        frontHandled: true,
        ...(cleanFrontReply ? { frontReply: cleanFrontReply } : {}),
        requestId: speech.turnId,
        turnId: speech.turnId,
        deviceId: session.deviceId,
        at: speech.at,
        endedAt: speech.endedAt,
        observationEpoch: speech.observationEpoch,
        duringPlayback: speech.duringPlayback,
      })
      finishTurn(session, speech.turnId)
      trace('omni.speech.handled', {
        deviceId: session.deviceId,
        turnId: speech.turnId,
        playStatus: playResult?.status,
        transcriptLen: cleanTranscript.length,
        frontReplyLen: cleanFrontReply.length,
      })
    } catch (error) {
      if (!dispatched && board === session && !closing) {
        trace('omni.speech.fallback', { deviceId: session.deviceId, turnId: speech.turnId, error: String(error) })
        await forwardSpeech(session, speech)
      } else {
        finishTurn(session, speech.turnId)
        throw error
      }
    } finally {
      abort.abort()
      if (session.play === active) session.play = undefined
    }
  }

  async function forwardSpeech(session, speech) {
    if (board !== session || session.turnId !== speech.turnId || closing) return
    const audio = await writeRecording(voiceDir, `esp32-${speech.turnId}.wav`, speech)
    if (board !== session || session.turnId !== speech.turnId || closing) return
    const disposition = await postUtterancePayload({
      audioPath: audio.path, requestId: speech.turnId, turnId: speech.turnId, deviceId: session.deviceId,
      at: speech.at, endedAt: speech.endedAt, observationEpoch: speech.observationEpoch,
      duringPlayback: speech.duringPlayback,
    })
    if (disposition?.releaseTurn === true) finishTurn(session, speech.turnId)
    trace('speech.forwarded', { deviceId: session.deviceId, turnId: speech.turnId, durationMs: audio.durationMs })
  }

  async function captureFrame(body, signal) {
    const session = getActive(body.deviceId ?? body.device)
    if (foregroundBusy(session) || session.play || session.speech
      || [...session.pending.values()].some(pending => pending.kind === 'sense')) {
      throw new GatewayError('ESP32 is busy with voice or sensing', 409, 'busy', true)
    }
    if (session.capabilities?.camera === false) {
      throw new GatewayError('ESP32 camera unavailable', 409, 'unavailable', false)
    }
    const id = allocateId()
    const entry = createPending(session, id, 'sense', 8000, {
      frameLimit: 1, seconds: 0, requireAutonomous: false, frames: [], audio: { chunks: [], bytes: 0 },
    })
    const abort = () => entry.cancel({ status: 'interrupted', error: 'The host canceled the capture' })
    signal?.addEventListener('abort', abort, { once: true })
    let result
    try {
      try {
        await send(session.socket, { type: 'sense', id, frames: 1, seconds: 0 })
      } catch {
        entry.finish({ status: 'offline', error: 'ESP32 disconnected' })
      }
      result = await entry.promise
    } finally {
      signal?.removeEventListener('abort', abort)
    }
    if (result.status !== 'ok' || entry.invalidFrame || !entry.frames[0]) {
      throw new GatewayError(result.error ?? 'ESP32 returned no frame', 502, 'failed', true)
    }
    const frame = entry.frames[0]
    session.latestFrame = { bytes: frame.bytes, capturedAt: frame.capturedAt, receivedAtMs: Date.now() }
    return {
      ok: true,
      deviceId: session.deviceId,
      bytes: frame.bytes.length,
      contentType: 'image/jpeg',
      capturedAt: frame.capturedAt,
      base64: frame.bytes.toString('base64'),
    }
  }

  function releaseBoard(session) {
    clearSpeech(session)
    for (const pending of session.pending.values()) {
      pending.finish({ status: 'offline', error: 'ESP32 disconnected' })
    }
    session.play?.abort.abort()
    if (board === session) {
      observationRevision++
      board = undefined
      trace('device.disconnected', { deviceId: session.deviceId, bootId: session.bootId })
    }
  }

  ws.on('connection', socket => {
    socket.alive = true
    socket.helloTimeout = setTimeout(() => socket.close(1008, 'device hello timed out'), 5000).unref()
    socket.on('pong', () => { socket.alive = true })
    socket.on('message', (payload, isBinary) => {
      if (isBinary) acceptMedia(socket, payload)
      else acceptControl(socket, payload.toString('utf8'))
    })
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      clearTimeout(socket.helloTimeout)
      if (socket.session) releaseBoard(socket.session)
    })
  })

  network.on('upgrade', (req, socket, head) => {
    if (closing || req.url !== '/device' || !lengthSafeEqual(req.headers.authorization ?? '', `Bearer ${token}`)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    ws.handleUpgrade(req, socket, head, device => ws.emit('connection', device))
  })

  async function enrollPerson(body, signal) {
    const voice = body.modality === 'voice'
    if (!name(body.deviceId) || (!voice && body.modality !== 'face')) {
      throw new GatewayError('Invalid person enrollment request', 400, 'invalid', false)
    }
    const session = getActive(body.deviceId)
    const sensor = voice ? 'audio' : 'camera'
    if (session.deviceId !== body.deviceId || !session.capabilities.personEnrollment || session.capabilities[sensor] !== true) {
      throw new GatewayError('ESP32 enrollment is unavailable for this sensor', 409, 'unavailable', false)
    }
    if (foregroundBusy(session) || session.play) throw observationBusy()
    signal.throwIfAborted()
    cancelObservation(session, observationBusy())
    const id = allocateId()
    const seconds = voice ? ENROLLMENT_VOICE_SECONDS : 0
    const entry = createPending(session, id, 'sense', ENROLLMENT_TIMEOUT_MS, {
      enrollment: true, confirmed: false, frameLimit: voice ? 0 : 1, seconds, frames: [], audio: { chunks: [], bytes: 0 },
    })
    const abort = () => entry.cancel({ status: 'cancelled' })
    signal.addEventListener('abort', abort, { once: true })
    try {
      try {
        await send(session.socket, { type: 'enroll.request', id, modality: body.modality })
      } catch {
        entry.finish({ status: 'offline' })
      }
      const result = await entry.promise
      signal.throwIfAborted()
      if (result.status === 'offline') throw new GatewayError('ESP32 disconnected during enrollment', 503, 'offline', false)
      if (result.status !== 'ok') throw new GatewayError('Enrollment did not complete on the ESP32', 409, result.status, false)
      if (!voice) {
        if (entry.invalidFrame || !entry.frames[0]) {
          throw new GatewayError('ESP32 returned no valid enrollment photo', 422, 'failed', false)
        }
        return { contentType: 'image/jpeg', base64: entry.frames[0].bytes.toString('base64') }
      }
      if (entry.invalidAudio || entry.audio.bytes < seconds * PCM_BYTES_PER_SECOND * 0.9) {
        throw new GatewayError('ESP32 returned an incomplete voice sample', 422, 'failed', false)
      }
      const sample = wavFromPcm(Buffer.concat(entry.audio.chunks, entry.audio.bytes))
      return { contentType: 'audio/wav', base64: sample.toString('base64') }
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  async function sense(body, frameLimit, seconds, signal) {
    const session = getActive(body.deviceId ?? body.device)
    const requireAutonomous = body.requireAutonomous === true
    const revision = session.autonomyRevision
    const observationAtStart = observationRevision
    const assertCurrent = () => {
      signal?.throwIfAborted()
      if (!requireAutonomous) return
      if (observationIsolated || observationAtStart !== observationRevision) throw observationIsolatedError()
      if (board !== session || session.socket.readyState !== WebSocket.OPEN) {
        throw new GatewayError('ESP32 is offline', 503, 'offline')
      }
      if (!session.autonomous || revision !== session.autonomyRevision) throw autonomyDisabled()
      if (foregroundBusy(session)) throw observationBusy()
    }
    assertCurrent()
    if (!requireAutonomous) cancelObservation(session, observationBusy())
    if ([...session.pending.values()].some(pending => pending.kind === 'sense')) {
      throw new GatewayError('ESP32 capture is busy', 503)
    }
    const id = allocateId()
    const startedAt = new Date().toISOString()
    const sessionId = `sense-${compactTime()}-${randomUUID().slice(0, 8)}`
    const entry = createPending(session, id, 'sense', Math.max(6000, (seconds + 6) * 1000), {
      frameLimit, seconds, requireAutonomous, frames: [], audio: { chunks: [], bytes: 0 },
    })
    const abort = () => entry.cancel({ status: 'interrupted', error: 'The host canceled the capture' })
    signal?.addEventListener('abort', abort, { once: true })
    let result
    try {
      try {
        await send(session.socket, { type: 'sense', id, frames: frameLimit, seconds })
      } catch {
        entry.finish({ status: 'offline', error: 'ESP32 disconnected' })
      }
      result = await entry.promise
    } finally {
      signal?.removeEventListener('abort', abort)
    }
    assertCurrent()
    if (requireAutonomous && result.status === 'busy') throw observationBusy()
    if (requireAutonomous && result.status !== 'ok') {
      throw new GatewayError(result.error ?? 'ESP32 did not complete capture', 409, 'interrupted', false)
    }
    const dir = join(requireAutonomous ? observationFrames : join(dataDir, 'observations'), sessionId)
    await mkdir(dir, { recursive: true })
    let frames
    let audio
    try {
      frames = await Promise.all(entry.frames.map(async ({ bytes, capturedAt }, index) => {
        const path = join(dir, `frame-${index}.jpg`)
        await writeFile(path, bytes)
        return { path, bytes: bytes.length, capturedAt, contentType: 'image/jpeg' }
      }))
      if (entry.frames.length > 0) {
        const latest = entry.frames.at(-1)
        session.latestFrame = { bytes: latest.bytes, capturedAt: latest.capturedAt, receivedAtMs: Date.now() }
      }
      audio = entry.invalidAudio || !entry.audio.bytes ? null : await writeRecording(dir, 'audio.wav', entry.audio)
      assertCurrent()
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw error
    }
    if (!requireAutonomous) {
      void pruneObservationsDir(join(dataDir, 'observations'))
    }
    const endedAt = new Date().toISOString()
    const complete = result.status === 'ok' && !entry.invalidFrame && frames.length === frameLimit
      && (!seconds || (audio && audio.durationMs >= seconds * 900))
    let status = 'failed'
    if (complete) status = 'ok'
    else if (frames.length || audio) status = 'partial'
    else if (['interrupted', 'offline'].includes(result.status)) status = result.status
    const capture = { sessionId, dir, startedAt, endedAt, status, frames, audio, deviceId: session.deviceId }
    const error = result.error ?? (!complete ? 'ESP32 returned incomplete media' : undefined)
    trace('sense.done', { requestId: sessionId, deviceId: session.deviceId, status, frameCount: frames.length, durationMs: audio?.durationMs, error })
    return { ...capture, ...(error ? { error } : {}) }
  }

  function assertPlaybackCurrent(session, body) {
    if (board !== session || session.socket.readyState !== WebSocket.OPEN) throw new GatewayError('ESP32 is offline', 503, 'offline')
    if (enrolling(session)) throw observationBusy()
    if (body.requireAutonomous === true) {
      if (observationIsolated) throw observationIsolatedError()
      if (!session.autonomous) throw autonomyDisabled()
      if (foregroundBusy(session)) throw observationBusy()
    }
    if (body.turnId && (session.turnId !== body.turnId || session.turnExpiresAt <= Date.now())) {
      throw new GatewayError('speech turn is stale', 409, 'stale', false)
    }
    if (body.expiresAt && Number.isFinite(Date.parse(body.expiresAt)) && Date.parse(body.expiresAt) <= Date.now()) {
      throw new GatewayError('playback expired', 409, 'stale', false)
    }
    if (session.speech) throw new GatewayError('ESP32 is listening', 503)
  }

  async function authorizeObservationPlayback(body, session, id, signal) {
    if (body.requireAutonomous !== true || observationAuthorizationUrl === undefined) return
    const refused = () => new GatewayError('Observation playback is no longer authorized', 409, 'revoked', false)
    try {
      const response = await fetch(observationAuthorizationUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-kairos-token': token },
        body: JSON.stringify({ id, deviceId: session.deviceId }),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw refused()
      }
      if ((await response.json())?.authorized !== true) throw refused()
    } catch {
      signal.throwIfAborted()
      throw refused()
    }
  }

  async function play(session, body, deliveryId, ledger) {
    assertPlaybackCurrent(session, body)
    const abort = new AbortController()
    const isProactive = body.isProactive === true || (body.turnId === undefined && body.isProactive !== false)
    const active = { abort, deliveryId, requireAutonomous: body.requireAutonomous === true }
    session.play = active
    let dispatched = false
    let ledgerOwned = false
    let codec
    const synthesisStarted = performance.now()
    const traceSynthesis = (backend, stage) => trace(`play.synthesis.${stage}`, {
      id: deliveryId, deviceId: session.deviceId, backend, elapsedMs: Math.round(performance.now() - synthesisStarted),
    })

    async function start(backend, chunks, timeoutMs) {
      const frames = playbackFrames(chunks, (backend === 'qwen' || backend === 'omni') ? STREAM_START_BYTES : AUDIO_FRAME_BYTES)
      try {
        const first = (await frames.next()).value
        abort.signal.throwIfAborted()
        assertPlaybackCurrent(session, body)
        if (!ledgerOwned) {
          // After dispatch, a lost device acknowledgement may leave sound already played.
          try {
            await writeFile(ledger, JSON.stringify({ status: 'uncertain' }), { flag: 'wx' })
            ledgerOwned = true
          } catch (error) {
            if (error.code !== 'EEXIST') throw error
            return { status: 'uncertain' }
          }
        }
        await authorizeObservationPlayback(body, session, deliveryId, abort.signal)
        abort.signal.throwIfAborted()
        assertPlaybackCurrent(session, body)
        if (chunks.errored) throw chunks.errored
        if (session.opus) {
          codec = createOpus()
          codec.setBitrate(24_000)
        }
        traceSynthesis(backend, 'ready')
        const id = allocateId()
        const entry = createPending(session, id, 'play', timeoutMs, {
          deliveryId, synthesisStarted, requireAutonomous: active.requireAutonomous, isProactive,
          ledger, ledgerSaved: Promise.withResolvers(),
          samplesSent: 0, framesSent: 0, endSent: false,
        })
        const stillPlaying = () => session.pending.has(id) && !abort.signal.aborted
        dispatched = true
        if (session.speech) session.speech.duringPlayback = true
        const transmitting = (async () => {
          let phase = 'device'
          try {
            await send(session.socket, { type: 'play', id })
            let frame = first
            let nextFrameAt = performance.now() - PLAYBACK_LEAD_MS
            let lastFrameAt
            let maxFrameGapMs = 0
            while (frame && stillPlaying()) {
              const now = performance.now()
              // Keep several frames ahead of I2S. Windows timers can wake later than 20 ms,
              // so pace against one sample clock and cap recovery after an upstream stall.
              nextFrameAt = Math.max(nextFrameAt, now - PLAYBACK_LEAD_MS)
              const waitMs = Math.ceil(nextFrameAt - now)
              if (waitMs > 0) await delay(waitMs, undefined, { signal: abort.signal })
              if (!stillPlaying()) return
              const bytes = codec ? opusFrame(codec, frame) : frame
              const sendingAt = performance.now()
              if (lastFrameAt !== undefined) maxFrameGapMs = Math.max(maxFrameGapMs, sendingAt - lastFrameAt)
              lastFrameAt = sendingAt
              await send(session.socket, binary(codec ? media.playOpus : media.play, id, bytes))
              entry.framesSent++
              entry.samplesSent += (codec ? AUDIO_FRAME_BYTES : frame.length) / 2
              nextFrameAt += AUDIO_FRAME_MS
              phase = 'synthesis'
              if (chunks.errored) throw chunks.errored
              frame = (await frames.next()).value
              phase = 'device'
            }
            if (stillPlaying()) {
              entry.endSent = true
              await send(session.socket, { type: 'play.end', id, samples: entry.samplesSent })
              trace('play.sent', {
                id: deliveryId, sentFrames: entry.framesSent, sentSamples: entry.samplesSent,
                maxFrameGapMs: Math.round(maxFrameGapMs),
              })
            }
          } catch (error) {
            if (!stillPlaying()) return
            const message = phase === 'synthesis' ? error.message : 'ESP32 disconnected during playback'
            entry.finish({ status: phase === 'synthesis' ? 'failed' : 'offline', error: message })
            void send(session.socket, { type: 'cancel', id }).catch(() => {})
          }
        })()
        const result = await entry.promise
        abort.abort()
        await transmitting
        try {
          await writeFile(ledger, JSON.stringify(result))
          entry.ledgerSaved.resolve(true)
        } catch (error) {
          entry.ledgerSaved.resolve(false)
          throw error
        }
        trace('play.done', {
          id: deliveryId, deviceId: session.deviceId, backend, encoding: codec ? 'opus' : 'pcm',
          sentFrames: entry.framesSent, sentSamples: entry.samplesSent, ...result,
        })
        return result
      } finally {
        await frames.return()
      }
    }

    try {
      if (omniClient) {
        let omniHandle
        try {
          omniHandle = await omniClient.speakText(body.text, abort.signal)
          return await start('omni', omniHandle.audioStream, MAX_PLAY_BYTES / PCM_BYTES_PER_SECOND * 1000 + 9000)
        } catch (error) {
          if (dispatched || abort.signal.aborted || error instanceof GatewayError && !error.retryable) throw error
          assertPlaybackCurrent(session, body)
          trace('play.synthesis.fallback', { id: deliveryId, deviceId: session.deviceId, backend: 'omni', error: error.message })
        } finally {
          omniHandle?.cancel()
        }
      }
      if (qwenTts) {
        let stream
        try {
          stream = qwenRealtimeTts(body.text, qwenTts, {
            signal: abort.signal, sampleRate: SAMPLE_RATE, maxBytes: MAX_PLAY_BYTES,
            onComplete: () => traceSynthesis('qwen', 'completed'),
          })
          return await start('qwen', stream, MAX_PLAY_BYTES / PCM_BYTES_PER_SECOND * 1000 + 9000)
        } catch (error) {
          if (dispatched || abort.signal.aborted || error instanceof GatewayError && !error.retryable) throw error
          assertPlaybackCurrent(session, body)
          trace('play.synthesis.fallback', { id: deliveryId, deviceId: session.deviceId, error: error.message })
        } finally {
          stream?.destroy()
        }
      }
      const pcm = await tts(body.text, abort.signal)
      if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length > MAX_PLAY_BYTES || pcm.length % 2 !== 0) {
        throw new GatewayError('speech audio is empty, malformed, or too long', 422, 'failed', false)
      }
      traceSynthesis('windows', 'completed')
      return await start('windows', [pcm], Math.ceil(pcm.length / PCM_BYTES_PER_SECOND * 1000) + 5000)
    } catch (error) {
      if (board !== session && !dispatched) throw new GatewayError('ESP32 disconnected before playback', 503, 'offline')
      if (!dispatched) {
        if (abort.signal.reason instanceof GatewayError) throw abort.signal.reason
        throw error
      }
      trace('play.failed', { id: deliveryId, deviceId: session.deviceId, error: String(error) })
      return { status: 'uncertain', error: 'could not confirm actual playback' }
    } finally {
      abort.abort()
      codec?.delete()
      if (session.play === active) session.play = undefined
      finishTurn(session, body.turnId)
      if (ledgerOwned && !dispatched) await rm(ledger, { force: true })
    }
  }

  function deliveryHash(id) {
    return createHash('sha256').update(id).digest('hex')
  }

  async function say(body) {
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!text || text.length > 600) throw new GatewayError('expected 1–600 text characters', 400, 'invalid', false)
    const deliveryId = typeof body.id === 'string' && body.id.length > 0 && body.id.length <= 512 ? body.id : randomUUID()
    const hash = deliveryHash(deliveryId)
    const ledger = join(ledgerDir, `${hash}.json`)
    const existing = inFlight.get(deliveryId)
    if (existing) return { ...await existing, id: deliveryId }
    const request = (async () => {
      try {
        const receipt = await readFile(ledger, 'utf8')
        try { return JSON.parse(receipt) } catch { return { status: 'uncertain' } }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (body.requireAutonomous === true) {
        const revoked = await readFile(join(revocationDir, hash)).then(() => true).catch(error => {
          if (error.code === 'ENOENT') return false
          throw error
        })
        if (revoked || revoking.has(deliveryId)) {
          throw new GatewayError('Observation playback is no longer authorized', 409, 'revoked', false)
        }
      }
      const session = getActive(body.deviceId ?? body.device)
      assertPlaybackCurrent(session, body)
      if (body.requireAutonomous !== true && (!session.play || session.play.requireAutonomous)) {
        cancelObservation(session, observationBusy())
      } else if (session.play) {
        throw new GatewayError('ESP32 playback is busy', 503)
      }
      return play(session, { ...body, text }, deliveryId, ledger)
    })()
    inFlight.set(deliveryId, request)
    try {
      return { ...await request, id: deliveryId }
    } finally {
      inFlight.delete(deliveryId)
    }
  }

  const local = createHttpServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && req.url === '/health') {
        const connected = board?.socket.readyState === WebSocket.OPEN
        json(res, 200, {
          ok: true, backend: 'device-gateway', ttsBackend: qwenTts ? 'qwen' : 'windows',
          omniRealtime: Boolean(omniClient),
          observationProtocol: 1, observationIsolated, observationEpoch: observationEpoch(),
          foregroundBusy: connected && foregroundBusy(board),
          connected, autonomous: connected && board.autonomous,
          ...(connected ? { deviceId: board.deviceId, bootId: board.bootId, opus: board.opus, ...board.capabilities } : {}),
        })
        return
      }
      if (req.method === 'POST' && ['/observation/isolation', '/observation/capture/delete', '/observation/playback/revoke'].includes(req.url)) {
        if (!lengthSafeEqual(req.headers.authorization ?? '', `Bearer ${token}`)) {
          json(res, 401, { error: 'unauthorized' })
          return
        }
        const body = await requestBody(req)
        if (req.url === '/observation/playback/revoke') {
          if (typeof body.id !== 'string' || !body.id || body.id.length > 512) {
            throw new GatewayError('invalid observation delivery ID', 400, 'invalid', false)
          }
          await revokeObservationPlayback(body.id)
          json(res, 200, { ok: true })
          return
        }
        if (req.url === '/observation/capture/delete') {
          if (typeof body.sessionId !== 'string' || !/^sense-\d{8}T\d{9}Z-[a-f0-9]{8}$/.test(body.sessionId)) {
            throw new GatewayError('invalid observation capture session', 400, 'invalid', false)
          }
          await rm(join(observationFrames, body.sessionId), { recursive: true, force: true })
          json(res, 200, { ok: true })
          return
        }
        if (typeof body.isolated !== 'boolean') throw new GatewayError('expected boolean isolated', 400, 'invalid', false)
        json(res, 200, { ok: true, ...await setObservationIsolation(body.isolated) })
        return
      }
      if (req.method === 'POST' && ['/say', '/say/autonomous'].includes(req.url)) {
        const body = await requestBody(req)
        if (req.url === '/say/autonomous') body.requireAutonomous = true
        const result = await say(body)
        if (result.status === 'disabled') throw autonomyDisabled()
        const ok = result.status === 'played' || result.status === 'interrupted'
        json(res, ok ? 200 : 502, {
          ...(ok ? result : { ...result, status: ['offline', 'uncertain'].includes(result.status) ? result.status : 'failed' }),
          ok, ...(!ok ? { error: result.error ?? 'ESP32 playback was not confirmed', retryable: false } : {}),
        })
        return
      }
      if (req.method === 'POST' && req.url === '/sense') {
        json(res, 200, await sense(await requestBody(req), 5, 5))
        return
      }
      if (req.method === 'POST' && req.url === '/person-enrollment') {
        if (!lengthSafeEqual(req.headers.authorization ?? '', `Bearer ${token}`)) {
          json(res, 401, { error: 'unauthorized' })
          return
        }
        const controller = new AbortController()
        const closed = () => controller.abort(new GatewayError('The Host cancelled enrollment', 409, 'cancelled', false))
        res.once('close', closed)
        try {
          const body = await requestBody(req)
          if (res.destroyed) closed()
          const sample = await enrollPerson(body, controller.signal)
          json(res, 200, { ok: true, status: 'ok', sample })
        } finally {
          res.removeListener('close', closed)
        }
        return
      }
      if ((req.method === 'GET' || req.method === 'POST') && req.url === '/camera/frame') {
        const abort = new AbortController()
        const closed = () => abort.abort(new GatewayError('The host canceled the capture', 409, 'interrupted', false))
        res.once('close', closed)
        try {
          const body = req.method === 'POST' ? await requestBody(req) : {}
          if (res.destroyed) closed()
          json(res, 200, await captureFrame(body, abort.signal))
        } finally {
          res.removeListener('close', closed)
        }
        return
      }
      if ((req.method === 'GET' || req.method === 'POST')
        && ['/snapshot', '/camera/snapshot', '/camera/snapshot/autonomous'].includes(req.url)) {
        const abort = new AbortController()
        const closed = () => abort.abort(new GatewayError('The host canceled the capture', 409, 'interrupted', false))
        res.once('close', closed)
        try {
          const body = req.method === 'POST' ? await requestBody(req) : {}
          if (req.url === '/camera/snapshot/autonomous') body.requireAutonomous = true
          if (res.destroyed) closed()
          const result = await sense(body, 1, 0, abort.signal)
          if (!result.frames[0]) throw new GatewayError(result.error ?? 'ESP32 returned no frame')
          json(res, 200, body.requireAutonomous ? { ...result.frames[0], sessionId: result.sessionId } : result.frames[0])
        } finally {
          res.removeListener('close', closed)
        }
        return
      }
      if (req.method === 'POST' && req.url === '/listen') {
        const body = await requestBody(req)
        const seconds = Number.isInteger(body.seconds) ? Math.min(MAX_SENSE_SECONDS, Math.max(1, body.seconds)) : 5
        const result = await sense(body, 0, seconds)
        if (!result.audio) throw new GatewayError(result.error ?? 'ESP32 returned no recording')
        json(res, 200, { ...result.audio, audioPath: result.audio.path, contentType: 'audio/wav' })
        return
      }
      json(res, 404, { error: 'not found' })
    })().catch(error => {
      const known = error instanceof GatewayError
      if (!known) trace('request.failed', { path: req.url, error: String(error) })
      json(res, known ? error.status : 502, {
        ok: false, status: known ? error.result : 'failed', retryable: known ? error.retryable : true,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  })
  const pingTimer = setInterval(() => {
    for (const socket of ws.clients) {
      if (!socket.alive) socket.terminate()
      else if (socket.readyState === WebSocket.OPEN) {
        socket.alive = false
        socket.ping()
      }
    }
  }, 5000).unref()

  async function close() {
    closing = true
    omniClient?.close()
    clearInterval(pingTimer)
    for (const socket of ws.clients) socket.terminate()
    await Promise.all([network, local].map(server => new Promise(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })))
    ws.close()
  }

  try {
    const deviceAddress = await waitForListen(network, wsPort, host)
    const localAddress = await waitForListen(local, port, '127.0.0.1')
    return { deviceAddress, localAddress, close }
  } catch (error) {
    await close()
    throw error
  }
}

async function buildOmniInstructionLoader(promptsDir, memoRsiUrl) {
  const sections = []
  if (promptsDir) {
    try {
      const base = (await readFile(join(promptsDir, 'voice-front.md'), 'utf8')).replace(/^\uFEFF/, '').trim()
      if (base) sections.push(base)
    } catch {
      // optional prompt override
    }
  }
  if (memoRsiUrl) {
    const baseUrl = memoRsiUrl.replace(/\/+$/, '')
    try {
      let res = await fetch(`${baseUrl}/overview`, { signal: AbortSignal.timeout(2500) })
      if (!res.ok) {
        res = await fetch(`${baseUrl}/playbook/active`, { signal: AbortSignal.timeout(2500) })
      }
      if (res.ok) {
        const data = await res.json()
        const pb = data?.playbook ?? data
        if (pb) {
          const actionRules = pb?.rendered?.action?.trim()
          const lines = [`## 当前策略状态 (Playbook v${pb.version ?? 0})`]
          if (actionRules) lines.push(actionRules)
          sections.push(lines.join('\n'))
        }
        if (Array.isArray(data?.activeMemories) && data.activeMemories.length > 0) {
          const items = data.activeMemories
            .slice(0, 8)
            .map(m => {
              const date = String(m?.occurredAt || '').slice(0, 10) || '近期'
              const text = String(m?.rewrite || m?.text || '').replace(/\s+/g, ' ').trim().slice(0, 120)
              return text ? `- [${date}] ${text}` : ''
            })
            .filter(Boolean)
          if (items.length > 0) {
            sections.push(`## 最近长期记忆摘要（仅供实时对话参考）\n${items.join('\n')}`)
          }
        }
      }
    } catch {
      // sidecar offline; keep base instructions
    }
  }
  return sections.join('\n\n')
}

async function main() {
  const { values } = parseArgs({ options: {
    host: { type: 'string' }, port: { type: 'string' }, 'ws-port': { type: 'string' },
    'data-dir': { type: 'string' }, 'token-file': { type: 'string' },
    'tls-key-file': { type: 'string' }, 'tls-cert-file': { type: 'string' },
    'utterance-url': { type: 'string' },
    'barge-in-url': { type: 'string' },
    'tts-backend': { type: 'string', default: 'windows' },
    'qwen-tts-region': { type: 'string', default: 'beijing' },
    'qwen-tts-voice': { type: 'string', default: 'Cherry' },
    'omni-model': { type: 'string' },
    'omni-voice': { type: 'string', default: 'Tina' },
    'memo-rsi-url': { type: 'string' },
    'prompts-dir': { type: 'string' },
  } })
  const certFile = values['tls-cert-file']
  const keyFile = values['tls-key-file']
  if (Boolean(certFile) !== Boolean(keyFile)) throw new Error('Both TLS key and certificate files are required')
  const tokenFile = values['token-file']
  const backend = values['tts-backend']
  if (!['windows', 'qwen'].includes(backend)) throw new Error('TTS backend must be windows or qwen')
  const utteranceUrl = values['utterance-url'] ?? DEFAULT_UTTERANCE_URL
  const omniModel = values['omni-model']?.trim()
  const omniKey = process.env.KAIROS_VLM_API_KEY?.trim() || process.env.QWEN_API_KEY?.trim() || process.env.DASHSCOPE_API_KEY?.trim()
  const gateway = await createDeviceGateway({
    host: values.host, port: Number(values.port ?? 8790), wsPort: Number(values['ws-port'] ?? 8791),
    dataDir: values['data-dir'] ?? process.env.KAIROS_DATA_DIR ?? 'data',
    token: tokenFile ? (await readFile(tokenFile, 'utf8')).replace(/^\uFEFF/, '').trim() : process.env.KAIROS_DEVICE_GATEWAY_TOKEN,
    tls: certFile ? { cert: await readFile(certFile), key: await readFile(keyFile) } : undefined,
    utteranceUrl,
    bargeInUrl: values['barge-in-url'] ?? new URL('/kairos/api/esp32/barge-in', utteranceUrl).href,
    observationAuthorizationUrl: new URL('/kairos/api/esp32/observation-authorize', utteranceUrl).href,
    qwenTts: backend === 'qwen' ? {
      url: qwenTtsUrl(values['qwen-tts-region']),
      voice: values['qwen-tts-voice'],
      apiKey: process.env.KAIROS_TTS_API_KEY,
    } : undefined,
    omniRealtime: omniModel && omniKey ? {
      url: omniRealtimeUrl(omniModel),
      apiKey: omniKey,
      voice: values['omni-voice'] ?? 'Tina',
      loadInstructions: () => buildOmniInstructionLoader(values['prompts-dir'], values['memo-rsi-url']),
    } : undefined,
  })
  console.log(LOG_PREFIX, `device=${certFile ? 'wss' : 'ws'}://${gateway.deviceAddress.address}:${gateway.deviceAddress.port}/device local=http://127.0.0.1:${gateway.localAddress.port}`)
  let stopping = false
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    if (stopping) return
    stopping = true
    void gateway.close().catch(error => { console.error(LOG_PREFIX, error); process.exitCode = 1 })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(error => { console.error(LOG_PREFIX, error.message); process.exitCode = 1 })
}
