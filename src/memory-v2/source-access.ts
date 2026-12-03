import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { MemoryStore } from './store.ts'
import { connectorActivitySetupSchema, type ConnectorActivityPlan, type ObservedConnectorActivity } from './native.ts'
import { isSpokenAddressAlias, normalizeSpokenAddressAlias } from './recall-text.ts'

const key = z.string().min(1).max(200)
const tokenPattern = /^kairos-src-[A-Za-z0-9_-]{43}$/u
export const roomAudiencePredicate = 'room.recipient_alone'
const typedFactKey = z.string().trim().min(1).max(120)
const typedFactValue = z.union([z.boolean(), z.number(), z.string().trim().min(1).max(400)])
const activityPredicate = z.strictObject({ key: typedFactKey, value: typedFactValue })
export const captureFrameCount = z.number().int().min(1).max(3)
const activityCapture = z.strictObject({
  endpointId: key,
  grantId: key,
  intervalMs: z.number().int().min(1_000),
  maxWindowMs: z.number().int().positive(),
  frameCount: captureFrameCount.optional(),
})
const activitySetup = connectorActivitySetupSchema.omit({ endpointId: true }).extend({
  observed: activityPredicate.optional(),
  capture: activityCapture.optional(),
}).refine(input => !input.capture || input.observed !== undefined, 'Activity capture requires an observed condition')
const typedEvidencePermission = z.array(z.strictObject({ key: typedFactKey,
  values: z.array(typedFactValue).min(1).max(20) })).min(1).max(24)
  .refine(items => new Set(items.map(item => item.key)).size === items.length)
export const typedConnectorFacts = z.array(z.strictObject({ key: typedFactKey, value: typedFactValue, truth: z.boolean() }))
  .min(1).max(24).refine(items => new Set(items.map(item => JSON.stringify([item.key, item.value]))).size === items.length)
const roomAudio = z.strictObject({
  addressees: z.array(z.strictObject({
    key, aliases: z.array(z.string().trim().min(1).max(80)).min(1).max(12),
  })).max(12),
  addressedRequests: z.literal(true).optional(),
  addressAliases: z.array(z.string().max(80).refine(isSpokenAddressAlias)).min(1).max(8).optional(),
  recall: z.literal(true).optional(),
  manageReminders: z.literal(true).optional(),
}).refine(audio => audio.addressees.length > 0 || audio.addressedRequests === true,
  'Room audio requires ambient addressees or explicit addressed requests')
  .refine(audio => !audio.manageReminders || audio.addressedRequests === true, 'Managing reminders requires addressed requests')
  .refine(audio => !audio.addressAliases || audio.addressedRequests === true || audio.recall === true,
    'An assistant address requires addressed requests or recall permission')
  .refine(audio => {
    const aliases = audio.addressAliases?.map(normalizeSpokenAddressAlias) ?? []
    const memberAliases = audio.addressees.flatMap(target => target.aliases.map(alias =>
      normalizeSpokenAddressAlias(alias).replace(/^@ */u, '')))
    return new Set(aliases).size === aliases.length && aliases.every(alias => !memberAliases.some(member =>
      member === alias || member.startsWith(alias + ' ') || alias.startsWith(member + ' ')))
  }, 'Assistant addresses must be unique and separate from enrolled member names')

export const sourceCredentialIssueSchema = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('connector'), endpointId: key,
    activity: activitySetup.optional(),
    evidence: typedEvidencePermission.optional() }),
  z.strictObject({ source: z.literal('room-dialogue'), endpointId: key, speakerKey: key, addresseeKey: key.optional(),
    audio: roomAudio.optional() }).refine(route => route.audio?.addressees.length === 0
    ? route.addresseeKey === undefined
    : route.addresseeKey !== undefined, 'A fixed addressee is required for ambient room access'),
])
export const sourceCredentialIdSchema = z.uuid()

export type SourceCredentialRoute = z.infer<typeof sourceCredentialIssueSchema>
export type ExternalIngressSource = SourceCredentialRoute['source']
type ActivitySetup = z.infer<typeof connectorActivitySetupSchema>
type ActivityPermission = ConnectorActivityPlan & { observed?: z.infer<typeof activityPredicate>; capture?: ActivityCapturePermission }

export type ActivityCapturePermission = z.infer<typeof activityCapture>

export interface ObservedCapturePermission {
  id: string
  activity: ObservedConnectorActivity
  capture: ActivityCapturePermission
}

