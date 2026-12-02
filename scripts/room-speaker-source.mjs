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
const tokenFormat = /^kairos-src-[A-Za-z0-9_-]{43}$/u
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

function roomAudioUrl(baseUrl) {
  let base
  try { base = new URL(baseUrl) } catch { throw new Error('Configure a valid Kairos room source URL') }
  const isLocalHttp = base.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)
  if ((!isLocalHttp && base.protocol !== 'https:') || base.username || base.password
    || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('Kairos room source URL must be an HTTPS or loopback HTTP origin')
  }
  return new URL('/kairos/api/memory-v2/room-audio', base).href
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

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, capture: { type: 'boolean' }, until: { type: 'string' } } })
  if (!values.config || (values.capture !== true && values.until)) {
    throw new Error('Supply --config and send room turns on stdin, or use --capture with --until')
  }
  const path = resolve(values.config)
  const directory = dirname(path)
  const config = await loadConfig(path)
  roomAudioUrl(config.baseUrl)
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
  const matchSpeaker = createRoomSpeakerMatcher({ modelPath, runtimePath: resolve(directory, config.runtimePath), enrollments,
    minScore: config.minScore, minMargin: config.minMargin })
  const credentialNames = new Map(config.people.map(person => [person.speakerId, person.tokenEnv]))
  const tokenFor = speakerId => process.env[credentialNames.get(speakerId)]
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
