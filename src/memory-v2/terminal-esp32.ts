import { playOnEsp32 } from '../esp32-kind.ts'
import type { NoticeAction } from './runtime.ts'

export const ESP32_NOTICE_CHANNEL = 'esp32'
const gatewayWindowMs = 90_000
const actionId = /^kairos-v2:[a-f0-9]{64}$/u
const deviceId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u

export interface Esp32NoticeRoute {
  /** The board's reported ID, as registered for this action's scope and recipient. */
  deviceId: string
  bridgeUrl?: string
  token?: string
  expiresAt?: number
  playbackCheck?(deadline: number): { proof: string; dispose(): void }
}

export type Esp32NoticeResult = 'sent' | 'gone' | 'unknown'

export interface Esp32NoticeOptions {
  /** Resolve the approved scope and recipient using trusted route configuration. */
  resolveRoute(action: NoticeAction): Esp32NoticeRoute | undefined
  now?(): number
  play?: typeof playOnEsp32
}

/** Do not mark a reminder delivered until the gateway confirms the board played it. */
export function createEsp32NoticeTransport(options: Esp32NoticeOptions): (action: NoticeAction) => Promise<Esp32NoticeResult> {
  const now = options.now ?? Date.now
  const play = options.play ?? playOnEsp32
  return async action => {
    if (action.channel !== ESP32_NOTICE_CHANNEL || !actionId.test(action.id) || action.report) return 'gone'
    const text = action.text.trim()
    if (!text || text.length > 600) return 'gone'

    const at = now()
    const route = options.resolveRoute(action)
    if (!route || !deviceId.test(route.deviceId) || route.deviceId === 'local' || route.deviceId === 'kairos-szpi') {
      // The gateway treats "local" and "kairos-szpi" as fallback aliases.
      return 'gone'
    }
    const deadline = Math.min(action.expiresAt ?? Infinity, route.expiresAt ?? Infinity, at + gatewayWindowMs)
    if (!Number.isSafeInteger(deadline) || deadline <= at) return 'gone'

    const check = route.playbackCheck?.(deadline)
    try {
      const result = await play({
        id: action.id,
        device: route.deviceId,
        text,
        expiresAt: new Date(deadline).toISOString(),
        ...(check && { roomPlaybackCheck: check.proof }),
      }, { bridgeUrl: route.bridgeUrl, token: route.token })
      switch (result.status) {
        case 'played': return 'sent'
        case 'disabled':
        case 'expired':
        case 'stale': return 'gone'
        case 'offline':
          // The gateway sets retryable=false after the board may already have played audio.
          return result.retryable === false ? 'unknown' : 'gone'
        case 'interrupted':
        case 'failed':
          return 'unknown'
      }
    } catch {
      // Loss of the HTTP response does not establish whether playback occurred.
      return 'unknown'
    } finally {
      check?.dispose()
    }
  }
}
