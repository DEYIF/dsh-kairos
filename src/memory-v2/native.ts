import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { SemanticExtractor } from './extractor.ts'
import { bindConnectorPredicate, connectorPredicateCatalogSchema, matchesPredicateAlias, matchingConnectorPredicates, type ConnectorPredicateTarget } from './connector-predicates.ts'
import { canProjectEvidence, projectScopedEvidence, putVerifiedInboxReminder, type ScopedEvidenceProjectionInput, type ScopedEvidenceProjectionPolicy } from './projection.ts'
import {
  inboxReminderBasis, inboxReminderRoute, initializeInboxReminderOwnership, ownsInboxReminderBasis, recordInboxReminderOwnership,
  storedInboxReminderOwnership, type InboxReminderOwner,
} from './inbox-reminder-ownership.ts'
import { parseInboxReminder, parseInboxReminderChange, type ParsedInboxReminderTime } from './inbox-reminder-text.ts'
import { canRememberEvidence, type MemoryRuntime, type NoticeIntent } from './runtime.ts'
import type { EvidenceParticipant } from './types.ts'
import type { SemanticFact, SemanticPredicate, SemanticValue } from './semantics.ts'
import { noticeChannel as channel } from './terminal-routes.ts'
import { isTimeZone, resolveTime, type TimeIntent } from '../time.ts'
import { sourceTimestamp } from '../source-time.ts'
import type { AudienceTarget } from './room-audience.ts'

const key = z.string().min(1).max(200)
const audienceDeviceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u)
  .refine(id => id !== 'local' && id !== 'kairos-szpi')
const source = z.enum(['inbox', 'duet', 'esp32-voice', 'esp32-sense', 'connector', 'room-dialogue'])
const episodeSource = z.enum(['esp32-sense', 'connector'])
const observationPredicateSchema = z.strictObject({
  key: z.string().trim().min(1).max(120),
  value: z.union([z.string().trim().min(1).max(400), z.number(), z.boolean()]),
})
const observationPredicatesSchema = z.array(observationPredicateSchema).max(24).refine(
  predicates => new Set(predicates.map(({ key, value }) => JSON.stringify([key, value]))).size === predicates.length,
  'Observation predicates must have distinct key and value pairs',
)
const observationCompositionsSchema = z.array(z.strictObject({
  aliases: z.array(z.string().trim().min(1).max(450)).min(1).max(20),
  observation: observationPredicateSchema,
  context: observationPredicateSchema.extend({ endpointId: key }),
})).min(1).max(24)
const ambientHandoversSchema = z.array(z.strictObject({
  speakerId: key,
  addresseeId: key,
  recipientId: key,
  aliases: z.array(z.string().trim().min(1).max(80)).min(1).max(12),
  channel,
  validForMs: z.number().int().positive().max(24 * 60 * 60 * 1_000),
})).max(24).refine(routes => {
  const aliasesByPair = new Map<string, string[]>()
  const triples = new Set<string>()
  for (const route of routes) {
    const { speakerId, addresseeId, recipientId, aliases } = route
    if (new Set([speakerId, addresseeId, recipientId]).size !== 3) return false
    const triple = JSON.stringify([speakerId, addresseeId, recipientId])
    if (triples.has(triple)) return false
    triples.add(triple)
    const pair = JSON.stringify([speakerId, addresseeId])
    const used = aliasesByPair.get(pair) ?? []
    for (const alias of aliases) {
      if (matchesPredicateAlias({ key: 'condition', value: alias }, used)) return false
      used.push(alias)
    }
    aliasesByPair.set(pair, used)
  }
  return true
}, 'Ambient handovers require distinct people, unique tuples and unambiguous recipient aliases')

export const nativeBindingSchema = z.strictObject({
  source,
  endpointId: key,
  sourceKey: key,
  scopeId: key,
  timeZone: z.string().refine(isTimeZone),
  purpose: key,
  peopleBySender: z.record(key, key).optional(),
  devicePersonId: key.optional(),
  audienceDeviceId: audienceDeviceId.optional(),
  audienceEndpointId: key.optional(),
  predicateCatalog: connectorPredicateCatalogSchema.optional(),
  observationPredicates: observationPredicatesSchema.optional(),
  observationCompositions: observationCompositionsSchema.optional(),
  providerActivityWindow: z.literal(true).optional(),
  addressedReminders: z.record(key, channel).optional(),
  ambientReminders: z.record(key, z.record(key, channel)).optional(),
  ambientHandovers: ambientHandoversSchema.optional(),
  futureEpisodeWindowMs: z.number().int().positive().optional(),
  rolesByPerson: z.record(key, z.array(key).max(20)).optional(),
})

type NativeBinding = z.infer<typeof nativeBindingSchema>
type NativeSource = z.infer<typeof source>
type NativeProjectionInput = ScopedEvidenceProjectionInput & { cameraAudienceCapturedTo?: number }
type CameraAudienceCheck = (target: AudienceTarget, now: number, capturedFrom: number, capturedTo: number) => boolean
export interface NativeAudienceBinding {
  endpointId: string
  bindingRevision: number
  scopeId: string
  sourceKey: string
  purpose: string
  recipientId: string
  deviceId: string
}

export interface NativeSignal {
  source: NativeSource
  endpointId: string
  externalId: string
  kind: ScopedEvidenceProjectionInput['kind']
  mode: ScopedEvidenceProjectionInput['mode']
  text: string
  recordedAt?: string
  capturedFrom?: string
  capturedTo?: string
  actorKey?: string
  addresseeKey?: string
  addresseeVocative?: string
  attributionEvidenceId?: string
  legacyRequestHistory?: true
  inboxOneShotOwner?: InboxReminderOwner
}
const activityWindow = {
  episodeId: key,
  actorId: key.optional(),
  startsAt: z.number().int().nonnegative(),
  endsAt: z.number().int().nonnegative(),
}
export const nativeActivitySchema = z.strictObject({ source, endpointId: key, ...activityWindow })

export const nativeActivityGroupSchema = z.strictObject({
  ...activityWindow,
  endpoints: z.array(z.strictObject({ source: episodeSource, endpointId: key })).min(2).max(20),
})

const connectorEndpointSchema = z.strictObject({ source: episodeSource, endpointId: key })
const epochMillis = z.number().int().nonnegative().max(8_640_000_000_000_000)
export const connectorActivitySetupSchema = z.strictObject({
  endpointId: key,
  actorId: key,
  endpoints: z.array(connectorEndpointSchema).max(19),
  maxDurationMs: z.number().int().positive(),
})
export const connectorActivityStartSchema = z.strictObject({ activityId: key, startedAt: epochMillis })
export const connectorActivityEndSchema = z.strictObject({ activityId: key, endedAt: epochMillis })

export type ConnectorActivitySetup = z.infer<typeof connectorActivitySetupSchema>
export type ConnectorActivityStart = z.infer<typeof connectorActivityStartSchema>
export type ConnectorActivityEnd = z.infer<typeof connectorActivityEndSchema>

export interface ConnectorActivityPlan {
  endpointId: string
  actorId: string
  scopeId: string
  purpose: string
  maxDurationMs: number
  providerActivityWindow?: true
  endpoints: Array<z.infer<typeof connectorEndpointSchema> & { bindingRevision: number }>
}

export interface ObservedConnectorActivity {
  plan: ConnectorActivityPlan
  predicate: { key: string; value: SemanticValue }
  credentialId?: string
}

export interface ConnectorActivityResult {
  status: 'opened' | 'closed' | 'duplicate' | 'ignored'
  episodeId: string
  actionIds?: string[]
}

/** A trusted provider supplies enrolled speaker and addressee principals and the original capture time. */
export const nativeRoomUtteranceSchema = z.strictObject({
  endpointId: key,
  externalId: key,
  speakerKey: key,
  addresseeKey: key,
  capturedFrom: z.iso.datetime({ offset: true }),
  capturedTo: z.iso.datetime({ offset: true }).optional(),
  text: z.string().trim().min(1).max(4000),
})
export const nativeRoomAddressedUtteranceSchema = nativeRoomUtteranceSchema.omit({ addresseeKey: true })

export type NativeActivityGroup = z.infer<typeof nativeActivityGroupSchema>
export type NativeRoomUtterance = z.infer<typeof nativeRoomUtteranceSchema>

interface RoomAudioParties {
  endpointId: string
  speakerKey: string
  addresseeKeys: readonly string[]
  addressedRequests?: true
}

export interface NativeCaptureTarget {
  scopeId: string
  sourceKey: string
  purpose: string
  actorId: string
  episodeId: string
  endsAt: number
  audienceEndpointId?: string
}

type Activity = z.infer<typeof nativeActivitySchema>
type VerifiedActivity = Activity & { actorId: string; connectorOwner?: string; providerActivityWindow?: true }
type ProviderWindow = { startsAt: number; endsAt: number }
type ConnectorActivityRow = {
  episode_id: string
  scope_id: string
  owner_endpoint_id: string
  plan_hash: string
  starts_at: number | null
  ends_at: number
  closed_at: number | null
}
type ObservedActivityRow = {
  plan_hash: string
  last_event_at: number
  activity_id: string | null
  opening_credential_id: string | null
}
type BindingRow = { payload: string; revision: number }
type Job = {
  id: string
  source: NativeSource
  endpoint_id: string
  binding_revision: number
  payload: string
  attempts: number
  expires_at: number
}

