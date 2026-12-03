import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { createRoomSpeakerMatcher } from './room-speaker-embedding.mjs'
import { createRoomSpeakerCapture } from './room-speaker-capture.mjs'
import { createRoomTurnSegmenter } from './room-audio-turns.mjs'

const maxWavBytes = 2 * 1024 * 1024
const maxCheckBytes = 4096
const tokenFormat = /^kairos-src-[A-Za-z0-9_-]{43}$/u
const gatewayTokenFormat = /^[!-~]{1,512}$/u
const deviceIdFormat = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const key = z.string().regex(/^[!-~]{1,200}$/u)
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u)
const captureTime = z.iso.datetime({ offset: true })
const eventMetadata = z.strictObject({
  externalId: key,
  capturedFrom: captureTime,
  capturedTo: captureTime,
  conversationId: key.optional(),
  previousExternalId: key.optional(),
}).refine(event => {
  const from = Date.parse(event.capturedFrom)
  const to = Date.parse(event.capturedTo)
  return from >= 0 && to > from && to - from <= 30_000 && to <= Date.now()
    && (event.previousExternalId === undefined || Boolean(event.conversationId && event.previousExternalId !== event.externalId))
})
const turnInput = eventMetadata.safeExtend({ wavPath: z.string().min(1).max(500) })
const speakerConfig = z.strictObject({
  version: z.literal(1),
  baseUrl: z.string().url().default('http://127.0.0.1:3183'),
  runtimePath: z.string().min(1),
  modelPath: z.string().min(1),
  modelSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  minScore: z.number().min(0).max(1).optional(),
  minMargin: z.number().min(0).max(1).optional(),
  people: z.array(z.strictObject({
    speakerId: key,
    tokenEnv: envName,
    samples: z.array(z.string().min(1).max(500)).min(2).max(12),
  })).min(1).max(12),
  gateway: z.strictObject({
    url: z.string().url(),
    deviceId: key,
    tokenEnv: envName,
    captureSpeakerId: key,
    seconds: z.number().int().min(2).max(24).default(4),
    intervalMs: z.number().int().min(2000).max(120_000).default(7000),
    segmentTurns: z.boolean().default(false),
    continuousAudio: z.boolean().default(false),
    streamAudio: z.boolean().default(false),
  }).refine(config => config.continuousAudio ? config.segmentTurns : config.seconds <= 8 && !config.streamAudio).optional(),
}).refine(config => new Set(config.people.map(person => person.speakerId)).size === config.people.length
  && new Set(config.people.map(person => person.tokenEnv.toUpperCase())).size === config.people.length)

function sourceEndpoint(baseUrl, path, label) {
  let base
  try { base = new URL(baseUrl) } catch { throw new Error(`Configure a valid ${label} URL`) }
  const isLocalHttp = base.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)
  if ((!isLocalHttp && base.protocol !== 'https:') || base.username || base.password
    || base.pathname !== '/' || base.search || base.hash) {
    throw new Error(`${label} URL must be an HTTPS or loopback HTTP origin`)
  }
  return new URL(path, base).href
}

function roomAudioUrl(baseUrl) {
  return sourceEndpoint(baseUrl, '/kairos/api/memory-v2/room-audio', 'Kairos room source')
}

async function readCheck(url, fetchImpl, headers = {}, readStatuses = [200]) {
  try {
    const response = await fetchImpl(url, { method: 'GET', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(5_000), headers: { accept: 'application/json', ...headers } })
    if (!readStatuses.includes(response.status) || !response.body || Number(response.headers.get('content-length')) > maxCheckBytes) {
      await response.body?.cancel().catch(() => {})
      return { status: response.status }
    }
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > maxCheckBytes) return { status: response.status }
      chunks.push(chunk)
    }
    return { status: response.status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return { status: 0 }
  }
}

async function checkRoomCredential(endpoint, deviceId, token, fetchImpl) {
  if (!token) return 'credential_missing'
  if (typeof token !== 'string' || !tokenFormat.test(token)) return 'credential_invalid'
  const { status, body } = await readCheck(endpoint, fetchImpl, { 'x-kairos-source-token': token })
  if (status === 401) return 'credential_rejected'
  if (status === 403) return 'permission_denied'
  if (typeof body?.endpointId !== 'string' || Object.keys(body).length !== 1) return 'unavailable'
  return body.endpointId === deviceId ? 'authorized' : 'different_room'
}

