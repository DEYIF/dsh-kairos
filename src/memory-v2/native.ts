import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SemanticExtractor } from './extractor.ts'
import { canProjectEvidence, projectScopedEvidence, type ScopedEvidenceProjectionInput, type ScopedEvidenceProjectionPolicy } from './projection.ts'
import type { MemoryRuntime } from './runtime.ts'
import type { EvidenceParticipant } from './types.ts'
import { noticeChannel as channel } from './terminal-routes.ts'
import { isTimeZone } from '../time.ts'
import { sourceTimestamp } from '../source-time.ts'

const key = z.string().min(1).max(200)
const source = z.enum(['inbox', 'duet', 'esp32-voice', 'esp32-sense', 'connector', 'room-dialogue'])
const episodeSource = z.enum(['esp32-sense', 'connector'])
export const nativeBindingSchema = z.strictObject({
  source,
  endpointId: key,
  sourceKey: key,
  scopeId: key,
  timeZone: z.string().refine(isTimeZone),
  purpose: key,
  peopleBySender: z.record(key, key).optional(),
  devicePersonId: key.optional(),
  addressedReminders: z.record(key, channel).optional(),
  ambientReminders: z.record(key, z.record(key, channel)).optional(),
  futureEpisodeWindowMs: z.number().int().positive().optional(),
  rolesByPerson: z.record(key, z.array(key).max(20)).optional(),
})

type NativeBinding = z.infer<typeof nativeBindingSchema>
type NativeSource = z.infer<typeof source>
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

export type NativeActivityGroup = z.infer<typeof nativeActivityGroupSchema>
export type NativeRoomUtterance = z.infer<typeof nativeRoomUtteranceSchema>

export interface NativeCaptureTarget {
  scopeId: string
  sourceKey: string
  purpose: string
  actorId: string
  episodeId: string
  endsAt: number
}

type Activity = z.infer<typeof nativeActivitySchema>
type VerifiedActivity = Activity & { actorId: string }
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
  CREATE TABLE IF NOT EXISTS v2_native_event_receipt (id TEXT PRIMARY KEY NOT NULL) STRICT;