const schema = `
  CREATE TABLE IF NOT EXISTS v2_native_binding (
    source TEXT NOT NULL, endpoint_id TEXT NOT NULL, payload TEXT NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY(source, endpoint_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_native_activity (
    source TEXT NOT NULL, endpoint_id TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(source, endpoint_id),
    FOREIGN KEY(source, endpoint_id) REFERENCES v2_native_binding(source, endpoint_id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_native_job (
    id TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL, endpoint_id TEXT NOT NULL, binding_revision INTEGER NOT NULL,
    payload TEXT NOT NULL, attempts INTEGER NOT NULL, available_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS v2_native_job_available ON v2_native_job(available_at);
  CREATE TABLE IF NOT EXISTS v2_connector_activity (
    episode_id TEXT PRIMARY KEY NOT NULL,
    scope_id TEXT NOT NULL,
    owner_endpoint_id TEXT NOT NULL,
    plan_hash TEXT NOT NULL,
    starts_at INTEGER,
    ends_at INTEGER NOT NULL,
    closed_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS v2_connector_activity_expiry ON v2_connector_activity(ends_at) WHERE closed_at IS NULL;
  CREATE TABLE IF NOT EXISTS v2_connector_observed_activity (
    scope_id TEXT NOT NULL,
    owner_endpoint_id TEXT NOT NULL,
    plan_hash TEXT NOT NULL,
    last_event_at INTEGER NOT NULL,
    activity_id TEXT,
    opening_credential_id TEXT,
    PRIMARY KEY(scope_id, owner_endpoint_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_native_event_receipt (id TEXT PRIMARY KEY NOT NULL) STRICT;
`

function millis(time: string | undefined): number | undefined {
  const canonical = sourceTimestamp(time)
  const value = canonical === undefined ? undefined : Date.parse(canonical)
  return value !== undefined && value >= 0 ? value : undefined
}

function inboxTimeIntent(time: ParsedInboxReminderTime, evidenceId: string): TimeIntent {
  const origin = { kind: 'message' as const, id: evidenceId }
  if ('minutes' in time) return { kind: 'after_source', minutes: time.minutes, origin }
  if ('days' in time) return { kind: 'source_calendar', days: time.days, localTime: time.localTime, origin }
  return { kind: 'calendar', date: time.date, localTime: time.localTime, origin }
}

function own<T>(map: Record<string, T> | undefined, name: string | undefined): T | undefined {
  return name && map && Object.hasOwn(map, name) ? map[name] : undefined
}

function isEpisodeSource(value: NativeSource): value is z.infer<typeof episodeSource> {
  return value === 'esp32-sense' || value === 'connector'
}

function nativeEvidenceId(binding: Pick<NativeBinding, 'scopeId' | 'source' | 'endpointId'>, externalId: string, kind: NativeSignal['kind']): string {
  return 'native:' + createHash('sha256').update(JSON.stringify([
    binding.scopeId, binding.source, binding.endpointId, externalId, kind,
  ])).digest('hex')
}

function connectorEpisodeId(plan: ConnectorActivityPlan, activityId: string): string {
  return 'connector-episode:' + createHash('sha256')
    .update(JSON.stringify([plan.scopeId, plan.endpointId, activityId])).digest('hex')
}

function connectorPlanHash(plan: ConnectorActivityPlan): string {
  return createHash('sha256').update(JSON.stringify([
    plan.scopeId, plan.purpose, plan.endpointId, plan.actorId, plan.maxDurationMs,
    plan.endpoints.map(endpoint => [endpoint.source, endpoint.endpointId, endpoint.bindingRevision]),
    ...(plan.providerActivityWindow ? [true] : []),
  ])).digest('hex')
}

const OBSERVED_ACTIVITY_PREFIX = 'observed:'

function observedPlanHash({ plan, predicate }: ObservedConnectorActivity): string {
  return createHash('sha256').update(JSON.stringify([connectorPlanHash(plan), predicate.key, predicate.value])).digest('hex')
}

export class NativeIngress {
  private worker: Promise<void> | undefined

  constructor(private readonly runtime: MemoryRuntime, private readonly extractor: SemanticExtractor,
    private readonly withdrawOutbox?: (id: string) => void,
    private readonly outboxStatus?: (id: string) => 'pending' | 'sent' | 'dropped' | undefined) {
    runtime.store.transaction(() => {
      const { db } = runtime.store
      db.exec(schema)
      initializeInboxReminderOwnership(runtime.store)
      const columns = db.prepare('PRAGMA table_info(v2_connector_observed_activity)').all()
      if (!columns.some(column => column.name === 'opening_credential_id')) {
        db.exec('ALTER TABLE v2_connector_observed_activity ADD COLUMN opening_credential_id TEXT')
      }
    })
    runtime.setStructuredSourceCurrent(({ scopeId, sourceKey, endpointId, bindingRevision }) => {
      const row = this.binding('connector', endpointId)
      if (row?.revision !== bindingRevision) return false
      const binding = JSON.parse(row.payload) as NativeBinding
      return binding.scopeId === scopeId && binding.sourceKey === sourceKey
    })
    runtime.setObservationBindingCurrent(({ scopeId, source, sourceKey, endpointId, bindingRevision, purpose }) => {
      const row = this.binding(source, endpointId)
      if (row?.revision !== bindingRevision) return false
      const binding = JSON.parse(row.payload) as NativeBinding
      return binding.scopeId === scopeId && binding.sourceKey === sourceKey && binding.purpose === purpose
    })
    runtime.setHandoverRouteCurrent(({ scopeId, purpose, sourceKey, endpointId, sourceRevision, speakerId, addresseeId, recipientId }) => {
      const row = this.binding('room-dialogue', endpointId)
      if (row?.revision !== sourceRevision) return false
      const binding = JSON.parse(row.payload) as NativeBinding
      return binding.scopeId === scopeId && binding.purpose === purpose && binding.sourceKey === sourceKey
        && binding.ambientHandovers?.some(route =>
          route.speakerId === speakerId && route.addresseeId === addresseeId && route.recipientId === recipientId) === true
    })
  }

  credentialBinding(source: 'connector' | 'room-dialogue', endpointId: string): {
    revision: number
    peopleBySender?: Readonly<Record<string, string>>
  } | undefined {
    const row = this.binding(source, endpointId)
    if (!row) return
    const { peopleBySender } = JSON.parse(row.payload) as NativeBinding
    return { revision: row.revision, peopleBySender }
  }

  setStructuredCredentialCurrent(check: (endpointId: string, revision: number, credentialId?: string) => boolean): void {
    this.runtime.setStructuredCredentialCurrent(({ endpointId, bindingRevision }, credentialId) =>
      check(endpointId, bindingRevision, credentialId))
  }

  audienceBinding(endpointId: string): NativeAudienceBinding | undefined {
    const row = this.binding('connector', endpointId)
    if (!row) return
    const binding = JSON.parse(row.payload) as NativeBinding
    if (!binding.audienceDeviceId || !binding.devicePersonId) return
    return { endpointId, bindingRevision: row.revision, scopeId: binding.scopeId, sourceKey: binding.sourceKey,
      purpose: binding.purpose, recipientId: binding.devicePersonId, deviceId: binding.audienceDeviceId }
  }

  private cameraAudienceCheck?: CameraAudienceCheck

  setCameraAudienceCheck(check: CameraAudienceCheck): void {
    this.cameraAudienceCheck = check
  }

  cameraAudienceCurrent(scopeId: string, endpointId: string, now: number,
    capturedFrom = now, capturedTo = capturedFrom): boolean {
    const row = this.binding('esp32-sense', endpointId)
    if (!row) return false
    const binding = JSON.parse(row.payload) as NativeBinding
    return binding.scopeId === scopeId && this.cameraAudienceAllows(binding, now, capturedFrom, capturedTo)
  }

  private cameraAudienceAllows(binding: NativeBinding, now: number, capturedFrom?: number, capturedTo?: number): boolean {
    if (!binding.audienceEndpointId) return true
    const target = this.cameraAudienceTarget(binding)
    return target !== undefined && capturedFrom !== undefined && capturedTo !== undefined
      && this.cameraAudienceCheck?.(target, now, capturedFrom, capturedTo) === true
  }

  private cameraAudienceTarget(binding: NativeBinding): AudienceTarget | undefined {
    if (binding.source !== 'esp32-sense' || !binding.devicePersonId || !binding.audienceEndpointId) return
    const audience = this.audienceBinding(binding.audienceEndpointId)
    if (audience?.scopeId === binding.scopeId && audience.recipientId === binding.devicePersonId
      && audience.deviceId === binding.endpointId && audience.purpose === binding.purpose && audience.sourceKey !== binding.sourceKey) {
      return audience
    }
  }