export interface SourceBindingSnapshot {
  revision: number
  peopleBySender?: Readonly<Record<string, string>>
}

export type ResolveSourceBinding = (source: ExternalIngressSource, endpointId: string) => SourceBindingSnapshot | undefined

export interface IssuedSourceCredential {
  id: string
  /** Sent once to the administrator at issuance or rotation. */
  token: string
}

interface StoredCredential {
  id: string
  created_at: number
  source: ExternalIngressSource
  endpoint_id: string
  binding_revision: number
  speaker_key: string | null
  addressee_key: string | null
  audio_plan_json: string | null
  evidence_plan_json: string | null
}

interface SourceCredentialProvenance { id: string; issuedAt: number }

interface RoomAudienceCredential extends SourceCredentialProvenance {
  endpointId: string
}

interface StoredObservedCapture {
  id: string
  endpoint_id: string
  binding_revision: number
  plan_json: string
}

const schema = `
  CREATE TABLE IF NOT EXISTS v2_source_credential (
    id TEXT PRIMARY KEY NOT NULL,
    token_digest BLOB NOT NULL UNIQUE CHECK(length(token_digest) = 32),
    source TEXT NOT NULL CHECK(source IN ('connector', 'room-dialogue')),
    endpoint_id TEXT NOT NULL,
    binding_revision INTEGER NOT NULL CHECK(binding_revision > 0),
    speaker_key TEXT,
    addressee_key TEXT,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    CHECK (
      (source = 'connector' AND speaker_key IS NULL AND addressee_key IS NULL)
      OR (source = 'room-dialogue' AND speaker_key IS NOT NULL AND addressee_key IS NOT NULL)
    )
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_source_activity_permission (
    credential_id TEXT PRIMARY KEY NOT NULL REFERENCES v2_source_credential(id),
    plan_json TEXT NOT NULL CHECK(json_valid(plan_json))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_source_room_audio_permission (
    credential_id TEXT PRIMARY KEY NOT NULL REFERENCES v2_source_credential(id),
    plan_json TEXT NOT NULL CHECK(json_valid(plan_json))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_source_typed_evidence_permission (
    credential_id TEXT PRIMARY KEY NOT NULL REFERENCES v2_source_credential(id),
    plan_json TEXT NOT NULL CHECK(json_valid(plan_json))
  ) STRICT;
`

const credentialSelection = `SELECT credential.id, credential.created_at, source, endpoint_id, binding_revision, speaker_key, addressee_key,
  audio.plan_json AS audio_plan_json, typed.plan_json AS evidence_plan_json FROM v2_source_credential AS credential
  LEFT JOIN v2_source_room_audio_permission AS audio ON audio.credential_id=credential.id
  LEFT JOIN v2_source_typed_evidence_permission AS typed ON typed.credential_id=credential.id`

const observedCaptureSelection = `SELECT credential.id, credential.endpoint_id, credential.binding_revision, permission.plan_json
  FROM v2_source_credential AS credential
  JOIN v2_source_activity_permission AS permission ON permission.credential_id=credential.id
  WHERE credential.source='connector' AND credential.revoked_at IS NULL
    AND json_type(permission.plan_json,'$.capture')='object'`

function digest(token: string): Buffer {
  return createHash('sha256').update(token, 'ascii').digest()
}

function roomPairIsEnrolled(route: SourceCredentialRoute, binding: SourceBindingSnapshot): boolean {
  if (route.source === 'connector') return true
  const people = binding.peopleBySender
  if (!people || !Object.hasOwn(people, route.speakerKey)) return false
  const speaker = people[route.speakerKey]
  if (!speaker) return false
  if (route.addresseeKey === undefined) return route.audio?.addressedRequests === true && route.audio.addressees.length === 0
  const enrolledTarget = (key: string) => Object.hasOwn(people, key) && Boolean(people[key]) && people[key] !== speaker
  if (!enrolledTarget(route.addresseeKey)) return false
  if (!route.audio) return true
  const targets = route.audio.addressees
  return targets.some(target => target.key === route.addresseeKey) && targets.every(target => enrolledTarget(target.key))
    && new Set(targets.map(target => people[target.key])).size === targets.length
}

export class SourceAccess {
  constructor(
    private readonly store: MemoryStore,
    private readonly resolveBinding: ResolveSourceBinding,
    private readonly resolveActivityPlan?: (input: ActivitySetup) => ConnectorActivityPlan,
  ) {
    store.db.exec(schema)
  }