`

function millis(time: string | undefined): number | undefined {
  const canonical = sourceTimestamp(time)
  const value = canonical === undefined ? undefined : Date.parse(canonical)
  return value !== undefined && value >= 0 ? value : undefined
}

function own<T>(map: Record<string, T> | undefined, name: string | undefined): T | undefined {
  return name && map && Object.hasOwn(map, name) ? map[name] : undefined
}

function isEpisodeSource(value: NativeSource): boolean {
  return value === 'esp32-sense' || value === 'connector'
}

export class NativeIngress {
  private worker: Promise<void> | undefined

  constructor(private readonly runtime: MemoryRuntime, private readonly extractor: SemanticExtractor) {
    runtime.store.db.exec(schema)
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

  bind(input: NativeBinding): void {
    const { source, endpointId, scopeId } = input
    const people = new Set(Object.values(input.peopleBySender ?? {}))
    if (source === 'room-dialogue' && input.devicePersonId) throw new Error('Room dialogue requires enrolled participant principals')
    if (input.devicePersonId) people.add(input.devicePersonId)
    for (const person of people) {
      if (!this.runtime.store.getPerson(scopeId, person)) throw new Error('Native binding names an unknown person')
    }
    this.runtime.store.transaction(() => {
      const db = this.runtime.store.db
      const before = this.binding(source, endpointId)
      const payload = JSON.stringify(input)
      if (before?.payload === payload) return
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
      this.runtime.store.db.prepare(`INSERT INTO v2_native_activity VALUES (?, ?, ?) ON CONFLICT(source, endpoint_id)
        DO UPDATE SET payload=excluded.payload`).run(activity.source, activity.endpointId, JSON.stringify({ ...activity, actorId }))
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
      actorId: activity.actorId, episodeId: activity.episodeId, endsAt: activity.endsAt }
  }

  /** Called by the authenticated room-provider ingress. Binding resolves both provider principals. */
  enqueueRoomUtterance(input: NativeRoomUtterance, now = Date.now()): boolean {
    const verified = nativeRoomUtteranceSchema.safeParse(input)
    if (!verified.success) return false
    const { speakerKey, addresseeKey, ...utterance } = verified.data
    return this.enqueue({
      ...utterance, actorKey: speakerKey, addresseeKey, source: 'room-dialogue', kind: 'asr', mode: 'ambient',
    }, now)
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
      if (this.runtime.store.getEvidence(binding.scopeId, id)) return false
      const receipt = db.prepare('INSERT INTO v2_native_event_receipt VALUES (?) ON CONFLICT DO NOTHING').run(id)
      if (receipt.changes !== 1) return false
      const result = db.prepare('INSERT INTO v2_native_job VALUES (?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT DO NOTHING')
        .run(id, signal.source, signal.endpointId, row.revision, JSON.stringify(normalized), now, now + 86_400_000)
      return result.changes === 1
    })
  }

  tick(now = Date.now()): void {
    if (!this.worker) this.worker = this.runOne(now)
      .catch(() => { console.error('Kairos native memory queue could not settle its current job') })
      .finally(() => { this.worker = undefined })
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
      const input = JSON.parse(job.payload) as ScopedEvidenceProjectionInput
      const active = () => this.binding(job.source, job.endpoint_id)?.revision === job.binding_revision
      try {
        await projectScopedEvidence(this.runtime, this.extractor, { ...input, now }, { ...this.policy(binding), active, clock: Date.now })
      } catch {
        const backoff = Math.min(60_000, 1_000 * 2 ** Math.min(job.attempts, 6))
        db.prepare('UPDATE v2_native_job SET attempts=attempts+1,available_at=? WHERE id=?').run(Date.now() + backoff, job.id)
        return
      }
    }
    db.prepare('DELETE FROM v2_native_job WHERE id=? AND binding_revision=?').run(job.id, job.binding_revision)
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

  private policy(binding: NativeBinding): ScopedEvidenceProjectionPolicy {
    const sourceKeys = [binding.sourceKey]
    const related = this.runtime.store.db.prepare('SELECT payload FROM v2_native_binding').all() as Array<{ payload: string }>
    for (const row of related) {
      const candidate = JSON.parse(row.payload) as NativeBinding
      if (candidate.scopeId === binding.scopeId && candidate.purpose === binding.purpose) sourceKeys.push(candidate.sourceKey)
    }
    return {
      scopeId: binding.scopeId, timeZone: binding.timeZone, purpose: binding.purpose, sourceKeys,
      acceptFacts: true, rolesByPerson: binding.rolesByPerson,
      addressedReminders: binding.addressedReminders && { channelsByRecipient: binding.addressedReminders },
      ambientReminders: binding.ambientReminders && { channelsBySpeakerAndRecipient: binding.ambientReminders },
      futureEpisodeWindowMs: binding.futureEpisodeWindowMs,
    }
  }

  private normalize(binding: NativeBinding, signal: NativeSignal, now: number): ScopedEvidenceProjectionInput | undefined {
    const capturedFrom = millis(signal.capturedFrom)
    const providedEnd = millis(signal.capturedTo)
    const capturedTo = capturedFrom === undefined ? undefined : Math.max(capturedFrom + 1, providedEnd ?? capturedFrom + 1)
    const from = capturedFrom === undefined ? {} : { occurredFrom: capturedFrom, occurredTo: capturedTo }
    const configuredActivity = this.activity(binding.source, binding.endpointId)
    const activity = configuredActivity && capturedFrom !== undefined && capturedTo !== undefined
      && capturedFrom >= configuredActivity.startsAt && capturedTo <= configuredActivity.endsAt ? configuredActivity : undefined
    const sense = signal.source === 'esp32-sense'
    if (sense && (!activity || capturedFrom === undefined || signal.mode !== 'ambient' || signal.actorKey !== undefined || signal.addresseeKey !== undefined
      || (signal.kind !== 'vlm' && signal.kind !== 'asr')
      || (binding.devicePersonId && binding.devicePersonId !== activity.actorId)
      || (signal.capturedTo !== undefined && (providedEnd === undefined || providedEnd < capturedFrom)))) return
    const person = sense ? activity?.actorId
      : signal.actorKey === undefined ? binding.devicePersonId : own(binding.peopleBySender, signal.actorKey)
    const addressee = own(binding.peopleBySender, signal.addresseeKey)
    if (signal.source === 'room-dialogue' && (
      signal.kind !== 'asr' || signal.mode !== 'ambient' || !signal.actorKey || !person || !addressee || person === addressee
      || capturedFrom === undefined || capturedFrom > now
      || (signal.capturedTo !== undefined && (providedEnd === undefined || providedEnd <= capturedFrom || providedEnd > now))
    )) return
    const observation = signal.kind === 'vlm' || signal.kind === 'connector'
    if (!person && (!observation || !activity)) return
    if ((signal.actorKey && !person) || (signal.addresseeKey && !addressee)) return
    if (person && observation && activity && person !== activity.actorId) return
    const subjectPersonIds = [...new Set([person, addressee, activity?.actorId].filter((value): value is string => Boolean(value)))]
    const id = 'native:' + createHash('sha256').update(JSON.stringify([
      binding.scopeId, signal.source, binding.endpointId, signal.externalId, signal.kind,
    ])).digest('hex')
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
      subjectPersonIds,
      requesterPersonId: speaker,
      addresseePersonId: addressee,
      episode: activity && capturedFrom !== undefined ? {
        id: activity.episodeId, scope_id: binding.scopeId, event_at: capturedFrom,
        actor: { person_id: activity.actorId, certainty: 'confirmed' },
      } : undefined,
      now,
      evidence: {
        scopeId: binding.scopeId, id, kind: signal.kind, sourceKey: binding.sourceKey,
        externalId: id, receivedAt: millis(signal.recordedAt) ?? now, ...from,
        payload: { [payloadKey]: signal.text.trim().slice(0, 4000) }, participants,
      },
    }
  }
}