  bind(input: NativeBinding): void {
    const { source, endpointId, scopeId } = input
    const people = new Set(Object.values(input.peopleBySender ?? {}))
    if (input.ambientHandovers !== undefined) {
      if (source !== 'room-dialogue') throw new Error('Ambient handovers require a room dialogue source')
      const handovers = ambientHandoversSchema.parse(input.ambientHandovers)
      for (const { speakerId, addresseeId, recipientId } of handovers) {
        if (!people.has(speakerId) || !people.has(addresseeId)) {
          throw new Error('Ambient handover speaker and addressee require enrolled room principals')
        }
        if (!this.runtime.store.getPerson(scopeId, recipientId)) throw new Error('Ambient handover recipient is unknown')
      }
    }
    if (input.audienceDeviceId !== undefined && (source !== 'connector' || !input.devicePersonId
      || !audienceDeviceId.safeParse(input.audienceDeviceId).success)) {
      throw new Error('Room audience requires a connector, an enrolled member and the exact board ID')
    }
    if (input.audienceEndpointId !== undefined && !this.cameraAudienceTarget(input)) {
      throw new Error('Shared camera requires a separate audience connector for the same scope, person, device and purpose')
    }
    if (source === 'room-dialogue' && input.devicePersonId) throw new Error('Room dialogue requires enrolled participant principals')
    if (input.predicateCatalog?.length && (source !== 'connector' || !input.devicePersonId)) {
      throw new Error('Connector conditions require an enrolled member')
    }
    if (input.providerActivityWindow && source !== 'connector') throw new Error('Provider activity windows require a connector')
    if (input.observationPredicates !== undefined && !isEpisodeSource(source)) {
      throw new Error('Observation predicates require a camera or connector binding')
    }
    if (input.observationCompositions && (source !== 'esp32-sense' || !input.devicePersonId
      || input.observationCompositions.some(({ observation }) =>
        !input.observationPredicates?.some(({ key, value }) => key === observation.key && value === observation.value)))) {
      throw new Error('Observation compositions require an enrolled member and camera predicate')
    }
    if (input.devicePersonId) people.add(input.devicePersonId)
    for (const person of people) {
      if (!this.runtime.store.getPerson(scopeId, person)) throw new Error('Native binding names an unknown person')
    }
    this.runtime.store.transaction(() => {
      const db = this.runtime.store.db
      const before = this.binding(source, endpointId)
      const payload = JSON.stringify(input)
      if (before?.payload === payload) return
      this.clearConnectorActivity(source, endpointId, Date.now())
      db.prepare(`INSERT INTO v2_native_binding VALUES (?, ?, ?, 1) ON CONFLICT(source, endpoint_id)
        DO UPDATE SET payload=excluded.payload, revision=v2_native_binding.revision+1`).run(source, endpointId, payload)
      db.prepare('DELETE FROM v2_native_activity WHERE source=? AND endpoint_id=?').run(source, endpointId)
      db.prepare('DELETE FROM v2_native_job WHERE source=? AND endpoint_id=?').run(source, endpointId)
    })
  }

  setActivity(activity: Activity): void {
    this.runtime.store.transaction(() => {
      const row = this.binding(activity.source, activity.endpointId)
      if (!row) throw new Error('Unknown native binding')
      const binding = JSON.parse(row.payload) as NativeBinding
      const actorId = activity.actorId ?? binding.devicePersonId
      if (!actorId || !this.runtime.store.getPerson(binding.scopeId, actorId) || activity.endsAt <= activity.startsAt
        || (isEpisodeSource(binding.source) && binding.devicePersonId && binding.devicePersonId !== actorId)) {
        throw new Error('Invalid native activity')
      }
      this.clearConnectorActivity(activity.source, activity.endpointId, Date.now())
      this.writeActivity({ ...activity, actorId })
    })
  }

  /** Every listed input shares one verified activity, with each endpoint contributing its configured source. */
  setActivityGroup(input: NativeActivityGroup): void {
    const { endpoints, ...activity } = nativeActivityGroupSchema.parse(input)
    this.runtime.store.transaction(() => {
      const bindings = endpoints.map(({ source, endpointId }) => {
        const row = this.binding(source, endpointId)
        if (!row) throw new Error('Unknown native activity endpoint')
        return JSON.parse(row.payload) as NativeBinding
      })
      const first = bindings[0]!
      if (bindings.some(binding => binding.scopeId !== first.scopeId || binding.purpose !== first.purpose)) {
        throw new Error('Native activity endpoints must share a scope and purpose')
      }
      if (new Set(bindings.map(binding => binding.sourceKey)).size !== bindings.length) {
        throw new Error('Native activity endpoints must use distinct source keys')
      }
      const boundActors = new Set(bindings.flatMap(binding => binding.devicePersonId ? [binding.devicePersonId] : []))
      const actorId = activity.actorId ?? (boundActors.size === 1 ? [...boundActors][0] : undefined)
      if (!actorId) throw new Error('Native activity needs a verified actor')
      for (const endpoint of endpoints) this.setActivity({ ...activity, ...endpoint, actorId })
    })
  }

  /** Admin enrollment pins the connector, member, and each joined device to their current bindings. */
  resolveConnectorActivityPlan(input: ConnectorActivitySetup): ConnectorActivityPlan {
    const setup = connectorActivitySetupSchema.parse(input)
    const owner = this.binding('connector', setup.endpointId)
    if (!owner) throw new Error('Unknown activity owner connector')
    const { scopeId, purpose, providerActivityWindow } = JSON.parse(owner.payload) as NativeBinding
    const scope = this.runtime.store.db.prepare('SELECT kind FROM memory_scope WHERE id = ?').get(scopeId)
    if (scope?.kind !== 'personal' && scope?.kind !== 'household') throw new Error('Connector activity requires a personal or household scope')
    if (!this.runtime.store.getPerson(scopeId, setup.actorId)) throw new Error('Connector activity requires an enrolled actor')

    const endpoints = [{ source: 'connector' as const, endpointId: setup.endpointId },
      ...setup.endpoints.filter(endpoint => endpoint.source !== 'connector' || endpoint.endpointId !== setup.endpointId)]
    const seen = new Set<string>()
    const destinations = endpoints.map(endpoint => {
      const row = this.binding(endpoint.source, endpoint.endpointId)
      if (!row) throw new Error('Unknown connector activity endpoint')
      const binding = JSON.parse(row.payload) as NativeBinding
      if (binding.scopeId !== scopeId || binding.purpose !== purpose
        || (binding.devicePersonId && binding.devicePersonId !== setup.actorId)) {
        throw new Error('Connector activity endpoint does not match the scope, purpose, and actor')
      }
      if (seen.has(binding.sourceKey)) throw new Error('Connector activity endpoints must use distinct source keys')
      seen.add(binding.sourceKey)
      return { ...endpoint, bindingRevision: row.revision }
    }).sort((a, b) => a.source.localeCompare(b.source) || a.endpointId.localeCompare(b.endpointId))
    return { endpointId: setup.endpointId, actorId: setup.actorId, scopeId, purpose, maxDurationMs: setup.maxDurationMs,
      endpoints: destinations, ...(providerActivityWindow && { providerActivityWindow }),
    }
  }

  openConnectorActivity(plan: ConnectorActivityPlan, input: ConnectorActivityStart, now = Date.now()): ConnectorActivityResult {
    return this.openConnectorWindow(plan, input, now)
  }

  private openConnectorWindow(plan: ConnectorActivityPlan, input: ConnectorActivityStart, now: number,
    providerEndsAt?: number): ConnectorActivityResult {
    const { activityId, startedAt } = connectorActivityStartSchema.parse(input)
    const episodeId = connectorEpisodeId(plan, activityId)
    const endsAt = Math.min(startedAt + plan.maxDurationMs, providerEndsAt ?? Infinity)
    const result = (status: ConnectorActivityResult['status']): ConnectorActivityResult => ({ status, episodeId })
    return this.runtime.store.transaction(() => {
      const previous = this.connectorActivity(episodeId)
      if (!epochMillis.safeParse(now).success || !this.currentConnectorPlan(plan)
        || (plan.providerActivityWindow === true) !== (providerEndsAt !== undefined)) return result('ignored')
      if (previous) {
        return result(previous.starts_at === startedAt && previous.plan_hash === connectorPlanHash(plan) ? 'duplicate' : 'ignored')
      }
      if (startedAt > now || endsAt <= now || !epochMillis.safeParse(endsAt).success) return result('ignored')
      if (providerEndsAt === undefined) {
        const newest = this.runtime.store.db.prepare(`SELECT MAX(starts_at) AS at FROM v2_connector_activity
          WHERE scope_id = ? AND owner_endpoint_id = ?`).get(plan.scopeId, plan.endpointId)?.at
        if (typeof newest === 'number' && startedAt <= newest) return result('ignored')
      }

      const hash = connectorPlanHash(plan)
      const superseded = new Map<string, ConnectorActivityRow>()
      for (const { source, endpointId } of plan.endpoints) {
        const current = this.activity(source, endpointId)
        if (!current || current.endsAt <= now) continue
        if (current.connectorOwner !== plan.endpointId || current.startsAt >= startedAt) return result('ignored')
        const owned = this.connectorActivity(current.episodeId)
        if (!owned || owned.plan_hash !== hash || owned.closed_at !== null) return result('ignored')
        superseded.set(owned.episode_id, owned)
      }
      const actionIds = [...superseded.values()].flatMap(row => this.finishConnectorActivity(row, startedAt, now))
      this.runtime.store.db.prepare('INSERT INTO v2_connector_activity VALUES (?, ?, ?, ?, ?, ?, NULL)')
        .run(episodeId, plan.scopeId, plan.endpointId, hash, startedAt, endsAt)
      for (const { source, endpointId } of plan.endpoints) {
        this.writeActivity({ source, endpointId, episodeId, actorId: plan.actorId, startsAt: startedAt, endsAt,
          connectorOwner: plan.endpointId, ...(providerEndsAt !== undefined && { providerActivityWindow: true }),
        })
      }
      return { ...result('opened'), ...(actionIds.length ? { actionIds } : {}) }
    })
  }

  closeConnectorActivity(plan: ConnectorActivityPlan, input: ConnectorActivityEnd, now = Date.now()): ConnectorActivityResult {
    const { activityId, endedAt } = connectorActivityEndSchema.parse(input)
    const episodeId = connectorEpisodeId(plan, activityId)
    return this.runtime.store.transaction(() => {
      if (!epochMillis.safeParse(now).success || !this.currentConnectorPlan(plan) || endedAt > now) return { status: 'ignored', episodeId }
      const row = this.connectorActivity(episodeId)
      const hash = connectorPlanHash(plan)
      if (!row) {
        // A stop can arrive first. The external activity ID then remains closed.
        this.runtime.store.db.prepare('INSERT INTO v2_connector_activity VALUES (?, ?, ?, ?, NULL, ?, ?)')
          .run(episodeId, plan.scopeId, plan.endpointId, hash, endedAt, endedAt)
        return { status: 'closed', episodeId }
      }
      if (row.plan_hash !== hash || (row.starts_at !== null && endedAt < row.starts_at)) return { status: 'ignored', episodeId }
      if (row.closed_at !== null && endedAt >= row.ends_at) return { status: 'duplicate', episodeId }
      const actionIds = this.finishConnectorActivity(row, endedAt, now)
      return { status: 'closed', episodeId, ...(actionIds.length ? { actionIds } : {}) }
    })
  }

