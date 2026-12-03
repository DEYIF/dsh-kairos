import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { DeviceApiHost } from '../device-api.ts'
import { boundedJson } from './control.ts'

const requestSchema = z.strictObject({
  id: z.string().regex(/^kairos-(?:v2|room-recall):[a-f0-9]{64}$/u),
  deviceId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u),
  proof: z.string().regex(/^[a-f0-9]{64}$/u),
})

type PlaybackRequest = z.output<typeof requestSchema>

interface PendingPlayback extends Omit<PlaybackRequest, 'proof'> {
  expiresAt: number
  allowed(now: number): boolean
}

export class Esp32PlaybackChecks {
  private readonly pending = new Map<string, PendingPlayback>()

  register(playback: PendingPlayback): { proof: string; dispose(): void } {
    const proof = randomBytes(32).toString('hex')
    this.pending.set(proof, playback)
    return { proof, dispose: () => { this.pending.delete(proof) } }
  }

  check({ proof, id, deviceId }: PlaybackRequest, now: number): boolean {
    const playback = this.pending.get(proof)
    if (!playback || playback.id !== id || playback.deviceId !== deviceId) return false
    let allowed = false
    try {
      allowed = now < playback.expiresAt && playback.allowed(now)
      return allowed
    } finally {
      if (!allowed) this.pending.delete(proof)
    }
  }
}

export function registerEsp32PlaybackCheck(web: DeviceApiHost, token: string, checks: Esp32PlaybackChecks): () => void {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  const expected = digest(token)
  return web.register({
    kind: 'exact', path: '/kairos/api/memory-v2/esp32-playback-check',
    async handler(request, response) {
      const send = (status: number) => { response.writeHead(status, { 'cache-control': 'no-store' }).end() }
      const supplied = request.headers['x-kairos-token']
      if (typeof supplied !== 'string' || !timingSafeEqual(expected, digest(supplied))) return send(401)
      if (request.method !== 'POST') return send(405)
      let playback: PlaybackRequest
      try { playback = requestSchema.parse(await boundedJson(request, 1024)) }
      catch { return send(400) }
      try { return send(checks.check(playback, Date.now()) ? 204 : 403) }
      catch { return send(503) }
    },
  })
}