  issue(input: SourceCredentialRoute, now = Date.now()): IssuedSourceCredential {
    const route = sourceCredentialIssueSchema.parse(input)
    return this.store.transaction(() => {
      const binding = this.resolveBinding(route.source, route.endpointId)
      if (!binding || !Number.isSafeInteger(binding.revision) || binding.revision < 1) {
        throw new Error('Source access requires an enrolled native endpoint')
      }
      if (!roomPairIsEnrolled(route, binding)) {
        throw new Error('Room source access requires two distinct enrolled principals')
      }
      if (route.source === 'connector' && route.activity) {
        const { observed, capture, ...setup } = route.activity
        if (!this.resolveActivityPlan) throw new Error('Connector activity control is unavailable')
        if (observed && !route.evidence?.some(field => field.key === observed.key && field.values.includes(observed.value))) {
          throw new Error('Observed activity requires the exact typed connector value to be enrolled')
        }
        const plan = this.resolveActivityPlan({ ...setup, endpointId: route.endpointId })
        if (capture && !plan.endpoints.some(endpoint => endpoint.source === 'esp32-sense' && endpoint.endpointId === capture.endpointId)) {
          throw new Error('Activity capture requires an ESP32 endpoint in the enrolled activity')
        }
        return this.insert(route, binding.revision, now, { ...plan, observed, capture })
      }
      return this.insert(route, binding.revision, now)
    })
  }

  rotate(id: string, now = Date.now()): IssuedSourceCredential | undefined {
    if (!sourceCredentialIdSchema.safeParse(id).success) return
    return this.store.transaction(() => {
      const current = this.store.db.prepare(`${credentialSelection} WHERE credential.id = ? AND revoked_at IS NULL`)
        .get(id) as StoredCredential | undefined
      const route = current && this.currentRoute(current)
      if (!current || !route) return
      const activity = this.store.db.prepare('SELECT plan_json FROM v2_source_activity_permission WHERE credential_id=?').get(id)
      const plan = typeof activity?.plan_json === 'string' ? JSON.parse(activity.plan_json) as ActivityPermission : undefined
      if (plan?.capture && !this.observedCapturePermission(id)) return
      const issued = this.insert(route, current.binding_revision, now, plan)
      this.revoke(id, now)
      return issued
    })
  }

  revoke(id: string, now = Date.now()): boolean {
    if (!sourceCredentialIdSchema.safeParse(id).success) return false
    return this.store.db.prepare(`
      UPDATE v2_source_credential SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL
    `).run(now, id).changes === 1
  }

  authorize<S extends ExternalIngressSource>(
    token: string,
    expectedSource: S,
  ): Extract<SourceCredentialRoute, { source: S }> | undefined {
    const current = this.activeCredential(token, expectedSource)
    return (current && this.currentRoute(current)) as Extract<SourceCredentialRoute, { source: S }> | undefined
  }

  /** Recheck the credential and enqueue under the same write lock as rotation and rebinding. */
  withCredential<S extends ExternalIngressSource, T>(
    token: string,
    expectedSource: S,
    callback: (route: Extract<SourceCredentialRoute, { source: S }>) => T,
  ): T | undefined {
    if (!tokenPattern.test(token)) return
    return this.store.transaction(() => {
      const route = this.authorize(token, expectedSource)
      if (route) return callback(route)
    })
  }

  withStructuredCredential<T>(token: string,
    callback: (route: Extract<SourceCredentialRoute, { source: 'connector' }>, provenance: SourceCredentialProvenance) => T,
  ): T | undefined {
    if (!tokenPattern.test(token)) return
    return this.store.transaction(() => {
      const current = this.activeCredential(token, 'connector')
      const route = current && this.currentRoute(current)
      if (current && route?.source === 'connector' && route.evidence) {
        return callback(route, { id: current.id, issuedAt: current.created_at })
      }
    })
  }

  private activeCredential(token: string, source: ExternalIngressSource): StoredCredential | undefined {
    if (!tokenPattern.test(token)) return
    // Index a digest of a random 256-bit token. Neither the prefix nor the UUID grants access.
    return this.store.db.prepare(`${credentialSelection} WHERE token_digest = ? AND source = ? AND revoked_at IS NULL`)
      .get(digest(token), source) as StoredCredential | undefined
  }