  /** Withdraw only the exact scheduled occurrence originally opened by this pinned source. */
  withdrawProviderActivity(observed: ObservedConnectorActivity, openingExternalId: string, now: number): string[] {
    const { plan, credentialId } = observed
    if (!plan.providerActivityWindow || !key.safeParse(openingExternalId).success || !epochMillis.safeParse(now).success) return []
    const { scopeId, endpointId } = plan
    const evidenceId = nativeEvidenceId({ scopeId, source: 'connector', endpointId }, openingExternalId, 'connector')
    const activityId = OBSERVED_ACTIVITY_PREFIX + evidenceId.slice('native:'.length)
    return this.runtime.store.transaction(() => {
      const observedState = this.observedActivityState(plan)
      if (observedState?.activity_id !== activityId || observedState.plan_hash !== observedPlanHash(observed)
        || (credentialId !== undefined && credentialId !== observedState.opening_credential_id)) return []
      const row = this.connectorActivity(connectorEpisodeId(plan, activityId))
      if (!row || row.scope_id !== scopeId || row.owner_endpoint_id !== endpointId || row.plan_hash !== connectorPlanHash(plan)
        || row.starts_at === null || row.starts_at > now) return []
      const actionIds = row.closed_at === null ? this.finishConnectorActivity(row, now, now) : []
      this.runtime.store.db.prepare(
        'UPDATE v2_connector_observed_activity SET activity_id=NULL, opening_credential_id=NULL, last_event_at=MAX(last_event_at,?) '
        + 'WHERE scope_id=? AND owner_endpoint_id=?',
      ).run(now, scopeId, endpointId)
      return actionIds
    })
  }

  /** Uses the enrolled endpoint and explicit activity window. The capture caller checks entitlement separately. */
  captureTarget(scopeId: string, endpointId: string, now: number): NativeCaptureTarget | undefined {
    const row = this.binding('esp32-sense', endpointId)
    if (!row || !Number.isSafeInteger(now)) return
    const binding = JSON.parse(row.payload) as NativeBinding
    if (binding.scopeId !== scopeId) return
    const activity = this.activity('esp32-sense', endpointId)
    if (!activity || now < activity.startsAt || now >= activity.endsAt
      || (binding.devicePersonId && binding.devicePersonId !== activity.actorId)) return
    return { scopeId, sourceKey: binding.sourceKey, purpose: binding.purpose,
      actorId: activity.actorId, episodeId: activity.episodeId, endsAt: activity.endsAt,
      ...(binding.audienceEndpointId && { audienceEndpointId: binding.audienceEndpointId }) }
  }

  /** Requires a current capture permission from the credential that opened this observed episode. */
  observedCaptureTarget(observed: ObservedConnectorActivity, endpointId: string, now: number):
    (NativeCaptureTarget & { openedAt: number }) | undefined {
    const { plan, credentialId } = observed
    if (!credentialId || !epochMillis.safeParse(now).success || !this.currentConnectorPlan(plan)
      || !plan.endpoints.some(endpoint => endpoint.source === 'esp32-sense' && endpoint.endpointId === endpointId)) return
    const camera = this.binding('esp32-sense', endpointId)
    if (!camera || (JSON.parse(camera.payload) as NativeBinding).devicePersonId !== plan.actorId) return
    const state = this.observedActivityState(plan)
    if (!state?.activity_id?.startsWith(OBSERVED_ACTIVITY_PREFIX) || state.opening_credential_id !== credentialId
      || state.plan_hash !== observedPlanHash(observed)) return

    const episodeId = connectorEpisodeId(plan, state.activity_id)
    const episode = this.connectorActivity(episodeId)
    const target = this.captureTarget(plan.scopeId, endpointId, now)
    if (!episode || episode.scope_id !== plan.scopeId || episode.owner_endpoint_id !== plan.endpointId
      || episode.plan_hash !== connectorPlanHash(plan) || episode.closed_at !== null || episode.starts_at === null
      || !target || target.episodeId !== episodeId || target.actorId !== plan.actorId || target.purpose !== plan.purpose
      || episode.ends_at !== target.endsAt) return

    const owner = this.binding('connector', plan.endpointId)
    if (!owner) return
    const binding = JSON.parse(owner.payload) as NativeBinding
    const evidenceId = 'native:' + state.activity_id.slice(OBSERVED_ACTIVITY_PREFIX.length)
    const { store } = this.runtime
    const evidence = store.getEvidence(plan.scopeId, evidenceId)
    const reportedAt = evidence?.occurredFrom
    if (!evidence || reportedAt === undefined || evidence.sourceKey !== binding.sourceKey
      || (plan.providerActivityWindow ? reportedAt < episode.starts_at || reportedAt >= episode.ends_at : reportedAt !== episode.starts_at)
      || !this.canRememberConnectorState(binding, plan.actorId, reportedAt, now)
      || store.isEvidenceWithdrawn(plan.scopeId, evidenceId)) return
    return { ...target, openedAt: episode.starts_at }
  }

  /** Called by the authenticated room-provider ingress. Binding resolves both provider principals. */
  enqueueRoomUtterance(input: NativeRoomUtterance, now = Date.now(),
    attribution?: { evidenceId?: string; vocative?: string }): boolean {
    const verified = nativeRoomUtteranceSchema.safeParse(input)
    if (!verified.success) return false
    const { speakerKey, addresseeKey, ...utterance } = verified.data
    return this.enqueue({
      ...utterance, actorKey: speakerKey, addresseeKey, addresseeVocative: attribution?.vocative,
      attributionEvidenceId: attribution?.evidenceId, source: 'room-dialogue', kind: 'asr', mode: 'ambient',
    }, now)
  }

  /** Called after the authenticated room audio ingress verifies a direct address to Kairos. */
  enqueueRoomAddressedUtterance(input: Omit<NativeRoomUtterance, 'addresseeKey'>, now = Date.now()): boolean {
    const verified = nativeRoomAddressedUtteranceSchema.safeParse(input)
    if (!verified.success) return false
    const { speakerKey, ...utterance } = verified.data
    return this.enqueue({ ...utterance, actorKey: speakerKey, source: 'room-dialogue', kind: 'asr', mode: 'addressed_to_agent' }, now)
  }

  roomAudioEvidenceId(endpointId: string, externalId: string): string | undefined {
    const row = this.binding('room-dialogue', endpointId)
    return row && nativeEvidenceId(JSON.parse(row.payload) as NativeBinding, externalId, 'asr')
  }

  roomRecallSpeaker(endpointId: string, speakerKey: string) {
    const row = this.binding('room-dialogue', endpointId)
    if (!row) return
    const { scopeId, purpose, sourceKey, peopleBySender } = JSON.parse(row.payload) as NativeBinding
    const principalId = own(peopleBySender, speakerKey)
    if (principalId) return { scopeId, purpose, sourceKey, principalId, bindingRevision: row.revision }
  }

  applyRoomNoticeMute(endpointId: string, speakerKey: string, externalId: string, muted: boolean, requestedAt: number): string[] | undefined {
    const speaker = this.roomRecallSpeaker(endpointId, speakerKey)
    const evidenceId = this.roomAudioEvidenceId(endpointId, externalId)
    if (!speaker || !evidenceId) return
    return this.runtime.store.transaction(() => {
      const receipt = this.runtime.store.db.prepare('INSERT INTO v2_native_event_receipt VALUES (?) ON CONFLICT DO NOTHING').run(evidenceId)
      if (receipt.changes) return this.runtime.setRecipientPurposeMuted(speaker.scopeId, speaker.principalId, speaker.purpose, muted, requestedAt)
    })
  }

  roomAudioAdmission(input: RoomAudioParties & { externalId: string; capturedFrom: number },
    now = Date.now()): 'allowed' | 'duplicate' | 'denied' {
    const binding = this.authorizedRoomAudio(input, input.capturedFrom, now)
    if (!binding) return 'denied'
    const id = nativeEvidenceId(binding, input.externalId, 'asr')
    return this.runtime.store.db.prepare('SELECT 1 FROM v2_native_event_receipt WHERE id=?').get(id)
      || this.runtime.store.getEvidence(binding.scopeId, id) ? 'duplicate' : 'allowed'
  }

  roomAudioCaptureAllowed(input: RoomAudioParties, now = Date.now()): boolean {
    return Boolean(this.authorizedRoomAudio(input, now, now))
  }

  private authorizedRoomAudio(input: RoomAudioParties,
    capturedFrom: number, now: number): NativeBinding | undefined {
    const row = this.binding('room-dialogue', input.endpointId)
    if (!row || (!input.addresseeKeys.length && input.addressedRequests !== true)) return
    const binding = JSON.parse(row.payload) as NativeBinding
    const speaker = own(binding.peopleBySender, input.speakerKey)
    if (!speaker || (input.addressedRequests === true && !own(binding.addressedReminders, speaker))) return
    const people = [speaker, ...input.addresseeKeys.map(key => own(binding.peopleBySender, key))]
    const { scopeId, purpose, sourceKey } = binding
    const grants = this.runtime.store.listGrants(scopeId, now).filter(grant => grant.validFrom <= capturedFrom)
    const allowed = people.every(person => person && grants.some(grant => canRememberEvidence(grant, person, purpose, sourceKey, 'asr'))
      && grants.some(grant => {
        if (grant.subjectPersonId !== person || grant.operation !== 'capture' || grant.granteeRef !== 'kairos'
          || grant.purpose !== purpose) return false
        const restrictions = grant.restrictions
        return restrictions && typeof restrictions === 'object' && !Array.isArray(restrictions)
          && Array.isArray(restrictions.sourceKeys) && restrictions.sourceKeys.includes(sourceKey)
          && Array.isArray(restrictions.kinds) && restrictions.kinds.includes('asr')
          && Object.keys(restrictions).every(key => key === 'sourceKeys' || key === 'kinds')
      }))
    if (allowed) return binding
  }

