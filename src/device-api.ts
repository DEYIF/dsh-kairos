import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RuntimeLike } from './contracts.ts'

const DEVICE_EVENT_PATH = '/kairos/api/esp32/event'
const MAX_BODY_BYTES = 8 * 1024
const SENSE_PROMPT = [
  '用户刚刚在 ESP32 的屏幕上按下了主动感知按钮。',
  '请结合当前记忆判断：现在是否有值得主动观察或询问的事情。',
  '如果需要观察，调用 kairos_device_observe（不要编造观察结果）；如果用户要你听，调用 kairos_device_listen。',
  '工具返回的 observationId 是证据编号：只有观察 summary/transcript 中明确出现的内容才能写入 Event/Fact，并带上 observationIds。',
  '如果没有必要观察，简短回复“现在不用感知”即可。',
].join('\n')

export interface DeviceEventBody {
  action?: unknown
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

/**
 * Validate one device event. The route adapter below reads the JSON body directly from the Node
 * request; this pure part remains testable without an HTTP carrier.
 */
export async function handleDeviceEvent(body: DeviceEventBody, host: Pick<RuntimeLike, 'masterId' | 'sessions'>): Promise<Response> {
  const action = typeof body.action === 'string' ? body.action.trim() : ''
  if (action !== 'sense' && action !== 'proactive') {
    return json({ error: 'unsupported action' }, 400)
  }
  const requestId = `esp32-sense-${Date.now().toString(36)}`
  try {
    await host.sessions.prompt(host.masterId, requestId, SENSE_PROMPT, 'queue')
    return json({ ok: true, action })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return json({ error: message }, 500)
  }
}

async function readBody(req: IncomingMessage): Promise<DeviceEventBody> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new Error('body too large')
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as DeviceEventBody
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {}
  response.headers.forEach((value, key) => { headers[key] = value })
  res.writeHead(response.status, headers)
  res.end(Buffer.from(await response.arrayBuffer()))
}

/**
 * The ESP32 is a local device, so this endpoint deliberately accepts only a tiny, fixed action
 * vocabulary. It never forwards arbitrary device text into the Router prompt.
 *
 * It must use a WebRoute handler rather than a WebResourceRoute: DSH answers non-GET/HEAD
 * methods on resource routes with 405 before the route callback runs.
 */
export function registerDeviceApi(webServer: DeviceApiHost, host: RuntimeLike): () => void {
  return webServer.register({
    kind: 'exact',
    path: DEVICE_EVENT_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        await writeResponse(res, json({ error: 'method not allowed' }, 405))
        return
      }
      let body: DeviceEventBody
      try {
        body = await readBody(req)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await writeResponse(res, json({ error: message }, message === 'body too large' ? 413 : 400))
        return
      }
      try {
        await writeResponse(res, await handleDeviceEvent(body, host))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await writeResponse(res, json({ error: message }, 500))
      }
    },
  })
}
