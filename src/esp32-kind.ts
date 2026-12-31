import { z } from 'zod'
import type { ChannelLink, OutboundMessage, SourceChannel, SourceKindLike } from './contracts.ts'

export const ESP32_KIND = 'kairos-esp32'
export const ESP32_HEALTH = 'kairos-esp32'
/** Default local command endpoint used by Kairos. */
export const ESP32_SEND_URL = 'http://127.0.0.1:8796/say'

/** Resolves the active ESP32 gateway /say endpoint from address metadata or process env before falling back to 8796. */
export function resolveEsp32SendUrl(addressBridgeUrl?: string): string {
  if (typeof addressBridgeUrl === 'string' && addressBridgeUrl.trim() !== '') {
    return addressBridgeUrl.trim()
  }
  const envUrl = process.env.KAIROS_ESP32_BRIDGE_URL?.trim()
  if (envUrl) return envUrl
  const envPort = process.env.KAIROS_ESP32_BRIDGE_PORT?.trim()
  if (envPort) return `http://127.0.0.1:${envPort}/say`
  return ESP32_SEND_URL
}

const esp32Schema = z.object({
  bridgeUrl: z.string().url().default(ESP32_SEND_URL).describe('ESP32 bridge 的 /say 地址'),
  device: z.string().default('lckfb-szpi').describe('默认设备名'),
}).strict()

export type Esp32Config = z.infer<typeof esp32Schema> & Record<string, unknown>

export interface Esp32Say {
  id: string
  text: string
  device?: string
  display?: string
  turnId?: string
  expiresAt?: string
  requireAutonomous?: boolean
}

export type Esp32PlaybackStatus = 'played' | 'interrupted' | 'disabled' | 'offline' | 'uncertain' | 'expired' | 'stale' | 'failed'
// Only the gateway's explicit refusal *before* sending play is safe to reschedule.
export class Esp32BusyBeforePlayback extends Error {}

interface BridgeOptions {
  bridgeUrl?: string
  token?: string
}

export interface Esp32Health {
  connected: boolean
  videoDisabled?: boolean
  camera?: boolean
  frameAt?: string
  omniReady?: boolean
  studyVersion?: string
  autonomous: boolean
  deviceId?: string
  observationEpoch?: string
  observationProtocol?: number
  observationIsolated?: boolean
  foregroundBusy?: boolean
}

export interface Esp32MemoryFrame {
  bytes: Buffer
  contentType: string
  capturedAt: string
  deviceId?: string
}

function bridgeEndpoint(path: string, bridgeUrl?: string): string {
  return resolveEsp32SendUrl(bridgeUrl).replace(/\/say$/, path)
}

function bridgeHeaders(token: string | undefined): Record<string, string> {
  return { 'content-type': 'application/json', ...(token === undefined ? {} : { 'x-kairos-token': token }) }
}

export async function readEsp32Health(options: BridgeOptions & { signal?: AbortSignal } = {}): Promise<Esp32Health> {
  const timeout = AbortSignal.timeout(3_000)
  const response = await fetch(bridgeEndpoint('/health', options.bridgeUrl), {
    headers: bridgeHeaders(options.token),
    signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]),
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
): Promise<{ status: Esp32PlaybackStatus; detail?: string; retryable?: boolean; systemCancelled?: boolean }> {
  if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= Date.now()) return { status: 'expired' }
  const path = input.requireAutonomous ? '/say/autonomous' : '/say'
  const response = await fetch(bridgeEndpoint(path, options.bridgeUrl), {
    method: 'POST',
    headers: bridgeHeaders(options.token),
    body: JSON.stringify(input),
    // A long, segmented narration is one delivery. Wait for its final receipt.
    signal: AbortSignal.timeout(300_000),
  })
  const raw = await response.text()
  let body: { status?: string; detail?: string; error?: string; retryable?: boolean; systemCancelled?: boolean } | undefined
  try { body = JSON.parse(raw) as typeof body } catch { /* proxy errors need not be JSON */ }
  const detail = body?.detail ?? body?.error
  if (response.status === 503 && body?.status === 'busy' && body.retryable === true)
    throw new Esp32BusyBeforePlayback('ESP32 busy before playback')
  switch (body?.status) {
    case 'played':
      if (response.ok) return { status: 'played' }
      break
    case 'interrupted':
    case 'revoked':
    case 'disabled':
    case 'offline':
    case 'uncertain':
    case 'expired':
    case 'stale':
    case 'failed':
      return {
        status: body.status === 'revoked' ? 'disabled' : body.status,
        ...(body.status === 'interrupted' && body.systemCancelled === true ? { systemCancelled: true } : {}),
        ...(typeof detail === 'string' ? { detail } : {}),
        ...(typeof body.retryable === 'boolean' ? { retryable: body.retryable } : {}),
      }
  }
  if (response.status === 400 || response.status === 404) return { status: 'stale' }
  if (!response.ok) throw new Error(`ESP32 bridge send failed: ${response.status} ${raw}`)
  throw new Error('ESP32 gateway did not return a playback result')
}