  inboxReminderOwnership(signal: NativeSignal, now = Date.now()): InboxReminderOwner {
    const { store } = this.runtime
    const owner = store.transaction(() => {
      const owner = storedInboxReminderOwnership(store, signal)
      if (owner) {
        if (owner === 'v2') this.pinSavedInboxRoute(signal)
        return owner
      }
      return recordInboxReminderOwnership(store, signal, this.verifiedInboxReminder(signal, now))
    })
    this.reconcileInboxCorrectionWithdrawals()
    return owner
  }

  reconcileInboxCorrectionWithdrawals(): void {
    if (!this.withdrawOutbox || !this.outboxStatus) return
    const { db } = this.runtime.store
    const rows = db.prepare('SELECT id FROM v2_inbox_correction_withdrawal ORDER BY rowid LIMIT 30').all()
    for (const { id } of rows) {
      if (typeof id !== 'string') continue
      try {
        if (this.outboxStatus(id) === 'pending') this.withdrawOutbox(id)
        if (this.outboxStatus(id) !== 'pending') db.prepare('DELETE FROM v2_inbox_correction_withdrawal WHERE id=?').run(id)
      } catch { console.error('Kairos could not withdraw a corrected inbox reminder') }
    }
  }

  private verifiedInboxReminder(signal: NativeSignal, now: number): { scopeId: string; intentId: string; evidenceId: string } | undefined {
    if (this.runtime.mode !== 'active' || signal.source !== 'inbox' || signal.kind !== 'message'
      || signal.mode !== 'addressed_to_agent' || signal.legacyRequestHistory || !signal.actorKey) return
    const request = parseInboxReminder(signal.text)
    const change = request ? undefined : parseInboxReminderChange(signal.text)
    const observedAt = millis(signal.capturedFrom)
    if ((!request && !change) || observedAt === undefined || observedAt > now || now - observedAt >= 300_000) return
    const row = this.binding('inbox', signal.endpointId)
    if (!row) return
    const binding = JSON.parse(row.payload) as NativeBinding
    const recipient = own(binding.peopleBySender, signal.actorKey)
    if (!recipient) return
    const channel = own(binding.addressedReminders, recipient)
    if (channel !== 'local-file' && (channel !== 'feishu-private'
      || !this.runtime.terminalFor(binding.scopeId, recipient, channel, signal.actorKey))) return
    const input = this.normalize(binding, signal, now)
    if (!input || this.runtime.store.getEvidence(binding.scopeId, input.evidence.id)
      || this.runtime.store.db.prepare('SELECT 1 FROM v2_native_event_receipt WHERE id=?').get(input.evidence.id)) return
    const route = inboxReminderRoute(signal.endpointId, signal.actorKey)
    const policy = this.policy(binding)
    if (request) {
      const reminder = putVerifiedInboxReminder(this.runtime, input, policy, {
        message: request.message, time: inboxTimeIntent(request, input.evidence.id),
      }, route)
      if (reminder) return { scopeId: binding.scopeId, intentId: reminder.rule.id, evidenceId: input.evidence.id }
    }
    if (!change || !canProjectEvidence(this.runtime, input, policy)) return
    const reminder = this.findInboxClock(binding, recipient, channel, route, change.target)
    if (!reminder) return
    let dueAt: number | undefined
    if (change.action === 'reschedule') {
      try {
        const time = inboxTimeIntent(change, input.evidence.id)
        dueAt = Date.parse(resolveTime(time, {
          timeZone: binding.timeZone, findOrigin: () => new Date(observedAt).toISOString(),
        }).at)
      } catch { return }
    }
    const retired = this.runtime.reviseInboxClock(reminder, { ...input.evidence, occurredFrom: observedAt }, route,
      dueAt, now, this.outboxStatus)
    if (!retired) return
    for (const id of retired) this.runtime.store.db.prepare('INSERT OR IGNORE INTO v2_inbox_correction_withdrawal VALUES (?)').run(id)
    return { scopeId: binding.scopeId, intentId: reminder.rule.id, evidenceId: input.evidence.id }
  }

  private findInboxClock(binding: NativeBinding, recipient: string, channel: string, route: string, target: string): NoticeIntent | undefined {
    const { store } = this.runtime
    const { scopeId, purpose, sourceKey } = binding
    const candidates = this.runtime.listRecipientNotices(scopeId, recipient, purpose).map(({ intent }) => intent)
      .filter(intent => intent.channel === channel && intent.rule.due_at !== undefined && intent.text === target
        && intent.inboxReminderRoute === route && store.getEvidence(scopeId, intent.basisEvidenceId)?.sourceKey === sourceKey
        && ownsInboxReminderBasis(store, scopeId, intent.rule.id, intent.basisEvidenceId))
    if (candidates.length === 1) return candidates[0]
  }

  // Recover pre-upgrade route proof from the same source file that originally acquired ownership.
  private pinSavedInboxRoute(signal: NativeSignal): void {
    if (this.runtime.mode !== 'active' || !signal.actorKey || !parseInboxReminder(signal.text)) return
    const { store } = this.runtime
    const row = inboxReminderBasis(store, signal)
    if (!row) return
    const intent = this.runtime.getIntent(row.scope_id, row.intent_id)
    if (!intent || intent.inboxReminderRoute || intent.basisEvidenceId !== row.evidence_id) return
    const active = this.binding('inbox', signal.endpointId)
    if (!active) return
    const binding = JSON.parse(active.payload) as NativeBinding
    const evidence = store.getEvidence(row.scope_id, row.evidence_id)
    if (binding.scopeId !== row.scope_id || binding.purpose !== intent.purpose || binding.sourceKey !== evidence?.sourceKey
      || row.evidence_id !== nativeEvidenceId(binding, signal.externalId, 'message')
      || own(binding.peopleBySender, signal.actorKey) !== intent.recipientId
      || !evidence.participants?.some(part => part.relation === 'speaker' && part.personId === intent.recipientId)) return
    const inboxReminderRouteKey = inboxReminderRoute(signal.endpointId, signal.actorKey)
    store.db.prepare('UPDATE v2_notice_intent SET payload=? WHERE scope_id=? AND id=?')
      .run(JSON.stringify({ ...intent, inboxReminderRoute: inboxReminderRouteKey }), row.scope_id, row.intent_id)
  }

  enqueue(signal: NativeSignal, now = Date.now()): boolean {
    return this.runtime.store.transaction(() => {
      const row = this.binding(signal.source, signal.endpointId)
      if (!row || !signal.text.trim()) return false
      const binding = JSON.parse(row.payload) as NativeBinding
      const normalized = this.normalize(binding, signal, now)
      if (!normalized || !canProjectEvidence(this.runtime, normalized, this.policy(binding))) return false
      const db = this.runtime.store.db
      const id = normalized.evidence.id
      const verifiedReminderBasis = signal.source === 'inbox' && signal.inboxOneShotOwner === 'v2'
        && storedInboxReminderOwnership(this.runtime.store, signal) === 'v2'
      if (this.runtime.store.getEvidence(binding.scopeId, id) && !verifiedReminderBasis) return false
      const receipt = db.prepare('INSERT INTO v2_native_event_receipt VALUES (?) ON CONFLICT DO NOTHING').run(id)
      if (receipt.changes !== 1) return false
      const result = db.prepare('INSERT INTO v2_native_job VALUES (?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT DO NOTHING')
        .run(id, signal.source, signal.endpointId, row.revision, JSON.stringify(normalized), now, now + 86_400_000)
      return result.changes === 1
    })
  }

  structuredConnectorReadiness(endpointId: string, observedActivity?: ObservedConnectorActivity, now = Date.now()):
    'ready' | 'waiting_for_activity' | 'permission_required' | 'local_provider_only' {
    const row = this.binding('connector', endpointId)
    if (!row) return 'permission_required'
    const binding = JSON.parse(row.payload) as NativeBinding
    if (binding.providerActivityWindow) return 'local_provider_only'
    const activity = this.activity('connector', endpointId)
    const currentActivity = activity && activity.startsAt <= now && now < activity.endsAt ? activity : undefined
    const plan = observedActivity?.plan
    const willOpen = plan?.endpointId === endpointId && this.currentConnectorPlan(plan)
    const actorId = willOpen ? plan.actorId : currentActivity?.actorId ?? binding.devicePersonId
    if (actorId && binding.devicePersonId && actorId !== binding.devicePersonId) return 'permission_required'
    if (actorId && !this.canRememberConnectorState(binding, actorId, now, now)) return 'permission_required'
    if (!actorId || !(willOpen || currentActivity)) return 'waiting_for_activity'
    return 'ready'
  }

