import { z } from 'zod'
import type { DeviceApiHost } from '../device-api.ts'
import { boundedJson, send } from './control.ts'
import type { NativeAudienceBinding, NativeIngress } from './native.ts'
import { canRememberEvidence } from './runtime.ts'
import type { SourceAccess } from './source-access.ts'
import type { MemoryStore } from './store.ts'

const audienceFreshnessMs = 15_000
const audienceSnapshot = z.strictObject({
  observedAt: z.iso.datetime({ offset: true }),
  recipientAlone: z.boolean().nullable(),
})

type AudienceSnapshot = z.output<typeof audienceSnapshot>
export type AudienceTarget = Pick<NativeAudienceBinding, 'endpointId' | 'scopeId' | 'recipientId' | 'deviceId' | 'purpose'>
type RecordStatus = 'recorded' | 'duplicate' | 'ignored' | 'unauthorized'
type AudienceRow = {
  binding_revision: number
  credential_id: string
  grant_id: string
  observed_at: number
  recipient_alone: 0 | 1 | null
  alone_since: number | null
}

export class RoomAudience {
  constructor(private readonly store: MemoryStore, private readonly native: Pick<NativeIngress, 'audienceBinding'>,
    private readonly sourceAccess: Pick<SourceAccess, 'withRoomAudienceCredential' | 'isRoomAudienceCredential'>) {
    store.transaction(() => {
      store.db.exec(`
        CREATE TABLE IF NOT EXISTS v2_room_audience (
          endpoint_id TEXT PRIMARY KEY NOT NULL,
          binding_revision INTEGER NOT NULL,
          credential_id TEXT NOT NULL,
          grant_id TEXT NOT NULL,
          observed_at INTEGER NOT NULL,
          recipient_alone INTEGER CHECK(recipient_alone IN (0,1)),
          alone_since INTEGER
        ) STRICT
      `)
      if (!store.db.prepare('PRAGMA table_info(v2_room_audience)').all().some(column => column.name === 'alone_since')) {
        store.db.exec('ALTER TABLE v2_room_audience ADD COLUMN alone_since INTEGER')
      }
    })
  }

  record(token: string, input: AudienceSnapshot, now = Date.now()): RecordStatus {
    return this.sourceAccess.withRoomAudienceCredential(token, ({ id, endpointId, issuedAt }): RecordStatus => {
      const binding = this.native.audienceBinding(endpointId)
      if (!binding) return 'unauthorized'
      const observedAt = Date.parse(input.observedAt)
      if (!Number.isSafeInteger(observedAt) || observedAt < issuedAt || observedAt > now
        || observedAt + audienceFreshnessMs <= now) return 'ignored'
      const grant = this.grants(binding, observedAt, now)[0]
      if (!grant) return 'unauthorized'

      const prior = this.read(endpointId)
      const recipientAlone = input.recipientAlone === null ? null : Number(input.recipientAlone)
      if (prior && prior.observed_at > observedAt) {
        if (recipientAlone === 1 || prior.recipient_alone !== 1 || prior.binding_revision !== binding.bindingRevision
          || prior.alone_since === null || observedAt < prior.alone_since) return 'ignored'
        // A late contradictory snapshot invalidates the older part of the current coverage.
        this.store.db.prepare('UPDATE v2_room_audience SET alone_since=observed_at WHERE endpoint_id=?').run(endpointId)
        return 'recorded'
      }
      if (prior?.observed_at === observedAt) {
        if (prior.recipient_alone === recipientAlone || prior.recipient_alone === null) return 'duplicate'
        this.store.db.prepare('UPDATE v2_room_audience SET recipient_alone=NULL,alone_since=NULL WHERE endpoint_id=?').run(endpointId)
        return 'recorded'
      }
      const continues = prior?.recipient_alone === 1 && prior.binding_revision === binding.bindingRevision
        && prior.credential_id === id && prior.grant_id === grant.id && now < prior.observed_at + audienceFreshnessMs
      const aloneSince = recipientAlone === 1 ? (continues ? prior.alone_since ?? prior.observed_at : observedAt) : null
      this.store.db.prepare(`INSERT INTO v2_room_audience VALUES (?,?,?,?,?,?,?) ON CONFLICT(endpoint_id) DO UPDATE SET
        binding_revision=excluded.binding_revision,credential_id=excluded.credential_id,grant_id=excluded.grant_id,
        observed_at=excluded.observed_at,recipient_alone=excluded.recipient_alone,alone_since=excluded.alone_since`)
        .run(endpointId, binding.bindingRevision, id, grant.id, observedAt, recipientAlone, aloneSince)
      return 'recorded'
    }) ?? 'unauthorized'
  }

  expiresAt(target: AudienceTarget, now: number): number | undefined {
    return this.lease(target, now)?.expiresAt
  }

  covers(target: AudienceTarget, now: number, capturedFrom: number, capturedTo: number): boolean {
    if (!Number.isSafeInteger(capturedFrom) || !Number.isSafeInteger(capturedTo)
      || capturedFrom > capturedTo || capturedTo > now || capturedFrom + audienceFreshnessMs <= now) return false
    const lease = this.lease(target, now)
    return lease !== undefined && lease.aloneSince <= capturedFrom && capturedTo < lease.expiresAt
  }

  private lease({ endpointId, scopeId, recipientId, deviceId, purpose }: AudienceTarget, now: number) {
    return this.store.transaction(() => {
      const binding = this.native.audienceBinding(endpointId)
      if (!binding || binding.scopeId !== scopeId || binding.recipientId !== recipientId
        || binding.deviceId !== deviceId || binding.purpose !== purpose) return
      const state = this.read(endpointId)
      if (!state || state.recipient_alone !== 1 || state.binding_revision !== binding.bindingRevision
        || state.observed_at > now || now >= state.observed_at + audienceFreshnessMs
        || !this.sourceAccess.isRoomAudienceCredential(state.credential_id, endpointId)) return
      const grant = this.grants(binding, state.observed_at, now).find(item => item.id === state.grant_id)
      if (grant) return { aloneSince: state.alone_since ?? state.observed_at,
        expiresAt: Math.min(state.observed_at + audienceFreshnessMs, grant.validTo ?? Infinity) }
    })
  }

  private read(endpointId: string): AudienceRow | undefined {
    return this.store.db.prepare('SELECT * FROM v2_room_audience WHERE endpoint_id=?').get(endpointId) as AudienceRow | undefined
  }

  private grants(binding: NativeAudienceBinding, observedAt: number, now: number) {
    return this.store.listGrants(binding.scopeId, now).filter(grant => grant.validFrom <= observedAt
      && canRememberEvidence(grant, binding.recipientId, binding.purpose, binding.sourceKey, 'room-audience'))
  }
}

export function registerRoomAudience(web: DeviceApiHost, audience: RoomAudience): () => void {
  return web.register({
    kind: 'exact', path: '/kairos/api/memory-v2/room-audience',
    async handler(request, response) {
      const token = request.headers['x-kairos-source-token']
      if (typeof token !== 'string') return send(response, { error: 'Unauthorized' }, 401)
      if (request.method !== 'POST') return send(response, { error: 'Unsupported method' }, 405)
      let input: AudienceSnapshot
      try { input = audienceSnapshot.parse(await boundedJson(request)) }
      catch { return send(response, { error: 'Invalid room audience state' }, 400) }
      try {
        const status = audience.record(token, input)
        if (status === 'unauthorized') return send(response, { error: 'Unauthorized' }, 401)
        return send(response, { status }, 202)
      } catch {
        return send(response, { error: 'Room audience state unavailable' }, 503)
      }
    },
  })
}
