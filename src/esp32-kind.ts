import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { ChannelLink, OutboundMessage, SourceChannel, SourceKindLike } from './contracts.ts'

export const ESP32_KIND = 'kairos-esp32'
export const ESP32_HEALTH = 'kairos-esp32'
/** Local command endpoint used by Kairos. */
export const ESP32_SEND_URL = 'http://127.0.0.1:8790/say'

function configuredBridgeUrl(): string {
  return process.env.KAIROS_ESP32_BRIDGE_URL?.trim() || ESP32_SEND_URL
}

const esp32Schema = z.object({
  bridgeUrl: z.string().url().default(configuredBridgeUrl).describe('ESP32 bridge 的 /say 地址'),
  device: z.string().default('kairos-szpi').describe('默认设备名；保存在事实 channel 里可覆盖'),
}).strict()
const MAX_SCHEDULED_JPEG_BYTES = 256 * 1024
const MAX_SCHEDULED_JPEG_BASE64 = Math.ceil(MAX_SCHEDULED_JPEG_BYTES / 3) * 4
export const SCHEDULED_VISION_TIMEOUT_MS = 30_000

export type Esp32Config = z.infer<typeof esp32Schema> & Record<string, unknown>

export interface Esp32Say {
  id: string
  text: string
  device?: string
  display?: string
  turnId?: string
  expiresAt?: string
  roomPlaybackCheck?: string
}

export type Esp32PlaybackStatus = 'played' | 'interrupted' | 'disabled' | 'offline' | 'expired' | 'stale' | 'failed'
export type Esp32SenseStatus = 'ok' | 'partial' | 'no_content' | 'failed' | 'disabled' | 'offline' | 'interrupted'

interface BridgeOptions {
  bridgeUrl?: string
  token?: string
  localRoomRecall?: boolean
}

export interface Esp32Health {
  connected: boolean
  autonomous: boolean
  deviceId?: string
}

export interface Esp32Snapshot {
  path: string
  bytes: number
  contentType: string
  /** Bridge heuristic: a tiny JPEG usually means the lens is covered or the sensor has no light. */
  likelyBlank?: boolean
  hint?: string
}

export interface Esp32Listen {
  path: string
  bytes: number
  audioBytes: number
  durationMs: number
  sampleRate: number
}

export interface Esp32SenseFrame {
  path: string
  bytes: number
  contentType: string
  capturedAt: string
  likelyBlank: boolean
}

export interface Esp32Sense {
  sessionId: string
  dir: string
  startedAt: string
  endedAt: string
  status: Esp32SenseStatus
  device?: string
  frames: Esp32SenseFrame[]
  audio: Esp32Listen | null
  error?: string
}

function bridgeEndpoint(path: string, bridgeUrl = configuredBridgeUrl()): string {
  return bridgeUrl.replace(/\/say$/, path)
}

function bridgeHeaders(token: string | undefined): Record<string, string> {
  return { 'content-type': 'application/json', ...(token === undefined ? {} : { 'x-kairos-token': token }) }
}

export interface Esp32VisionFrame {
  sessionId: string
  capturedAt: string
  deviceId: string
  bytes: Uint8Array
}

interface ScheduledVisionOptions extends BridgeOptions {
  deviceId: string
  signal?: AbortSignal
  current?(): boolean
}

export interface Esp32VisionBurst {
  sessionId: string
  deviceId: string
  frames: Pick<Esp32VisionFrame, 'capturedAt' | 'bytes'>[]
}