  recordStructuredConnector(input: { endpointId: string; externalId: string; capturedFrom: string; capturedTo?: string;
    validUntil?: string; activityStartedAt?: string; activityEndsAt?: string; facts: readonly (SemanticFact & { truth: boolean })[],
    unknownKeys?: readonly string[],
  }, now = Date.now(), observedActivity?: ObservedConnectorActivity,
  closedActions?: (ids: readonly string[]) => void,
  credential?: { id: string; issuedAt: number }): 'recorded' | 'duplicate' | 'ignored' {
    const actionIds: string[] = []
    const result = this.runtime.store.transaction(() => {
      const unknownKeys = new Set(input.unknownKeys)
      if (!input.facts.length && !unknownKeys.size || (input.unknownKeys?.length ?? 0) !== unknownKeys.size || unknownKeys.size > 24
        || [...unknownKeys].some(field => !field || field !== field.trim() || field.length > 120)
        || input.facts.some(fact => unknownKeys.has(fact.key))
        || (observedActivity && unknownKeys.has(observedActivity.predicate.key))) return 'ignored'
      const row = this.binding('connector', input.endpointId)
      if (!row) return 'ignored'
      const capturedAt = millis(input.capturedFrom)
      const captureEnd = millis(input.capturedTo)
      let validUntil = millis(input.validUntil)
      if (capturedAt === undefined || capturedAt > now || (credential && capturedAt < credential.issuedAt) || (input.capturedTo !== undefined &&
        (captureEnd === undefined || captureEnd <= capturedAt || captureEnd > now)) || (input.validUntil !== undefined &&
        (validUntil === undefined || validUntil <= (captureEnd ?? capturedAt)))) return 'ignored'
      const binding = JSON.parse(row.payload) as NativeBinding
      const hasProviderWindow = input.activityStartedAt !== undefined || input.activityEndsAt !== undefined
      let providerWindow: ProviderWindow | undefined
      let activityContext: ObservedConnectorActivity['predicate'] | undefined
      const store = this.runtime.store
      const id = nativeEvidenceId(binding, input.externalId, 'connector')
      let changedActivity = false
      if (observedActivity) {
        const { plan, predicate } = observedActivity
        if (plan.endpointId !== input.endpointId || !this.currentConnectorPlan(plan)
          || !this.canRememberConnectorState(binding, plan.actorId, capturedAt, now)) return 'ignored'
        const state = input.facts.find(fact => fact.key === predicate.key && fact.value === predicate.value)
        if (state && (store.getEvidence(binding.scopeId, id)
          || store.db.prepare('SELECT 1 FROM v2_native_event_receipt WHERE id=?').get(id))) return 'duplicate'
        if (hasProviderWindow || (binding.providerActivityWindow && state?.truth)) {
          const startsAt = millis(input.activityStartedAt)
          const endsAt = millis(input.activityEndsAt)
          if (!binding.providerActivityWindow || state?.truth !== true || startsAt === undefined || endsAt === undefined) return 'ignored'
          const boundedEnd = Math.min(endsAt, startsAt + plan.maxDurationMs)
          if (startsAt > capturedAt || boundedEnd <= now || (captureEnd ?? capturedAt + 1) > boundedEnd) return 'ignored'
          providerWindow = { startsAt, endsAt: boundedEnd }
          activityContext = predicate
          validUntil = Math.min(validUntil ?? Infinity, boundedEnd)
        }
        if (state) {
          // Expired reports do not change activity. A valid edge uses the plan's separate episode window.
          if (validUntil !== undefined && validUntil <= now) return 'ignored'
          const transition = this.applyObservedConnectorState(observedActivity, id, state.truth,
            capturedAt, captureEnd ?? capturedAt + 1, now, actionIds, providerWindow)
          if (transition !== 'active') return transition
          changedActivity = true
        }
      }
      if (hasProviderWindow && providerWindow === undefined) return 'ignored'
      const normalized = this.normalize(binding, { ...input, text: '', source: 'connector', kind: 'connector', mode: 'ambient' }, now)
      const episode = normalized?.episode
      const personId = episode?.actor?.person_id
      if (!normalized || !episode || !personId || !canProjectEvidence(this.runtime, normalized, this.policy(binding))
        || !this.canRememberConnectorState(binding, personId, capturedAt, now)) {
        if (changedActivity) throw new Error('Observed activity could not accept its opening evidence')
        return 'ignored'
      }
      if (store.getEvidence(binding.scopeId, id) || store.db.prepare('SELECT 1 FROM v2_native_event_receipt WHERE id=?').get(id)) return 'duplicate'
      if (episode.ends_at !== undefined) validUntil = Math.min(validUntil ?? Infinity, episode.ends_at)
      const evidence = { ...normalized.evidence, payload: {
        facts: input.facts.map(({ key, value, truth }) => ({ key, value, truth })),
        ...(unknownKeys.size > 0 && { unknownKeys: [...unknownKeys] }),
        ...(validUntil !== undefined && { validUntil: episode.ends_at !== undefined ? new Date(validUntil).toISOString() : input.validUntil }),
      } }
      const access = { kind: 'connector', subjectIds: [...normalized.subjectPersonIds] }
      this.runtime.recordObservation(evidence, episode, input.facts, now, {
        access, purpose: binding.purpose, structuredState: {
          validUntil, endpointId: input.endpointId, bindingRevision: row.revision, activityContext,
          credentialId: credential?.id,
          unknownKeys: [...unknownKeys],
        },
      }, unknownKeys.size > 0 ? actionIds : undefined)
      if (!store.getEvidence(binding.scopeId, id)) {
        if (changedActivity) throw new Error('Observed activity evidence was not committed')
        return 'ignored'
      }
      for (const { key, value, truth } of input.facts) {
        if (activityContext?.key === key && activityContext.value === value && truth) continue
        const claimId = 'claim:' + createHash('sha256').update(JSON.stringify([id, key, value, truth])).digest('hex')
        store.putClaim({ id: claimId, scopeId: binding.scopeId, revision: 1, subjectPersonId: personId,
          predicate: key, value, origin: 'observed', state: 'asserted', recordedAt: now, validFrom: capturedAt,
          validTo: validUntil, evidence: [{ evidenceId: id, stance: truth ? 'supports' : 'contradicts' }] }, { purpose: binding.purpose })
      }
      return 'recorded'
    })
    if (actionIds.length) closedActions?.(actionIds)
    return result
  }

  private canRememberConnectorState(binding: NativeBinding, personId: string, capturedAt: number, now: number): boolean {
    return this.runtime.store.listGrants(binding.scopeId, now).some(grant => grant.validFrom <= capturedAt
      && canRememberEvidence(grant, personId, binding.purpose, binding.sourceKey, 'connector'))
  }

  private observedActivityState(plan: ConnectorActivityPlan): ObservedActivityRow | undefined {
    return this.runtime.store.db.prepare(`SELECT plan_hash,last_event_at,activity_id,opening_credential_id
      FROM v2_connector_observed_activity WHERE scope_id=? AND owner_endpoint_id=?`)
      .get(plan.scopeId, plan.endpointId) as ObservedActivityRow | undefined
  }

  private applyObservedConnectorState(observed: ObservedConnectorActivity, evidenceId: string,
    active: boolean, capturedAt: number, captureEnd: number, now: number, actionIds: string[],
    providerWindow?: ProviderWindow): 'active' | 'recorded' | 'ignored' {
    const { plan, credentialId } = observed
    const { db } = this.runtime.store
    const hash = observedPlanHash(observed)
    const previous = this.observedActivityState(plan)
    if (previous && capturedAt <= previous.last_event_at) return 'ignored'

    const occupation = this.activity('connector', plan.endpointId)
    const live = occupation && occupation.endsAt > now ? occupation : undefined
    const previousEpisode = previous?.activity_id ? connectorEpisodeId(plan, previous.activity_id) : undefined
    if (previousEpisode && live?.episodeId === previousEpisode && previous?.plan_hash !== hash) return 'ignored'

    let activityId = previous?.activity_id ?? null
    let openingCredentialId = previous?.opening_credential_id ?? null
    let status: 'active' | 'recorded' | 'ignored' = 'active'
    if (active) {
      if (activityId === null) {
        if (live || (!providerWindow && captureEnd > capturedAt + plan.maxDurationMs)) return 'ignored'
        activityId = OBSERVED_ACTIVITY_PREFIX + evidenceId.slice('native:'.length)
        const startedAt = providerWindow?.startsAt ?? capturedAt
        const opened = this.openConnectorWindow(plan, { activityId, startedAt }, now, providerWindow?.endsAt)
        if (opened.status !== 'opened') return 'ignored'
        if (opened.actionIds) actionIds.push(...opened.actionIds)
        openingCredentialId = credentialId ?? null
      } else {
        if (previous?.plan_hash !== hash || (live && (live.episodeId !== previousEpisode || captureEnd > live.endsAt))) return 'ignored'
        if (live && providerWindow && (providerWindow.startsAt !== live.startsAt || providerWindow.endsAt !== live.endsAt)) return 'ignored'
        // A sustained state after the window ends advances the source clock without opening a new window.
        if (!live) status = 'ignored'
      }
    } else {
      if (activityId && previous?.plan_hash === hash) {
        const closed = this.closeConnectorActivity(plan, { activityId, endedAt: capturedAt }, now)
        if (closed.actionIds) actionIds.push(...closed.actionIds)
      }
      activityId = null
      openingCredentialId = null
      status = 'recorded'
    }
    db.prepare(`INSERT INTO v2_connector_observed_activity
      (scope_id,owner_endpoint_id,plan_hash,last_event_at,activity_id,opening_credential_id) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_id,owner_endpoint_id) DO UPDATE SET plan_hash=excluded.plan_hash,
        last_event_at=excluded.last_event_at,activity_id=excluded.activity_id,
        opening_credential_id=excluded.opening_credential_id`)
      .run(plan.scopeId, plan.endpointId, hash, capturedAt, activityId, openingCredentialId)
    if (status !== 'active') db.prepare('INSERT INTO v2_native_event_receipt VALUES (?)').run(evidenceId)
    return status
  }

