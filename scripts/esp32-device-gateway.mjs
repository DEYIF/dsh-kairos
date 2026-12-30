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
import { Worker } from 'node:worker_threads'
import OpusScript from 'opusscript'
import { WebSocket, WebSocketServer } from 'ws'
import { qwenRealtimeTts, qwenTtsUrl } from './qwen-realtime-tts.mjs'
import { MAX_FOREGROUND_SECONDS, omniRealtimeUrl } from './qwen-omni-realtime.mjs'
import { MAX_NARRATION_SECONDS, MAX_NARRATION_TEXT, narrateOmni, narrationStream } from './device-narration.mjs'
import { createDeviceMedia, createVideoAssembler } from './device-media.mjs'
import { createDuplexSession } from './duplex-session.mjs'
import { promptText } from './prompt-text.mjs'

const SAMPLE_RATE = 16000
const PCM_BYTES_PER_SECOND = SAMPLE_RATE * 2
const AUDIO_FRAME_MS = 20
const AUDIO_FRAME_BYTES = PCM_BYTES_PER_SECOND * AUDIO_FRAME_MS / 1000
const OPUS_MAX_PACKET_BYTES = 1275
const MAX_JPEG_BYTES = 256 * 1024
const MAX_SPEECH_BYTES = 30 * PCM_BYTES_PER_SECOND
const MAX_PLAY_BYTES = MAX_FOREGROUND_SECONDS * PCM_BYTES_PER_SECOND
const MAX_NARRATION_BYTES = MAX_NARRATION_SECONDS * PCM_BYTES_PER_SECOND
const NARRATION_TIMEOUT_MS = 270_000
const PLAYBACK_LEAD_FRAMES = 6
const PLAYBACK_LEAD_MS = (PLAYBACK_LEAD_FRAMES - 1) * AUDIO_FRAME_MS
const STREAM_START_BYTES = PLAYBACK_LEAD_FRAMES * AUDIO_FRAME_BYTES
const MAX_BODY_BYTES = 16 * 1024
const MAX_SENSE_SECONDS = 8
const ENROLLMENT_VOICE_SECONDS = 4
const ENROLLMENT_TIMEOUT_MS = 35_000
const SPEECH_WINDOW_MS = 2500
const FOREGROUND_TURN_MS = 75_000
const FOLLOW_UP_MS = 1800
const MIC_CANDIDATE_MS = 480
const IDLE_MIC_RMS = 180 // same idle floor as the board's near-end detector
const LATEST_FRAME_MAX_AGE_MS = 1000
const INTERRUPTION_RECEIPT_MS = 1000
const DEFAULT_UTTERANCE_URL = 'http://127.0.0.1:3083/kairos/api/esp32/utterance'
const LOG_PREFIX = '[esp32-device-gateway]'
const media = { play: 1, sensePcm: 2, senseJpeg: 3, speechPcm: 4, playOpus: 5, speechOpus: 6, videoJpeg: 7, timedJpeg: 8, continuousOpus: 9, videoChunk: 10 }
const DEFAULT_VIDEO_FPS = 12
const DEFAULT_VIDEO_QUALITY = 60
const MAX_VIDEO_BACKPRESSURE_BYTES = 256 * 1024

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

// Only fixed gateway and firmware errors are safe for playback diagnostics.
// Never persist arbitrary text from a board.
const playbackErrors = new Set([
  'speech audio is too long', 'speech audio is empty or malformed', 'Omni narration incomplete',
  'privacy mode', 'speaker unavailable', 'speaker busy', 'playback buffer full',
  'playback sample count mismatch', 'empty playback', 'invalid Opus audio',
  'ESP_FAIL', 'ESP_ERR_NO_MEM', 'ESP_ERR_INVALID_ARG', 'ESP_ERR_INVALID_STATE',
  'ESP_ERR_INVALID_SIZE', 'ESP_ERR_TIMEOUT', 'ESP_ERR_NOT_FOUND', 'ESP_ERR_NOT_SUPPORTED',
])
const playbackError = value => playbackErrors.has(value) ? value : 'unknown'
const uint32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff ? n : undefined

function pcmRms(pcm) {
  const samples = pcm.length >> 1
  if (!samples) return 0
  let sum = 0
  for (let i = 0; i < samples; i++) {
    const sample = pcm.readInt16LE(i * 2)
    sum += sample * sample
  }
  return Math.round(Math.sqrt(sum / samples))
}

function playbackMetrics(entry) {
  return {
    wireId: entry.id, realtime: Boolean(entry.realtime), endSent: entry.endSent,
    sentFrames: entry.framesSent, sentSamples: entry.samplesSent,
    audioMs: Math.round(entry.samplesSent * 1000 / SAMPLE_RATE),
    sendMs: Math.round((entry.endSentAt ?? performance.now()) - entry.dispatchAt),
    maxSendMs: Math.round(entry.maxSendMs ?? 0), maxFrameGapMs: Math.round(entry.maxFrameGapMs ?? 0),
    ...(entry.uplinkFrames ? { uplinkFrames: entry.uplinkFrames, uplinkPeakRms: entry.uplinkPeakRms,
      omniInputFrames: entry.omniInputFrames ?? 0 } : {}),
  }
}

async function sendAudioFrame(session, entry, bytes, samples) {
  const now = performance.now()
  if (entry.lastFrameAt !== undefined) entry.maxFrameGapMs = Math.max(entry.maxFrameGapMs ?? 0, now - entry.lastFrameAt)
  entry.lastFrameAt = now
  await send(session.socket, binary(session.opus ? media.playOpus : media.play, entry.id, bytes))
  entry.maxSendMs = Math.max(entry.maxSendMs ?? 0, performance.now() - now)
  entry.framesSent++
  entry.samplesSent += samples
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
  const data = typeof payload === 'object' && !Buffer.isBuffer(payload) ? JSON.stringify(payload) : payload
  if (socket.rtc) {
    if (!socket.rtcReady || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('device connection closed'))
    return Promise.resolve().then(() => socket.rtc.send(data))
  }
  return new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error('device connection closed'))
      return
    }
    socket.send(data, (error) => error ? reject(error) : resolve())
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

async function* playbackFrames(chunks, startBytes, maxBytes = MAX_PLAY_BYTES) {
  let bytes = 0
  let remainder = Buffer.alloc(0)
  for await (const chunk of chunks) {
    bytes += chunk.length
    if (bytes > maxBytes) throw new GatewayError('speech audio is too long', 422, 'failed', false)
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

// Windows can assign an ephemeral HTTP listener to one of the ports blocked
// by Fetch (https://fetch.spec.whatwg.org/#port-blocking). Only retry port 0.
const blockedHttpPorts = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080])

function waitForListen(server, port, host, attempts = 5) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      if (port === 0 && attempts > 1 && blockedHttpPorts.has(server.address().port)) {
        server.close(() => resolve(waitForListen(server, port, host, attempts - 1)))
        return
      }
      resolve(server.address())
    })
  })
}

function createHomeRecorder(root, trace) {
  if (!root) return
  let writer
  try {
    writer = new Worker(new URL('./home/gateway-worker.mjs', import.meta.url), { workerData: { root } })
  } catch {
    trace('home.archive.unavailable')
    return
  }
  let pending = 0
  let closed = false
  const profileRequests = new Map()
  const exited = new Promise(resolve => writer.once('exit', () => { closed = true; resolve() }))
  writer.on('error', () => trace('home.archive.unavailable'))
  writer.on('message', ok => {
    if (ok.profileId) {
      profileRequests.get(ok.profileId)?.(ok.profile)
      return
    }
    pending--
    if (!ok) trace('home.archive.failed')
  })
  writer.unref()
  return {
    profile(deviceId) {
      if (closed) return
      const profileId = randomUUID()
      return new Promise(resolve => {
        const finish = profile => {
          clearTimeout(timer)
          profileRequests.delete(profileId)
          resolve(profile)
        }
        const timer = setTimeout(finish, 350).unref()
        profileRequests.set(profileId, finish)
        try { writer.postMessage({ deviceId, profileId }) }
        catch { finish() }
      })
    },
    write(item) {
      if (closed) return
      // Bound memory on a stalled disk, reserving room for transcripts and receipts.
      if (pending >= (item.bytes ? 64 : 128)) return trace('home.archive.backlog')
      try {
        writer.postMessage(item)
        pending++
      } catch { trace('home.archive.failed') }
    },
    async close() {
      if (closed) return
      writer.postMessage(null)
      await Promise.race([exited, delay(4000, undefined, { ref: false })])
      if (!closed) await writer.terminate()
    },
  }
}

