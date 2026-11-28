import { z } from 'zod'
import type { ChannelLink, OutboundMessage, SourceChannel, SourceKindLike } from './contracts.ts'

export const ESP32_KIND = 'kairos-esp32'
export const ESP32_HEALTH = 'kairos-esp32'
/** Loopback endpoint exposed by scripts/esp32-bridge.py. */
export const ESP32_SEND_URL = 'http://127.0.0.1:8790/say'

const esp32Schema = z.object({
  bridgeUrl: z.string().url().default(ESP32_SEND_URL).describe('ESP32 bridge 的 /say 地址'),
  device: z.string().default('kairos-szpi').describe('默认设备名；保存在事实 channel 里可覆盖'),
}).strict()

export type Esp32Config = z.infer<typeof esp32Schema> & Record<string, unknown>

export interface Esp32Say {
  id: string
  text: string
  device?: string
  display?: string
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
  status: 'ok' | 'partial' | 'no_content'
  frames: Esp32SenseFrame[]
  audio: Esp32Listen | null
}

/**
 * Sends one announcement to the ESP32 bridge. The bridge renders TTS and calls
 * the ESPHome native API; this function only knows the HTTP contract, so it is
 * also usable from tests without a board.
 */
export async function sayOnEsp32(
  input: Esp32Say,
  options: { bridgeUrl?: string; token?: string } = {},
): Promise<'sent' | 'gone'> {
  const url = options.bridgeUrl ?? ESP32_SEND_URL
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.token === undefined ? {} : { 'x-kairos-token': options.token }),
    },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(20_000),
  })
  if (response.status === 400 || response.status === 404) return 'gone'
  if (!response.ok) throw new Error(`ESP32 bridge send failed: ${response.status} ${await response.text()}`)
  return 'sent'
}

/** Ask the bridge for one camera frame; the bridge owns the device URL and local file. */
export async function snapshotOnEsp32(
  options: { bridgeUrl?: string; token?: string } = {},
): Promise<Esp32Snapshot | 'gone'> {
  const base = options.bridgeUrl ?? ESP32_SEND_URL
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
  const base = options.bridgeUrl ?? ESP32_SEND_URL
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
  options: { bridgeUrl?: string; token?: string } = {},
): Promise<Esp32Sense | 'gone'> {
  const base = options.bridgeUrl ?? ESP32_SEND_URL
  const url = base.replace(/\/say$/, '/sense')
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
  if (!response.ok) throw new Error(`ESP32 sense failed: ${response.status} ${await response.text()}`)
  const body = await response.json() as Partial<Esp32Sense>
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
    capturedAt: String((frame as Partial<Esp32SenseFrame>).capturedAt ?? body.startedAt),
    likelyBlank: (frame as Partial<Esp32SenseFrame>).likelyBlank === true,
  })).filter(frame => frame.path.length > 0)
  if (frames.length === 0) throw new Error('ESP32 sense returned no frames')
  return {
    sessionId: body.sessionId,
    dir: String(body.dir ?? ''),
    startedAt: body.startedAt,
    endedAt: body.endedAt,
    status: body.status === 'ok' || body.status === 'partial' || body.status === 'no_content'
      ? body.status
      : 'partial',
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