async function requestScheduledVision(options: ScheduledVisionOptions, frames?: number): Promise<Response | undefined> {
  if (!options.token || options.signal?.aborted) return
  const requestTimeout = AbortSignal.timeout(SCHEDULED_VISION_TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([requestTimeout, options.signal]) : requestTimeout
  try {
    while (!signal.aborted && options.current?.() !== false) {
      const response = await fetch(bridgeEndpoint('/sense/vision-frame', options.bridgeUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token}` },
        body: JSON.stringify({ deviceId: options.deviceId, ...(frames !== undefined && { frames }) }),
        redirect: 'error', signal,
      })
      if (response.ok) return response
      await response.body?.cancel().catch(() => {})
      if (response.status === 503 && response.headers.get('x-kairos-capture-busy') === '1' && options.current) {
        await delay(250, undefined, { signal })
        continue
      }
      if ([404, 409, 502, 503].includes(response.status)) return
      throw new Error(`ESP32 scheduled vision HTTP ${response.status}`)
    }
  } catch (error) {
    if (signal.aborted) return
    throw error
  }
}

async function readScheduledVisionBytes(body: ReadableStream<Uint8Array>, length: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(length)
  const reader = body.getReader()
  let offset = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      if (offset + part.value.length > length) throw new Error('ESP32 scheduled vision frame exceeds its declared length')
      bytes.set(part.value, offset)
      offset += part.value.length
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  if (offset !== length) throw new Error('ESP32 scheduled vision frame is incomplete')
  return bytes
}

function isScheduledJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes.length <= MAX_SCHEDULED_JPEG_BYTES && bytes[0] === 0xff && bytes[1] === 0xd8
    && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9
}

/** Receives a bounded frame from the scheduled vision route without a local media file. */
export async function captureEsp32VisionFrame(options: ScheduledVisionOptions): Promise<Esp32VisionFrame | undefined> {
  const response = await requestScheduledVision(options)
  if (!response) return
  const sessionId = response.headers.get('x-kairos-source-event-id')
  const capturedAt = response.headers.get('x-kairos-captured-from')
  const deviceId = response.headers.get('x-kairos-device-id')
  const length = Number(response.headers.get('content-length'))
  if (!sessionId || sessionId.length > 200 || !capturedAt || deviceId !== options.deviceId
    || response.headers.get('content-type') !== 'image/jpeg' || !response.body
    || !Number.isSafeInteger(length) || length < 4 || length > MAX_SCHEDULED_JPEG_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw new Error('ESP32 scheduled vision frame metadata is invalid')
  }
  const bytes = await readScheduledVisionBytes(response.body, length)
  if (!isScheduledJpeg(bytes)) throw new Error('ESP32 scheduled vision frame is incomplete')
  return { sessionId, capturedAt, deviceId, bytes }
}

const burstPayload = z.strictObject({ frames: z.array(z.strictObject({
  capturedAt: z.iso.datetime({ offset: true }), jpegBase64: z.base64().max(MAX_SCHEDULED_JPEG_BASE64),
})).min(2).max(3) })

/** A burst is accepted only as one complete response from the enrolled device and session. */
export async function captureEsp32VisionFrames(options: ScheduledVisionOptions & { frameCount: number }): Promise<Esp32VisionBurst | undefined> {
  const { frameCount } = options
  if (frameCount !== 2 && frameCount !== 3) throw new RangeError('ESP32 scheduled vision requires two or three frames')
  const response = await requestScheduledVision(options, frameCount)
  if (!response) return
  const sessionId = response.headers.get('x-kairos-source-event-id')
  const deviceId = response.headers.get('x-kairos-device-id')
  const from = response.headers.get('x-kairos-captured-from')
  const to = response.headers.get('x-kairos-captured-to')
  const length = Number(response.headers.get('content-length'))
  if (!sessionId || sessionId.length > 200 || !from || !to || deviceId !== options.deviceId
    || response.headers.get('content-type')?.split(';')[0] !== 'application/json' || !response.body
    || !Number.isSafeInteger(length) || length < 1 || length > frameCount * (MAX_SCHEDULED_JPEG_BASE64 + 192)) {
    await response.body?.cancel().catch(() => {})
    throw new Error('ESP32 scheduled vision burst metadata is invalid')
  }
  const body = await readScheduledVisionBytes(response.body, length)
  const { frames } = burstPayload.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)))
  if (frames.length !== frameCount || frames[0]?.capturedAt !== from || frames.at(-1)?.capturedAt !== to) {
    throw new Error('ESP32 scheduled vision burst is incomplete')
  }
  let previous = -Infinity
  const decoded = frames.map(({ capturedAt, jpegBase64 }) => {
    const timestamp = Date.parse(capturedAt)
    const bytes = Buffer.from(jpegBase64, 'base64')
    if (!Number.isFinite(timestamp) || timestamp <= previous || !isScheduledJpeg(bytes)) {
      throw new Error('ESP32 scheduled vision burst frame is invalid')
    }
    previous = timestamp
    return { capturedAt, bytes }
  })
  return { sessionId, deviceId, frames: decoded }
}

export async function readEsp32Health(options: BridgeOptions = {}): Promise<Esp32Health> {
  const response = await fetch(bridgeEndpoint('/health', options.bridgeUrl), {
    headers: bridgeHeaders(options.token),
    signal: AbortSignal.timeout(3_000),
  })
  if (!response.ok) throw new Error(`ESP32 gateway health HTTP ${response.status}`)
  const body = await response.json() as Partial<Esp32Health>
  if (typeof body?.connected !== 'boolean' || typeof body.autonomous !== 'boolean') {
    throw new Error('ESP32 gateway health payload is missing device state')
  }
  return body as Esp32Health
}

/** Wait for the device's playback result, including an intentional interruption. */
export async function playOnEsp32(
  input: Esp32Say,
  options: BridgeOptions = {},
): Promise<{ status: Esp32PlaybackStatus; detail?: string; retryable?: boolean }> {
  if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= Date.now()) return { status: 'expired' }
  let endpoint = bridgeEndpoint('/say', options.bridgeUrl)
  if (options.localRoomRecall) {
    const local = new URL(endpoint)
    if (local.protocol !== 'http:' || local.hostname !== '127.0.0.1' || local.pathname !== '/say'
      || local.username || local.password || local.search || local.hash || !options.token) return { status: 'disabled' }
    local.pathname = '/say/room-memory'
    endpoint = local.href
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    ...((options.localRoomRecall || input.roomPlaybackCheck) && { redirect: 'error' }),
    headers: bridgeHeaders(options.token),
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(90_000),
  })
  const raw = await response.text()
  let body: { status?: string; detail?: string; error?: string; retryable?: boolean } | undefined
  try { body = JSON.parse(raw) as typeof body } catch { /* proxy errors need not be JSON */ }
  const detail = body?.detail ?? body?.error
  switch (body?.status) {
    case 'played':
      if (response.ok) return { status: 'played' }
      break
    case 'interrupted':
    case 'disabled':
    case 'offline':
    case 'expired':
    case 'stale':
    case 'failed':
      return {
        status: body.status,
        ...(typeof detail === 'string' ? { detail } : {}),
        ...(typeof body.retryable === 'boolean' ? { retryable: body.retryable } : {}),
      }
  }
  if (response.status === 400 || response.status === 404) return { status: 'stale' }
  if (!response.ok) throw new Error(`ESP32 bridge send failed: ${response.status} ${raw}`)
  throw new Error('ESP32 gateway did not return a playback result')
}

export async function sayOnEsp32(input: Esp32Say, options: BridgeOptions = {}): Promise<'sent' | 'gone'> {
  const result = await playOnEsp32(input, options)
  if (result.status === 'played') return 'sent'
  if (result.retryable !== false && (result.status === 'failed' || (result.status === 'offline' && input.turnId === undefined))) {
    throw new Error(`ESP32 playback ${result.status}${result.detail === undefined ? '' : `: ${result.detail}`}`)
  }
  return 'gone'
}

/** Ask the bridge for one camera frame; the bridge owns the device URL and local file. */
export async function snapshotOnEsp32(
  options: { bridgeUrl?: string; token?: string } = {},
): Promise<Esp32Snapshot | 'gone'> {
  const base = options.bridgeUrl ?? configuredBridgeUrl()
  const url = base.replace(/\/say$/, '/camera/snapshot')
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.token === undefined ? {} : { 'x-kairos-token': options.token }),
    },
    body: '{}',
    signal: AbortSignal.timeout(20_000),
  })
  if (response.status === 400 || response.status === 404) return 'gone'
  if (!response.ok) throw new Error(`ESP32 camera snapshot failed: ${response.status} ${await response.text()}`)
  const body = await response.json() as Partial<Esp32Snapshot>
  if (typeof body.path !== 'string' || typeof body.bytes !== 'number') {
    throw new Error('ESP32 camera snapshot returned an invalid payload')
  }
  return {
    path: body.path,
    bytes: body.bytes,
    contentType: typeof body.contentType === 'string' ? body.contentType : 'image/jpeg',
    ...(typeof body.likelyBlank === 'boolean' ? { likelyBlank: body.likelyBlank } : {}),
    ...(typeof body.hint === 'string' ? { hint: body.hint } : {}),
  }
}

/** Ask the bridge to trigger the device's one-shot listen button and save WAV. */
export async function listenOnEsp32(
  options: { bridgeUrl?: string; token?: string } = {},
): Promise<Esp32Listen | 'gone'> {
  const base = options.bridgeUrl ?? configuredBridgeUrl()
  const url = base.replace(/\/say$/, '/listen')
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.token === undefined ? {} : { 'x-kairos-token': options.token }),
    },
    body: '{}',
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status === 400 || response.status === 404) return 'gone'
  if (!response.ok) throw new Error(`ESP32 listen failed: ${response.status} ${await response.text()}`)
  const body = await response.json() as Partial<Esp32Listen>
  if (
    typeof body.path !== 'string'
    || typeof body.bytes !== 'number'
    || typeof body.audioBytes !== 'number'
    || typeof body.durationMs !== 'number'
    || typeof body.sampleRate !== 'number'
  ) {
    throw new Error('ESP32 listen returned an invalid payload')
  }
  return {
    path: body.path,
    bytes: body.bytes,
    audioBytes: body.audioBytes,
    durationMs: body.durationMs,
    sampleRate: body.sampleRate,
  }
}

/** One bounded Sense window: five frames and one short audio clip, captured by the bridge. */
export async function senseOnEsp32(
  options: BridgeOptions & { device?: string; id?: string; captureMode?: 'scheduled-vision' } = {},
): Promise<Esp32Sense | 'gone'> {
  const endpoint = options.captureMode === 'scheduled-vision' ? '/sense/vision' : '/sense'
  const response = await fetch(bridgeEndpoint(endpoint, options.bridgeUrl), {
    method: 'POST',
    headers: bridgeHeaders(options.token),
    body: JSON.stringify({ device: options.device, id: options.id }),
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status === 400 || response.status === 404) return 'gone'
  const body = await response.json() as Partial<Esp32Sense> & { deviceId?: string }
  const device = body.deviceId ?? body.device ?? options.device
  const status = body.status
  if (status === 'offline' || status === 'disabled' || status === 'interrupted') {
    const now = new Date().toISOString()
    return {
      sessionId: body.sessionId ?? options.id ?? `sense-${Date.now()}`,
      dir: body.dir ?? '',
      startedAt: body.startedAt ?? now,
      endedAt: body.endedAt ?? now,
      status,
      frames: [],
      audio: null,
      ...(typeof device === 'string' ? { device } : {}),
      ...(typeof body.error === 'string' ? { error: body.error } : {}),
    }
  }
  if (!response.ok) throw new Error(`ESP32 sense failed: ${response.status} ${body.error ?? ''}`.trim())
  if (
    typeof body.sessionId !== 'string'
    || typeof body.startedAt !== 'string'
    || typeof body.endedAt !== 'string'
    || !Array.isArray(body.frames)
    || (body.audio !== null && typeof body.audio !== 'object')
  ) {
    throw new Error('ESP32 sense returned an invalid payload')
  }
  const frames = body.frames.map(frame => ({
    path: String((frame as Partial<Esp32SenseFrame>).path ?? ''),
    bytes: Number((frame as Partial<Esp32SenseFrame>).bytes ?? 0),
    contentType: String((frame as Partial<Esp32SenseFrame>).contentType ?? 'image/jpeg'),
    capturedAt: String((frame as Partial<Esp32SenseFrame>).capturedAt
      ?? (options.captureMode === 'scheduled-vision' ? '' : body.startedAt)),
    likelyBlank: (frame as Partial<Esp32SenseFrame>).likelyBlank === true,
  })).filter(frame => frame.path.length > 0)
  return {
    sessionId: body.sessionId,
    dir: String(body.dir ?? ''),
    startedAt: body.startedAt,
    endedAt: body.endedAt,
    status: status === 'ok' || status === 'partial' || status === 'no_content' ? status : 'failed',
    ...(typeof device === 'string' ? { device } : {}),
    ...(typeof body.error === 'string' ? { error: body.error } : {}),
    frames,
    audio: body.audio === null || body.audio === undefined
      ? null
      : {
        path: String(body.audio.path ?? ''),
        bytes: Number(body.audio.bytes ?? 0),
        audioBytes: Number(body.audio.audioBytes ?? 0),
        durationMs: Number(body.audio.durationMs ?? 0),
        sampleRate: Number(body.audio.sampleRate ?? 16000),
      },
  }
}

const channel: SourceChannel<Esp32Config> = {
  allowed(address) {
    // The channel is explicit on the fact; a missing device means "use bridge default".
    return typeof address.bridgeUrl !== 'string' || address.bridgeUrl.length > 0
  },
  async send(_host, message: OutboundMessage) {
    const address = message.channel.address
    const device = address.device
    const bridgeUrl = address.bridgeUrl
    return sayOnEsp32(
      {
        id: message.id,
        text: message.text,
        ...(device === undefined ? {} : { device }),
        ...(address.turnId === undefined ? {} : { turnId: address.turnId }),
        ...(address.expiresAt === undefined ? {} : { expiresAt: address.expiresAt }),
      },
      {
        ...(bridgeUrl === undefined ? {} : { bridgeUrl }),
        ...(address.token === undefined ? {} : { token: address.token }),
      },
    )
  },
  link(): ChannelLink {
    return { url: '', label: { zh: 'ESP32 音箱', en: 'ESP32 speaker' } }
  },
}

/**
 * An output-only Source. It does not listen to chat and has no inbound trigger;
 * its only job is to make `channel: { source: 'kairos-esp32' }` dispatch to the
 * speaker/display bridge. M1a deliberately does not make the device a memory
 * source: users must opt in by giving a fact this channel.
 */
export const esp32Kind: SourceKindLike<Esp32Config> = {
  kind: ESP32_KIND,
  title: { zh: 'ESP32 输出', en: 'ESP32 output' },
  description: {
    zh: '把主动提醒或选定的结果发到 ESP32 的扬声器和屏幕；它不是持续感知输入，也不会自动写记忆。',
    en: 'Sends selected notifications/results to the ESP32 speaker and display. It is not a continuous sensory source and never writes memory by itself.',
  },
  schema: esp32Schema,
  fields: [
    {
      key: 'bridgeUrl',
      label: { zh: '桥接地址', en: 'Bridge URL' },
      hint: { zh: '默认 http://127.0.0.1:8790/say。', en: 'Defaults to http://127.0.0.1:8790/say.' },
      type: 'text',
    },
    {
      key: 'device',
      label: { zh: '默认设备', en: 'Default device' },
      hint: { zh: 'ESPHome 设备名或局域网地址。', en: 'ESPHome device name or LAN address.' },
      type: 'text',
      advanced: true,
    },
  ],
  health: [ESP32_HEALTH],
  channel,
}

export function createEsp32Kind(allowDelivery: (message: OutboundMessage) => boolean): SourceKindLike<Esp32Config> {
  return { ...esp32Kind, channel: { ...channel,
    async send(host, message) {
      return allowDelivery(message) ? channel.send(host, message) : 'gone'
    },
  } }
}
