import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RuntimeLike } from './contracts.ts'
import { esp32UtteranceSchema, type Esp32UtteranceInput } from './esp32-voice.ts'

const DEVICE_UTTERANCE_PATH = '/kairos/api/esp32/utterance'
const DEVICE_BARGE_IN_PATH = '/kairos/api/esp32/barge-in'
const MAX_BODY_BYTES = 8 * 1024

export interface DeviceEventOptions {
  utterance?: (input: Esp32UtteranceInput) => Promise<{ status: string; observationId?: string; releaseTurn?: boolean }>
  bargeIn?: (input: { deviceId: string; playbackId?: string; reason?: string; at?: string }) => void | Promise<void>
  gatewayToken?: string
}

/** The exact webServer route form that owns arbitrary HTTP methods, including POST. */
export interface DeviceApiHost {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) throw new Error('body too large')
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {}
  response.headers.forEach((value, key) => { headers[key] = value })
  res.writeHead(response.status, headers)
  res.end(Buffer.from(await response.arrayBuffer()))
}

function authorized(req: IncomingMessage, expected: string | undefined): boolean {
  const supplied = req.headers['x-kairos-token'] ?? req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1]
  if (typeof supplied !== 'string' || !expected) return false
  const actualBytes = Buffer.from(supplied)
  const expectedBytes = Buffer.from(expected)
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes)
}

/** DSH exact routes support POST and forward authenticated ESP32 gateway signals. */
export function registerDeviceApi(
  webServer: DeviceApiHost,
  _host: RuntimeLike,
  options: DeviceEventOptions = {},
): () => void {
  const bargeIn = options.bargeIn
  const disposeBargeIn = bargeIn === undefined ? undefined : webServer.register({
    kind: 'exact',
    path: DEVICE_BARGE_IN_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        await writeResponse(res, json({ error: 'method not allowed' }, 405))
        return
      }
      if (!authorized(req, options.gatewayToken)) {
        await writeResponse(res, json({ error: 'unauthorized device gateway' }, 401))
        return
      }
      try {
        const body = await readBody(req) as { deviceId?: unknown; playbackId?: unknown; reason?: unknown; at?: unknown } | null
        if (typeof body?.deviceId !== 'string' || body.deviceId.trim() === '') {
          await writeResponse(res, json({ error: 'invalid deviceId' }, 400))
          return
        }
        await bargeIn({
          deviceId: body.deviceId,
          ...(typeof body.playbackId === 'string' ? { playbackId: body.playbackId } : {}),
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
          ...(typeof body.at === 'string' ? { at: body.at } : {}),
        })
        await writeResponse(res, json({ ok: true }))
      } catch (error) {
        await writeResponse(res, json({ error: error instanceof Error ? error.message : String(error) }, 400))
      }
    },
  })
  const utterance = options.utterance
  if (utterance === undefined) return () => {
    disposeBargeIn?.()
  }
  const disposeUtterance = webServer.register({
    kind: 'exact',
    path: DEVICE_UTTERANCE_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        await writeResponse(res, json({ error: 'method not allowed' }, 405))
        return
      }
      if (!authorized(req, options.gatewayToken)) {
        await writeResponse(res, json({ error: 'unauthorized device gateway' }, 401))
        return
      }
      let body: unknown
      try {
        body = await readBody(req, 32 * 1024)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await writeResponse(res, json({ error: message }, message === 'body too large' ? 413 : 400))
        return
      }
      const input = esp32UtteranceSchema.safeParse(body)
      if (!input.success) {
        await writeResponse(res, json({ error: 'invalid device utterance' }, 400))
        return
      }
      try {
        await writeResponse(res, json(await utterance(input.data)))
      } catch (error) {
        await writeResponse(res, json({ error: error instanceof Error ? error.message : String(error) }, 502))
      }
    },
  })
  return () => {
    disposeBargeIn?.()
    disposeUtterance()
  }
}
