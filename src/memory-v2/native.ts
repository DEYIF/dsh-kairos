import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SemanticExtractor } from './extractor.ts'
import { canProjectEvidence, projectScopedEvidence, type ScopedEvidenceProjectionInput, type ScopedEvidenceProjectionPolicy } from './projection.ts'
import type { MemoryRuntime } from './runtime.ts'
import type { EvidenceParticipant } from './types.ts'
import { isTimeZone } from '../time.ts'

const key = z.string().min(1).max(200)
const channel = z.literal('local-file')
const source = z.enum(['inbox', 'duet', 'esp32-voice', 'esp32-sense', 'connector'])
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
export const nativeActivitySchema = z.strictObject({
  source,
  endpointId: key,
  episodeId: key,
  actorId: key,
  startsAt: z.number().int().nonnegative(),
  endsAt: z.number().int().nonnegative(),
})

type Activity = z.infer<typeof nativeActivitySchema>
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
`

function millis(time: string | undefined): number | undefined {
  if (time === undefined || !/(Z|[+-]\d\d:\d\d)$/i.test(time)) return
  const value = Date.parse(time)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function own<T>(map: Record<string, T> | undefined, name: string | undefined): T | undefined {
  return name && map && Object.hasOwn(map, name) ? map[name] : undefined
}

export class NativeIngress {
  private worker: Promise<void> | undefined

  constructor(private readonly runtime: MemoryRuntime, private readonly extractor: SemanticExtractor) {
    runtime.store.db.exec(schema)
  }

  bind(input: NativeBinding): void {
    const { source, endpointId, scopeId } = input
    const people = new Set(Object.values(input.peopleBySender ?? {}))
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
    const row = this.binding(activity.source, activity.endpointId)
    if (!row) throw new Error('Unknown native binding')
    const binding = JSON.parse(row.payload) as NativeBinding
    if (!this.runtime.store.getPerson(binding.scopeId, activity.actorId) || activity.endsAt <= activity.startsAt) {
      throw new Error('Invalid native activity')
    }
    this.runtime.store.db.prepare(`INSERT INTO v2_native_activity VALUES (?, ?, ?) ON CONFLICT(source, endpoint_id)
      DO UPDATE SET payload=excluded.payload`).run(activity.source, activity.endpointId, JSON.stringify(activity))
  }

  enqueue(signal: NativeSignal, now = Date.now()): boolean {
    return this.runtime.store.transaction(() => {
      const row = this.binding(signal.source, signal.endpointId)
      if (!row || !signal.text.trim()) return false
      const binding = JSON.parse(row.payload) as NativeBinding
      const normalized = this.normalize(binding, signal, now)
      if (!normalized || !canProjectEvidence(this.runtime, normalized, this.policy(binding))) return false
      const result = this.runtime.store.db.prepare('INSERT INTO v2_native_job VALUES (?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT DO NOTHING')
        .run(normalized.evidence.id, signal.source, signal.endpointId, row.revision, JSON.stringify(normalized), now, now + 86_400_000)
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
    const from = capturedFrom === undefined ? {} : {
      occurredFrom: capturedFrom,
      occurredTo: Math.max(capturedFrom + 1, millis(signal.capturedTo) ?? capturedFrom + 1),
    }
    const row = this.runtime.store.db.prepare('SELECT payload FROM v2_native_activity WHERE source=? AND endpoint_id=?')
      .get(binding.source, binding.endpointId) as { payload: string } | undefined
    const configuredActivity = row && JSON.parse(row.payload) as Activity
    const activity = configuredActivity && capturedFrom !== undefined
      && capturedFrom >= configuredActivity.startsAt && capturedFrom < configuredActivity.endsAt ? configuredActivity : undefined
    const person = signal.actorKey === undefined ? binding.devicePersonId : own(binding.peopleBySender, signal.actorKey)
    const addressee = own(binding.peopleBySender, signal.addresseeKey)
    const observation = signal.kind === 'vlm' || signal.kind === 'connector'
    if (!person && (!observation || !activity)) return
    if (signal.addresseeKey && !addressee) return
    if (person && observation && activity && person !== activity.actorId) return
    const subjectPersonIds = [...new Set([person, addressee, activity?.actorId].filter((value): value is string => Boolean(value)))]
    const id = 'native:' + createHash('sha256').update(JSON.stringify([
      binding.scopeId, signal.source, binding.endpointId, signal.externalId, signal.kind,
    ])).digest('hex')
    const speaker = observation ? undefined : person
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