/** Capture a single JPEG frame in memory without writing temporary disk files. */
export async function captureFrameOnEsp32(
  options: BridgeOptions & { device?: string; signal?: AbortSignal; requireAutonomous?: boolean; fresh?: boolean } = {},
): Promise<Esp32MemoryFrame | 'busy' | 'gone'> {
  const timeout = AbortSignal.timeout(8_000)
  const response = await fetch(bridgeEndpoint('/camera/frame', options.bridgeUrl), {
    method: 'POST',
    headers: bridgeHeaders(options.token),
    body: JSON.stringify({ deviceId: options.device, requireAutonomous: options.requireAutonomous, fresh: options.fresh }),
    signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]),
  })
  if (response.status === 409 || response.status === 503) return 'busy'
  if (response.status === 400 || response.status === 404) return 'gone'
  if (!response.ok) throw new Error(`ESP32 frame capture failed: ${response.status} ${await response.text()}`)
  const body = await response.json() as { base64?: unknown; contentType?: unknown; capturedAt?: unknown; deviceId?: unknown }
  if (typeof body.base64 !== 'string' || body.base64.length === 0) {
    throw new Error('ESP32 frame capture returned an invalid payload')
  }
  return {
    bytes: Buffer.from(body.base64, 'base64'),
    contentType: typeof body.contentType === 'string' ? body.contentType : 'image/jpeg',
    capturedAt: typeof body.capturedAt === 'string' && Number.isFinite(Date.parse(body.capturedAt))
      ? body.capturedAt
      : new Date().toISOString(),
    ...(typeof body.deviceId === 'string' ? { deviceId: body.deviceId } : {}),
  }
}

const channel: SourceChannel<Esp32Config> = {
  allowed(address) {
    // A missing device selects the gateway default.
    return (address.requireAutonomous === undefined || address.requireAutonomous === 'true')
      && (typeof address.bridgeUrl !== 'string' || address.bridgeUrl.length > 0)
  },
  async send(_host, message: OutboundMessage, receipt) {
    const address = message.channel.address
    const device = address.device
    const bridgeUrl = address.bridgeUrl
    const sayInput: Esp32Say = {
      id: message.id,
      text: message.text,
      ...(device === undefined ? {} : { device }),
      ...(address.turnId === undefined ? {} : { turnId: address.turnId }),
      ...(address.expiresAt === undefined ? {} : { expiresAt: address.expiresAt }),
      ...(address.requireAutonomous === 'true' ? { requireAutonomous: true } : {}),
    }
    const bridgeOpts: BridgeOptions = {
      ...(bridgeUrl === undefined ? {} : { bridgeUrl }),
      ...(address.token !== undefined ? { token: address.token }
        : address.requireAutonomous === 'true' && process.env.KAIROS_DEVICE_GATEWAY_TOKEN !== undefined
          ? { token: process.env.KAIROS_DEVICE_GATEWAY_TOKEN } : {}),
    }
    const result = await playOnEsp32(sayInput, bridgeOpts)
    receipt?.(result.systemCancelled ? 'cancelled' : result.status)
    if (result.status === 'played') return 'sent'
    if (result.retryable !== false && (result.status === 'failed' || (result.status === 'offline' && sayInput.turnId === undefined))) {
      throw new Error(`ESP32 playback ${result.status}${result.detail === undefined ? '' : `: ${result.detail}`}`)
    }
    return 'gone'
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
      hint: { zh: '默认 http://127.0.0.1:8796/say。', en: 'Defaults to http://127.0.0.1:8796/say.' },
      type: 'text',
    },
    {
      key: 'device',
      label: { zh: '默认设备', en: 'Default device' },
      hint: { zh: '板卡上报的设备名。', en: 'Device name reported by the board.' },
      type: 'text',
      advanced: true,
    },
  ],
  health: [ESP32_HEALTH],
  scope: () => ({ listened: true, observed: false, row: 'voice' }),
  channel,
}