  tick(now = Date.now()): string[] {
    const actionIds = this.closeExpiredConnectorActivities(now)
    if (!this.worker) this.worker = this.runOne(now)
      .catch(() => { console.error('Kairos native memory queue could not settle its current job') })
      .finally(() => { this.worker = undefined })
    return actionIds
  }

  async idle(): Promise<void> { await this.worker }

  private async runOne(now: number): Promise<void> {
    const db = this.runtime.store.db
    db.prepare('DELETE FROM v2_native_job WHERE expires_at<=?').run(now)
    const job = db.prepare('SELECT * FROM v2_native_job WHERE available_at<=? ORDER BY available_at, rowid LIMIT 1')
      .get(now) as Job | undefined
    if (!job) return
    const row = this.binding(job.source, job.endpoint_id)
    if (row?.revision === job.binding_revision) {
      const binding = JSON.parse(row.payload) as NativeBinding
      const input = JSON.parse(job.payload) as NativeProjectionInput
      for (const parentId of input.evidence.parentIds ?? []) {
        const pending = db.prepare('SELECT available_at FROM v2_native_job WHERE id=?').get(parentId)
        if (typeof pending?.available_at === 'number') {
          db.prepare('UPDATE v2_native_job SET available_at=? WHERE id=?').run(Math.max(now + 500, pending.available_at), job.id)
          return
        }
        if (!this.runtime.store.getEvidence(binding.scopeId, parentId)) {
          db.prepare('DELETE FROM v2_native_job WHERE id=?').run(job.id)
          return
        }
      }
      let { episode } = input
      if (episode && episode.ends_at === undefined && !this.runtime.store.getEvidence(binding.scopeId, input.evidence.id, false)) {
        const activity = this.activity(job.source, job.endpoint_id)
        if (activity) episode = { ...episode, ends_at: activity.endsAt }
      }
      const active = () => {
        if (this.binding(job.source, job.endpoint_id)?.revision !== job.binding_revision) return false
        const checkedAt = Math.max(now, Date.now())
        if (checkedAt >= job.expires_at
          || !this.cameraAudienceAllows(binding, checkedAt, input.evidence.occurredFrom, input.cameraAudienceCapturedTo)) {
          return false
        }
        if (!episode) return true
        const current = this.activity(job.source, job.endpoint_id)
        if (!current || current.episodeId !== episode.id || current.actorId !== episode.actor?.person_id
          || current.startsAt !== episode.starts_at || current.endsAt <= checkedAt
          || (episode.ends_at !== undefined && current.endsAt !== episode.ends_at)
          || (input.evidence.occurredTo ?? Infinity) > current.endsAt) return false
        const connector = this.connectorActivity(episode.id)
        return connector === undefined ? current.connectorOwner === undefined
          : connector.closed_at === null && connector.ends_at > checkedAt
      }
      try {
        const projection = await projectScopedEvidence(this.runtime, this.extractor, { ...input, episode, now }, {
          ...this.policy(binding, row.revision), active, clock: Date.now,
          ...(job.source === 'room-dialogue' && {
            verifyRoomContinuations: true,
            roomSourceBinding: { endpointId: job.endpoint_id, revision: row.revision },
          }),
        })
        for (const id of projection.withdrawnActionIds ?? []) {
          try { this.withdrawOutbox?.(id) } catch { console.error('Kairos could not withdraw a previous agreement reminder') }
        }
      } catch {
        const backoff = Math.min(60_000, 1_000 * 2 ** Math.min(job.attempts, 6))
        db.prepare('UPDATE v2_native_job SET attempts=attempts+1,available_at=? WHERE id=?').run(Date.now() + backoff, job.id)
        return
      }
    }
    db.prepare('DELETE FROM v2_native_job WHERE id=? AND binding_revision=?').run(job.id, job.binding_revision)
  }

  private closeExpiredConnectorActivities(now: number): string[] {
    const { db } = this.runtime.store
    const due = db.prepare('SELECT 1 FROM v2_connector_activity WHERE closed_at IS NULL AND ends_at <= ? LIMIT 1')
    if (!due.get(now)) return []
    return this.runtime.store.transaction(() => {
      const expired = db.prepare('SELECT * FROM v2_connector_activity WHERE closed_at IS NULL AND ends_at <= ?')
        .all(now) as ConnectorActivityRow[]
      return expired.flatMap(row => this.finishConnectorActivity(row, row.ends_at, now))
    })
  }

  private clearConnectorActivity(source: NativeSource, endpointId: string, now: number): void {
    const activity = this.activity(source, endpointId)
    if (!activity?.connectorOwner) return
    const row = this.connectorActivity(activity.episodeId)
    if (row?.closed_at === null) this.finishConnectorActivity(row, now, now)
  }

  private currentConnectorPlan(plan: ConnectorActivityPlan): boolean {
    const hasOwner = plan.endpoints.some(endpoint => endpoint.source === 'connector' && endpoint.endpointId === plan.endpointId)
    if (!hasOwner || !this.runtime.store.getPerson(plan.scopeId, plan.actorId)) return false
    return plan.endpoints.every(endpoint => {
      const row = this.binding(endpoint.source, endpoint.endpointId)
      if (row?.revision !== endpoint.bindingRevision) return false
      const binding = JSON.parse(row.payload) as NativeBinding
      return binding.scopeId === plan.scopeId && binding.purpose === plan.purpose
        && (!binding.devicePersonId || binding.devicePersonId === plan.actorId)
        && (endpoint.source !== 'connector' || endpoint.endpointId !== plan.endpointId
          || plan.providerActivityWindow === binding.providerActivityWindow)
    })
  }

  private connectorActivity(episodeId: string): ConnectorActivityRow | undefined {
    return this.runtime.store.db.prepare('SELECT * FROM v2_connector_activity WHERE episode_id = ?')
      .get(episodeId) as ConnectorActivityRow | undefined
  }

  private finishConnectorActivity(row: ConnectorActivityRow, endedAt: number, now: number): string[] {
    const end = Math.min(row.ends_at, endedAt)
    this.runtime.store.db.prepare('UPDATE v2_connector_activity SET ends_at = ?, closed_at = ? WHERE episode_id = ?')
      .run(end, now, row.episode_id)
    this.runtime.store.db.prepare(`DELETE FROM v2_native_activity
      WHERE json_extract(payload, '$.episodeId') = ? AND json_extract(payload, '$.connectorOwner') = ?`)
      .run(row.episode_id, row.owner_endpoint_id)
    const pending = this.runtime.store.db.prepare(`SELECT id FROM v2_notice_action
      WHERE scope_id = ? AND occurrence_id = ? AND status IN ('queued', 'dispatching', 'submitted', 'unknown')`)
      .all(row.scope_id, row.episode_id).map(item => item.id as string)
    this.runtime.closeEpisode(row.scope_id, row.episode_id, end, now)
    if (!pending.length) return pending
    return this.runtime.store.db.prepare(`SELECT id FROM v2_notice_action
      WHERE scope_id = ? AND occurrence_id = ? AND status = 'canceled'
        AND id IN (SELECT value FROM json_each(?))`)
      .all(row.scope_id, row.episode_id, JSON.stringify(pending)).map(item => item.id as string)
  }

  private writeActivity(activity: VerifiedActivity): void {
    this.runtime.store.db.prepare(`INSERT INTO v2_native_activity VALUES (?, ?, ?) ON CONFLICT(source, endpoint_id)
      DO UPDATE SET payload=excluded.payload`).run(activity.source, activity.endpointId, JSON.stringify(activity))
  }

  private binding(source: NativeSource, endpointId: string): BindingRow | undefined {
    return this.runtime.store.db.prepare('SELECT payload,revision FROM v2_native_binding WHERE source=? AND endpoint_id=?')
      .get(source, endpointId) as BindingRow | undefined
  }

  private activity(source: NativeSource, endpointId: string): VerifiedActivity | undefined {
    const row = this.runtime.store.db.prepare('SELECT payload FROM v2_native_activity WHERE source=? AND endpoint_id=?')
      .get(source, endpointId) as { payload: string } | undefined
    return row && JSON.parse(row.payload) as VerifiedActivity
  }

  private policy(binding: NativeBinding, revision?: number): ScopedEvidenceProjectionPolicy {
    const sourceKeys = [binding.sourceKey]
    const related = this.runtime.store.db.prepare('SELECT payload FROM v2_native_binding').all() as Array<{ payload: string }>
    for (const row of related) {
      const candidate = JSON.parse(row.payload) as NativeBinding
      if (candidate.scopeId === binding.scopeId && candidate.purpose === binding.purpose) sourceKeys.push(candidate.sourceKey)
    }
    return {
      scopeId: binding.scopeId, timeZone: binding.timeZone, purpose: binding.purpose, sourceKeys,
      acceptFacts: true, rolesByPerson: binding.rolesByPerson,
      observationPredicates: binding.observationPredicates,
      observationBinding: revision !== undefined && isEpisodeSource(binding.source)
        ? { source: binding.source, endpointId: binding.endpointId, bindingRevision: revision }
        : undefined,
      addressedReminders: binding.addressedReminders && { channelsByRecipient: binding.addressedReminders },
      ambientReminders: binding.ambientReminders && { channelsBySpeakerAndRecipient: binding.ambientReminders },
      ambientHandovers: binding.ambientHandovers,
      handoverSourceBinding: binding.ambientHandovers?.length && revision !== undefined
        ? { endpointId: binding.endpointId, revision } : undefined,
      futureEpisodeWindowMs: binding.futureEpisodeWindowMs,
      bindStandingConditions: (candidate, personId, now) => this.bindStandingConditions(binding, candidate, personId, now),
    }
  }

