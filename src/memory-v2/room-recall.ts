import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SourceContextLike, SourceKindLike } from '../contracts.ts'
import { queryMemory } from './query.ts'
import { renderMemoryRecall } from './recall-text.ts'
import type { MemoryStore } from './store.ts'
import { ESP32_NOTICE_CHANNEL } from './terminal-esp32.ts'
import type { TerminalBinding, TerminalRef, TerminalRoutes } from './terminal-routes.ts'

const kind = 'kairos-room-recall'
const stub = 'Kairos room memory reply'
const freshnessMs = 90_000
const requestId = /^kairos-room-recall:[a-f0-9]{64}$/u

export interface RoomRecallSpeaker {
  scopeId: string
  principalId: string
  purpose: string
  sourceKey: string
  bindingRevision: number
}

export interface RoomRecallInput {
  endpointId: string
  speakerKey: string
  externalId: string
  capturedFrom: number
  credentialId: string
  query: string
}

export interface RoomRecallDelivery {
  id: string
  text: string
  deviceId: string
  expiresAt: number
  playbackAllowed?(now: number): boolean
}

type SpeechBasis = Pick<RoomRecallInput, 'endpointId' | 'speakerKey' | 'capturedFrom' | 'credentialId'>
type RecallBasis = SpeechBasis & RoomRecallSpeaker & { terminal: TerminalRef }
type DeliveryResult = 'sent' | 'gone' | 'unknown'
type RequestRow = {
  payload: string
  query: string | null
  expires_at: number
  status: 'pending' | 'sending' | DeliveryResult
}

const schema = `
  CREATE TABLE IF NOT EXISTS v2_room_recall_request (
    id TEXT PRIMARY KEY NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    query TEXT,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','sending','sent','gone','unknown'))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS v2_room_recall_expiry ON v2_room_recall_request(expires_at);
`

function only(value: unknown, expected: string): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === expected
}

/** DSH carries an opaque reply reference. The current authorized result is rendered only on send. */
export class RoomMemoryRecall {
  private pruneAfter = 0

  constructor(
    private readonly store: MemoryStore,
    private readonly routes: TerminalRoutes,
    private readonly resolveSpeaker: (endpointId: string, speakerKey: string) => RoomRecallSpeaker | undefined,
    private readonly deliver: (request: RoomRecallDelivery) => Promise<DeliveryResult>,
    private readonly currentCredential: (credentialId: string, endpointId: string, speakerKey: string) => boolean,
    private readonly playbackDeadline?: (binding: TerminalBinding, purpose: string, now: number) => number | undefined,
  ) { store.db.exec(schema) }

  enqueue(input: RoomRecallInput, source: Pick<SourceContextLike, 'notify'>, now = Date.now()): boolean {
    const { endpointId, externalId, capturedFrom, query } = input
    const expiresAt = capturedFrom + freshnessMs
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(capturedFrom)
      || capturedFrom < 0 || capturedFrom > now || expiresAt <= now || !externalId || externalId.length > 200
      || query.length > 256 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(query)) return false

