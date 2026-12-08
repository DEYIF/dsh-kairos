import { open } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { EventDeleteApiHost } from './event-delete-api.ts'
import type { ObservationTask, ObservationTasks } from './observation-tasks.ts'
import type { ObservationShadowStatus } from './observation-shadow.ts'
import { isLocalPanelRequest } from './panel-access.ts'

const PANEL_PATH = '/kairos/api/observation-task'
const MAX_IMAGE_BYTES = 4 * 1024 * 1024
const MAX_STOP_BYTES = 1024
const stopInput = z.strictObject({ id: z.string().trim().min(1).max(128) })

function json(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(status === 405 ? { allow: 'GET, POST' } : {}),
  })
  res.end(JSON.stringify(body))
}

async function readStop(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return { status: 415 } as const
  try {
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > MAX_STOP_BYTES) return { status: 413 } as const
      chunks.push(buffer)
    }
    const input = stopInput.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    if (input.success) return { id: input.data.id }
  } catch { /* Return a bad request for invalid JSON. */ }
  return { status: 400 } as const
}

async function preview(path: string): Promise<string | undefined> {
  try {
    await using file = await open(path, 'r')
    const { size } = await file.stat()
    if (size < 4 || size > MAX_IMAGE_BYTES) return undefined
    const image = Buffer.alloc(size)
    const { bytesRead } = await file.read(image, 0, size, 0)
    if (bytesRead !== size || image[0] !== 0xff || image[1] !== 0xd8) return undefined
    return 'data:image/jpeg;base64,' + image.toString('base64')
  } catch {
    return undefined
  }
}

export interface ObservationInferenceView {
  authority?: 'dsh-session'
  decisionModel?: string
  shadow?: Omit<ObservationShadowStatus, 'taskId'> & { configuredModel: string }
    | { state: 'configured'; configuredModel: string }
  lastResult?: { roundId: string; capturedAt: string; summary: string }
}

function taskView(task: ObservationTask, inference?: ObservationInferenceView,
  latestFrame: { capturedAt: string; imageUrl: string } | null = null) {
  return { id: task.id, phase: task.inferred !== undefined && task.activityStartedAt === undefined ? 'confirming' : 'observing',
    latestFrame, ...(inference === undefined ? {} : { inference }) }
}

function lastFrame(task: ObservationTask) {
  if (task.latestFrame !== undefined) return task.latestFrame
  const evidence = task.evidence.findLast(item => item.artifactPath !== undefined)
  return evidence?.artifactPath === undefined ? undefined : { path: evidence.artifactPath, capturedAt: evidence.observedAt }
}

export function registerObservationPanelApi(webServer: EventDeleteApiHost, tasks?: ObservationTasks,
  inference?: (task: ObservationTask) => ObservationInferenceView | undefined): () => void {
  const activeTask = () => tasks?.list().find(item => item.status === 'active')
  const latestFinished = () => {
    const last = tasks?.list().filter((item): item is ObservationTask & { closedAt: number } => item.closedAt !== undefined)
      .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))[0]
    const lastInference = last === undefined ? undefined : inference?.(last)
    return last === undefined || lastInference === undefined ? {} : {
      latestFinished: { id: last.id, closedAt: new Date(last.closedAt).toISOString(), inference: lastInference },
    }
  }
  return webServer.register({
    kind: 'exact', path: PANEL_PATH,
    handler: async (req, res) => {
      const mutation = req.method === 'POST'
      if (!isLocalPanelRequest(req, webServer, { mutation })) return json(res, 403, { error: 'Local workbench request required' })
      if (req.method !== 'GET' && !mutation) return json(res, 405, { error: 'Method not allowed' })
      try {
        if (mutation) {
          const input = await readStop(req)
          if (input.id === undefined) return json(res, input.status, { error: 'Invalid stop request' })
          tasks?.stop(input.id)
        }
        const task = activeTask()
        if (task === undefined) return json(res, 200, { task: null, ...latestFinished() })
        const latest = lastFrame(task)
        if (latest === undefined) return json(res, 200, { task: taskView(task, inference?.(task)), ...latestFinished() })
        const imageUrl = await preview(latest.path)
        const current = activeTask()
        if (current === undefined) return json(res, 200, { task: null, ...latestFinished() })
        const currentFrame = lastFrame(current)
        const frame = current.id === task.id && currentFrame?.capturedAt === latest.capturedAt
          && currentFrame.path === latest.path && imageUrl !== undefined ? { capturedAt: latest.capturedAt, imageUrl } : null
        return json(res, 200, { task: taskView(current, inference?.(current), frame), ...latestFinished() })
      } catch {
        return json(res, 500, { error: 'Observation status could not be read' })
      }
    },
  })
}
