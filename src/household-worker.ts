import { promptText } from './prompt-text.ts'
import { z } from 'zod'
import type { OutboundMessage, RuntimeLike, SourceContextLike, SourceKindLike, TriggerLike } from './contracts.ts'

const source = 'kairos-home'
const actor = 'parent'
const idSchema = z.string().uuid()
const triggerId = (id: string) => 'kairos-home-task:' + id
const thread = (id: string) => source + ':' + id

interface Ticket {
  origin: { triggerId: string; triggerIds: string[] }
  inputs: { kind: string; triggerId?: string }[]
}

/** A private, request-scoped DSH channel for explicit digital work only.
 * No ambient context, group messages, archive handles or delivery addresses
 * enter the trigger. Only the native Ticket/Outbox path can deliver a result. */
export class HouseholdWorker {
  private ctx?: SourceContextLike

  constructor(
    private readonly host: RuntimeLike,
    private readonly trusted: (id: string) => boolean,
    private readonly deliver: (id: string, message: OutboundMessage) => void,
  ) {}

  private valid(id: unknown): id is string {
    if (typeof id !== 'string' || !idSchema.safeParse(id).success) return false
    try { return this.trusted(id) } catch { return false }
  }

  // Engine.receive can return "stored" before the sender policy is applied.
  // Do not enqueue a private request while the startup policy is still absent.
  private listed() {
    const registry = this.host.sources as { policyPart?: (name: string) => { allowed: { id: string }[] } | undefined }
    return !registry.policyPart || registry.policyPart(source)?.allowed.some(a => a.id === actor)
  }

  install(): () => void {
    if (this.ctx) throw new Error('家庭委派通道已安装')
    const allowed = (address: Record<string, string>) =>
      Object.keys(address).length === 1 && this.valid(address.requestId) && !!this.listed()
    const title = { zh: 'Kairos 家庭应用', en: 'Kairos Home' }
    const kind: SourceKindLike = {
      kind: source, title, description: { zh: '仅接受家庭应用明确委派的数字任务。', en: 'Explicit digital tasks from Kairos Home.' },
      schema: z.strictObject({}), fields: [], health: [],
      policy: {
        schema: z.strictObject({ allowed: z.array(z.strictObject({
          id: z.literal(actor), name: z.string().max(100).optional(),
        })).max(1).default([]) }),
        fields: [], explicit: title,
      },
      scope: ({ meta }) => meta.kind === 'home_task' && this.valid(meta.requestId)
        ? { listened: true, observed: false } : { listened: false, reason: 'home_request_unavailable' },
      channel: {
        allowed, link: () => ({ url: '', label: title }),
        send: async (_host, message) => {
          const ctx = this.ctx
          const { channel, ticketId, kind, text } = message
          const id = channel.address.requestId
          if (!ctx || !id || channel.source !== source || channel.thread !== thread(id) || !allowed(channel.address) ||
            !ticketId || (kind !== 'reply' && kind !== 'acknowledgement') || !text.trim()) return 'gone'
          // Outbox may retry after a restart or a change of device. Check the
          // durable origin as well as the request's current family binding.
          const origin = ctx.triggers.get(triggerId(id)) as TriggerLike | undefined
          const ticket = ctx.tickets.get(ticketId) as Ticket | undefined
          if (origin?.id !== triggerId(id) || origin.source !== source || origin.actor.source !== source || origin.actor.id !== actor ||
            !origin.human || origin.addressed !== 'direct' || origin.channel?.source !== source ||
            origin.channel.thread !== channel.thread || origin.channel.address.requestId !== id ||
            ticket?.origin?.triggerId !== origin.id || ticket.origin.triggerIds.length !== 1 ||
            ticket.origin.triggerIds[0] !== origin.id || ticket.inputs.some(i => i.kind === 'trigger' && i.triggerId !== origin.id) ||
            !this.valid(id)) return 'gone'
          // Do not pass through Outbox receipt metadata or local attachment paths.
          this.deliver(id, { id: message.id, channel, kind, ticketId, text })
          return 'sent'
        },
      },
    }
    const unregister = this.host.sources.register(kind)
    try { this.ctx = this.host.context(kind) } catch (error) { unregister(); throw error }
    const ctx = this.ctx
    return () => {
      if (this.ctx !== ctx) return
      this.ctx = undefined
      unregister()
    }
  }

  async submit(id: string, text: string, at: number): Promise<boolean> {
    const ctx = this.ctx
    if (!ctx || !this.valid(id) || !text.trim() || text.length > 1600 || !Number.isFinite(new Date(at).getTime())) return false
    try {
      await ctx.ready
      if (ctx !== this.ctx || !ctx.configured() || !ctx.config(source) || !this.listed() || !this.valid(id)) return false
      const result = await ctx.receive({
        id: triggerId(id), source, threads: [{ source, id }], actor: { source, id: actor },
        human: true, addressed: 'direct', at: new Date(at).toISOString(),
        text: promptText('home-worker', { request: JSON.stringify({ text }) }),
        channel: { source, thread: thread(id), address: { requestId: id } },
        meta: { kind: 'home_task', requestId: id },
      })
      return result === 'stored' && ctx === this.ctx && this.valid(id)
    } catch { return false }
  }
}