  allowsStructuredCredential(endpointId: string, bindingRevision: number, credentialId?: string): boolean {
    const credentials = `SELECT 1 FROM v2_source_credential AS credential
      JOIN v2_source_typed_evidence_permission AS typed ON typed.credential_id=credential.id
      WHERE credential.source='connector' AND credential.endpoint_id=? AND credential.binding_revision=?`
    if (credentialId === undefined) {
      // Earlier external observations lack exact provenance and cannot prove current state after upgrade.
      return !this.store.db.prepare(`${credentials} LIMIT 1`).get(endpointId, bindingRevision)
    }
    return this.store.db.prepare(`${credentials} AND credential.id=? AND credential.revoked_at IS NULL`)
      .get(endpointId, bindingRevision, credentialId) !== undefined
  }

  withRoomAudienceCredential<T>(token: string, callback: (credential: RoomAudienceCredential) => T): T | undefined {
    if (!tokenPattern.test(token)) return
    return this.store.transaction(() => {
      const row = this.store.db.prepare(`${credentialSelection}
        WHERE token_digest=? AND source='connector' AND revoked_at IS NULL`)
        .get(digest(token)) as StoredCredential | undefined
      if (row && this.allowsRoomAudience(row)) {
        return callback({ id: row.id, endpointId: row.endpoint_id, issuedAt: row.created_at })
      }
    })
  }

  isRoomAudienceCredential(id: string, endpointId: string): boolean {
    const row = this.store.db.prepare(`${credentialSelection}
      WHERE credential.id=? AND endpoint_id=? AND source='connector' AND revoked_at IS NULL`)
      .get(id, endpointId) as StoredCredential | undefined
    return row !== undefined && this.allowsRoomAudience(row)
  }

  private allowsRoomAudience(row: StoredCredential): boolean {
    const route = this.currentRoute(row)
    return route?.source === 'connector' && route.evidence?.some(({ key, values }) =>
      key === roomAudiencePredicate && values.includes(true) && values.includes(false)) === true
  }

  roomRecallCredential(token: string): string | undefined {
    if (!tokenPattern.test(token)) return
    const row = this.store.db.prepare("SELECT id,endpoint_id,speaker_key FROM v2_source_credential WHERE token_digest=? AND source='room-dialogue' AND revoked_at IS NULL")
      .get(digest(token))
    if (row && typeof row.speaker_key === 'string'
      && this.isRoomRecallCredential(String(row.id), String(row.endpoint_id), row.speaker_key)) return String(row.id)
  }

  isRoomRecallCredential(id: string, endpointId: string, speakerKey: string): boolean {
    const row = this.store.db.prepare(`${credentialSelection} WHERE credential.id=? AND source='room-dialogue' AND endpoint_id=? AND speaker_key=? AND revoked_at IS NULL`)
      .get(id, endpointId, speakerKey) as StoredCredential | undefined
    const route = row && this.currentRoute(row)
    return route?.source === 'room-dialogue' && route.audio?.recall === true
  }

  authorizeActivity(token: string): ConnectorActivityPlan | undefined {
    const permission = this.activityPermission(token)?.permission
    if (permission && !permission.observed) return permission
  }

  authorizeObservedActivity(token: string): ObservedConnectorActivity | undefined {
    const current = this.activityPermission(token)
    if (!current?.permission.observed) return
    const { observed: predicate, capture: _capture, ...plan } = current.permission
    return { plan, predicate, credentialId: current.id }
  }

  listObservedCapturePermissions(): ObservedCapturePermission[] {
    const statement = this.store.db.prepare(`${observedCaptureSelection} ORDER BY credential.created_at, credential.id`)
    const rows = statement.all() as unknown as StoredObservedCapture[]
    return rows.map(row => this.currentObservedCapture(row)).filter(item => item !== undefined)
  }

  observedCapturePermission(id: string): ObservedCapturePermission | undefined {
    if (!sourceCredentialIdSchema.safeParse(id).success) return
    const row = this.store.db.prepare(`${observedCaptureSelection} AND credential.id=?`)
      .get(id) as StoredObservedCapture | undefined
    if (row) return this.currentObservedCapture(row)
  }

