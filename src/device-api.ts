import { lookupSchema, type LookupResult, type VoiceLookup } from './voice-lookup.ts'
import { z } from 'zod'
import { commandSchema, type Result } from './agreements.ts'
import type { HarnessRequest, HarnessResult } from './harness-bridge.ts'
import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RuntimeLike } from './contracts.ts'
import type { KeyValueState } from './data.ts'
import type { EmergentServices } from './emergent-services.ts'
import { ESP32_KIND } from './esp32-kind.ts'
import { esp32UtteranceSchema, type Esp32UtteranceInput } from './esp32-voice.ts'
import { factChannels, type FactStore } from './facts.ts'
import { actionFor, expiredVisualAction, factPrefix } from './service-delivery.ts'
import type { UnitLookup } from './units.ts'

const DEVICE_UTTERANCE_PATH = '/kairos/api/esp32/utterance'
const DEVICE_BARGE_IN_PATH = '/kairos/api/esp32/barge-in'
const DEVICE_PLAYBACK_PATH = '/kairos/api/esp32/observation-authorize'
const MAX_BODY_BYTES = 8 * 1024

const runSchema = commandSchema.extend({
  operation: z.union([commandSchema.shape.operation, z.literal('study')]),
  intent: z.enum(['question','answer','feedback','note','help']).optional(),
  visual: z.string().trim().max(50).optional(),
  text: z.string().trim().min(1).max(6000), deviceId: z.string().min(1).max(80),
  turnId: z.string().min(1).max(120), requestId: z.string().min(1).max(120),
  at: z.iso.datetime({ offset: true }), observationEpoch: z.string().max(120).optional(),
}).strict()
export type RunCommand = z.infer<typeof runSchema>

const harnessSchema = z.object({
  task: z.string().trim().min(1).max(4000),
  deviceId: z.string().min(1).max(80),
  turnId: z.string().min(1).max(120),
  requestId: z.string().min(1).max(160),
  at: z.iso.datetime({ offset: true }),
}).strict()

export interface DeviceEventOptions {
  run?: (input: RunCommand) => Promise<Result>
  lookup?: (input: VoiceLookup, signal: AbortSignal) => Promise<LookupResult>
  harness?: (input: HarnessRequest) => Promise<HarnessResult>
  permit?: (id: string, device: string) => boolean
  deviceStarted?: (id: string, device: string, at: number) => boolean
  utterance?: (input: Esp32UtteranceInput) => Promise<{ status: string; observationId?: string; releaseTurn?: boolean }>
  bargeIn?: (input: { deviceId: string; playbackId?: string; reason?: string; at?: string }) => void | Promise<void>
  gatewayToken?: string
  playback?: {
    state: KeyValueState
    facts: Pick<FactStore, 'get'>
    units: UnitLookup
    services: Pick<EmergentServices, 'services'>
  }
}

