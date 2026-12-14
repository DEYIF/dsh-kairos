import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import type { RuntimeLike, SourceContextLike } from './contracts.ts'
import type { DeviceApiHost } from './device-api.ts'
import { deleteEvent, type EventDeletionStores } from './memory.ts'
import { isLocalPanelRequest } from './panel-access.ts'
import { retainPendingCompletion, withdrawFactReminders } from './source.ts'

const EVENT_DELETE_PATH = '/kairos/api/events/delete'
const MAX_BODY_BYTES = 1024
const bodySchema = z.object({ eventId: z.string().trim().min(1).max(128) }).strict()

export interface EventDeleteApiHost extends DeviceApiHost {
  host: string
  port: number
}

interface EventDeleteApiOptions extends EventDeletionStores {
  source: SourceContextLike
  outbox?: RuntimeLike['outbox']
}

function json(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(status === 405 ? { allow: 'POST' } : {}),
  })
  res.end(JSON.stringify(body))
}

export function registerEventDeleteApi(webServer: EventDeleteApiHost, options: EventDeleteApiOptions): () => void {
  const { outbox } = options
  return webServer.register({
    kind: 'exact',
    path: EVENT_DELETE_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' })
      if (!isLocalPanelRequest(req, webServer, { mutation: true })) {
        return json(res, 403, { error: 'Same-origin management request required' })
      }
      if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
        return json(res, 415, { error: 'JSON request required' })
      }

      let body: unknown
      try {
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          bytes += buffer.length
          if (bytes > MAX_BODY_BYTES) return json(res, 413, { error: 'Request body too large' })
          chunks.push(buffer)
        }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return json(res, 400, { error: 'Invalid JSON' })
      }
      const input = bodySchema.safeParse(body)
      if (!input.success) return json(res, 400, { error: 'Invalid eventId' })

      try {
        const deleted = deleteEvent(options, input.data.eventId, {
          withdrawReminder: outbox === undefined ? undefined : fact => withdrawFactReminders(fact, outbox),
          preserveCompletion: fact => retainPendingCompletion(options.source, fact),
        })
        return json(res, 200, { ok: true, deleted })
      } catch {
        return json(res, 500, { error: 'Event deletion could not be saved' })
      }
    },
  })
}