  private currentObservedCapture(row: StoredObservedCapture): ObservedCapturePermission | undefined {
    if (this.resolveBinding('connector', row.endpoint_id)?.revision !== row.binding_revision || !this.resolveActivityPlan) return
    const { observed: predicate, capture, ...plan } = JSON.parse(row.plan_json) as ActivityPermission
    if (!predicate || !capture || plan.endpointId !== row.endpoint_id) return
    let current
    try {
      current = this.resolveActivityPlan({
        endpointId: row.endpoint_id, actorId: plan.actorId, maxDurationMs: plan.maxDurationMs,
        endpoints: plan.endpoints.filter(endpoint => endpoint.source !== 'connector' || endpoint.endpointId !== row.endpoint_id)
          .map(({ source, endpointId }) => ({ source, endpointId })),
      })
    } catch { return }
    if (current.scopeId !== plan.scopeId || current.purpose !== plan.purpose
      || current.endpoints.length !== plan.endpoints.length || !current.endpoints.every((endpoint, index) => {
        const enrolled = plan.endpoints[index]
        return endpoint.source === enrolled?.source && endpoint.endpointId === enrolled.endpointId
          && endpoint.bindingRevision === enrolled.bindingRevision
      })) return
    return { id: row.id, activity: { plan, predicate, credentialId: row.id }, capture }
  }

  private activityPermission(token: string): { id: string; permission: ActivityPermission } | undefined {
    if (!this.authorize(token, 'connector')) return
    const row = this.store.db.prepare(`SELECT credential.id, permission.plan_json FROM v2_source_activity_permission AS permission
      JOIN v2_source_credential AS credential ON credential.id=permission.credential_id
      WHERE credential.token_digest=? AND credential.revoked_at IS NULL`).get(digest(token))
    if (typeof row?.id === 'string' && typeof row.plan_json === 'string') {
      return { id: row.id, permission: JSON.parse(row.plan_json) as ActivityPermission }
    }
  }

  withActivityCredential<T>(token: string, callback: (plan: ConnectorActivityPlan) => T): T | undefined {
    if (!tokenPattern.test(token)) return
    return this.store.transaction(() => {
      const plan = this.authorizeActivity(token)
      if (plan) return callback(plan)
    })
  }

  private insert(route: SourceCredentialRoute, bindingRevision: number, now: number,
    activity?: ActivityPermission): IssuedSourceCredential {
    const id = randomUUID()
    const token = 'kairos-src-' + randomBytes(32).toString('base64url')
    this.store.db.prepare(`
      INSERT INTO v2_source_credential (
        id, token_digest, source, endpoint_id, binding_revision, speaker_key, addressee_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, digest(token), route.source, route.endpointId, bindingRevision,
      route.source === 'room-dialogue' ? route.speakerKey : null,
      // Addressed-only credentials use the speaker key to satisfy the existing SQLite constraint.
      route.source === 'room-dialogue' ? route.addresseeKey ?? route.speakerKey : null,
      now,
    )
    if (activity) this.store.db.prepare('INSERT INTO v2_source_activity_permission VALUES (?, ?)')
      .run(id, JSON.stringify(activity))
    if (route.source === 'connector' && route.evidence) {
      this.store.db.prepare('INSERT INTO v2_source_typed_evidence_permission VALUES (?, ?)').run(id, JSON.stringify(route.evidence))
    }
    if (route.source === 'room-dialogue' && route.audio) {
      this.store.db.prepare('INSERT INTO v2_source_room_audio_permission VALUES (?, ?)').run(id, JSON.stringify(route.audio))
    }
    return { id, token }
  }

  private currentRoute(current: StoredCredential): SourceCredentialRoute | undefined {
    const binding = this.resolveBinding(current.source, current.endpoint_id)
    if (!binding || binding.revision !== current.binding_revision) return
    if (current.source === 'connector') {
      const evidence = current.evidence_plan_json ? typedEvidencePermission.parse(JSON.parse(current.evidence_plan_json)) : undefined
      return { source: current.source, endpointId: current.endpoint_id, ...(evidence && { evidence }) }
    }
    if (!current.speaker_key || !current.addressee_key) return
    const audio = current.audio_plan_json ? roomAudio.parse(JSON.parse(current.audio_plan_json)) : undefined
    const addressedOnly = audio?.addressedRequests === true && audio.addressees.length === 0
    if (addressedOnly && current.addressee_key !== current.speaker_key) return
    const route = {
      source: current.source, endpointId: current.endpoint_id,
      speakerKey: current.speaker_key,
      ...(!addressedOnly && { addresseeKey: current.addressee_key }),
      ...(audio && { audio }),
    }
    if (roomPairIsEnrolled(route, binding)) return route
  }
}