  rebindRepairedPersonalConditions(
    intent: NoticeIntent, original: { when: SemanticPredicate[]; exceptions: SemanticPredicate[][] },
    repairedWhen: SemanticPredicate[], sourceKey: string, now: number,
  ): SemanticPredicate[] | undefined {
    const { scope_id: scopeId, source, actor } = intent.rule
    const { purpose, recipientId, channel } = intent
    if (source !== 'explicit_request' || actor?.person_id !== recipientId) return
    const rows = this.runtime.store.db.prepare(
      "SELECT payload FROM v2_native_binding WHERE source IN ('inbox','room-dialogue','duet','esp32-voice')",
    ).all() as Array<{ payload: string }>
    const bindings = rows.map(row => JSON.parse(row.payload) as NativeBinding).filter(binding =>
      binding.scopeId === scopeId && binding.purpose === purpose && binding.sourceKey === sourceKey
      && own(binding.addressedReminders, recipientId) === channel
      && (binding.devicePersonId === recipientId || Object.values(binding.peopleBySender ?? {}).includes(recipientId)),
    )
    const [binding] = bindings
    if (!binding || bindings.length !== 1) return
    const old = this.bindStandingConditions(binding, original, recipientId, now)
    if (!old || !isDeepStrictEqual(old.when, intent.rule.when ?? [])
      || !isDeepStrictEqual(old.exceptions, intent.rule.exceptions ?? [])) return
    const mustBind = new Set(repairedWhen.filter(predicate =>
      !original.when.some(previous => isDeepStrictEqual(previous, predicate)),
    ))
    return this.bindStandingConditions(binding, { when: repairedWhen, exceptions: original.exceptions },
      recipientId, now, mustBind)?.when
  }

  private bindStandingConditions(binding: NativeBinding,
    candidate: { when: SemanticPredicate[]; exceptions: SemanticPredicate[][] }, personId: string, now: number,
    mustBind?: ReadonlySet<SemanticPredicate>) {
    const grants = this.runtime.store.listGrants(binding.scopeId, now)
    const rows = this.runtime.store.db.prepare("SELECT payload,revision FROM v2_native_binding WHERE source IN ('connector','esp32-sense')")
      .all() as BindingRow[]
    const sources = rows.map(row => ({ source: JSON.parse(row.payload) as NativeBinding, revision: row.revision }))
      .filter(({ source }) => source.scopeId === binding.scopeId && source.purpose === binding.purpose
        && source.devicePersonId === personId)
    const allowed = (source: NativeBinding, kind: 'vlm' | 'connector') =>
      grants.some(grant => canRememberEvidence(grant, personId, binding.purpose, source.sourceKey, kind))
    const connectors = new Map(sources.filter(({ source }) => source.source === 'connector')
      .map(entry => [entry.source.endpointId, entry]))
    const targets: ConnectorPredicateTarget[] = [...connectors.values()].flatMap(({ source, revision }) =>
      (source.predicateCatalog ?? []).map(definition => ({ ...definition, sourceKey: source.sourceKey,
        endpointId: source.endpointId, bindingRevision: revision })))
    const compositions = sources.filter(({ source }) => source.source === 'esp32-sense')
      .flatMap(({ source, revision }) => (source.observationCompositions ?? []).map(definition => ({ definition, source, revision })))

    const predicates = [...candidate.when, ...candidate.exceptions.flat()]
    const bound = new Map<SemanticPredicate, SemanticPredicate[]>()
    for (const predicate of predicates) {
      const typedMatches = matchingConnectorPredicates(predicate, targets)
      const composedMatches = compositions.filter(({ definition }) => matchesPredicateAlias(predicate, definition.aliases))
      if (composedMatches.length) {
        if (typedMatches.length || composedMatches.length !== 1) return
        const { definition, source, revision } = composedMatches[0]!
        const { endpointId, ...contextPredicate } = definition.context
        const context = connectors.get(endpointId)
        if (!context || context.source.sourceKey === source.sourceKey || !allowed(source, 'vlm') || !allowed(context.source, 'connector')) return
        bound.set(predicate, [
          { ...contextPredicate, connector: { ...contextPredicate, endpointId,
            sourceKey: context.source.sourceKey, bindingRevision: context.revision } },
          { ...definition.observation, observation: { source: 'esp32-sense', endpointId: source.endpointId,
            sourceKey: source.sourceKey, bindingRevision: revision } },
        ])
      } else if (typedMatches.length) {
        const typed = bindConnectorPredicate(predicate, typedMatches.filter(match => allowed(connectors.get(match.endpointId)!.source, 'connector')))
        if (!typed) return
        bound.set(predicate, [typed])
      } else if (mustBind?.has(predicate)) return
    }
    const bind = (predicate: SemanticPredicate) => bound.get(predicate) ?? [predicate]
    return { when: candidate.when.flatMap(bind), exceptions: candidate.exceptions.map(group => group.flatMap(bind)) }
  }

  private normalize(binding: NativeBinding, signal: NativeSignal, now: number): NativeProjectionInput | undefined {
    const capturedFrom = millis(signal.capturedFrom)
    const providedEnd = millis(signal.capturedTo)
    const capturedTo = capturedFrom === undefined ? undefined : Math.max(capturedFrom + 1, providedEnd ?? capturedFrom + 1)
    const from = capturedFrom === undefined ? {} : { occurredFrom: capturedFrom, occurredTo: capturedTo }
    const addressedRoom = signal.source === 'room-dialogue' && signal.mode === 'addressed_to_agent'
    const configuredActivity = addressedRoom ? undefined : this.activity(binding.source, binding.endpointId)
    const activity = configuredActivity && capturedFrom !== undefined && capturedTo !== undefined
      && now < configuredActivity.endsAt
      && capturedFrom >= configuredActivity.startsAt && capturedTo <= configuredActivity.endsAt ? configuredActivity : undefined
    const sense = signal.source === 'esp32-sense'
    if (sense && (!activity || capturedFrom === undefined || signal.mode !== 'ambient' || signal.actorKey !== undefined || signal.addresseeKey !== undefined
      || (signal.kind !== 'vlm' && signal.kind !== 'asr')
      || (binding.devicePersonId && binding.devicePersonId !== activity.actorId)
      || (signal.capturedTo !== undefined && (providedEnd === undefined || providedEnd < capturedFrom)))) return
    const cameraAudienceCapturedTo = binding.audienceEndpointId ? providedEnd ?? capturedFrom : undefined
    if (!this.cameraAudienceAllows(binding, now, capturedFrom, cameraAudienceCapturedTo)) return
    const person = sense ? activity?.actorId
      : signal.actorKey === undefined ? binding.devicePersonId : own(binding.peopleBySender, signal.actorKey)
    const addressee = own(binding.peopleBySender, signal.addresseeKey)
    if (signal.source === 'room-dialogue') {
      if (signal.kind !== 'asr' || !signal.actorKey || !person || capturedFrom === undefined || capturedFrom > now
        || (signal.capturedTo !== undefined && (providedEnd === undefined || providedEnd <= capturedFrom || providedEnd > now))) return
      if (addressedRoom) {
        if (signal.addresseeKey !== undefined || signal.attributionEvidenceId !== undefined
          || !this.authorizedRoomAudio({ endpointId: signal.endpointId, speakerKey: signal.actorKey, addresseeKeys: [],
            addressedRequests: true }, capturedFrom, now)) return
      } else if (signal.mode !== 'ambient' || !addressee || person === addressee) return
    }
    const observation = signal.kind === 'vlm' || signal.kind === 'connector'
    if (!person && (!observation || !activity)) return
    if ((signal.actorKey && !person) || (signal.addresseeKey && !addressee)) return
    if (person && observation && activity && person !== activity.actorId) return
    const subjectPersonIds = [...new Set([person, addressee, activity?.actorId].filter((value): value is string => Boolean(value)))]
    const id = nativeEvidenceId(binding, signal.externalId, signal.kind)
    const speaker = observation || sense ? undefined : person
    const participants: EvidenceParticipant[] = subjectPersonIds.map(personId => ({
      ref: personId, relation: 'data_subject', personId,
    }))
    if (speaker) participants.push({ ref: speaker, relation: 'speaker', personId: speaker })
    if (addressee) participants.push({ ref: addressee, relation: 'addressee', personId: addressee })
    const payloadKey = signal.kind === 'asr' ? 'transcript' : signal.kind === 'vlm' ? 'summary' : 'text'
    return {
      kind: signal.kind,
      mode: signal.mode,
      ...(signal.source === 'inbox' && signal.legacyRequestHistory === true && { legacyRequestHistory: true }),
      ...(signal.source === 'inbox' && signal.inboxOneShotOwner && { inboxOneShotOwner: signal.inboxOneShotOwner }),
      subjectPersonIds,
      requesterPersonId: speaker,
      addresseePersonId: addressee,
      episode: activity && capturedFrom !== undefined ? {
        id: activity.episodeId, scope_id: binding.scopeId, event_at: capturedFrom,
        starts_at: activity.startsAt,
        actor: { person_id: activity.actorId, certainty: 'confirmed' },
        ends_at: activity.endsAt,
      } : undefined,
      now,
      ...(cameraAudienceCapturedTo !== undefined && { cameraAudienceCapturedTo }),
      evidence: {
        scopeId: binding.scopeId, id, kind: signal.kind, sourceKey: binding.sourceKey,
        externalId: id, receivedAt: millis(signal.recordedAt) ?? now, ...from,
        parentIds: signal.source === 'room-dialogue' && signal.attributionEvidenceId ? [signal.attributionEvidenceId] : undefined,
        payload: { [payloadKey]: signal.text.trim().slice(0, 4000),
          ...(signal.source === 'room-dialogue' && !addressedRoom && signal.addresseeVocative
            && { addresseeVocative: signal.addresseeVocative }) }, participants,
      },
    }
  }
}