async function checkRoomGateway(gateway, token, fetchImpl) {
  const unchecked = status => ({ status, credential: 'unchecked' })
  if (!deviceIdFormat.test(gateway.deviceId) || (gateway.streamAudio && !gateway.continuousAudio)) {
    return unchecked('configuration_invalid')
  }
  if (!token) return { status: 'unavailable', credential: 'missing' }
  if (typeof token !== 'string' || !gatewayTokenFormat.test(token)) return { status: 'unavailable', credential: 'invalid' }
  const streamAudio = gateway.streamAudio === true
  const path = streamAudio ? '/sense/room-audio-stream' : '/sense/room-audio'
  let endpoint
  try { endpoint = new URL(sourceEndpoint(gateway.url, path, 'Room gateway')) }
  catch { return unchecked('configuration_invalid') }
  endpoint.searchParams.set('deviceId', gateway.deviceId)
  if (gateway.continuousAudio && !streamAudio) endpoint.searchParams.set('roomPcmClock', 'true')
  const { status, body } = await readCheck(endpoint.href, fetchImpl, { authorization: 'Bearer ' + token }, [200, 409, 503])
  if (status === 401) return { status: 'unavailable', credential: 'rejected' }
  if (status === 404) return unchecked('room_audio_disabled')
  if (status === 503 && body?.status === 'offline') return { status: 'device_disconnected', credential: 'authorized' }
  if (status === 409) {
    const statuses = new Map([
      ['different_device', 'different_device'],
      ['disabled', 'autonomous_disabled'],
      ['audio_unavailable', 'audio_unavailable'],
      ['unsupported', 'clock_unavailable'],
    ])
    const state = statuses.get(body?.status)
    if (state) return { status: state, credential: 'authorized' }
  }
  if (status !== 200 || typeof body?.deviceId !== 'string' || typeof body.roomPcmClock !== 'boolean'
    || body.streamAudio !== streamAudio || Object.keys(body).length !== 3) return unchecked('unavailable')
  if (body.deviceId !== gateway.deviceId) return { status: 'different_device', credential: 'authorized' }
  if (gateway.continuousAudio && !body.roomPcmClock) return { status: 'clock_unavailable', credential: 'authorized' }
  return { status: 'ready', credential: 'authorized' }
}

/** Check the room authorization and advertised gateway state without submitting or acquiring audio. */
export async function checkRoomSpeakerSetup({ baseUrl, gateway, people }, tokenFor, gatewayToken, fetchImpl = fetch) {
  if (!gateway) return { ready: false, gateway: { status: 'not_configured' }, speakers: [] }
  const endpoint = roomAudioUrl(baseUrl)
  const [gatewayCheck, speakers] = await Promise.all([
    checkRoomGateway(gateway, gatewayToken, fetchImpl),
    Promise.all(people.map(async ({ speakerId }) => ({
      speakerId, status: await checkRoomCredential(endpoint, gateway.deviceId, tokenFor(speakerId), fetchImpl),
    }))),
  ])
  const captureSpeakerConfigured = speakers.some(({ speakerId }) => speakerId === gateway.captureSpeakerId)
  return { ready: gatewayCheck.status === 'ready' && captureSpeakerConfigured
    && speakers.every(speaker => speaker.status === 'authorized'),
    gateway: { ...gatewayCheck, captureSpeakerConfigured }, speakers }
}

