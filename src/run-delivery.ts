import type { OutboundMessage, RuntimeLike, SourceKindLike } from './contracts.ts'
import { esp32Channel } from './delivery.ts'
import { checkFeishuReceipt, INBOX_KIND } from './inbox-kind.ts'
import type { RunControl } from './run-control.ts'
import type { Action } from './agreements.ts'

export class RunDelivery {
  private lastPoll = 0
  private checking = false
  private pending = new Set<string>()
  closed = false
  constructor(private readonly c: RunControl, private readonly host: RuntimeLike, private readonly notify: (a: OutboundMessage) => void,
    private readonly enabled: () => boolean = () => true) {}

  receipt(id: string, result: string, ids?: string[]) {
    if (this.closed || !id.startsWith('run-')) return
    const a = this.c.store.get('action', id)
    if (!a || a.phase === 'confirmed' || a.phase === 'cancelled' || a.epoch !== this.c.grant.epoch) return
    const previous = a.result
    if (['sent', 'channelGone', 'channelIgnored', 'withdrawn'].includes(result)) {
      if (result === 'sent' && (a.channel === 'voice' || !ids?.length)) return
      if (previous && result !== 'sent') return
    }
    a.result = result
    a.updated = this.c.now()
    if (a.channel === 'private' && ids?.length) a.messageId = ids[0]
    a.phase = (result === 'played' && a.channel === 'voice') || (result === 'sent' && a.messageId) ? 'confirmed'
      : ['unknown', 'uncertain', 'partial'].includes(result) ? 'uncertain'
      : ['cancelled', 'revoked', 'withdrawn', 'interrupted'].includes(result) ? 'cancelled' : 'failed'
    this.c.store.save('action', a)
    this.c.store.log(a.epoch, a.updated, result, id, a.purpose)
  }

  permit(id: string, device: string) {
    if (this.closed || !this.enabled()) return false
    const a = this.c.store.get('action', id)
    return !!a && a.phase === 'submitted' && a.channel === 'voice' && this.c.valid(a, device)
  }

  wrap<C extends Record<string, unknown>>(source: SourceKindLike<C>): SourceKindLike<C> {
    const channel = source.channel!
    return { ...source, channel: { ...channel, send: async (host, message) => {
      // Allow native SuperAgent Ticket/Router replies when active; enforce run- action grants for run- IDs.
      if (this.closed) return 'gone'
      if (!message.id.startsWith('run-')) {
        if (!this.enabled()) throw new Error('Delivery is currently suspended')
        const g = this.c.grant
        if (!g.active || !(message.ticketId || message.kind === 'reply' || message.kind === 'acknowledgement')) return 'gone'
        return channel.send(host, message)
      }
      if (!this.enabled()) throw new Error('Delivery is currently suspended')
      const a = this.c.store.get('action', message.id)
      if (!a || a.phase !== 'submitted' || a.content !== message.text || !this.c.valid(a)) return 'gone'
      const g = this.c.grant
      const expected = this.outbound(a)
      if ((a.channel === 'private') !== (source.kind === INBOX_KIND) || !g.active ||
        message.channel.source !== expected.channel.source || message.attachments?.length) return 'gone'
      // Recreate the address from the local grant. Never forward model-provided URLs.
      let result: string | undefined
      try {
        const status = await channel.send(host, expected, (outcome, ids) => {
          result = outcome
          if (outcome !== 'offline' && outcome !== 'failed') this.receipt(message.id, outcome, ids)
        })
        if (!result || result === 'offline' || result === 'failed') this.receipt(message.id, result ?? 'unconfirmed')
        return status
      } catch (error) {
        if (a.channel === 'voice' && !result) this.receipt(message.id, 'uncertain')
        throw error
      }
    } } }
  }

  private outbound(a: Action): OutboundMessage {
    const g = this.c.grant
    const recipient = a.recipient || g.owner!
    const channel = a.channel === 'voice' ? esp32Channel(g.device) : {
      source: INBOX_KIND, thread: 'private:' + recipient, address: { userId: recipient } as Record<string,string>,
    }
    if (a.channel === 'voice') {
      channel.address.requireAutonomous = 'true'
      channel.address.expiresAt = new Date(a.validUntil).toISOString()
    }
    return { id: a.id, channel, kind: 'notice', text: a.content }
  }

  tick(voiceAvailable: boolean) {
    if (this.closed || !this.enabled()) return
    const g = this.c.grant
    const now = this.c.now()
    const pending = this.c.store.pending(g.epoch)
    for (const id of this.pending) {
      if (pending.some(m => m.id === id)) continue
      this.pending.delete(id)
      if (this.c.store.get('action', id)?.phase === 'cancelled') this.host.outbox?.withdraw(id)
    }
    for (const a of pending) {
      if (!this.c.valid(a)) {
        this.c.cancel(a, 'expired')
        this.host.outbox?.withdraw(a.id)
        continue
      }
      if (a.channel === 'voice' && !voiceAvailable) continue
      if (a.phase === 'submitted' && this.host.outbox?.status?.(a.id)) continue
      if (a.phase === 'submitted' && now - a.updated < 3500) continue
      a.phase = 'submitted'
      a.updated = now
      this.c.store.save('action', a)
      this.pending.add(a.id)
      this.notify(this.outbound(a))
      this.c.store.log(g.epoch, now, 'outbox', a.id, a.purpose)
    }
    if (this.checking || now - this.lastPoll < 8000 || !g.share) return
    this.lastPoll = now
    const toCheck = this.c.store.list('action', g.epoch, 100).filter(a => a.channel === 'private' &&
      now - a.at < 3600_000 && !a.readAt && ['confirmed', 'uncertain', 'submitted'].includes(a.phase))
    if (!toCheck.length) return
    this.checking = true
    void Promise.all(toCheck.map(async item => {
      const reply = await checkFeishuReceipt(item.id)
      if (this.closed || !this.enabled() || g.epoch !== this.c.grant.epoch || !this.c.grant.share || !reply.messageId) return
      const a = this.c.store.get('action', item.id)
      if (!a || a.phase === 'cancelled' || a.messageId && a.messageId !== reply.messageId) return
      if (!['sent','read','replied'].includes(reply.status) || a.result === reply.status) return
      a.phase = 'confirmed'
      a.result = reply.status
      a.messageId = reply.messageId
      a.readAt = reply.confirmedAt
      a.updated = this.c.now()
      this.c.store.save('action', a)
      this.c.store.log(g.epoch, a.updated, reply.status, item.id, '私信平台回执')
    })).catch(() => {}).finally(() => { this.checking = false })
  }
}