export async function createDeviceGateway({
  host, token, dataDir, port = 8790, wsPort = 8791, tls,
  expectedTransport = 'auto', expectedDeviceId,
  utteranceUrl = DEFAULT_UTTERANCE_URL, observationAuthorizationUrl, bargeInUrl,
  tts = windowsTts, qwenTts, omniRealtime, pingIntervalMs = 10_000, helloTimeoutMs = 10_000,
  log = console.log, standalone = false, overviewDevice, videoSocketEnabled = true, videoFps = 2, videoQuality = 72,
  videoDisabled = false, homeRoot,
}) {
  if (typeof host !== 'string' || !host || typeof token !== 'string' || token.length < 16) {
    throw new Error('An explicit device bind address and a gateway token of at least 16 characters are required')
  }
  if (!['auto', 'usb', 'wifi', 'webrtc'].includes(expectedTransport)) throw new Error('Invalid device transport')
  if (expectedTransport === 'webrtc' && (!tls || !expectedDeviceId)) {
    throw new Error('WebRTC requires TLS signaling and a bound primary device')
  }
  if (expectedTransport === 'webrtc' && (!omniRealtime?.apiKey || omniRealtime.vad === 'manual')) {
    throw new Error('WebRTC requires continuous Omni audio. Configure Omni and disable manual VAD.')
  }
  if (expectedTransport === 'wifi' && !tls) throw new Error('Wi-Fi mode requires a TLS certificate and key')
  if (expectedDeviceId !== undefined && (!name(expectedDeviceId) || expectedDeviceId === overviewDevice)) {
    throw new Error('Invalid primary device ID or conflict with the overview device')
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
  const duplex = {
    turns: 0, played: 0, interrupted: 0, silent: 0, failed: 0, uncertain: 0,
    deviceStarts: 0, cloudStarts: 0, unconfirmed: 0, imageUploads: 0,
  }
  const trace = (event, fields = {}) => {
    const at = new Date().toISOString()
    if (event === 'duplex.start' && fields.source === 'device') duplex.deviceStarts++
    if (event === 'duplex.cloudSpeech') duplex.cloudStarts++
    if (event === 'duplex.unconfirmed') duplex.unconfirmed++
    if (event === 'omni.image.attached') duplex.imageUploads++
    if (event === 'duplex.done') {
      duplex.turns++
      duplex[fields.status]++
      duplex.lastTurn = { at, status: fields.status, elapsedMs: fields.elapsedMs }
    }
    if (event === 'omni.tool.done') {
      duplex.lastTool = { at, name: fields.name, ok: fields.ok, elapsedMs: fields.elapsedMs }
    }
    if (event === 'duplex.toolAck') {
      duplex.lastToolAck = { at, name: fields.name, source: fields.source, status: fields.status }
    }
    log(LOG_PREFIX, JSON.stringify({ event, ...fields, at }))
  }
  const omniEnabled = Boolean(omniRealtime?.apiKey)
  const cameraEnabled = () => {
    if (videoDisabled) throw new GatewayError('Video is disabled on this gateway', 409, 'disabled', false)
  }
  const ws = new WebSocketServer({ noServer: true, maxPayload: MAX_JPEG_BYTES + 9, perMessageDeflate: false })
  const rejectPublicHttp = (_req, res) => json(res, 404, { error: 'not found' })
  const network = tls ? createHttpsServer(tls, rejectPublicHttp) : createHttpServer(rejectPublicHttp)
  const inFlight = new Map()
  const revoking = new Set()
  const videoClients = new Set()
  let nextId = 1
  const registry = new Map()
  const boots = new Map()
  let board
  function current(session) {
    return registry.get(session.deviceId) === session && session.socket.readyState === WebSocket.OPEN
  }
  let closing = false
  const recorder = createHomeRecorder(homeRoot, trace)
  function recordHome(session, epoch, item) {
    if (!recorder || closing || standalone || observationIsolated || !session.autonomous ||
      !current(session) || epoch !== observationEpoch()) return
    recorder.write({ ...item, deviceId: session.deviceId })
  }

  // Never log addresses, headers, raw device identifiers or peer-supplied close text.
  function traceLink(socket, event, fields = {}) {
    const now = Date.now()
    const tag = value => createHash('sha256').update(value).digest('hex').slice(0, 12)
    const session = socket.session
    trace(event, {
      linkId: socket.linkId, peer: socket.peer, tls: Boolean(tls),
      linkRole: socket.isVideo ? 'video' : 'main',
      ...(session && { deviceTag: tag(session.deviceId), bootTag: tag(session.bootId) }),
      ageMs: now - socket.openedAt, missedPongs: socket.pendingPings,
      lastPongAgoMs: socket.lastPongAt ? now - socket.lastPongAt : null,
      lastInboundAgoMs: now - socket.lastInboundAt,
      ...fields,
    })
  }

  function endLink(socket, reason, code) {
    socket.endReason ??= reason
    if (code) socket.close(code, reason)
    else socket.terminate()
  }

  function clampInt(value, fallback, min, max) {
    const num = Number(value)
    if (!Number.isFinite(num)) return fallback
    return Math.min(max, Math.max(min, Math.round(num)))
  }

  function desiredVideoParams(session) {
    let fps = DEFAULT_VIDEO_FPS
    let quality = DEFAULT_VIDEO_QUALITY
    let first = true
    for (const client of videoClients) {
      if (client.deviceId !== session.deviceId) continue
      if (first) {
        fps = client.fps
        quality = client.quality
        first = false
      } else {
        fps = Math.max(fps, client.fps)
        quality = Math.max(quality, client.quality)
      }
    }
    if (session.autonomous && (session.duplex || session.overview || session.subscribedUntil > Date.now())) {
      // Keep the mic path clear even during an open preview. Each active
      // watch can consume at least one independent capture per second.
      const compact = session.duplex && !session.overview
      return {
        fps: first ? (compact ? clampInt(videoFps, 2, 1, 5) : 3) : Math.min(compact ? 3 : 5, Math.max(2, fps)),
        quality: first ? (compact ? clampInt(videoQuality, 72, 30, 85) : 78) : Math.min(80, Math.max(70, quality)),
      }
    }
    return first ? undefined : { fps, quality }
  }

  function writeVideoFrame(client, bytes) {
    if (client.res.destroyed || client.res.writableEnded) return false
    if (client.res.writableNeedDrain || client.res.writableLength > MAX_VIDEO_BACKPRESSURE_BYTES) return true
    client.res.write(`--kairos-frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${bytes.length}\r\n\r\n`)
    client.res.write(bytes)
    client.res.write('\r\n')
    return true
  }

  function syncVideoStream(session) {
    if (!session || session.socket.readyState !== WebSocket.OPEN) return
    const enabled = !videoDisabled && (!session.privacyGuard || session.autonomous)
    const options = enabled && desiredVideoParams(session)
    if (options && session.capabilities.camera !== false && session.capabilities.videoStream !== false
      && (session.capabilities.videoStream || [...videoClients].some(client => client.deviceId === session.deviceId))) {
      const { fps, quality } = options
      if (!session.videoStreaming || session.videoFps !== fps || session.videoQuality !== quality) {
        session.videoStreaming = true
        session.videoFps = fps
        session.videoQuality = quality
        void send(session.socket, { type: 'video.start', fps, quality }).catch(() => {})
      }
    } else if (session.videoStreaming) {
      session.videoStreaming = false
      session.assembler?.reset()
      void send(session.socket, { type: 'video.stop' }).catch(() => {})
    }
  }

  function preempt(session) {
    session.externalPlayUntil = 0
    cancelObservation(session, observationBusy(), true)
    if (session.play && !session.play.requireAutonomous) session.play.abort.abort(observationBusy())
    for (const entry of session.pending.values()) {
      if (entry.kind !== 'play' || entry.requireAutonomous) continue
      // A requested cancellation is not proof that the device stopped.
      interruptObservationPlayback(session, entry, 'user')
    }
  }

  function syncDuplex(session) {
    session.duplex?.close()
    session.duplex = undefined
    session.streamDecoder?.delete()
    session.streamDecoder = undefined
    session.media.reset()
    session.assembler?.reset()
    session.latestFrame = undefined
    session.lastSeq = undefined
    session.lastAudioAt = undefined
    session.micCandidate = undefined
    session.followUpUntil = 0
    session.externalPlayUntil = 0
    if (session.play?.realtime) preempt(session)
    finishTurn(session, session.turnId)
    if (current(session) && session.autonomous && !session.overview && omniEnabled && session.capabilities.audio !== false) {
      session.duplex = createDuplexSession({
        session, config: {
          ...omniRealtime, ...(videoDisabled && { vision: undefined, videoDisabled }),
          loadInstructions: () => omniRealtime.loadInstructions?.({ household: Boolean(recorder && !standalone) }),
        },
        token, standalone, trace,
        runUrl: new URL('/kairos/api/esp32/run', utteranceUrl).href,
        harnessUrl: new URL('/kairos/api/esp32/harness', utteranceUrl).href,
        setDisplayStatus: text => {
          if (current(session) && session.autonomous) {
            void send(session.socket, { type: 'display.status', text: String(text ?? '') }).catch(() => {})
          }
        },
        isCurrent: () => current(session), observationEpoch,
        preempt: () => preempt(session),
        play: (audio, args) => streamAudioChunks(session, audio, args),
        finishTurn: (id, hold) => finishTurn(session, id, hold),
        sendUtterance: postUtterancePayload,
        archive: recorder && ((epoch, item) => recordHome(session, epoch, item)),
        readProfile: recorder && !standalone && (async () => {
          if (observationIsolated) return
          const epoch = observationEpoch()
          const profile = await recorder.profile(session.deviceId)
          if (!observationIsolated && epoch === observationEpoch()) return profile
        }),
      })
    }
    syncVideoStream(session)
  }

  function cancelObservation(session, error, userAction = false) {
    if (!session) return
    if (session.play?.requireAutonomous) session.play.abort.abort(error)
    for (const pending of session.pending.values()) {
      if (!pending.requireAutonomous) continue
      if (pending.kind === 'play') {
        interruptObservationPlayback(session, pending, userAction && pending.started ? 'user' : 'system')
      } else pending.cancel({ status: error.result, error: error.message })
    }
  }

  function interruptObservationPlayback(session, pending, origin = 'system') {
    if (pending.interruptionOrigin) return
    pending.interruptionOrigin = origin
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

  function voiceBusy(session) {
    const now = Date.now()
    return session.speech || session.duplex?.client.speaking || session.turnExpiresAt > now || session.followUpUntil > now
  }

  function foregroundBusy(session) {
    return Boolean(voiceBusy(session) || session.play && !session.play.requireAutonomous
      || [...session.pending.values()].some(pending => pending.kind === 'sense' && !pending.requireAutonomous))
  }

  function enrolling(session) {
    return [...session.pending.values()].some(pending => pending.enrollment)
  }

  function finishTurn(session, turnId, hold = false) {
    if (turnId !== undefined && session.turnId === turnId) {
      session.turnId = undefined
      session.turnExpiresAt = undefined
      // Only defer unsolicited speech. A new local or cloud turn can always
      // interrupt, answer or continue the conversation immediately.
      if (hold) session.followUpUntil = Date.now() + FOLLOW_UP_MS
    }
  }

  function setObservationIsolation(isolated) {
    const update = isolationChange.catch(() => {}).then(async () => {
      if (isolated) {
        observationIsolated = true
        observationRevision++
        for (const session of registry.values()) cancelObservation(session, observationIsolatedError())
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
    const usePrimary = !deviceId || deviceId === 'local' || (deviceId === 'kairos-szpi' && board?.deviceId === 'lckfb-szpi')
    const active = usePrimary ? board : registry.get(deviceId)
    if (!active || !current(active)) throw new GatewayError('ESP32 is offline', 503, 'offline')
    return active
  }

  function allocateId() {
    const id = nextId
    nextId = nextId === 0xffffffff ? 1 : nextId + 1
    return id
  }

  // Only authenticated WSS connections in explicit WebRTC mode can initiate
  // one offer. WSS then carries only heartbeat / close, never fallback media.
  async function negotiateRtc(socket, message) {
    if (expectedTransport !== 'webrtc' || socket.negotiating || socket.session ||
      message.version !== 1 || message.deviceId !== expectedDeviceId ||
      typeof message.sdp !== 'string' || !message.sdp.startsWith('v=0\r\n') || Buffer.byteLength(message.sdp) >= 8192) {
      return endLink(socket, 'invalid WebRTC offer', 1008)
    }
    socket.negotiating = true
    const live = () => !closing && socket.readyState === WebSocket.OPEN
    try {
      const { answerDevicePeer } = await import('./duplex-webrtc.mjs')
      if (!live()) return
      const peer = await answerDevicePeer({
        sdp: message.sdp, localAddress: socket.localIp, remoteAddress: socket.remoteIp,
        onReady() {
          if (!live()) return
          socket.rtcReady = true
          traceLink(socket, 'rtc.channels_open')
          if (socket.pendingHello) {
            const hello = socket.pendingHello
            socket.pendingHello = undefined
            acceptControl(socket, hello)
          }
        },
        onMessage(data, binary) {
          if (!live() || !socket.rtc) return
          socket.lastInboundAt = Date.now()
          if (binary) {
            if (socket.rtcReady) acceptMedia(socket, Buffer.from(data))
            return
          }
          if (Buffer.byteLength(data) > 4096) return endLink(socket, 'invalid WebRTC control', 1009)
          const text = Buffer.from(data).toString('utf8')
          // One channel's OPEN can overtake the other's DCEP ACK.
          if (!socket.rtcReady) {
            if (socket.pendingHello) return endLink(socket, 'premature WebRTC data', 1008)
            socket.pendingHello = text
          } else acceptControl(socket, text)
        },
        onClose() {
          socket.rtcReady = false
          if (live()) endLink(socket, 'WebRTC transport closed')
        },
      })
      if (!live()) return await peer.close()
      socket.rtc = peer
      socket.send(peer.sdp, error => {
        if (!live()) return
        if (error) endLink(socket, 'answer failed')
        else traceLink(socket, 'rtc.answer_sent')
      })
    } catch {
      // ICE credentials, candidates, SDP and library messages stay out of logs.
      if (live()) endLink(socket, 'WebRTC negotiation failed', 1008)
    }
  }

  function acceptControl(socket, payload) {
    let message
    try { message = JSON.parse(payload) } catch { return endLink(socket, 'invalid JSON', 1007) }
    if (!message || typeof message !== 'object') return endLink(socket, 'invalid control message', 1007)
    if (!socket.session) {
      if (message.type === 'rtc.offer') {
        void negotiateRtc(socket, message)
        return
      }
      if (message.type === 'video.hello') {
        if (socket.negotiating) return endLink(socket, 'unexpected video socket', 1008)
        const session = registry.get(message.deviceId)
        if (!session || !current(session) || !session.capabilities.videoSocket || !videoSocketEnabled
          || videoDisabled || session.assembler
          || session.bootId !== message.bootId || session.epoch !== message.epoch) {
          return endLink(socket, 'stale video hello', 1008)
        }
        clearTimeout(socket.helloTimeout)
        if (session.videoSocket) endLink(session.videoSocket, 'video replaced')
        session.videoSocket = socket
        socket.session = session
        socket.isVideo = true
        traceLink(socket, 'video.connected')
        void send(socket, { type: 'video.ack' }).catch(() => endLink(socket, 'video ack failed'))
        return
      }
      if (message.type !== 'hello' || message.version !== 2 || !name(message.deviceId)
        || !name(message.bootId) || typeof message.autonomous !== 'boolean') {
        return endLink(socket, 'invalid device hello', 1008)
      }
      const overview = Boolean(overviewDevice && message.deviceId === overviewDevice)
      if ((message.transport === 'webrtc') !== Boolean(socket.rtcReady) ||
          (socket.rtcReady && (message.deviceId !== expectedDeviceId || message.opus !== true ||
            message.audioStream !== true || message.autonomous !== false || message.videoSocket === true))) {
        return endLink(socket, 'invalid WebRTC device hello', 1008)
      }
      // Check the primary binding before replacing any live session. Legacy
      // Wi-Fi boards omit transport, so only auto mode infers it below.
      if (!overview && ((expectedDeviceId && message.deviceId !== expectedDeviceId)
        || (expectedTransport !== 'auto' && message.transport !== expectedTransport)
        || (expectedTransport === 'usb' && socket.peer !== 'loopback'))) {
        return endLink(socket, 'device binding mismatch', 1008)
      }
      if (board && board.deviceId !== message.deviceId && !overview) {
        return endLink(socket, 'another device is connected', 1008)
      }
      // A primary handheld with a failed display cannot signal its listening state.
      // Keep its diagnostics connected, but do not open a model session or accept ON.
      const displayBlocked = !overview && (message.display === false ||
        ((/^duplex-/.test(message.firmware ?? '') || message.deviceId === 'lckfb-szpi') && message.display !== true))
      const previous = registry.get(message.deviceId)
      const lastBoot = boots.get(message.deviceId)
      const reason = previous ? 'replacement' : !lastBoot ? 'initial' : lastBoot === message.bootId ? 'reconnect' : 'new_boot'
      boots.set(message.deviceId, message.bootId)
      if (previous) {
        releaseBoard(previous)
        endLink(previous.socket, 'replaced')
      }
      clearTimeout(socket.helloTimeout)
      const session = {
        socket, deviceId: message.deviceId, bootId: message.bootId, displayBlocked, autonomous: !displayBlocked && message.autonomous,
        transport: socket.rtcReady ? 'webrtc' : message.transport === 'usb' ? 'usb' : 'wifi',
        // Pre-duplex firmware omits the privacy capability. The physical
        // switch is still authoritative for every sensor in a duplex gateway.
        privacyGuard: displayBlocked || omniEnabled || standalone || message.privacy === true,
        opus: message.opus === true, epoch: randomUUID(), autonomyRevision: 0, pending: new Map(), latePlayback: new Map(),
        ingress: Promise.resolve(), videoStreaming: false, overview,
        media: createDeviceMedia({ clockMs: message.clockMs }),
        assembler: !videoDisabled && message.videoChunks === true && message.videoStream === true && message.frameClock === true
          ? createVideoAssembler() : undefined,
        firmware: name(message.firmware) ? message.firmware : undefined,
        firmwareBuild: name(message.build) ? message.build : undefined,
        resetReason: Number.isSafeInteger(message.resetReason) ? message.resetReason : undefined,
        audioStream: !displayBlocked && !overview && omniEnabled && omniRealtime.vad !== 'manual'
          && message.opus === true && message.audioStream === true && message.audio !== false,
        capabilities: Object.fromEntries(['camera', 'audio', 'display', 'personEnrollment', 'videoStream', 'privacy', 'frameClock', 'videoSocket'].filter(
          key => typeof message[key] === 'boolean').map(key => [key, message[key]])),
      }
      registry.set(session.deviceId, session)
      socket.session = session
      if (!session.overview) board = session
      traceLink(socket, 'device.connected', {
        reason, autonomous: session.autonomous, display: message.display === true, displayBlocked, opus: session.opus, pingIntervalMs,
        transport: session.transport,
        firmware: session.firmware, build: session.firmwareBuild, resetReason: session.resetReason,
      })
      void send(socket, {
        type: 'hello.ack', version: 2, epoch: session.epoch, opus: session.opus,
        videoSocket: !videoDisabled && !session.assembler && videoSocketEnabled && session.capabilities.videoSocket === true,
        videoChunks: Boolean(session.assembler), frameClock: session.capabilities.frameClock === true,
        audioStream: session.audioStream,
      })
        .then(() => {
          if (!current(session)) return
          if (session.capabilities.frameClock) {
            const probe = () => { void send(socket, session.media.ping(allocateId())).catch(() => {}) }
            probe()
            session.clockTimer = setInterval(probe, 30_000).unref()
          }
          syncDuplex(session)
        })
        .catch(() => endLink(socket, 'hello_ack_failed'))
      return
    }
    const session = socket.session
    if (socket.isVideo || !current(session)) return
    if (message.type === 'clock.pong') {
      if (session.media.pong(message)) {
        const metrics = ['dmaLargest', 'internalFree', 'wsStackLeft', 'audioOverruns', 'framesSent', 'framesDropped',
          'audioEncodeErrors', 'audioSendErrors', 'maxAudioSendMs', 'playbackStalls',
          'videoAckTimeouts', 'videoAcks', 'videoPreempted', 'maxVideoSendMs']
        session.deviceStats = Object.fromEntries(metrics.filter(key =>
          Number.isSafeInteger(message[key]) && message[key] >= 0).map(key => [key, message[key]]))
        const rssi = message.wifiRssiDbm
        if (Number.isInteger(rssi) && rssi >= -127 && rssi <= 0) session.deviceStats.wifiRssiDbm = rssi
        if (socket.rtcReady) {
          for (const key of ['rtcRx', 'rtcLost', 'rtcLate', 'rtcTxDropped']) {
            if (uint32(message[key]) !== undefined) session.deviceStats[key] = message[key]
          }
        }
        if (Object.keys(session.deviceStats).length) trace('device.metrics', {
          ...session.deviceStats, ...(socket.rtcReady && { rtcStats: socket.rtc.stats() }),
        })
      }
      return
    }
    if (session.displayBlocked) return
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
          cancelObservation(session, autonomyDisabled(), true)
          if (session.privacyGuard) {
            preempt(session)
            for (const job of session.pending.values()) {
              if (job.kind === 'sense') job.cancel({ status: 'disabled', error: 'ESP32 is off' })
            }
            for (const client of videoClients) {
              if (client.deviceId !== session.deviceId) continue
              videoClients.delete(client)
              client.res.end()
            }
            session.speechAllowedUntil = 0
            session.subscribedUntil = 0
            clearTimeout(session.subscriberTimeout)
          }
        }
        syncDuplex(session)
        trace('device.mode', { deviceId: session.deviceId, autonomous: session.autonomous })
      }
      return
    }
    if (!wireId(message.id)) return
    if (message.type === 'speech.start') {
      if (enrolling(session) || session.overview || (!session.autonomous && session.privacyGuard)) return
      if (session.duplex) {
        session.externalPlayUntil = 0
        if (!session.audioStream) {
          // Legacy firmware resets its Opus encoder at every speech.start.
          session.streamDecoder?.delete()
          session.streamDecoder = undefined
        }
        session.duplex.start(message)
        return
      }
      const override = Boolean(session.play || session.speechAllowedUntil > Date.now())
      if ((!session.autonomous && !override) || session.speech?.id === message.id) return
      clearSpeech(session)
      // The board sends speech.start before play.done(interrupted). Stopping
      // transmission here must not turn that user's interruption into a revoke.
      cancelObservation(session, observationBusy(), true)
      session.turnId = `${session.epoch}-${message.id}`
      session.turnExpiresAt = Date.now() + FOREGROUND_TURN_MS
      session.speech = {
        id: message.id, turnId: session.turnId, override, chunks: [], bytes: 0, at: new Date().toISOString(),
        observationEpoch: observationEpoch(), duringPlayback: Boolean(session.play),
      }
      trace('speech.start', { deviceId: session.deviceId, turnId: session.turnId, override })
      return
    }
    if (message.type === 'speech.end' || message.type === 'speech.cancel') {
      if (session.duplex) {
        void session.duplex.end(message).catch(() => trace('duplex.end.failed'))
        return
      }
      if (session.speech?.id === message.id) {
        const speech = clearSpeech(session)
        const completed = message.status === undefined || message.status === 'ok'
        if (message.type === 'speech.end' && completed && speech.bytes && !speech.invalid) {
          speech.endedAt = new Date().toISOString()
          speech.duringPlayback ||= Boolean(session.play)
          session.ingress = session.ingress.then(() =>
            forwardSpeech(session, speech)
          ).catch(error => {
            finishTurn(session, speech.turnId)
            trace('speech.failed', { deviceId: session.deviceId, turnId: speech.turnId, error: String(error) })
          })
        } else {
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
      late.onLateReceipt?.(status)
      if (status === 'interrupted' && late.interruptionOrigin === 'user' && late.isProactive) {
        reportProactiveBargeIn(session, late.deliveryId)
      }
      const result = {
        status,
        ...(status === 'interrupted' && late.interruptionOrigin === 'system' ? { systemCancelled: true } : {}),
        ...(Number.isInteger(message.samples) ? { samples: message.samples } : {}),
      }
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
      if (message.type === 'play.started') {
        pending.started = true
        pending.startedReceiptAt = performance.now()
        pending.startClockMs = uint32(message.clockMs)
        pending.deviceStartedAt = session.media.stamp(message.clockMs)
        if (observationAuthorizationUrl && pending.requireAutonomous && pending.deliveryId?.startsWith('run-')) {
          // The firmware's first-sample acknowledgement is independent of play.done.
          void fetch(observationAuthorizationUrl, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2000),
            headers: { 'content-type': 'application/json', 'x-kairos-token': token },
            body: JSON.stringify({ id: pending.deliveryId, deviceId: session.deviceId, startedAt: pending.deviceStartedAt }),
          }).then(response => response.body?.cancel()).catch(() => {})
        }
        const firstMs = pending.spokenUntil ? pending.deviceStartedAt - pending.spokenUntil : undefined
        if (pending.realtime && firstMs !== undefined && firstMs >= 0) {
          if (pending.afterAck) duplex.answerAudioMs = firstMs
          else {
            duplex.firstAudioMs = firstMs
            delete duplex.answerAudioMs
          }
        }
        trace('play.started', {
          id: pending.deliveryId, deviceId: session.deviceId,
          generation: uint32(message.generation), clockMs: pending.startClockMs, wireId: pending.id,
          ...(pending.afterAck ? { answerMs: firstMs } : { firstMs }),
          startAckMs: Math.round(pending.startedReceiptAt - pending.dispatchAt),
          elapsedMs: Math.round(performance.now() - pending.synthesisStarted),
        })
      }
      if (message.type === 'play.done' || message.type === 'interrupt') {
        const status = message.type === 'interrupt' ? 'interrupted'
          : ['played', 'interrupted', 'failed'].includes(message.status) ? message.status : 'failed'
        const error = status === 'failed' ? playbackError(message.error) : undefined
        const receivedAt = performance.now()
        const clockMs = uint32(message.clockMs)
        const toolName = pending.part?.toolName
        trace(toolName ? 'duplex.toolAck.receipt' : pending.realtime ? 'duplex.receipt' : 'play.receipt', {
          ...(toolName && { name: toolName }),
          ...(pending.realtime && { turnId: pending.deliveryId }),
          ...playbackMetrics(pending), status, error, interruptionOrigin: pending.interruptionOrigin, generation: uint32(message.generation),
          playedSamples: uint32(message.samples), clockMs,
          durationMs: pending.startClockMs !== undefined && clockMs !== undefined
            ? (clockMs - pending.startClockMs) >>> 0 : undefined,
          receiptMs: pending.startedReceiptAt !== undefined ? Math.round(receivedAt - pending.startedReceiptAt) : undefined,
          endAckMs: pending.endSentAt !== undefined ? Math.round(receivedAt - pending.endSentAt) : undefined,
        })
        // Firmware also acknowledges a gateway cancel with "interrupted".
        if (status === 'interrupted' && pending.interruptionOrigin !== 'system') {
          session.speechAllowedUntil = Date.now() + SPEECH_WINDOW_MS
          if (session.duplex) session.followUpUntil = Date.now() + FOLLOW_UP_MS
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
          ...(status === 'interrupted' && pending.interruptionOrigin === 'system' ? { systemCancelled: true } : {}),
          error,
          ...(Number.isInteger(message.samples) ? { samples: message.samples } : {}),
        })
      }
    }
  }

  function acceptMedia(socket, payload) {
    const session = socket.session
    if (!session || !current(session) || payload.length <= 5) return
    if (!session.autonomous && session.privacyGuard) return
    if (socket.isVideo && (session.videoSocket !== socket || ![media.videoJpeg, media.timedJpeg].includes(payload[0]))) return
    const id = payload.readUInt32BE(1)
    const bytes = payload.subarray(5)
    if ([media.videoJpeg, media.timedJpeg, media.videoChunk].includes(payload[0])) {
      const chunked = payload[0] === media.videoChunk
      if (!session.videoStreaming || videoDisabled || chunked !== Boolean(session.assembler)) return
      const whole = chunked ? session.assembler.accept(payload) : undefined
      if (chunked && !whole) return
      // Receipt confirms full transport, not freshness or successful visual analysis.
      if (whole) void send(session.socket, { type: 'video.ack', id }).catch(() => {})
      const clockMs = whole?.clockMs ?? (payload[0] === media.timedJpeg && bytes.length >= 4 ? bytes.readUInt32BE(0) : undefined)
      const image = whole?.bytes ?? (payload[0] === media.timedJpeg ? bytes.subarray(4) : bytes)
      const now = Date.now()
      session.videoReceived = (session.videoReceived ?? 0) + 1
      const discard = reason => {
        session.videoDropped = (session.videoDropped ?? 0) + 1
        if (!session.dropLogged || now - session.dropLogged > 5000) {
          trace('video.dropped', { reason, sequence: id, bytes: image.length, dropped: session.videoDropped,
            ageMs: clockMs !== undefined ? now - session.media.stamp(clockMs, now) : undefined })
          session.dropLogged = now
        }
      }
      if (!validJpeg(image)) return discard('invalid jpeg')
      const frame = session.media.push(image, id, clockMs)
      if (!frame) return discard('expired or duplicate')
      if (!session.latestFrame) trace('video.first', {
        sequence: id, bytes: image.length, ageMs: now - frame.time, timestampSource: frame.timestampSource,
      })
      session.latestFrame = frame
      session.duplex?.attach(frame)
      let removed = false
      for (const client of videoClients) {
        if (client.deviceId !== session.deviceId) continue
        if (!writeVideoFrame(client, image)) {
          videoClients.delete(client)
          removed = true
        }
      }
      if (removed) syncVideoStream(session)
      return
    }
    if (session.duplex && session.autonomous && !enrolling(session)
      && [media.continuousOpus, media.speechPcm, media.speechOpus].includes(payload[0])) {
      const expected = session.audioStream ? media.continuousOpus : session.opus ? media.speechOpus : media.speechPcm
      if (payload[0] !== expected || (!session.audioStream && !session.duplex.accepts(id))) return
      if (session.audioStream && session.lastSeq !== undefined) {
        const difference = (id - session.lastSeq) | 0
        if (difference <= 0) return
        if (difference > 1) {
          session.audioGaps = (session.audioGaps ?? 0) + difference - 1
          trace('duplex.audio.gap', { last: session.lastSeq, next: id })
        }
      }
      session.lastSeq = id
      try {
        let pcm = bytes
        if (session.opus) {
          if (bytes.length > OPUS_MAX_PACKET_BYTES) throw new Error('Opus packet too large')
          session.streamDecoder ??= createOpus()
          pcm = session.streamDecoder.decode(bytes)
        }
        if (pcm.length !== AUDIO_FRAME_BYTES) throw new Error('Invalid audio block')
        if (session.audioStream) {
          // TCP retransmission can stall playback without losing a sequence
          // number. Track the interval between valid packets independently.
          const now = performance.now()
          if (session.lastAudioAt !== undefined) {
            session.maxAudioGapMs = Math.max(session.maxAudioGapMs ?? 0, Math.round(now - session.lastAudioAt))
          }
          session.lastAudioAt = now
          session.audioFrames = (session.audioFrames ?? 0) + 1
        }
        // The continuous ESP32 uplink is already AEC-processed. Its normal
        // volume barge-in detector is the foreground semantic_vad_ec session,
        // even while a separate narrator owns the speaker.
        const live = session.duplex.client
        const suppressEcho = (session.play?.suppressEcho && !session.play.abort.signal.aborted)
          || session.externalPlayUntil > Date.now()
        if (!suppressEcho) live.appendAudio(pcm)
        if (session.play) session.audioDuringPlay = (session.audioDuringPlay ?? 0) + 1
        let dispatched = false
        for (const entry of session.pending.values()) {
          if (entry.kind === 'play') dispatched = true
          if (entry.kind === 'play' && entry.started) {
            entry.uplinkFrames = (entry.uplinkFrames ?? 0) + 1
            if (!suppressEcho && live.isConnected) entry.omniInputFrames = (entry.omniInputFrames ?? 0) + 1
            entry.uplinkPeakRms = Math.max(entry.uplinkPeakRms ?? 0, pcmRms(pcm))
          }
        }
        // RTP can overtake both the board's VAD marker and cloud speech-start.
        // A short burst buys time for either to arrive. Energy alone cannot
        // cancel playback, identify a speaker, or hold off speech indefinitely.
        if (session.audioStream && !dispatched && !voiceBusy(session)) {
          const now = performance.now()
          if (pcmRms(pcm) >= IDLE_MIC_RMS) {
            const previous = session.micCandidate
            if (!previous || now - previous.last > 100) session.micCandidate = {
              last: now, until: previous?.until > now ? previous.until : undefined,
            }
            else {
              previous.last = now
              previous.until ??= now + MIC_CANDIDATE_MS
            }
          }
        } else session.micCandidate = undefined
      } catch {
        session.audioInvalid = (session.audioInvalid ?? 0) + 1
        trace('duplex.audio.invalid', { sequence: id })
      }
      return
    }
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
    if (standalone || !effectiveBargeInUrl) return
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

  async function postUtterancePayload(payload, timeoutMs = FOREGROUND_TURN_MS) {
    if (standalone) return { releaseTurn: true }
    const result = await fetch(utteranceUrl, {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-kairos-token': token },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!result.ok) throw new Error(`Kairos utterance ingress returned HTTP ${result.status}`)
    return await result.json().catch(() => undefined)
  }

  async function streamAudioChunks(session, chunks, { deliveryId, timeoutMs, abort, isProactive, onDispatch, spokenUntil, onLateReceipt, afterAck, part }) {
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
        deliveryId, synthesisStarted: performance.now(), requireAutonomous: false, isProactive, realtime: true, spokenUntil, onLateReceipt, part, afterAck,
        ledger: join(ledgerDir, `stream-${id}.json`),
        ledgerSaved: { promise: Promise.resolve(false), resolve() {} },
        samplesSent: 0, framesSent: 0, endSent: false, dispatchAt: performance.now(),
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
            await sendAudioFrame(session, entry, bytes, (codec ? AUDIO_FRAME_BYTES : frame.length) / 2)
            nextFrameAt += AUDIO_FRAME_MS
            if (chunks.errored) throw chunks.errored
            frame = (await frames.next()).value
          }
          if (stillPlaying()) {
            entry.endSent = true
            await send(session.socket, { type: 'play.end', id, samples: entry.samplesSent })
            entry.endSentAt = performance.now()
            trace('play.sent', playbackMetrics(entry))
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

  async function forwardSpeech(session, speech) {
    if (!current(session) || session.turnId !== speech.turnId || closing || standalone) {
      finishTurn(session, speech.turnId)
      return
    }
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
    cameraEnabled()
    const requireAutonomous = body.requireAutonomous === true
    const requested = body.deviceId ?? body.device
    const device = requireAutonomous && overviewDevice && (!requested || requested === 'local' || requested === board?.deviceId || requested === 'kairos-szpi')
      ? overviewDevice : requested
    const session = getActive(device)
    const streaming = session.capabilities.videoStream && session.autonomous
    const assertCurrent = captureAuthorization(session, requireAutonomous, signal, streaming)
    assertCurrent()
    if (streaming && session.capabilities.camera !== false) {
      session.subscribedUntil = Date.now() + 4000
      clearTimeout(session.subscriberTimeout)
      session.subscriberTimeout = setTimeout(() => syncVideoStream(session), 4100).unref()
      syncVideoStream(session)
      const frame = await session.media.read({
        after: body.fresh === true ? Date.now() : requireAutonomous ? (session.observedAt ?? 0) + 1 : 0, signal,
        timeoutMs: session.videoSocket ? 1150 : 2000,
      })
      assertCurrent()
      if (!frame) throw new GatewayError('No fresh camera frame', 503, 'busy')
      if (requireAutonomous) session.observedAt = frame.time
      return {
        ok: true, deviceId: session.deviceId, bytes: frame.bytes.length, contentType: 'image/jpeg',
        capturedAt: frame.capturedAt, sequence: frame.sequence, timestampSource: frame.timestampSource,
        clockErrorMs: session.media.uncertaintyMs, base64: frame.bytes.toString('base64'),
      }
    }
    if (foregroundBusy(session) || session.play || session.speech
      || [...session.pending.values()].some(pending => pending.kind === 'sense')) {
      throw new GatewayError('ESP32 is busy with voice or sensing', 409, 'busy', true)
    }
    if (session.capabilities?.camera === false) {
      throw new GatewayError('ESP32 camera unavailable', 409, 'unavailable', false)
    }
    const id = allocateId()
    const entry = createPending(session, id, 'sense', 8000, {
      frameLimit: 1, seconds: 0, requireAutonomous, frames: [], audio: { chunks: [], bytes: 0 },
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
    assertCurrent()
    if (requireAutonomous && result.status === 'busy') throw observationBusy()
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
    session.videoStreaming = false
    session.assembler?.reset()
    clearTimeout(session.subscriberTimeout)
    clearInterval(session.clockTimer)
    session.duplex?.close()
    session.streamDecoder?.delete()
    session.media.reset()
    if (session.videoSocket) endLink(session.videoSocket, 'device replaced')
    for (const client of videoClients) if (client.deviceId === session.deviceId) client.res.end()
    registry.delete(session.deviceId)
    clearSpeech(session)
    for (const pending of session.pending.values()) {
      if (pending.kind === 'play') trace('play.disconnected', playbackMetrics(pending))
      pending.finish({ status: 'offline', error: 'ESP32 disconnected' })
    }
    session.play?.abort.abort()
    if (board === session) {
      observationRevision++
      board = undefined
    }
  }

  ws.on('connection', (socket, req) => {
    socket.linkId = randomUUID()
    socket.localIp = req.socket.localAddress?.replace(/^::ffff:/, '')
    socket.remoteIp = req.socket.remoteAddress?.replace(/^::ffff:/, '')
    socket.peer = ['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ? 'loopback' : 'network'
    socket.openedAt = socket.lastInboundAt = Date.now()
    socket.pendingPings = 0
    const timeout = expectedTransport === 'webrtc' ? Math.max(helloTimeoutMs, 20_000) : helloTimeoutMs
    socket.helloTimeout = setTimeout(() => endLink(socket, 'device hello timed out', 1008), timeout).unref()
    socket.on('pong', () => {
      if (socket.pendingPings > 1) traceLink(socket, 'device.pong_recovered')
      socket.lastPongAt = socket.lastInboundAt = Date.now()
      socket.pendingPings = 0
    })
    socket.on('ping', () => { socket.lastInboundAt = Date.now() })
    socket.on('message', (payload, isBinary) => {
      socket.lastInboundAt = Date.now()
      if (socket.readyState !== WebSocket.OPEN) return
      if (socket.negotiating) return endLink(socket, 'unexpected signaling message', 1008)
      if (expectedTransport === 'webrtc' && !socket.session && (isBinary || payload.length > 12_288)) {
        return endLink(socket, 'invalid signaling envelope', 1008)
      }
      if (isBinary) acceptMedia(socket, payload)
      else acceptControl(socket, payload.toString('utf8'))
    })
    socket.on('error', () => endLink(socket, 'socket_error'))
    socket.on('close', code => {
      clearTimeout(socket.helloTimeout)
      socket.rtcReady = false
      if (socket.rtc) void Promise.resolve().then(() => socket.rtc.close()).catch(() => {})
      if (socket.isVideo) {
        if (socket.session?.videoSocket === socket) socket.session.videoSocket = undefined
      } else if (socket.session && registry.get(socket.session.deviceId) === socket.session) releaseBoard(socket.session)
      traceLink(socket, socket.session ? 'device.disconnected' : 'device.handshake_failed', {
        code, reason: socket.endReason ?? (code === 1006 ? 'transport_lost' : 'peer_close'),
      })
    })
  })

  network.on('upgrade', (req, socket, head) => {
    if (closing || req.url !== '/device' || !lengthSafeEqual(req.headers.authorization ?? '', `Bearer ${token}`)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    if (ws.clients.size >= 6) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    ws.handleUpgrade(req, socket, head, device => ws.emit('connection', device, req))
  })

  async function enrollPerson(body, signal) {
    const voice = body.modality === 'voice'
    if (!voice) cameraEnabled()
    if (!name(body.deviceId) || (!voice && body.modality !== 'face')) {
      throw new GatewayError('Invalid person enrollment request', 400, 'invalid', false)
    }
    const session = getActive(body.deviceId)
    if (session.privacyGuard && !session.autonomous) throw autonomyDisabled()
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
    // Enrollment intentionally pauses the microphone stream.
    session.lastAudioAt = undefined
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

  function captureAuthorization(session, requireAutonomous, signal, streaming = false) {
    const revision = session.autonomyRevision
    const observationAtStart = observationRevision
    return () => {
      signal?.throwIfAborted()
      if (session.privacyGuard && (!session.autonomous || revision !== session.autonomyRevision)) throw autonomyDisabled()
      if (!requireAutonomous) return
      if (standalone || observationIsolated || observationAtStart !== observationRevision) throw observationIsolatedError()
      if (!current(session)) {
        throw new GatewayError('ESP32 is offline', 503, 'offline')
      }
      if (!session.autonomous || revision !== session.autonomyRevision) throw autonomyDisabled()
      if (!streaming && foregroundBusy(session)) throw observationBusy()
    }
  }

  async function sense(body, frameLimit, seconds, signal) {
    if (frameLimit > 0) cameraEnabled()
    const session = getActive(body.deviceId ?? body.device)
    const requireAutonomous = body.requireAutonomous === true
    const assertCurrent = captureAuthorization(session, requireAutonomous, signal)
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
    if (!current(session) || session.overview) throw new GatewayError('ESP32 is offline', 503, 'offline')
    if (standalone || (session.privacyGuard && !session.autonomous)) throw autonomyDisabled()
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
    // A background worker can also enter through plain /say, without an
    // autonomous flag. It must not seize the speaker while Omni is listening.
    if (session.speech || (!body.turnId && session.duplex && voiceBusy(session))) throw observationBusy()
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
    const epoch = observationEpoch()
    const at = new Date().toISOString()
    const record = recorder && (playback => recordHome(session, epoch, {
      kind: 'say', turnId: deliveryId, at, answer: body.text, playback,
    }))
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

    async function start(backend, synthesize) {
      const attempt = new AbortController()
      const signal = AbortSignal.any([abort.signal, attempt.signal])
      const chunks = narrationStream(body.text, signal, synthesize)
      const frames = playbackFrames(chunks, backend === 'windows' ? AUDIO_FRAME_BYTES : STREAM_START_BYTES, MAX_NARRATION_BYTES)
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
        // Wait only for an actual near-end candidate, and only before Host
        // authorization. A late VAD during synthesis or authorization wins.
        const candidate = session.micCandidate
        if (!body.turnId && candidate?.until > performance.now()) {
          const waitMs = Math.ceil(candidate.until - performance.now())
          trace('play.micCandidate', { waitMs })
          await delay(waitMs, undefined, { signal: abort.signal })
          candidate.until = 0
        }
        abort.signal.throwIfAborted()
        assertPlaybackCurrent(session, body)
        await authorizeObservationPlayback(body, session, deliveryId, abort.signal)
        abort.signal.throwIfAborted()
        assertPlaybackCurrent(session, body)
        if (!body.turnId && session.micCandidate?.until > performance.now()) throw observationBusy()
        if (chunks.errored) throw chunks.errored
        if (session.opus) {
          codec = createOpus()
          codec.setBitrate(24_000)
        }
        traceSynthesis(backend, 'ready')
        const id = allocateId()
        const entry = createPending(session, id, 'play', NARRATION_TIMEOUT_MS, {
          deliveryId, synthesisStarted, requireAutonomous: active.requireAutonomous, isProactive,
          ledger, ledgerSaved: Promise.withResolvers(), onLateReceipt: record,
          samplesSent: 0, framesSent: 0, endSent: false, dispatchAt: performance.now(),
        })
        const stillPlaying = () => session.pending.has(id) && !abort.signal.aborted
        dispatched = true
        // Legacy clients without echo cancellation still rely on the board's
        // speech.start. Do not mute during synthesis or while awaiting cancel.
        active.suppressEcho = !(session.audioStream && session.duplex?.client.vad === 'semantic_vad_ec')
        record?.('uncertain')
        if (session.speech) session.speech.duringPlayback = true
        const transmitting = (async () => {
          let phase = 'device'
          try {
            await send(session.socket, { type: 'play', id })
            let frame = first
            let nextFrameAt = performance.now() - PLAYBACK_LEAD_MS
            while (frame && stillPlaying()) {
              const now = performance.now()
              // Keep several frames ahead of I2S. Windows timers can wake later than 20 ms,
              // so pace against one sample clock and cap recovery after an upstream stall.
              nextFrameAt = Math.max(nextFrameAt, now - PLAYBACK_LEAD_MS)
              const waitMs = Math.ceil(nextFrameAt - now)
              if (waitMs > 0) await delay(waitMs, undefined, { signal: abort.signal })
              if (!stillPlaying()) return
              const bytes = codec ? opusFrame(codec, frame) : frame
              await sendAudioFrame(session, entry, bytes, (codec ? AUDIO_FRAME_BYTES : frame.length) / 2)
              nextFrameAt += AUDIO_FRAME_MS
              phase = 'synthesis'
              if (chunks.errored) throw chunks.errored
              frame = (await frames.next()).value
              phase = 'device'
            }
            if (stillPlaying()) {
              entry.endSent = true
              await send(session.socket, { type: 'play.end', id, samples: entry.samplesSent })
              entry.endSentAt = performance.now()
              trace('play.sent', playbackMetrics(entry))
              // The long synthesis budget no longer applies once the device
              // has all samples. Keep a short wait for the final receipt.
              if (stillPlaying() && !entry.interruptionOrigin) {
                clearTimeout(entry.timer)
                entry.timer = setTimeout(() => entry.cancel({
                  status: 'timeout', error: 'device play timed out',
                }), 5000).unref()
              }
            }
          } catch (error) {
            if (!stillPlaying()) return
            const message = phase === 'synthesis' ? error.message : 'ESP32 disconnected during playback'
            entry.finish({ status: phase === 'synthesis' ? 'failed' : 'offline', error: message })
            void send(session.socket, { type: 'cancel', id }).catch(() => {})
          }
        })()
        const receipt = await entry.promise
        // After dispatch, a lost acknowledgement cannot tell us whether audio played.
        const result = receipt.status === 'offline' || receipt.status === 'timeout'
          ? { status: 'uncertain', error: receipt.error }
          : receipt
        record?.(result.status)
        if (active.suppressEcho && session.play === active && !abort.signal.aborted && result.status === 'played') {
          session.externalPlayUntil = Date.now() + 450
        }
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
          ...playbackMetrics(entry), status: result.status, playedSamples: result.samples,
          ...(result.error && { error: playbackError(result.error) }),
        })
        return result
      } finally {
        attempt.abort()
        await frames.return()
      }
    }

    try {
      if (omniEnabled && !qwenTts) {
        try {
          return await start('omni', (text, signal) => narrateOmni(omniRealtime, text, signal))
        } catch (error) {
          if (dispatched || abort.signal.aborted || error instanceof GatewayError) throw error
          assertPlaybackCurrent(session, body)
          trace('play.synthesis.fallback', { id: deliveryId, deviceId: session.deviceId, backend: 'omni', error: error.message })
        }
      }
      if (qwenTts) {
        try {
          return await start('qwen', (text, signal) => qwenRealtimeTts(text, qwenTts, {
            signal, sampleRate: SAMPLE_RATE, maxBytes: MAX_PLAY_BYTES,
            onComplete: () => traceSynthesis('qwen', 'completed'),
          }))
        } catch (error) {
          if (dispatched || abort.signal.aborted || error instanceof GatewayError) throw error
          assertPlaybackCurrent(session, body)
          trace('play.synthesis.fallback', { id: deliveryId, deviceId: session.deviceId, error: error.message })
        }
      }
      return await start('windows', async (text, signal) => {
        const pcm = await tts(text, signal)
        if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length > MAX_PLAY_BYTES || pcm.length % 2 !== 0) {
          throw new GatewayError('speech audio is empty, malformed, or too long', 422, 'failed', false)
        }
        traceSynthesis('windows', 'completed')
        return [pcm]
      })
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
    if (!text || text.length > MAX_NARRATION_TEXT) throw new GatewayError(`expected 1–${MAX_NARRATION_TEXT} text characters`, 400, 'invalid', false)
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
        throw observationBusy()
      }
      return play(session, { ...body, text }, deliveryId, ledger)
    })()
    inFlight.set(deliveryId, request)
    try {
      return { ...await request, id: deliveryId }
    } catch (error) {
      if (error instanceof GatewayError && error.result === 'busy') {
        trace('play.deferred', { id: deliveryId, reason: 'busy', dispatched: false })
      }
      throw error
    } finally {
      inFlight.delete(deliveryId)
    }
  }

  const local = createHttpServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname
    void (async () => {
      if (req.method === 'GET' && pathname === '/health') {
        const connected = board?.socket.readyState === WebSocket.OPEN
        json(res, 200, {
          ok: true, backend: 'device-gateway', ttsBackend: qwenTts ? 'qwen' : omniEnabled ? 'omni' : 'windows',
          omniRealtime: omniEnabled, standalone, duplexVersion: 1, duplex,
          omniReady: Boolean(board?.duplex?.client.isConnected), omniVad: board?.duplex?.client.vad,
          studyVersion: board?.duplex?.studyVersion,
          omniModel: board?.duplex?.client.model, firmware: board?.firmware, firmwareBuild: board?.firmwareBuild,
          resetReason: board?.resetReason, privacyGuard: board?.privacyGuard, displayBlocked: board?.displayBlocked,
          transport: board?.transport, expectedTransport, expectedDeviceId, deviceTls: Boolean(tls),
          ...(board?.socket.rtcReady && { rtcStats: board.socket.rtc.stats() }),
          deviceStats: board?.deviceStats,
          audioStream: board?.audioStream, audioSeq: board?.lastSeq, audioGaps: board?.audioGaps ?? 0,
          audioFrames: board?.audioFrames ?? 0, audioInvalid: board?.audioInvalid ?? 0,
          maxAudioGapMs: board?.maxAudioGapMs ?? 0,
          audioAgeMs: board?.lastAudioAt === undefined ? undefined : Math.round(performance.now() - board.lastAudioAt),
          audioDuringPlay: board?.audioDuringPlay ?? 0,
          videoConnected: Boolean(board?.videoSocket), frameSequence: board?.media.latest?.sequence,
          videoDisabled, videoChunks: Boolean(board?.assembler), incompleteFrames: board?.assembler?.dropped ?? 0,
          videoReceived: board?.videoReceived ?? 0, videoDropped: board?.videoDropped ?? 0,
          frameAgeMs: board?.media.latest ? Date.now() - board.media.latest.time : undefined,
          frameAt: board?.media.latest?.capturedAt, clockErrorMs: board?.media.uncertaintyMs,
          overviewConnected: Boolean(overviewDevice && registry.get(overviewDevice)?.autonomous),
          observationProtocol: 1, observationIsolated, observationEpoch: observationEpoch(),
          foregroundBusy: connected && foregroundBusy(board),
          connected, autonomous: connected && board.autonomous,
          videoStreaming: Boolean(connected && board.videoStreaming),
          videoViewers: videoClients.size,
          ...(connected ? { deviceId: board.deviceId, bootId: board.bootId, opus: board.opus, ...board.capabilities } : {}),
        })
        return
      }
      if (req.method === 'POST' && pathname === '/duplex/mode') {
        const supplied = req.headers['x-kairos-token'] ?? req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1]
        if (!lengthSafeEqual(supplied ?? '', token)) return json(res, 401, { error: 'unauthorized' })
        const body = await requestBody(req)
        if (typeof body.standalone !== 'boolean') throw new GatewayError('expected boolean standalone', 400, 'invalid', false)
        if (body.standalone !== standalone) {
          standalone = body.standalone
          observationRevision++
          for (const session of registry.values()) {
            cancelObservation(session, observationIsolatedError())
            syncDuplex(session)
          }
          trace('duplex.mode', { standalone })
        }
        return json(res, 200, { ok: true, standalone })
      }
      if (req.method === 'GET' && pathname === '/camera/stream') {
        cameraEnabled()
        const session = getActive(reqUrl.searchParams.get('deviceId') ?? reqUrl.searchParams.get('device') ?? undefined)
        if (session.privacyGuard && !session.autonomous) throw autonomyDisabled()
        if (session.capabilities?.camera === false) {
          throw new GatewayError('ESP32 camera unavailable', 409, 'unavailable', false)
        }
        const fps = clampInt(reqUrl.searchParams.get('fps'), DEFAULT_VIDEO_FPS, 1, 15)
        const quality = clampInt(reqUrl.searchParams.get('quality'), DEFAULT_VIDEO_QUALITY, 20, 85)
        res.writeHead(200, {
          'content-type': 'multipart/x-mixed-replace; boundary=kairos-frame',
          'cache-control': 'no-store, no-cache, must-revalidate',
          pragma: 'no-cache',
          connection: 'close',
        })
        res.flushHeaders()
        const client = { res, fps, quality, deviceId: session.deviceId }
        videoClients.add(client)
        const cleanup = () => {
          if (!videoClients.delete(client)) return
          if (current(session)) syncVideoStream(session)
        }
        res.once('close', cleanup)
        req.once('aborted', cleanup)
        if (session.latestFrame && (Date.now() - session.latestFrame.receivedAtMs) <= LATEST_FRAME_MAX_AGE_MS) {
          writeVideoFrame(client, session.latestFrame.bytes)
        }
        syncVideoStream(session)
        return
      }
      if (req.method === 'POST' && ['/observation/isolation', '/observation/capture/delete', '/observation/playback/revoke'].includes(pathname)) {
        if (!lengthSafeEqual(req.headers.authorization ?? '', `Bearer ${token}`)) {
          json(res, 401, { error: 'unauthorized' })
          return
        }
        const body = await requestBody(req)
        if (pathname === '/observation/playback/revoke') {
          if (typeof body.id !== 'string' || !body.id || body.id.length > 512) {
            throw new GatewayError('invalid observation delivery ID', 400, 'invalid', false)
          }
          await revokeObservationPlayback(body.id)
          json(res, 200, { ok: true })
          return
        }
        if (pathname === '/observation/capture/delete') {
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
      if (req.method === 'POST' && ['/say', '/say/autonomous'].includes(pathname)) {
        const body = await requestBody(req)
        if (pathname === '/say/autonomous') body.requireAutonomous = true
        const result = await say(body)
        if (result.status === 'disabled') throw autonomyDisabled()
        const ok = result.status === 'played' || result.status === 'interrupted'
        json(res, ok ? 200 : 502, {
          ...(ok ? result : { ...result, status: ['offline', 'uncertain'].includes(result.status) ? result.status : 'failed' }),
          ok, ...(!ok ? { error: result.error ?? 'ESP32 playback was not confirmed', retryable: false } : {}),
        })
        return
      }
      if (req.method === 'POST' && pathname === '/sense') {
        json(res, 200, await sense(await requestBody(req), 5, 5))
        return
      }
      if (req.method === 'POST' && pathname === '/person-enrollment') {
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
      if ((req.method === 'GET' || req.method === 'POST') && pathname === '/camera/frame') {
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
        && ['/snapshot', '/camera/snapshot', '/camera/snapshot/autonomous'].includes(pathname)) {
        const abort = new AbortController()
        const closed = () => abort.abort(new GatewayError('The host canceled the capture', 409, 'interrupted', false))
        res.once('close', closed)
        try {
          const body = req.method === 'POST' ? await requestBody(req) : {}
          if (pathname === '/camera/snapshot/autonomous') body.requireAutonomous = true
          if (res.destroyed) closed()
          const result = await sense(body, 1, 0, abort.signal)
          if (!result.frames[0]) throw new GatewayError(result.error ?? 'ESP32 returned no frame')
          json(res, 200, body.requireAutonomous ? { ...result.frames[0], sessionId: result.sessionId } : result.frames[0])
        } finally {
          res.removeListener('close', closed)
        }
        return
      }
      if (req.method === 'POST' && pathname === '/listen') {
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
      if (!known) trace('request.failed', { path: pathname, error: String(error) })
      json(res, known ? error.status : 502, {
        ok: false, status: known ? error.result : 'failed', retryable: known ? error.retryable : true,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  })
  const pingTimer = setInterval(() => {
    for (const socket of ws.clients) {
      if (socket.readyState !== WebSocket.OPEN) continue
      // Allow one late PONG. Neither inbound data nor peer PINGs prove a round trip.
      if (socket.pendingPings >= 2) {
        endLink(socket, 'pong_timeout')
        continue
      }
      if (socket.pendingPings === 1) traceLink(socket, 'device.pong_late')
      socket.pendingPings++
      socket.ping()
    }
  }, pingIntervalMs).unref()

  async function close() {
    closing = true
    for (const session of registry.values()) releaseBoard(session)
    clearInterval(pingTimer)
    for (const client of videoClients) {
      if (!client.res.destroyed && !client.res.writableEnded) client.res.end()
    }
    videoClients.clear()
    for (const socket of ws.clients) endLink(socket, 'gateway_shutdown')
    await Promise.all([network, local].map(server => new Promise(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })))
    ws.close()
    await recorder?.close()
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

export async function buildOmniInstructionLoader(promptsDir, memoRsiUrl, { household = false } = {}) {
  const sections = []
  if (promptsDir) {
    try {
      const persona = (await readFile(join(promptsDir, '..', 'KAIROS_PERSONA.md'), 'utf8')).replace(/^\uFEFF/, '').trim()
      if (persona) sections.push(persona)
    } catch {
      // optional persona definition
    }
    try {
      const base = (await readFile(join(promptsDir, 'voice-front.md'), 'utf8')).replace(/^\uFEFF/, '').trim()
      if (base) sections.push(base)
    } catch {
      // optional prompt override
    }
    if (household) {
      try {
        const policy = (await readFile(join(promptsDir, '..', 'KAIROS_HOUSEHOLD.md'), 'utf8')).trim()
        if (policy) sections.push(policy, promptText('omni-session#household'))
      } catch {
        // Older configurations may only define the persona.
      }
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
          sections.push(promptText('omni-session#playbook', { version: pb.version ?? 0, rules: actionRules || '' }))
        }
        if (Array.isArray(data?.activeMemories) && data.activeMemories.length > 0) {
          const items = data.activeMemories
            .slice(0, 8)
            .map(m => {
              const date = String(m?.occurredAt || '').slice(0, 10)
              const text = String(m?.rewrite || m?.text || '').replace(/\s+/g, ' ').trim().slice(0, 120)
              return text ? `- ${date ? '[' + date + '] ' : ''}${text}` : ''
            })
            .filter(Boolean)
          if (items.length > 0) {
            sections.push(promptText('omni-session#memories', { items: items.join('\n') }))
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
    'device-transport': { type: 'string' }, 'device-id': { type: 'string' },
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
  const dataDir = values['data-dir'] ?? process.env.KAIROS_DATA_DIR ?? 'data'
  const omni = omniModel && omniKey ? {
    url: process.env.KAIROS_OMNI_URL ? omniRealtimeUrl(process.env.KAIROS_OMNI_URL, omniModel) : omniRealtimeUrl(omniModel),
    apiKey: omniKey, voice: values['omni-voice'] ?? 'Tina',
  } : undefined
  const gateway = await createDeviceGateway({
    host: values.host, port: Number(values.port ?? 8790), wsPort: Number(values['ws-port'] ?? 8791),
    expectedTransport: values['device-transport'], expectedDeviceId: values['device-id'],
    dataDir,
    homeRoot: process.env.KAIROS_HOME_ROOT?.trim(),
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
    standalone: process.env.KAIROS_DUPLEX_STANDALONE === '1',
    overviewDevice: process.env.KAIROS_OVERVIEW_DEVICE,
    videoSocketEnabled: process.env.KAIROS_DUPLEX_VIDEO_SOCKET !== '0',
    videoDisabled: process.env.KAIROS_DUPLEX_VIDEO_DISABLED === '1',
    videoFps: process.env.KAIROS_DUPLEX_VIDEO_FPS,
    videoQuality: process.env.KAIROS_DUPLEX_VIDEO_QUALITY,
    omniRealtime: omni ? {
      ...omni,
      vad: process.env.KAIROS_OMNI_VAD || 'semantic_vad_ec',
      silenceDurationMs: Number(process.env.KAIROS_OMNI_SILENCE_MS) || 900,
      vision: process.env.KAIROS_VLM_URL && process.env.KAIROS_VLM_MODEL ? {
        url: process.env.KAIROS_VLM_URL, model: process.env.KAIROS_VLM_MODEL, apiKey: process.env.KAIROS_VLM_API_KEY,
      } : undefined,
      loadInstructions: options => buildOmniInstructionLoader(values['prompts-dir'], values['memo-rsi-url'], options),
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
