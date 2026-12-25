import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { EmergentServices } from './emergent-services.ts'
import type { EventDeleteApiHost } from './event-delete-api.ts'
import type { MemoRsiClient, PlaybookSnapshot } from './memo-rsi-client.ts'
import { isLocalPanelRequest } from './panel-access.ts'

const RSI_OVERVIEW_PATH = '/kairos/api/rsi/overview'
const RSI_ROLLBACK_PATH = '/kairos/api/rsi/rollback'
const RSI_REFLECT_PATH = '/kairos/api/rsi/reflect'
const RSI_REVOKE_MEMORY_PATH = '/kairos/api/rsi/memories/revoke'
const RSI_SERVICES_PATH = '/kairos/api/rsi/services'
const MAX_BODY_BYTES = 4096

const rollbackSchema = z.object({
  targetVersion: z.number().int().min(0),
  reason: z.string().trim().min(1).max(500).default('Panel rollback'),
}).strict()

const revokeMemorySchema = z.object({
  sourceId: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1).max(300).default('面板手动遗忘'),
}).strict()

const serviceCommand = z.object({
  serviceId: z.string().trim().min(1).max(128),
  kind: z.enum(['stop', 'skip', 'resume', 'adopt', 'crystallize']),
  actionId: z.string().trim().min(1).max(128).optional(),
}).strict().refine(c => (c.kind === 'adopt') === (c.actionId !== undefined), '采用反馈需要指定交付记录')

const panelCommand = z.union([
  serviceCommand,
  z.object({ kind: z.literal('offer'), offerId: z.string().trim().min(1).max(128), accept: z.boolean() }).strict(),
  z.object({ kind: z.literal('rate'), actionId: z.string().trim().min(1).max(128), positive: z.boolean() }).strict(),
])

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > MAX_BODY_BYTES) throw new Error('Request body too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text === '' ? {} : JSON.parse(text)
}

export function registerRsiPanelApi(
  webServer: EventDeleteApiHost,
  client: MemoRsiClient,
  onPlaybookUpdated?: (snapshot: PlaybookSnapshot) => void,
  onSourceRevoked?: (sourceId: string) => void,
  services?: Pick<EmergentServices, 'overview' | 'command' | 'respondToOffer' | 'rateAction'>,
): () => void {
  const disposeServices = services && webServer.register({
    kind: 'exact',
    path: RSI_SERVICES_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' })
      if (!isLocalPanelRequest(req, webServer, { mutation: req.method === 'POST' })) {
        return json(res, 403, { error: 'Same-origin management request required' })
      }
      try {
        if (req.method === 'POST') {
          const cmd = panelCommand.parse(await readJsonBody(req))
          if (cmd.kind === 'offer') {
            if (!services.respondToOffer(cmd.offerId, cmd.accept)) {
              return json(res, 409, { error: '建议已处理、已过期或暂时无法执行，请刷新。' })
            }
          } else if (cmd.kind === 'rate') {
            const delivered = services.overview().actions.some(a =>
              a.actionId === cmd.actionId && a.deliveredAt && !a.cancelled)
            if (!delivered || !services.rateAction(cmd.actionId, cmd.positive)) {
              return json(res, 409, { error: '该交付没有有效回执或已收到反馈，请刷新。' })
            }
          } else {
            const { serviceId, kind, actionId } = cmd
            if (kind === 'adopt' && !services.overview().actions.some(a =>
              a.actionId === actionId && a.serviceId === serviceId && a.deliveredAt && !a.cancelled)) {
              return json(res, 409, { error: '该交付记录无有效回执或与服务不匹配' })
            }
            services.command(serviceId, kind, actionId)
          }
        }
        return json(res, 200, services.overview())
      } catch (error) {
        return json(res, 400, { error: String(error) })
      }
    },
  })

  const disposeOverview = webServer.register({
    kind: 'exact',
    path: RSI_OVERVIEW_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' })
      if (!client.enabled) return json(res, 200, { healthy: false, disabled: true })
      try {
        const overview = await client.overview()
        return json(res, 200, overview)
      } catch (error) {
        return json(res, 200, { healthy: false, error: String(error) })
      }
    },
  })

  const disposeRollback = webServer.register({
    kind: 'exact',
    path: RSI_ROLLBACK_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' })
      if (!isLocalPanelRequest(req, webServer, { mutation: true })) {
        return json(res, 403, { error: 'Same-origin management request required' })
      }
      try {
        const raw = await readJsonBody(req)
        const parsed = rollbackSchema.parse(raw)
        const snapshot = await client.rollbackPlaybook(parsed.targetVersion, parsed.reason)
        onPlaybookUpdated?.(snapshot)
        return json(res, 200, { ok: true, playbook: snapshot })
      } catch (error) {
        return json(res, 400, { error: String(error) })
      }
    },
  })

  const disposeReflect = webServer.register({
    kind: 'exact',
    path: RSI_REFLECT_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' })
      if (!isLocalPanelRequest(req, webServer, { mutation: true })) {
        return json(res, 403, { error: 'Same-origin management request required' })
      }
      try {
        const report = await client.reflect()
        if (report.promoted) {
          const snapshot = await client.activePlaybook()
          onPlaybookUpdated?.(snapshot)
        }
        return json(res, 200, { ok: true, report })
      } catch (error) {
        return json(res, 500, { error: String(error) })
      }
    },
  })

  const disposeRevoke = webServer.register({
    kind: 'exact',
    path: RSI_REVOKE_MEMORY_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' })
      if (!isLocalPanelRequest(req, webServer, { mutation: true })) {
        return json(res, 403, { error: 'Same-origin management request required' })
      }
      try {
        const raw = await readJsonBody(req)
        const parsed = revokeMemorySchema.parse(raw)
        const result = await client.revokeSource(parsed.sourceId, parsed.reason)
        onSourceRevoked?.(parsed.sourceId)
        return json(res, 200, result)
      } catch (error) {
        return json(res, 400, { error: String(error) })
      }
    },
  })

  return () => {
    disposeServices?.()
    disposeOverview()
    disposeRollback()
    disposeReflect()
    disposeRevoke()
  }
}
