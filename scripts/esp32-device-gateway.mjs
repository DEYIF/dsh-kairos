import { spawn } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
const MAX_CLOCKED_ROOM_SECONDS = 24
const ROOM_PCM_HEADER_BYTES = 17
const ROOM_STREAM_BLOCK_BYTES = 4 * PCM_BYTES_PER_SECOND
const ROOM_STREAM_CLOCK_LAG_MS = 150
const PLAYBACK_CHECK_PATH = '/kairos/api/memory-v2/esp32-playback-check'
const PLAYBACK_CHECK_TIMEOUT_MS = 4_000
const PLAYBACK_RECHECK_INTERVAL_MS = 500
const PLAYBACK_RECHECK_TIMEOUT_MS = 800
const playbackProof = /^[a-f0-9]{64}$/u
const SPEECH_WINDOW_MS = 2500
const LOG_PREFIX = '[esp32-device-gateway]'
const media = { play: 1, sensePcm: 2, senseJpeg: 3, speechPcm: 4, playOpus: 5, speechOpus: 6, roomPcm: 7 }

class GatewayError extends Error {
  constructor(message, status = 502, result = 'failed', retryable = true) {
    super(message)
    Object.assign(this, { status, result, retryable })
  }
}

class PlaybackAuthorizationError extends GatewayError {}