/** The enrolled match controls credential selection. The caller supplies only source time and audio. */
export function createRoomSpeakerSource({ baseUrl, matchSpeaker, tokenFor, fetchImpl = fetch }) {
  const endpoint = roomAudioUrl(baseUrl)
  if (typeof matchSpeaker !== 'function' || typeof tokenFor !== 'function') throw new Error('Configure speaker matching and credential lookup')
  return {
    async submit({ wav, ...metadata }, { signal, verifySubclips = false } = {}) {
      const parsed = eventMetadata.safeParse(metadata)
      if (!parsed.success) throw new Error('Invalid room audio event metadata')
      if (!(wav instanceof Uint8Array) || wav.byteLength < 44 || wav.byteLength > maxWavBytes) {
        throw new Error('Expected a WAV clip of at most 2 MiB')
      }
      const bytes = Buffer.from(wav)
      let match
      try { match = matchSpeaker(bytes, { verifySubclips }) } catch { throw new Error('Local speaker matching failed') }
      if (!match) return { status: 'unattributed' }
      let token
      try { token = tokenFor(match.speakerId) } catch { throw new Error('Room source credential is unavailable') }
      if (typeof token !== 'string' || !tokenFormat.test(token)) throw new Error('Room source credential is unavailable')
      const { externalId, capturedFrom, capturedTo, conversationId, previousExternalId } = parsed.data
      const headers = {
        'content-type': 'audio/wav', 'x-kairos-source-token': token, 'x-kairos-source-event-id': externalId,
        'x-kairos-captured-from': capturedFrom, 'x-kairos-captured-to': capturedTo,
        ...(conversationId && { 'x-kairos-conversation-id': conversationId }),
        ...(previousExternalId && { 'x-kairos-previous-event-id': previousExternalId }),
      }
      let response
      try {
        const timeout = AbortSignal.timeout(70_000)
        response = await fetchImpl(endpoint, { method: 'POST', headers, body: bytes, redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
      } catch { throw new Error('Kairos room audio request failed') }
      if (response.status !== 202) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Kairos room audio returned HTTP ${response.status}`)
      }
      let result
      try { result = await response.json() } catch { throw new Error('Invalid Kairos room audio response') }
      if (typeof result?.queued !== 'boolean') throw new Error('Invalid Kairos room audio response')
      return { status: result.queued ? 'queued' : 'quiet', speakerId: match.speakerId }
    },
  }
}

async function readLocalFile(path, limit) {
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1 || info.size > limit) throw new Error('Invalid local input size')
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new Error('Local input changed while reading')
    return bytes.subarray(0, offset)
  } finally { await file.close() }
}

async function loadConfig(path) {
  try {
    const bytes = await readLocalFile(path, 128 * 1024)
    return speakerConfig.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  } catch { throw new Error('Invalid room speaker source configuration') }
}

async function verifyModel(path, expected) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  if (digest.digest('hex') !== expected) throw new Error('Room speaker model checksum mismatch')
}

async function runCapture(config, source, tokenFor, until) {
  const endsAt = captureTime.safeParse(until).success ? Date.parse(until) : NaN
  const gateway = config.gateway
  if (!gateway || !(endsAt > Date.now())) throw new Error('Device sampling needs gateway configuration and a future --until timestamp')
  const capture = createRoomSpeakerCapture({ baseUrl: config.baseUrl, gatewayUrl: gateway.url, deviceId: gateway.deviceId,
    gatewayToken: process.env[gateway.tokenEnv], captureToken: tokenFor(gateway.captureSpeakerId), seconds: gateway.seconds, source,
    continuousAudio: gateway.continuousAudio, streamAudio: gateway.streamAudio,
    segmenter: gateway.segmentTurns ? createRoomTurnSegmenter() : undefined })
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once('SIGINT', cancel)
  try {
    while (endsAt - Date.now() >= gateway.seconds * 1000 && !controller.signal.aborted) {
      const start = Date.now()
      const remaining = Math.min(endsAt - start, 90_000)
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(remaining)])
      try {
        console.log(JSON.stringify(await capture.sample({ signal })))
      } catch (error) {
        if (controller.signal.aborted || Date.now() >= endsAt) break
        throw error
      }
      const finishedAt = Date.now()
      const nextAt = Math.max(start + gateway.intervalMs, finishedAt + 500)
      const wait = Math.min(endsAt, nextAt) - finishedAt
      if (wait > 0) await delay(wait, undefined, { signal: controller.signal })
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally { process.off('SIGINT', cancel) }
}

async function loadMatcher(config, directory) {
  const modelPath = resolve(directory, config.modelPath)
  if (config.modelSha256) await verifyModel(modelPath, config.modelSha256)
  const enrollments = []
  for (const person of config.people) {
    const clips = []
    for (const sample of person.samples) {
      try { clips.push(await readLocalFile(resolve(directory, sample), maxWavBytes)) }
      catch { throw new Error('Could not read a room speaker enrollment clip') }
    }
    enrollments.push({ speakerId: person.speakerId, clips })
  }
  return createRoomSpeakerMatcher({ modelPath, runtimePath: resolve(directory, config.runtimePath), enrollments,
    minScore: config.minScore, minMargin: config.minMargin })
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, capture: { type: 'boolean' },
    until: { type: 'string' }, check: { type: 'boolean' } } })
  if (!values.config || (values.capture !== true && values.until) || (values.check && values.capture)) {
    throw new Error('Supply --config and use stdin, --capture with --until, or --check')
  }
  const path = resolve(values.config)
  let config
  let matchSpeaker
  let configured = false
  try {
    config = await loadConfig(path)
    roomAudioUrl(config.baseUrl)
    configured = true
    matchSpeaker = await loadMatcher(config, dirname(path))
  } catch (error) {
    if (!values.check) throw error
    process.exitCode = 1
    console.log(JSON.stringify({ ready: false, localEnrollment: configured ? 'unavailable' : 'configuration_invalid' }))
    return
  }
  const credentialNames = new Map(config.people.map(person => [person.speakerId, person.tokenEnv]))
  const tokenFor = speakerId => process.env[credentialNames.get(speakerId)]
  if (values.check) {
    const result = await checkRoomSpeakerSetup(config, tokenFor, config.gateway && process.env[config.gateway.tokenEnv])
    console.log(JSON.stringify({ localEnrollment: 'ready', ...result }))
    if (!result.ready) process.exitCode = 1
    return
  }
  const connector = createRoomSpeakerSource({ baseUrl: config.baseUrl, matchSpeaker, tokenFor })
  if (values.capture) return runCapture(config, connector, tokenFor, values.until)

  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue
    let input
    try {
      if (line.length > 8192) throw new Error('Input too long')
      input = turnInput.parse(JSON.parse(line))
    } catch {
      console.log(JSON.stringify({ status: 'error', error: 'Invalid room audio stream record' }))
      continue
    }
    const { wavPath, ...event } = input
    try {
      const wav = await readLocalFile(resolve(directory, wavPath), maxWavBytes)
      console.log(JSON.stringify({ externalId: event.externalId, ...await connector.submit({ wav, ...event }) }))
    } catch {
      console.log(JSON.stringify({ externalId: event.externalId, status: 'error', error: 'Room audio submission failed' }))
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Room speaker source failed')
    process.exitCode = 1
  })
}