// The gateway asks again after TTS and immediately before sending audio. A Fact can
// already be "done" because its Outbox entry was queued, so consult the raw receipt.
function playbackAllowed(deps: NonNullable<DeviceEventOptions['playback']>, id: string, device: string): boolean {
  const action = actionFor(deps.state, id)
  if (!action || action.action !== 'voice' || action.cancelled || action.deliveredAt || action.interrupted || expiredVisualAction(action)
    || !action.outboxIds.includes(id) || deps.state.get(factPrefix + action.factId) !== action.actionId) return false
  const service = deps.services.services().find(s => s.serviceId === action.serviceId)
  if (!service || service.action !== 'voice' || service.actor !== action.actor
    || service.state !== 'completed' || action.runId !== [service.serviceId, service.revision, service.run].join('-')) return false
  const fact = deps.facts.get(action.factId)
  if (!fact || fact.unitId !== action.unitId || fact.serviceKey !== action.actionId
    || fact.status === 'cancelled' || deps.units.get(action.unitId)?.status !== 'active') return false
  return factChannels(fact).some(channel => {
    const target = channel.address.device
    return channel.source === ESP32_KIND && channel.address.requireAutonomous === 'true'
      && (target === device || (target === 'kairos-szpi' && device === 'lckfb-szpi'))
  })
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
  const disposeRun = options.run && webServer.register({
    kind: 'exact',
    path: '/kairos/api/esp32/run',
    handler: async (req, res) => {
      if (req.method !== 'POST') return writeResponse(res, json({ ok: false }, 405))
      if (!authorized(req, options.gatewayToken)) return writeResponse(res, json({ ok: false }, 401))
      const request = runSchema.safeParse(await readBody(req, 32 * 1024).catch(() => null))
      if (!request.success || request.data.requestId !== request.data.turnId) return writeResponse(res, json({ ok: false }, 400))
      try { await writeResponse(res, json(await options.run!(request.data))) }
      catch { await writeResponse(res, json({ ok: false, status: 'failed' }, 502)) }
    },
  })
  const disposeLookup = options.lookup && webServer.register({
    kind: 'exact',
    path: '/kairos/api/esp32/lookup',
    handler: async (req, res) => {
      if (req.method !== 'POST') return writeResponse(res, json({ ok: false }, 405))
      if (!authorized(req, options.gatewayToken)) return writeResponse(res, json({ ok: false }, 401))
      const request = lookupSchema.safeParse(await readBody(req, 8192).catch(() => null))
      if (!request.success || !request.data.requestId.startsWith(request.data.turnId + ':'))
        return writeResponse(res, json({ ok: false }, 400))
      const controller = new AbortController()
      const disconnect = () => controller.abort()
      res.once('close', disconnect)
      try {
        const result = await options.lookup!(request.data, controller.signal)
        if (!res.destroyed) await writeResponse(res, json(result))
      } catch {
        if (!res.destroyed) await writeResponse(res, json({ ok: false, status: 'failed' }, 502))
      } finally { res.off('close', disconnect) }
    },
  })
  const disposeHarness = options.harness && webServer.register({
    kind: 'exact',
    path: '/kairos/api/esp32/harness',
    handler: async (req, res) => {
      if (req.method !== 'POST') return writeResponse(res, json({ ok: false }, 405))
      if (!authorized(req, options.gatewayToken)) return writeResponse(res, json({ ok: false }, 401))
      const request = harnessSchema.safeParse(await readBody(req, 32 * 1024).catch(() => null))
      if (!request.success) return writeResponse(res, json({ ok: false, status: 'failed' }, 400))
      try { await writeResponse(res, json(await options.harness!(request.data))) }
      catch { await writeResponse(res, json({ ok: false, status: 'failed' }, 502)) }
    },
  })
  const playback = options.playback
  const disposePlayback = !playback && !options.permit ? undefined : webServer.register({
    kind: 'exact',
    path: DEVICE_PLAYBACK_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') return writeResponse(res, json({ authorized: false }, 405))
      if (!authorized(req, options.gatewayToken)) return writeResponse(res, json({ authorized: false }, 401))
      let body: { id?: unknown; deviceId?: unknown; startedAt?: unknown } | null
      try {
        body = await readBody(req) as typeof body
      } catch {
        return writeResponse(res, json({ authorized: false }, 400))
      }
      if (typeof body?.id !== 'string' || !body.id || typeof body.deviceId !== 'string' || !body.deviceId) {
        return writeResponse(res, json({ authorized: false }, 400))
      }
      if (body.startedAt !== undefined) {
        const recorded = typeof body.startedAt === 'number' && Number.isFinite(body.startedAt) &&
          options.deviceStarted?.(body.id, body.deviceId, Math.round(body.startedAt)) === true
        return writeResponse(res, json({ recorded }))
      }
      await writeResponse(res, json({ authorized: options.permit ? options.permit(body.id, body.deviceId) : !!playback && playbackAllowed(playback, body.id, body.deviceId) }))
    },
  })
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
    disposeRun?.()
    disposeLookup?.()
    disposeHarness?.()
    disposeBargeIn?.()
    disposePlayback?.()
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
    disposePlayback?.()
    disposeUtterance()
    disposeRun?.()
    disposeLookup?.()
    disposeHarness?.()
  }
}
