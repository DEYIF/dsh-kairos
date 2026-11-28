import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RuntimeLike } from './contracts.ts'

const DEVICE_EVENT_PATH = '/kairos/api/esp32/event'
const MAX_BODY_BYTES = 8 * 1024
const DEVICE_PROMPT = [
  '用户刚刚在 ESP32 的屏幕上按下了主动感知按钮。',
  '请结合当前记忆判断：现在是否有值得主动观察或询问的事情。',
  '如果需要观察，调用 kairos_device_observe（不要编造观察结果）；如果用户要你听，调用 kairos_device_listen。',
  '工具返回的 observationId 是证据编号：只有观察 summary/transcript 中明确出现的内容才能写入 Event/Fact，并带上 observationIds。',
  '如果没有必要观察，简短回复“现在不用感知”即可。',
].join('\n')

export interface DeviceEventBody {
  action?: unknown
}

/** A compact, text-only view of one already-captured Sense window. */
export interface DeviceSenseSummary {
  sessionId: string
  status: string
  observations: Array<{
    id: string
    modality: string
    summary: string
    transcript?: string
  }>
  message: string
}

export interface DeviceEventOptions {
  sense?: () => Promise<DeviceSenseSummary>
}

function sensePrompt(summary: DeviceSenseSummary): string {
  return [
    '用户刚刚在 ESP32 的屏幕上按下了 Sense，系统已经完成 5 秒 / 5 帧 / 1 段音频的采集。',
    '下面是这次采集的结构化观察；它们只是证据，不是已确认事实：',
    JSON.stringify(summary, null, 2),
    '请结合当前记忆判断是否值得形成主动服务。',
    '只有 summary/transcript 中明确出现的内容才能写进 Event/Fact，并带上对应 observationIds；没有内容时不要编造。',
    '不要重复调用 kairos_device_observe/listen 去重采同一窗口。',
  ].join('\n')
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
export async function handleDeviceEvent(
  body: DeviceEventBody,
  host: Pick<RuntimeLike, 'masterId' | 'sessions'>,
  options: DeviceEventOptions = {},
): Promise<Response> {
  const action = typeof body.action === 'string' ? body.action.trim() : ''
  if (action !== 'sense' && action !== 'proactive') {
    return json({ error: 'unsupported action' }, 400)
  }
  const requestId = `esp32-sense-${Date.now().toString(36)}`
  try {
    if (action === 'sense' && options.sense !== undefined) {
      const summary = await options.sense()
      await host.sessions.prompt(host.masterId, requestId, sensePrompt(summary), 'queue')
      return json({
        ok: true,
        action,
        sessionId: summary.sessionId,
        status: summary.status,
        observationIds: summary.observations.map(observation => observation.id),
      })
    }
    await host.sessions.prompt(host.masterId, requestId, DEVICE_PROMPT, 'queue')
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
export function registerDeviceApi(
  webServer: DeviceApiHost,
  host: RuntimeLike,
  options: DeviceEventOptions = {},
): () => void {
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
        await writeResponse(res, await handleDeviceEvent(body, host, options))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await writeResponse(res, json({ error: message }, 500))
      }
    },
  })
}
