import { createHash, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { SourceContextLike, SourceKindLike } from '../contracts.ts'
import type { NoticeAction } from './runtime.ts'
import type { ReportAttachment } from './report-delivery.ts'

export const NOTICE_KIND = 'kairos-action'
export const LOCAL_NOTICE_CHANNEL = 'local-file'
const actionId = /^kairos-v2:[a-f0-9]{64}$/u

export interface NoticeController {
  validateDelivery(id: string, routeId: string, text: string, now: number): NoticeAction | undefined
  markDelivered(id: string): void
  markUnavailable?(id: string): void
  markUnknown?(id: string): void
  beginDelivery?(id: string): boolean
}

/** A transport must treat a repeated approved action ID as the same delivery. */
export type NoticeTransport = (action: NoticeAction) => Promise<
  'sent' | 'gone' | 'unknown' | { status: 'unknown'; detail?: string }
>

function routeFrom(address: Record<string, string>): string | undefined {
  const { routeId } = address
  return Object.keys(address).length === 1 && routeId && actionId.test(routeId) ? routeId : undefined
}

/** Registers an outbound-only Source. The runtime resolves the opaque route at send time. */
export function createNoticeChannel(controller: NoticeController, transport: NoticeTransport, now = Date.now,
  beforeDelivery?: () => Promise<boolean>): SourceKindLike {
  const title = { zh: 'Kairos 主动提醒', en: 'Kairos proactive notices' }
  return {
    kind: NOTICE_KIND,
    title,
    description: { zh: '投递经 Kairos 授权的主动提醒', en: 'Delivers proactive notices authorized by Kairos' },
    schema: z.object({}),
    fields: [],
    health: [],
    scope: () => ({ listened: false, reason: 'outbound_only' }),
    channel: {
      allowed(address) { return routeFrom(address) !== undefined },
      async send(_host, message) {
        const routeId = routeFrom(message.channel.address)
        if (message.channel.source !== NOTICE_KIND || message.kind !== 'notice' || routeId !== message.id
          || message.channel.thread !== routeId || message.ticketId !== undefined || message.attachments?.length) return 'gone'
        if (beforeDelivery && !await beforeDelivery()) return 'gone'

        const action = controller.validateDelivery(message.id, routeId, message.text, now())
        if (!action || controller.beginDelivery?.(action.id) === false) return 'gone'
        let result: Awaited<ReturnType<NoticeTransport>>
        try {
          result = await transport(action)
        } catch (error) {
          if (!controller.markUnknown) throw error
          controller.markUnknown(action.id)
          return 'gone'
        }
        if (result === 'sent') {
          controller.markDelivered(action.id)
          return 'sent'
        }
        if (result === 'gone') controller.markUnavailable?.(action.id)
        else controller.markUnknown?.(action.id)
        return 'gone'
      },
      link() { return { url: '', label: title } },
    },
  }
}

export function submitNotice(ctx: Pick<SourceContextLike, 'notify'>, action: NoticeAction): 'submitted' {
  ctx.notify({ id: action.id, kind: 'notice', text: action.text,
    channel: { source: NOTICE_KIND, thread: action.id, address: { routeId: action.id } },
  })
  return 'submitted'
}

/** Local test sink with atomic publication and idempotency across process restarts. */
export function createLocalNoticeTransport(dir: string, readAttachment?: (action: NoticeAction) => ReportAttachment | undefined): NoticeTransport {
  return async action => {
    if (action.channel !== LOCAL_NOTICE_CHANNEL) return 'gone'
    const name = createHash('sha256').update(action.id).digest('hex')
    const destination = join(dir, `${name}.json`)
    const attachment = action.report && readAttachment?.(action)
    if (action.report && !attachment) return 'gone'
    const data = { id: action.id, scopeId: action.scopeId, recipientId: action.recipientId, text: action.text,
      ...(attachment ? { report: {
        id: action.report?.id, version: action.report?.version, fileName: attachment.name,
        sha256: action.report?.digest, base64: attachment.content.toString('base64'),
      } } : {}),
    }
    const payload = `${JSON.stringify(data)}\n`
    mkdirSync(dir, { recursive: true })
    const temporary = join(dir, `.${randomUUID()}.tmp`)
    try {
      writeFileSync(temporary, payload, { flag: 'wx', mode: 0o600 })
      try {
        linkSync(temporary, destination)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (readFileSync(destination, 'utf8') !== payload) return 'gone'
      }
      return 'sent'
    } finally {
      rmSync(temporary, { force: true })
    }
  }
}