function playbackCheckEndpoint(utteranceUrl) {
  try {
    const origin = new URL(utteranceUrl)
    if (!['http:', 'https:'].includes(origin.protocol) || !['127.0.0.1', '[::1]'].includes(origin.hostname)
      || origin.username || origin.password) return
    return new URL(PLAYBACK_CHECK_PATH, origin.origin)
  } catch {
    return
  }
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
  entry.timer = setTimeout(() => {
    entry.finish({ status: 'timeout', error: `device ${kind} timed out` })
    void send(session.socket, { type: 'cancel', id }).catch(() => {})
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
  utteranceUrl = 'http://127.0.0.1:3083/kairos/api/esp32/utterance',
  tts = windowsTts, qwenTts, log = console.log, roomAudio = false,
}) {
  if (typeof host !== 'string' || !host || typeof token !== 'string' || token.length < 16) {
    throw new Error('An explicit device bind address and a gateway token of at least 16 characters are required')
  }
  dataDir = resolve(dataDir)
  const ledgerDir = join(dataDir, 'esp32-delivery')
  const voiceDir = join(dataDir, 'voice', 'esp32')
  await Promise.all([mkdir(ledgerDir, { recursive: true }), mkdir(voiceDir, { recursive: true })])
  const trace = (event, fields = {}) => log(LOG_PREFIX, JSON.stringify({ event, ...fields }))
  const playbackCheckUrl = playbackCheckEndpoint(utteranceUrl)
  const ws = new WebSocketServer({ noServer: true, maxPayload: MAX_JPEG_BYTES + 5, perMessageDeflate: false })
  const rejectPublicHttp = (_req, res) => json(res, 404, { error: 'not found' })
  const network = tls ? createHttpsServer(tls, rejectPublicHttp) : createHttpServer(rejectPublicHttp)
  const inFlight = new Map()
  let nextId = 1
  let board
  let closing = false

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
        opus: message.opus === true, epoch: randomUUID(), pending: new Map(),
        ingress: Promise.resolve(),
        capabilities: Object.fromEntries(['camera', 'audio', 'display', 'roomPcmClock'].filter(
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
        if (!message.autonomous && !session.speech?.override) {
          clearSpeech(session)
          session.turnId = undefined
        }
        if (!message.autonomous) {
          for (const pending of session.pending.values()) {
            if (!pending.requireAutonomous) continue
            pending.finish({ status: 'disabled' })
            void send(socket, { type: 'cancel', id: pending.id }).catch(() => {})
          }
        }
        trace('device.mode', { deviceId: session.deviceId, autonomous: session.autonomous })
      }
      return
    }
    if (!wireId(message.id)) return
    if (message.type === 'speech.start') {
      const override = Boolean(session.play || session.speechAllowedUntil > Date.now())
      // Room speech enters memory through attributed samples. Keep reply interruption on the voice path.
      if ((!override && (roomAudio || !session.autonomous)) || session.speech?.id === message.id) return
      clearSpeech(session)
      session.turnId = `${session.epoch}-${message.id}`
      session.speech = { id: message.id, turnId: session.turnId, override, chunks: [], bytes: 0, at: new Date().toISOString() }
      trace('speech.start', { deviceId: session.deviceId, turnId: session.turnId, override })
      return
    }
    if (message.type === 'speech.end' || message.type === 'speech.cancel') {
      if (session.speech?.id === message.id) {
        const speech = clearSpeech(session)
        const completed = message.status === undefined || message.status === 'ok'
        if (message.type === 'speech.end' && completed && speech.bytes && !speech.invalid) {
          session.ingress = session.ingress.then(() => forwardSpeech(session, speech)).catch(error => trace('speech.failed', {
            deviceId: session.deviceId, turnId: speech.turnId, error: String(error),
          }))
        }
      }
      return
    }
    const pending = session.pending.get(message.id)
    if (!pending) return
    if (pending.kind === 'sense' && message.type === 'sense.done') {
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
        if (status === 'interrupted') session.speechAllowedUntil = Date.now() + SPEECH_WINDOW_MS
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
    if (!session || session !== board || payload.length < 5 || (payload.length === 5 && payload[0] !== media.roomPcm)) return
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
        if (!collectPcm(speech, pcm, MAX_SPEECH_BYTES)) speech.invalid = true
      } catch {
        speech.invalid = true
      }
      return
    }
    const pending = session.pending.get(id)
    if (pending?.kind !== 'sense') return
    if (payload[0] === media.roomPcm) {
      if (!pending.roomPcmClock || pending.invalidAudio || payload.length <= ROOM_PCM_HEADER_BYTES) {
        invalidateSenseAudio(session, pending)
        return
      }
      const pcm = payload.subarray(ROOM_PCM_HEADER_BYTES)
      const epoch = payload.readUInt32BE(5)
      const firstSample = payload.readBigUInt64BE(9)
      const nextSample = firstSample + BigInt(Math.floor(pcm.length / 2))
      const clock = pending.audio.clock
      const totalBytes = pending.audio.bytes + pcm.length
      if (!epoch || nextSample > 0xffffffffffffffffn || (clock && (clock.epoch !== epoch || clock.nextSample !== firstSample))
        || pcm.length % 2 !== 0 || totalBytes > pending.seconds * PCM_BYTES_PER_SECOND) {
        invalidateSenseAudio(session, pending)
        return
      }
      pending.audio.clock = { epoch, firstSample: clock?.firstSample ?? firstSample, nextSample }
      pending.audio.bytes = totalBytes
      if (pending.consumeRoomPcm) {
        try {
          pending.consumeRoomPcm(pcm, pending.audio.clock)
        } catch {
          invalidateSenseAudio(session, pending)
        }
      } else {
        pending.audio.chunks.push(pcm)
      }
    } else if (payload[0] === media.sensePcm) {
      if (pending.roomPcmClock || !collectPcm(pending.audio, bytes, pending.seconds * PCM_BYTES_PER_SECOND + AUDIO_FRAME_BYTES)) {
        invalidateSenseAudio(session, pending)
      }
    } else if (payload[0] === media.senseJpeg) {
      if (pending.frames.length < pending.frameLimit) {
        if (validJpeg(bytes)) pending.frames.push({ bytes, capturedAt: new Date().toISOString() })
        else pending.invalidFrame = true
      } else if (pending.exactFrames) pending.invalidFrame = true
    }
  }

  function invalidateSenseAudio(session, pending) {
    pending.invalidAudio = true
    if (pending.consumeRoomPcm) {
      pending.finish({ status: 'failed', error: 'Invalid or unavailable room audio stream' })
      void send(session.socket, { type: 'cancel', id: pending.id }).catch(() => {})
    }
  }

  async function forwardSpeech(session, speech) {
    if (board !== session || session.turnId !== speech.turnId || closing) return
    const audio = await writeRecording(voiceDir, `esp32-${speech.turnId}.wav`, speech)
    if (board !== session || session.turnId !== speech.turnId || closing) return
    const result = await fetch(utteranceUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kairos-token': token },
      body: JSON.stringify({
        audioPath: audio.path, requestId: speech.turnId, turnId: speech.turnId, deviceId: session.deviceId, at: speech.at,
      }),
      signal: AbortSignal.timeout(75_000),
    })
    if (!result.ok) throw new Error(`Kairos utterance ingress returned HTTP ${result.status}`)
    await result.body?.cancel()
    trace('speech.forwarded', { deviceId: session.deviceId, turnId: speech.turnId, durationMs: audio.durationMs })
  }

  function releaseBoard(session) {
    clearSpeech(session)
    for (const pending of session.pending.values()) {
      pending.finish({ status: 'offline', error: 'ESP32 disconnected' })
    }
    session.play?.abort.abort()
    if (board === session) {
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

  async function captureSense(session, frameLimit, seconds, requireAutonomous = false, {
    signal, exactFrames = false, roomPcmClock = false, consumeRoomPcm,
  } = {}) {
    if (signal?.aborted) throw new GatewayError('ESP32 capture was canceled', 409, 'interrupted', false)
    if ([...session.pending.values()].some(pending => pending.kind === 'sense')) {
      throw new GatewayError('ESP32 capture is busy', 503, 'capture_busy')
    }
    const id = allocateId()
    const startedAt = new Date().toISOString()
    const sessionId = `sense-${compactTime()}-${randomUUID().slice(0, 8)}`
    const entry = createPending(session, id, 'sense', Math.max(6000, (seconds + 6) * 1000), {
      frameLimit, seconds, requireAutonomous, exactFrames, roomPcmClock,
      consumeRoomPcm: consumeRoomPcm && ((pcm, clock) => consumeRoomPcm(pcm, clock, sessionId)),
      frames: [], audio: { chunks: [], bytes: 0 },
    })
    const cancel = () => {
      if (session.pending.get(id) !== entry) return
      entry.finish({ status: 'interrupted' })
      void send(session.socket, { type: 'cancel', id }).catch(() => {})
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      try {
        await send(session.socket, { type: 'sense', id, frames: frameLimit, seconds, ...(roomPcmClock && { roomPcmClock }) })
      } catch {
        entry.finish({ status: 'offline', error: 'ESP32 disconnected' })
      }
      return { entry, result: await entry.promise, sessionId, startedAt }
    } finally {
      signal?.removeEventListener('abort', cancel)
    }
  }

  async function sense(body, frameLimit, seconds, requireAutonomous = false) {
    const session = getActive(body.deviceId ?? body.device)
    if (requireAutonomous && !session.autonomous) throw new GatewayError('ESP32 autonomous capture is disabled', 409, 'disabled', false)
    const { entry, result, sessionId, startedAt } = await captureSense(session, frameLimit, seconds, requireAutonomous)
    if (result.status === 'disabled') throw new GatewayError('ESP32 autonomous capture is disabled', 409, 'disabled', false)
    const dir = join(dataDir, 'perceptions', sessionId)
    await mkdir(dir, { recursive: true })
    const frames = await Promise.all(entry.frames.map(async ({ bytes, capturedAt }, index) => {
      const path = join(dir, `frame-${index}.jpg`)
      await writeFile(path, bytes)
      return { path, bytes: bytes.length, capturedAt, contentType: 'image/jpeg' }
    }))
    const audio = entry.invalidAudio || !entry.audio.bytes ? null : await writeRecording(dir, 'audio.wav', entry.audio)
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

  async function captureRoomAudio(body, signal) {
    const { deviceId, seconds, roomPcmClock } = body ?? {}
    const clocked = roomPcmClock === true
    const maxSeconds = clocked ? MAX_CLOCKED_ROOM_SECONDS : MAX_SENSE_SECONDS
    if (!body || Object.keys(body).length !== (clocked ? 3 : 2) || !name(deviceId)
      || (roomPcmClock !== undefined && !clocked) || !Number.isInteger(seconds) || seconds < 2 || seconds > maxSeconds) {
      throw new GatewayError(`Expected an exact ESP32 device ID and 2–${maxSeconds} seconds`, 400, 'invalid', false)
    }
    const session = roomAudioSession(deviceId, clocked)
    const { entry, result, sessionId, startedAt } = await captureSense(session, 0, seconds, true, { signal, roomPcmClock: clocked })
    const endedAt = new Date().toISOString()
    checkRoomAudioSession(session, result)
    const clock = entry.audio.clock
    if (result.status !== 'ok' || entry.invalidAudio || (clocked && !clock) || entry.audio.bytes !== seconds * PCM_BYTES_PER_SECOND
      || endedAt < startedAt) {
      throw new GatewayError('ESP32 returned incomplete room audio')
    }
    if (clocked) {
      const reportedStart = Date.parse(endedAt) - seconds * 1_000
      const slack = reportedStart - Date.parse(startedAt)
      if (slack < -150 || slack > 2_500) throw new GatewayError('ESP32 room audio elapsed time was inconsistent')
      const wav = wavFromPcm(Buffer.concat(entry.audio.chunks, entry.audio.bytes))
      return { wav, sessionId, startedAt: new Date(reportedStart).toISOString(), endedAt, clock }
    }
    const wav = wavFromPcm(Buffer.concat(entry.audio.chunks, entry.audio.bytes))
    return { wav, sessionId, startedAt, endedAt }
  }

  function roomAudioSession(deviceId, clocked) {
    const session = getActive(deviceId)
    if (session.deviceId !== deviceId) {
      throw new GatewayError('Room audio requires the exact ESP32 device ID', 400, 'invalid', false)
    }
    if (!session.autonomous) throw new GatewayError('ESP32 autonomous capture is disabled', 409, 'disabled', false)
    if (clocked && session.capabilities.roomPcmClock !== true) {
      throw new GatewayError('ESP32 does not support clocked room audio', 409, 'unsupported', false)
    }
    return session
  }

  function checkRoomAudioSession(session, result) {
    if (closing || board !== session || session.socket.readyState !== WebSocket.OPEN || result.status === 'offline') {
      throw new GatewayError('ESP32 disconnected during room audio capture', 503, 'offline')
    }
    if (!session.autonomous || result.status === 'disabled') {
      throw new GatewayError('ESP32 autonomous capture is disabled', 409, 'disabled', false)
    }
  }

  async function streamRoomAudio(body, res, signal) {
    const { deviceId, seconds } = body ?? {}
    if (!body || Object.keys(body).length !== 2 || !name(deviceId)
      || !Number.isInteger(seconds) || seconds < 2 || seconds > MAX_CLOCKED_ROOM_SECONDS) {
      throw new GatewayError('Expected an exact ESP32 device ID and 2–24 seconds', 400, 'invalid', false)
    }
    const session = roomAudioSession(deviceId, true)
    const buffer = Buffer.allocUnsafe(ROOM_STREAM_BLOCK_BYTES)
    let buffered = 0
    let emittedSamples = 0
    let capturedAt
    let firstSample

    function emitBlock(sessionId) {
      if (signal.aborted || res.destroyed || res.writableLength > 0) {
        throw new GatewayError('Room audio client cannot receive the next block')
      }
      const blockSamples = buffered / 2
      const startsAt = capturedAt + emittedSamples * 1_000 / SAMPLE_RATE
      const endsAt = startsAt + blockSamples * 1_000 / SAMPLE_RATE
      if (endsAt > Date.now()) throw new GatewayError('ESP32 room audio elapsed time was inconsistent')
      if (!res.headersSent) {
        res.writeHead(200, {
          'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-kairos-device-id': deviceId,
        })
      }
      const start = firstSample + BigInt(emittedSamples)
      res.write(JSON.stringify({
        type: 'block',
        externalId: sessionId + ':' + emittedSamples,
        continuityId: sessionId,
        capturedFrom: new Date(startsAt).toISOString(),
        capturedTo: new Date(endsAt).toISOString(),
        firstSample: start.toString(),
        nextSample: (start + BigInt(blockSamples)).toString(),
        wav: wavFromPcm(buffer.subarray(0, buffered)).toString('base64'),
      }) + '\n')
      emittedSamples += blockSamples
      buffered = 0
    }

    const { entry, result, sessionId } = await captureSense(session, 0, seconds, true, {
      signal, roomPcmClock: true,
      consumeRoomPcm(pcm, clock, captureId) {
        if (capturedAt === undefined) {
          capturedAt = Date.now() - Math.ceil(pcm.length * 1_000 / PCM_BYTES_PER_SECOND) - ROOM_STREAM_CLOCK_LAG_MS
          firstSample = clock.firstSample
        }
        let offset = 0
        while (offset < pcm.length) {
          const written = pcm.copy(buffer, buffered, offset, offset + buffer.length - buffered)
          offset += written
          buffered += written
          if (buffered === buffer.length) emitBlock(captureId)
        }
      },
    })
    checkRoomAudioSession(session, result)
    if (result.status !== 'ok' || entry.invalidAudio || !entry.audio.clock || entry.audio.bytes !== seconds * PCM_BYTES_PER_SECOND) {
      throw new GatewayError('ESP32 returned incomplete room audio')
    }
    if (buffered) emitBlock(sessionId)
    res.end('{"type":"done"}\n')
  }

  async function captureVisionFrames(body, signal) {
    const { deviceId, frames } = body
    if (!name(deviceId) || Object.keys(body).length !== (frames === undefined ? 1 : 2)
      || (frames !== undefined && frames !== 2 && frames !== 3)) {
      throw new GatewayError('Expected an exact ESP32 device ID and optional burst of 2 or 3 frames', 400, 'invalid', false)
    }
    const frameCount = frames ?? 1
    const session = getActive(deviceId)
    if (session.deviceId !== deviceId) {
      throw new GatewayError('Vision frame capture requires the exact ESP32 device ID', 400, 'invalid', false)
    }
    if (!session.autonomous) throw new GatewayError('ESP32 autonomous capture is disabled', 409, 'disabled', false)
    const { entry, result, sessionId } = await captureSense(session, frameCount, 0, true, { signal, exactFrames: true })
    if (closing || board !== session || session.socket.readyState !== WebSocket.OPEN || result.status === 'offline') {
      throw new GatewayError('ESP32 disconnected during vision capture', 503, 'offline')
    }
    if (!session.autonomous || result.status === 'disabled') {
      throw new GatewayError('ESP32 autonomous capture is disabled', 409, 'disabled', false)
    }
    if (signal.aborted || result.status === 'interrupted') {
      throw new GatewayError('ESP32 capture was canceled', 409, 'interrupted', false)
    }
    if (result.status !== 'ok' || entry.invalidFrame || entry.invalidAudio || entry.audio.bytes || entry.frames.length !== frameCount
      || entry.frames.some(({ capturedAt }, index) => index > 0 && capturedAt <= entry.frames[index - 1].capturedAt)) {
      throw new GatewayError(frameCount === 1 ? 'ESP32 returned an incomplete vision frame' : 'ESP32 returned an incomplete vision burst')
    }
    return { frames: entry.frames, sessionId }
  }

  function assertPlaybackCurrent(session, body) {
    if (board !== session || session.socket.readyState !== WebSocket.OPEN) throw new GatewayError('ESP32 is offline', 503, 'offline')
    if (body.turnId && session.turnId !== body.turnId) throw new GatewayError('speech turn is stale', 409, 'stale', false)
    if (body.expiresAt && Number.isFinite(Date.parse(body.expiresAt)) && Date.parse(body.expiresAt) <= Date.now()) {
      throw new GatewayError('playback expired', 409, 'stale', false)
    }
    if (session.speech) throw new GatewayError('ESP32 is listening', 503)
    if (body.localRoomRecall === true && !session.autonomous) {
      throw new GatewayError('ESP32 autonomous playback is disabled', 409, 'disabled', false)
    }
  }

  async function verifyPlayback(deliveryId, deviceId, proof, signal, timeoutMs = PLAYBACK_CHECK_TIMEOUT_MS) {
    if (!playbackCheckUrl) {
      throw new PlaybackAuthorizationError('Playback authorization is unavailable', 503, 'offline')
    }
    let response
    try {
      response = await fetch(playbackCheckUrl, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-kairos-token': token },
        body: JSON.stringify({ id: deliveryId, deviceId, proof }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      })
    } catch {
      throw new PlaybackAuthorizationError('Playback authorization is unavailable', 503, 'offline')
    }
    void response.body?.cancel().catch(() => {})
    if (response.status !== 204) {
      if (response.status >= 500) throw new PlaybackAuthorizationError('Playback authorization is unavailable', 503, 'offline')
      throw new PlaybackAuthorizationError('Playback authorization is no longer valid', 409, 'stale', false)
    }
  }

  async function watchPlaybackAuthorization(session, body, entry, signal) {
    const expiresAt = Date.parse(body.expiresAt)
    const remaining = () => Number.isFinite(expiresAt) ? expiresAt - Date.now() : Infinity
    const stillPlaying = () => !signal.aborted && session.pending.get(entry.id) === entry
    let nextCheck = performance.now() + PLAYBACK_RECHECK_INTERVAL_MS
    try {
      while (stillPlaying()) {
        const wait = Math.min(Math.ceil(nextCheck - performance.now()), remaining())
        if (wait > 0) await delay(wait, undefined, { signal })
        if (!stillPlaying()) return
        if (remaining() <= 0 || (body.localRoomRecall === true && !session.autonomous)) break
        nextCheck = performance.now() + PLAYBACK_RECHECK_INTERVAL_MS
        const timeout = Math.min(PLAYBACK_RECHECK_TIMEOUT_MS, remaining())
        if (timeout <= 0) break
        await verifyPlayback(entry.deliveryId, session.deviceId, body.roomPlaybackCheck, signal, timeout)
      }
    } catch {
      // A rejection or an unavailable verifier ends the current guarded playback.
    }
    if (!stillPlaying()) return
    entry.finish({ status: 'interrupted', error: 'Playback authorization expired or changed' })
    void send(session.socket, { type: 'cancel', id: entry.id }).catch(() => {})
  }

  async function play(session, body, deliveryId, ledger) {
    assertPlaybackCurrent(session, body)
    const abort = new AbortController()
    const active = { abort }
    session.play = active
    let dispatched = false
    let ledgerOwned = false
    let codec
    const synthesisStarted = performance.now()
    const traceSynthesis = (backend, stage) => trace(`play.synthesis.${stage}`, {
      id: deliveryId, deviceId: session.deviceId, backend, elapsedMs: Math.round(performance.now() - synthesisStarted),
    })

    async function start(backend, chunks, timeoutMs) {
      const frames = playbackFrames(chunks, backend === 'qwen' ? STREAM_START_BYTES : AUDIO_FRAME_BYTES)
      try {
        const first = (await frames.next()).value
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
        assertPlaybackCurrent(session, body)
        if (chunks.errored) throw chunks.errored
        if (session.opus) {
          codec = createOpus()
          codec.setBitrate(24_000)
        }
        if (body.roomPlaybackCheck !== undefined) {
          await verifyPlayback(deliveryId, session.deviceId, body.roomPlaybackCheck, abort.signal)
          assertPlaybackCurrent(session, body)
          if (abort.signal.aborted) throw new PlaybackAuthorizationError('Playback authorization is unavailable', 503, 'offline')
          if (chunks.errored) throw chunks.errored
        }
        traceSynthesis(backend, 'ready')
        const id = allocateId()
        const entry = createPending(session, id, 'play', timeoutMs, {
          deliveryId, synthesisStarted, samplesSent: 0, framesSent: 0, endSent: false,
        })
        const stillPlaying = () => session.pending.has(id) && !abort.signal.aborted
        dispatched = true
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
        const authorization = body.roomPlaybackCheck !== undefined
          ? watchPlaybackAuthorization(session, body, entry, abort.signal) : undefined
        const result = await entry.promise
        abort.abort()
        await Promise.all([transmitting, authorization])
        await writeFile(ledger, JSON.stringify(result))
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
      if (qwenTts && body.localRoomRecall !== true) {
        let stream
        try {
          stream = qwenRealtimeTts(body.text, qwenTts, {
            signal: abort.signal, sampleRate: SAMPLE_RATE, maxBytes: MAX_PLAY_BYTES,
            onComplete: () => traceSynthesis('qwen', 'completed'),
          })
          return await start('qwen', stream, MAX_PLAY_BYTES / PCM_BYTES_PER_SECOND * 1000 + 9000)
        } catch (error) {
          if (dispatched || abort.signal.aborted || error instanceof PlaybackAuthorizationError) throw error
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
      if (!dispatched) throw error
      trace('play.failed', { id: deliveryId, deviceId: session.deviceId, error: String(error) })
      return { status: 'uncertain', error: 'could not confirm actual playback' }
    } finally {
      abort.abort()
      codec?.delete()
      if (session.play === active) session.play = undefined
      if (ledgerOwned && !dispatched) await rm(ledger, { force: true })
    }
  }

  async function say(body) {
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!text || text.length > 600) throw new GatewayError('expected 1–600 text characters', 400, 'invalid', false)
    const proof = body.roomPlaybackCheck
    const requestedDevice = body.deviceId ?? body.device
    if (proof !== undefined && (typeof proof !== 'string' || !playbackProof.test(proof)
      || typeof body.id !== 'string' || !body.id || body.id.length > 512 || !name(requestedDevice))) {
      throw new GatewayError('Invalid playback authorization request', 400, 'invalid', false)
    }
    const deliveryId = typeof body.id === 'string' && body.id.length > 0 && body.id.length <= 512 ? body.id : randomUUID()
    const ledger = join(ledgerDir, `${createHash('sha256').update(deliveryId).digest('hex')}.json`)
    const existing = inFlight.get(deliveryId)
    if (existing) {
      if ((proof !== undefined || existing.proof !== undefined)
        && (proof !== existing.proof || text !== existing.text || requestedDevice !== existing.device)) {
        throw new GatewayError('Playback authorization request does not match the pending request', 409, 'stale', false)
      }
      return { ...await existing.promise, id: deliveryId }
    }
    const request = (async () => {
      try {
        const receipt = await readFile(ledger, 'utf8')
        try { return JSON.parse(receipt) } catch { return { status: 'uncertain' } }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      const session = getActive(requestedDevice)
      if (proof !== undefined && requestedDevice !== session.deviceId) {
        throw new GatewayError('Playback authorization requires the exact ESP32 device', 409, 'stale', false)
      }
      if (session.play) throw new GatewayError('ESP32 playback is busy', 503)
      return play(session, { ...body, text }, deliveryId, ledger)
    })()
    inFlight.set(deliveryId, { promise: request, proof, text, device: requestedDevice })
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
          connected, autonomous: connected && board.autonomous,
          ...(connected ? { deviceId: board.deviceId, bootId: board.bootId, opus: board.opus, ...board.capabilities } : {}),
        })
        return
      }
      if (req.method === 'POST' && req.url === '/say') {
        const body = await requestBody(req)
        if (typeof body.id === 'string' && body.id.startsWith('kairos-room-recall:')) {
          throw new GatewayError('Use the room memory playback endpoint', 400, 'invalid', false)
        }
        const result = await say({ ...body, localRoomRecall: false })
        const ok = result.status === 'played' || result.status === 'interrupted'
        json(res, ok ? 200 : 502, {
          ...(ok ? result : { ...result, status: result.status === 'offline' ? 'offline' : 'failed' }),
          ok, ...(!ok ? { error: result.error ?? 'ESP32 playback was not confirmed', retryable: false } : {}),
        })
        return
      }
      if (roomAudio === true && req.method === 'POST' && req.url === '/say/room-memory') {
        if (!lengthSafeEqual(req.headers['x-kairos-token'] ?? '', token)) {
          req.resume()
          throw new GatewayError('Unauthorized', 401, 'unauthorized', false)
        }
        const { id, device, text, expiresAt, roomPlaybackCheck } = await requestBody(req)
        if (typeof id !== 'string' || !/^kairos-room-recall:[a-f0-9]{64}$/u.test(id)
          || typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) {
          throw new GatewayError('Invalid room memory playback request', 400, 'invalid', false)
        }
        if (!name(device) || device !== board?.deviceId || !board?.autonomous) {
          throw new GatewayError('Room memory requires the exact active room board', 409, 'disabled', false)
        }
        const result = await say({ id, device, text, expiresAt, roomPlaybackCheck, localRoomRecall: true })
        const played = result.status === 'played'
        json(res, played ? 200 : 502, { ...result, ok: played, ...(!played && { retryable: false }) })
        return
      }
      const roomPath = req.method === 'GET' ? req.url.split('?', 1)[0] : req.url
      if (roomAudio === true && ['GET', 'POST'].includes(req.method)
        && ['/sense/room-audio', '/sense/room-audio-stream'].includes(roomPath)) {
        if (!lengthSafeEqual(req.headers.authorization ?? '', `Bearer ${token}`)) {
          req.resume()
          throw new GatewayError('Unauthorized', 401, 'unauthorized', false)
        }
        if (req.method === 'GET') {
          req.resume()
          const query = new URL(req.url, 'http://127.0.0.1').searchParams
          const deviceId = query.get('deviceId')
          const streamAudio = roomPath === '/sense/room-audio-stream'
          const clock = query.get('roomPcmClock')
          const clockRequested = !streamAudio && clock === 'true'
          if (!name(deviceId) || (clock !== null && !clockRequested) || query.size !== 1 + Number(clockRequested)) {
            throw new GatewayError('Expected an exact ESP32 device ID and optional roomPcmClock=true', 400, 'invalid', false)
          }
          if (board?.socket.readyState === WebSocket.OPEN && deviceId !== board.deviceId) {
            throw new GatewayError('The connected ESP32 differs from the requested room device', 409, 'different_device', false)
          }
          const session = roomAudioSession(deviceId, streamAudio || clockRequested)
          if (session.capabilities.audio !== true) {
            throw new GatewayError('ESP32 did not advertise room audio', 409, 'audio_unavailable', false)
          }
          res.setHeader('cache-control', 'no-store')
          json(res, 200, { deviceId: session.deviceId, roomPcmClock: session.capabilities.roomPcmClock === true, streamAudio })
          return
        }
        const abort = new AbortController()
        const cancel = () => abort.abort()
        res.once('close', cancel)
        try {
          const body = await requestBody(req)
          if (roomPath === '/sense/room-audio-stream') {
            try {
              await streamRoomAudio(body, res, abort.signal)
            } catch (error) {
              if (!res.headersSent) throw error
              if (!res.destroyed) res.end()
            }
            return
          }
          const capture = await captureRoomAudio(body, abort.signal)
          if (res.destroyed) return
          res.writeHead(200, {
            'content-type': 'audio/wav',
            'content-length': capture.wav.length,
            'cache-control': 'no-store',
            'x-kairos-source-event-id': capture.sessionId,
            'x-kairos-captured-from': capture.startedAt,
            'x-kairos-captured-to': capture.endedAt,
            'x-kairos-device-id': body.deviceId,
            ...(capture.clock && {
              'x-kairos-pcm-epoch': capture.clock.epoch.toString(),
              'x-kairos-pcm-first-sample': capture.clock.firstSample.toString(),
              'x-kairos-pcm-next-sample': capture.clock.nextSample.toString(),
            }),
          })
          res.end(capture.wav)
        } finally {
          res.off('close', cancel)
        }
        return
      }
      if (req.method === 'POST' && req.url === '/sense/vision-frame') {
        if (!lengthSafeEqual(req.headers.authorization ?? '', `Bearer ${token}`)) {
          req.resume()
          throw new GatewayError('Unauthorized', 401, 'unauthorized', false)
        }
        const abort = new AbortController()
        const cancel = () => abort.abort()
        res.once('close', cancel)
        try {
          const body = await requestBody(req)
          const capture = await captureVisionFrames(body, abort.signal)
          if (res.destroyed) return
          const first = capture.frames[0]
          const burst = capture.frames.length > 1
          const bytes = burst ? Buffer.from(JSON.stringify({
            frames: capture.frames.map(({ capturedAt, bytes }) => ({ capturedAt, jpegBase64: bytes.toString('base64') })),
          })) : first.bytes
          res.writeHead(200, {
            'content-type': burst ? 'application/json' : 'image/jpeg',
            'content-length': bytes.length,
            'cache-control': 'no-store',
            'x-kairos-source-event-id': capture.sessionId,
            'x-kairos-captured-from': first.capturedAt,
            ...(burst && { 'x-kairos-captured-to': capture.frames.at(-1).capturedAt }),
            'x-kairos-device-id': body.deviceId,
          })
          res.end(bytes)
        } finally {
          res.off('close', cancel)
        }
        return
      }
      if (req.method === 'POST' && req.url === '/sense/vision') {
        const body = await requestBody(req)
        const deviceId = body.deviceId ?? body.device
        if (!name(deviceId) || deviceId === 'local' || deviceId === 'kairos-szpi') {
          throw new GatewayError('Scheduled vision requires the exact device ID', 400, 'failed', false)
        }
        json(res, 200, await sense(body, 1, 0, true))
        return
      }
      if (req.method === 'POST' && req.url === '/sense') {
        json(res, 200, await sense(await requestBody(req), 5, 5))
        return
      }
      if ((req.method === 'GET' || req.method === 'POST') && ['/snapshot', '/camera/snapshot'].includes(req.url)) {
        const result = await sense(req.method === 'POST' ? await requestBody(req) : {}, 1, 0)
        if (!result.frames[0]) throw new GatewayError(result.error ?? 'ESP32 returned no frame')
        json(res, 200, result.frames[0])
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
      if (known && error.result === 'capture_busy') res.setHeader('x-kairos-capture-busy', '1')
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

async function main() {
  const { values } = parseArgs({ options: {
    host: { type: 'string' }, port: { type: 'string' }, 'ws-port': { type: 'string' },
    'data-dir': { type: 'string' }, 'token-file': { type: 'string' },
    'room-audio': { type: 'boolean' },
    'tls-key-file': { type: 'string' }, 'tls-cert-file': { type: 'string' },
    'utterance-url': { type: 'string' },
    'tts-backend': { type: 'string', default: 'windows' },
    'qwen-tts-region': { type: 'string', default: 'beijing' },
    'qwen-tts-voice': { type: 'string', default: 'Cherry' },
  } })
  const certFile = values['tls-cert-file']
  const keyFile = values['tls-key-file']
  if (Boolean(certFile) !== Boolean(keyFile)) throw new Error('Both TLS key and certificate files are required')
  const tokenFile = values['token-file']
  const backend = values['tts-backend']
  if (!['windows', 'qwen'].includes(backend)) throw new Error('TTS backend must be windows or qwen')
  const gateway = await createDeviceGateway({
    host: values.host, port: Number(values.port ?? 8790), wsPort: Number(values['ws-port'] ?? 8791),
    dataDir: values['data-dir'] ?? process.env.KAIROS_DATA_DIR ?? 'data',
    token: tokenFile ? (await readFile(tokenFile, 'utf8')).replace(/^\uFEFF/, '').trim() : process.env.KAIROS_DEVICE_GATEWAY_TOKEN,
    tls: certFile ? { cert: await readFile(certFile), key: await readFile(keyFile) } : undefined,
    utteranceUrl: values['utterance-url'],
    roomAudio: values['room-audio'],
    qwenTts: backend === 'qwen' ? {
      url: qwenTtsUrl(values['qwen-tts-region']),
      voice: values['qwen-tts-voice'],
      apiKey: process.env.KAIROS_TTS_API_KEY,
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