    const id = kind + ':' + createHash('sha256').update(JSON.stringify([endpointId, externalId])).digest('hex')
    const pending = this.store.transaction(() => {
      const basis = this.authorize(input, now)
      if (!basis) return false
      const payload = JSON.stringify(basis)
      this.store.db.prepare(
        "INSERT INTO v2_room_recall_request (id,payload,query,expires_at,status) VALUES (?,?,?,?,'pending') ON CONFLICT(id) DO NOTHING",
      ).run(id, payload, query, expiresAt)
      const row = this.request(id)
      return row?.status === 'pending' && row.payload === payload && row.query === query && row.expires_at === expiresAt
    })
    if (!pending) return false
    source.notify({ id, kind: 'reply', text: stub, channel: { source: kind, thread: id, address: { routeId: id } } })
    return true
  }

  prune(now = Date.now()): void {
    if (now < this.pruneAfter) return
    this.store.db.prepare('DELETE FROM v2_room_recall_request WHERE expires_at<=?').run(now)
    this.pruneAfter = now + 30_000
  }

  channel(): SourceKindLike {
    const title = { zh: 'Kairos 房间语音记忆查询', en: 'Kairos room voice memory recall' }
    const routeId = (address: Record<string, string>) =>
      Object.keys(address).length === 1 && requestId.test(address.routeId ?? '') ? address.routeId : undefined
    return {
      kind, title, description: title, schema: z.object({}), fields: [], health: [],
      scope: () => ({ listened: false, reason: 'outbound_only' }),
      channel: {
        allowed: address => routeId(address) !== undefined,
        link: () => ({ url: '', label: title }),
        send: async (_host, message) => {
          if (message.channel.source !== kind || message.channel.thread !== message.id || routeId(message.channel.address) !== message.id
            || message.kind !== 'reply' || message.text !== stub || message.ticketId !== undefined || message.attachments?.length) return 'gone'
          return this.send(message.id)
        },
      },
    }
  }

  private authorize(input: SpeechBasis, now: number): RecallBasis | undefined {
    const { endpointId, speakerKey, capturedFrom, credentialId } = input
    if (!this.currentCredential(credentialId, endpointId, speakerKey)) return
    const speaker = this.resolveSpeaker(endpointId, speakerKey)
    if (!speaker) return
    const { scopeId, principalId, purpose, sourceKey, bindingRevision } = speaker
    const route = this.routes.find(scopeId, principalId, ESP32_NOTICE_CHANNEL)
    if (!route || route.destination !== endpointId) return
    const granted = this.store.listGrants(scopeId, now).some(grant => {
      if (grant.operation !== 'deliver' || grant.granteeRef !== 'kairos' || grant.purpose !== purpose
        || grant.subjectPersonId !== principalId || grant.grantedByPersonId !== principalId
        || grant.validFrom > capturedFrom) return false
      const limits = grant.restrictions
      return limits != null && typeof limits === 'object' && !Array.isArray(limits) && Object.keys(limits).length === 4
        && limits.roomRecall === true && only(limits.channels, ESP32_NOTICE_CHANNEL)
        && only(limits.routeIds, route.id) && only(limits.sourceKeys, sourceKey)
    })
    if (!granted) return
    return {
      endpointId, speakerKey, capturedFrom, credentialId, scopeId, principalId, purpose, sourceKey, bindingRevision,
      terminal: { id: route.id, revision: route.revision },
    }
  }

  private async send(id: string): Promise<'sent' | 'gone'> {
    const delivery = this.store.transaction(() => {
      const now = Date.now()
      const row = this.request(id)
      if (row?.status === 'sent') return 'sent'
      if (row?.status !== 'pending') return 'gone'
      const basis = JSON.parse(row.payload) as RecallBasis
      const current = this.authorize(basis, now)
      const route = this.routes.resolve(basis.scopeId, basis.principalId, ESP32_NOTICE_CHANNEL, basis.terminal)
      const allowedUntil = route?.channel === 'esp32' && route.audienceEndpointId
        ? this.playbackDeadline?.(route, basis.purpose, now) : Infinity
      const expiresAt = Math.min(row.expires_at, allowedUntil ?? now)
      if (expiresAt <= now || row.query === null || JSON.stringify(current) !== row.payload) {
        this.store.db.prepare("UPDATE v2_room_recall_request SET query=NULL,status='gone' WHERE id=?").run(id)
        return 'gone'
      }
      const query = row.query
      const text = this.recallText(basis, query, now)
      const playbackAllowed = route?.channel === 'esp32' && route.audienceEndpointId
        ? (at: number) => this.store.transaction(() => {
          const pending = this.request(id)
          const accessibleUntil = this.playbackDeadline?.(route, basis.purpose, at)
          return pending?.status === 'sending' && pending.payload === row.payload && pending.query === query
            && accessibleUntil !== undefined && accessibleUntil > at
            && JSON.stringify(this.authorize(basis, at)) === row.payload
            && this.recallText(basis, query, at) === text
        }) : undefined
      this.store.db.prepare("UPDATE v2_room_recall_request SET status='sending' WHERE id=?").run(id)
      return { id, text, deviceId: basis.endpointId, expiresAt, ...(playbackAllowed && { playbackAllowed }) }
    })
    if (typeof delivery === 'string') return delivery
    let result: DeliveryResult = 'unknown'
    try { result = await this.deliver(delivery) }
    catch { /* The device may already have played some audio. */ }
    this.store.db.prepare("UPDATE v2_room_recall_request SET query=NULL,status=? WHERE id=? AND status='sending'").run(result, id)
    return result === 'sent' ? 'sent' : 'gone'
  }

  private request(id: string): RequestRow | undefined {
    return this.store.db.prepare('SELECT payload,query,expires_at,status FROM v2_room_recall_request WHERE id=?').get(id) as RequestRow | undefined
  }

  private recallText(basis: RecallBasis, query: string, now: number): string {
    const hits = queryMemory(this.store, basis, { query, limit: 2, selfOnly: true }, now)
    const answer = renderMemoryRecall(hits)
    // Keep the first complete item if a second item would exceed the gateway's limit.
    return answer.length <= 600 ? answer : answer.split('\n')[0]!
  }
}
