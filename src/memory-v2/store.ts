import { DatabaseSync } from 'node:sqlite'
import type { SQLOutputValue } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { isTimeZone } from '../time.ts'
import type { Claim, ClaimEvidence, ClaimFilter, Evidence, EvidenceAppendResult, EvidenceParticipant, Grant, JsonValue, Person, Scope } from './types.ts'

type Row = Record<string, SQLOutputValue>
type EvidenceRow = Omit<Evidence, 'payload' | 'parentIds' | 'participants'>
type ClaimRow = Omit<Claim, 'value' | 'evidence'>
type GrantRow = Omit<Grant, 'restrictions'>
const json = z.json()

function withoutNulls<T>(row: Row): T {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as T
}

function jsonText(value: JsonValue): string {
  return JSON.stringify(json.parse(value))
}

function optionalJson(value: JsonValue | undefined): string | null {
  return value === undefined ? null : jsonText(value)
}

function timestamp(value: number | undefined): number | null {
  if (value === undefined) return null
  if (!Number.isSafeInteger(value) || Math.abs(value) > 8_640_000_000_000_000) {
    throw new RangeError('Expected an integer UTC timestamp in milliseconds')
  }
  return value
}

const schema = `
  CREATE TABLE IF NOT EXISTS memory_scope (
    id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id)) > 0),
    kind TEXT NOT NULL CHECK(kind IN ('personal', 'household', 'workspace')),
    time_zone TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_person (
    scope_id TEXT NOT NULL REFERENCES memory_scope(id),
    id TEXT NOT NULL CHECK(length(trim(id)) > 0),
    display_name TEXT,
    PRIMARY KEY (scope_id, id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_evidence (
    scope_id TEXT NOT NULL REFERENCES memory_scope(id),
    id TEXT NOT NULL CHECK(length(trim(id)) > 0),
    source_key TEXT NOT NULL CHECK(length(trim(source_key)) > 0),
    external_id TEXT NOT NULL CHECK(length(trim(external_id)) > 0),
    part TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK(length(trim(kind)) > 0),
    received_at INTEGER NOT NULL,
    occurred_from INTEGER,
    occurred_to INTEGER,
    time_quality TEXT,
    payload_json TEXT CHECK(json_valid(payload_json)),
    PRIMARY KEY (scope_id, id),
    UNIQUE (scope_id, source_key, external_id, part),
    CHECK(
      (occurred_from IS NULL AND occurred_to IS NULL)
      OR (occurred_from IS NOT NULL AND occurred_to IS NOT NULL AND occurred_from < occurred_to)
    )
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_evidence_withdrawal (
    scope_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    withdrawn_at INTEGER NOT NULL,
    PRIMARY KEY (scope_id, evidence_id),
    FOREIGN KEY (scope_id, evidence_id) REFERENCES memory_evidence(scope_id, id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_evidence_parent (
    scope_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    parent_id TEXT NOT NULL,
    PRIMARY KEY (scope_id, evidence_id, parent_id),
    FOREIGN KEY (scope_id, evidence_id) REFERENCES memory_evidence(scope_id, id),
    FOREIGN KEY (scope_id, parent_id) REFERENCES memory_evidence(scope_id, id),
    CHECK (evidence_id <> parent_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS memory_evidence_parent_reverse ON memory_evidence_parent(scope_id, parent_id);

  CREATE TABLE IF NOT EXISTS memory_evidence_participant (
    scope_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    ref TEXT NOT NULL CHECK(length(trim(ref)) > 0),
    relation TEXT NOT NULL CHECK(relation IN ('speaker', 'addressee', 'mentioned', 'data_subject')),
    person_id TEXT,
    PRIMARY KEY (scope_id, evidence_id, ref, relation),
    FOREIGN KEY (scope_id, evidence_id) REFERENCES memory_evidence(scope_id, id),
    FOREIGN KEY (scope_id, person_id) REFERENCES memory_person(scope_id, id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS memory_evidence_participant_person ON memory_evidence_participant(scope_id, person_id);

  CREATE TABLE IF NOT EXISTS memory_claim (
    scope_id TEXT NOT NULL REFERENCES memory_scope(id),
    id TEXT NOT NULL CHECK(length(trim(id)) > 0),
    revision INTEGER NOT NULL CHECK(revision > 0),
    subject_person_id TEXT,
    perspective_person_id TEXT,
    predicate TEXT NOT NULL CHECK(length(trim(predicate)) > 0),
    value_json TEXT NOT NULL CHECK(json_valid(value_json)),
    origin TEXT NOT NULL CHECK(origin IN ('observed', 'reported', 'inferred', 'imported')),
    state TEXT NOT NULL CHECK(state IN ('asserted', 'corroborated', 'disputed', 'retracted')),
    recorded_at INTEGER NOT NULL,
    valid_from INTEGER,
    valid_to INTEGER,
    PRIMARY KEY (scope_id, id, revision),
    FOREIGN KEY (scope_id, subject_person_id) REFERENCES memory_person(scope_id, id),
    FOREIGN KEY (scope_id, perspective_person_id) REFERENCES memory_person(scope_id, id),
    CHECK(valid_from IS NULL OR valid_to IS NULL OR valid_from < valid_to)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_claim_evidence (
    scope_id TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    claim_revision INTEGER NOT NULL,
    evidence_id TEXT NOT NULL,
    stance TEXT NOT NULL CHECK(stance IN ('supports', 'contradicts')),
    PRIMARY KEY (scope_id, claim_id, claim_revision, evidence_id, stance),
    FOREIGN KEY (scope_id, claim_id, claim_revision) REFERENCES memory_claim(scope_id, id, revision),
    FOREIGN KEY (scope_id, evidence_id) REFERENCES memory_evidence(scope_id, id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS memory_claim_evidence_reverse ON memory_claim_evidence(scope_id, evidence_id);

  CREATE TABLE IF NOT EXISTS memory_claim_read_context (
    scope_id TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    claim_revision INTEGER NOT NULL,
    purpose TEXT NOT NULL CHECK(length(trim(purpose)) > 0),
    PRIMARY KEY (scope_id, claim_id, claim_revision),
    FOREIGN KEY (scope_id, claim_id, claim_revision) REFERENCES memory_claim(scope_id, id, revision)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS memory_claim_read_purpose ON memory_claim_read_context(scope_id, purpose);

  CREATE TABLE IF NOT EXISTS v2_legacy_deletion (
    kind TEXT NOT NULL CHECK(kind IN ('event', 'fact')),
    original_id TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    PRIMARY KEY (kind, original_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS v2_legacy_deletion_withdrawal (
    action_id TEXT PRIMARY KEY NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_grant (
    scope_id TEXT NOT NULL,
    id TEXT NOT NULL CHECK(length(trim(id)) > 0),
    granted_by_person_id TEXT NOT NULL,
    subject_person_id TEXT NOT NULL,
    grantee_ref TEXT NOT NULL CHECK(length(trim(grantee_ref)) > 0),
    purpose TEXT NOT NULL CHECK(length(trim(purpose)) > 0),
    operation TEXT NOT NULL CHECK(operation IN ('capture', 'remember', 'read', 'deliver')),
    confirmation_evidence_id TEXT NOT NULL,
    valid_from INTEGER NOT NULL,
    valid_to INTEGER,
    revoked_at INTEGER,
    restrictions_json TEXT CHECK(json_valid(restrictions_json)),
    PRIMARY KEY (scope_id, id),
    FOREIGN KEY (scope_id, granted_by_person_id) REFERENCES memory_person(scope_id, id),
    FOREIGN KEY (scope_id, subject_person_id) REFERENCES memory_person(scope_id, id),
    FOREIGN KEY (scope_id, confirmation_evidence_id) REFERENCES memory_evidence(scope_id, id),
    CHECK(valid_to IS NULL OR valid_from < valid_to)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS memory_grant_valid ON memory_grant(scope_id, valid_from, valid_to, revoked_at);
`

const evidenceReferenceProjection = `
  scope_id AS scopeId, id, source_key AS sourceKey, external_id AS externalId, NULLIF(part, '') AS part, kind,
  received_at AS receivedAt, occurred_from AS occurredFrom, occurred_to AS occurredTo, time_quality AS timeQuality
`
const evidenceProjection = evidenceReferenceProjection + ', payload_json AS payloadJson'
const claimProjection = `
  scope_id AS scopeId, id, revision, subject_person_id AS subjectPersonId, perspective_person_id AS perspectivePersonId,
  predicate, value_json AS valueJson, origin, state, recorded_at AS recordedAt, valid_from AS validFrom, valid_to AS validTo
`
const claimEvidenceAvailable = `
  NOT EXISTS (
    SELECT 1 FROM memory_claim_evidence AS link
    JOIN memory_evidence_withdrawal AS withdrawn
      ON withdrawn.scope_id = link.scope_id AND withdrawn.evidence_id = link.evidence_id
    WHERE link.scope_id = claim.scope_id AND link.claim_id = claim.id AND link.claim_revision = claim.revision
  )
`
const grantProjection = `
  scope_id AS scopeId, id, granted_by_person_id AS grantedByPersonId, subject_person_id AS subjectPersonId,
  grantee_ref AS granteeRef, purpose, operation, confirmation_evidence_id AS confirmationEvidenceId,
  valid_from AS validFrom, valid_to AS validTo, revoked_at AS revokedAt, restrictions_json AS restrictionsJson
`

export class MemoryStore {
  readonly db: DatabaseSync
  private transactionDepth = 0
  private readonly readOnly: boolean

  constructor(dbPath: string, { readOnly = false, initialize = !readOnly }: { readOnly?: boolean; initialize?: boolean } = {}) {
    this.readOnly = readOnly
    // Compatibility writers open only an existing database and leave its schema alone.
    const location = readOnly || initialize ? dbPath : pathToFileURL(dbPath)
    if (location instanceof URL) location.searchParams.set('mode', 'rw')
    this.db = new DatabaseSync(location, { readOnly })
    try {
      if (readOnly) {
        this.db.exec('PRAGMA busy_timeout = 5000;')
        return
      }
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;')
      if (initialize) {
        this.db.exec('PRAGMA journal_mode = WAL;')
        this.transaction(() => this.db.exec(schema))
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  /** Runs on the store connection. Nested calls use savepoints and callbacks run synchronously. */
  transaction<T>(callback: () => T): T {
    const savepoint = `memory_store_${this.transactionDepth}`
    const nested = this.transactionDepth > 0
    this.db.exec(nested ? `SAVEPOINT ${savepoint}` : this.readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE')
    this.transactionDepth++
    try {
      const value = callback()
      if (typeof (value as { then?: unknown } | undefined)?.then === 'function') {
        throw new TypeError('MemoryStore transactions require a synchronous callback')
      }
      this.db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT')
      return value
    } catch (error) {
      this.db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK')
      throw error
    } finally {
      this.transactionDepth--
    }
  }

  putScope(scope: Scope): Scope {
    if (!isTimeZone(scope.timeZone)) throw new RangeError('Expected an IANA scope time zone')
    const result = this.db.prepare(`
      INSERT INTO memory_scope(id, kind, time_zone) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET time_zone = excluded.time_zone WHERE kind = excluded.kind
    `).run(scope.id, scope.kind, scope.timeZone)
    if (!result.changes) throw new Error('A scope cannot change kind')
    return scope
  }

  putPerson(person: Person): Person {
    this.db.prepare(`
      INSERT INTO memory_person(scope_id, id, display_name) VALUES (?, ?, ?)
      ON CONFLICT(scope_id, id) DO UPDATE SET display_name = excluded.display_name
    `).run(person.scopeId, person.id, person.displayName ?? null)
    return person
  }

  getPerson(scopeId: string, id: string): Person | undefined {
    const row = this.db.prepare(`
      SELECT scope_id AS scopeId, id, display_name AS displayName FROM memory_person WHERE scope_id = ? AND id = ?
    `).get(scopeId, id)
    return row && withoutNulls<Person>(row)
  }

  listPeople(scopeId: string): Person[] {
    return this.db.prepare(`
      SELECT scope_id AS scopeId, id, display_name AS displayName FROM memory_person WHERE scope_id = ? ORDER BY id
    `).all(scopeId).map(row => withoutNulls<Person>(row))
  }

  getEvidence(scopeId: string, id: string, includePayload = true): Evidence | undefined {
    const fields = includePayload ? evidenceProjection : evidenceReferenceProjection
    const row = this.db.prepare(`SELECT ${fields} FROM memory_evidence WHERE scope_id = ? AND id = ?`).get(scopeId, id)
    return row && this.evidenceFromRow(row)
  }

  isEvidenceWithdrawn(scopeId: string, id: string): boolean {
    return this.db.prepare('SELECT 1 FROM memory_evidence_withdrawal WHERE scope_id = ? AND evidence_id = ?')
      .get(scopeId, id) !== undefined
  }

  /** Returns the whole withdrawn lineage, including on retries, for downstream cleanup. */
  withdrawEvidence(scopeId: string, id: string, now: number): string[] {
    const at = timestamp(now)
    return this.transaction(() => {
      const affected = this.db.prepare(`
        WITH RECURSIVE affected(id) AS (
          SELECT id FROM memory_evidence WHERE scope_id = ? AND id = ?
          UNION
          SELECT link.evidence_id FROM memory_evidence_parent AS link
          JOIN affected ON affected.id = link.parent_id WHERE link.scope_id = ?
        )
        SELECT id FROM affected ORDER BY id
      `).all(scopeId, id, scopeId).map(row => row.id as string)
      if (!affected.length) return affected

      const ids = JSON.stringify(affected)
      this.db.prepare(`
        INSERT INTO memory_evidence_withdrawal(scope_id, evidence_id, withdrawn_at)
        SELECT ?, value, ? FROM json_each(?) WHERE true
        ON CONFLICT(scope_id, evidence_id) DO NOTHING
      `).run(scopeId, at, ids)
      this.db.prepare(`
        UPDATE memory_evidence SET payload_json = NULL
        WHERE scope_id = ? AND id IN (SELECT value FROM json_each(?))
      `).run(scopeId, ids)
      this.db.prepare(`
        UPDATE memory_claim AS claim
        SET predicate = '[withdrawn]', value_json = 'null', state = 'retracted',
            subject_person_id = NULL, perspective_person_id = NULL
        WHERE scope_id = ? AND EXISTS (
          SELECT 1 FROM memory_claim_evidence AS link
          WHERE link.scope_id = claim.scope_id AND link.claim_id = claim.id AND link.claim_revision = claim.revision
            AND link.evidence_id IN (SELECT value FROM json_each(?))
        )
      `).run(scopeId, ids)
      this.db.prepare(`
        UPDATE memory_grant AS grant_record SET revoked_at = (
          SELECT min(COALESCE(grant_record.revoked_at, withdrawn_at), withdrawn_at)
          FROM memory_evidence_withdrawal AS withdrawn
          WHERE withdrawn.scope_id = grant_record.scope_id AND withdrawn.evidence_id = grant_record.confirmation_evidence_id
        )
        WHERE scope_id = ? AND confirmation_evidence_id IN (SELECT value FROM json_each(?))
      `).run(scopeId, ids)
      return affected
    })
  }

  listClaimReferencesForEvidence(scopeId: string, evidenceIds: readonly string[]): Array<{ id: string; revision: number }> {
    return this.db.prepare(`
      SELECT DISTINCT claim_id AS id, claim_revision AS revision FROM memory_claim_evidence
      WHERE scope_id = ? AND evidence_id IN (SELECT value FROM json_each(?))
      ORDER BY id, revision
    `).all(scopeId, JSON.stringify(evidenceIds)) as Array<{ id: string; revision: number }>
  }

  appendEvidence(input: Evidence): EvidenceAppendResult {
    return this.transaction(() => {
      const existing = this.getEvidence(input.scopeId, input.id)
      const part = input.part ?? ''
      if (existing && (existing.sourceKey !== input.sourceKey || existing.externalId !== input.externalId || (existing.part ?? '') !== part)) {
        throw new Error('Evidence ID is already bound to a different source')
      }
      const match = this.db.prepare(`
        SELECT ${evidenceProjection} FROM memory_evidence
        WHERE scope_id = ? AND source_key = ? AND external_id = ? AND part = ?
      `).get(input.scopeId, input.sourceKey, input.externalId, part)
      if (match) return { status: 'duplicate', evidence: this.evidenceFromRow(match) }
      const parents = new Set(input.parentIds)
      if ([...parents].some(id => this.isEvidenceWithdrawn(input.scopeId, id))) {
        throw new Error('Cannot derive from withdrawn evidence')
      }

      this.db.prepare(`
        INSERT INTO memory_evidence(
          scope_id, id, source_key, external_id, part, kind, received_at, occurred_from, occurred_to, time_quality, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.scopeId, input.id, input.sourceKey, input.externalId, part, input.kind, timestamp(input.receivedAt),
        timestamp(input.occurredFrom), timestamp(input.occurredTo), input.timeQuality ?? null, optionalJson(input.payload),
      )
      const parent = this.db.prepare('INSERT INTO memory_evidence_parent VALUES (?, ?, ?)')
      for (const parentId of parents) parent.run(input.scopeId, input.id, parentId)
      const participant = this.db.prepare('INSERT INTO memory_evidence_participant VALUES (?, ?, ?, ?, ?)')
      for (const { ref, relation, personId } of input.participants ?? []) {
        participant.run(input.scopeId, input.id, ref, relation, personId ?? null)
      }
      return { status: 'inserted', evidence: this.getEvidence(input.scopeId, input.id)! }
    })
  }

  getClaim(scopeId: string, id: string, revision?: number): Claim | undefined {
    const row = this.db.prepare(`
      SELECT ${claimProjection} FROM memory_claim AS claim
      WHERE scope_id = ? AND id = ?
        AND revision = COALESCE(?, (SELECT MAX(revision) FROM memory_claim WHERE scope_id = claim.scope_id AND id = claim.id))
        AND ${claimEvidenceAvailable}
    `).get(scopeId, id, revision ?? null)
    return row && this.claimFromRow(row)
  }

  putClaim(input: Claim, readContext?: { purpose: string }): Claim {
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw new RangeError('Invalid claim revision')
    const valueJson = jsonText(input.value)
    if (input.evidence.length === 0) throw new Error('A claim requires evidence')
    return this.transaction(() => {
      if (input.evidence.some(({ evidenceId }) => this.isEvidenceWithdrawn(input.scopeId, evidenceId))) {
        throw new Error('Cannot cite withdrawn evidence')
      }
      const existing = this.getClaim(input.scopeId, input.id, input.revision)
      if (existing) {
        const normalized = { ...input, value: JSON.parse(valueJson), evidence: [...input.evidence].sort(compareClaimEvidence) }
        if (!isDeepStrictEqual(existing, Object.fromEntries(Object.entries(normalized).filter(([, value]) => value !== undefined)))) {
          throw new Error('A claim revision is immutable')
        }
        if (readContext && this.db.prepare('SELECT purpose FROM memory_claim_read_context WHERE scope_id=? AND claim_id=? AND claim_revision=?')
          .get(input.scopeId, input.id, input.revision)?.purpose !== readContext.purpose) {
          throw new Error('A claim revision read context is immutable')
        }
        return existing
      }
      const latest = this.db.prepare(`
        SELECT revision, recorded_at AS recordedAt FROM memory_claim
        WHERE scope_id = ? AND id = ? ORDER BY revision DESC LIMIT 1
      `).get(input.scopeId, input.id) as { revision: number; recordedAt: number } | undefined
      if (input.revision !== (latest?.revision ?? 0) + 1 || (latest && input.recordedAt < latest.recordedAt)) {
        throw new Error('Claim revision and recorded time are out of order')
      }
      this.db.prepare(`
        INSERT INTO memory_claim (
          scope_id, id, revision, subject_person_id, perspective_person_id, predicate, value_json, origin, state,
          recorded_at, valid_from, valid_to
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.scopeId, input.id, input.revision, input.subjectPersonId ?? null, input.perspectivePersonId ?? null, input.predicate,
        valueJson, input.origin, input.state, timestamp(input.recordedAt), timestamp(input.validFrom), timestamp(input.validTo),
      )
      const evidence = this.db.prepare('INSERT INTO memory_claim_evidence VALUES (?, ?, ?, ?, ?)')
      for (const { evidenceId, stance } of input.evidence) evidence.run(input.scopeId, input.id, input.revision, evidenceId, stance)
      if (readContext) this.db.prepare('INSERT INTO memory_claim_read_context VALUES (?,?,?,?)')
        .run(input.scopeId, input.id, input.revision, readContext.purpose)
      return this.getClaim(input.scopeId, input.id, input.revision)!
    })
  }

  /** Lists latest revisions. An optional time filters their real-world validity interval. */
  listClaims(scopeId: string, filter: ClaimFilter = {}): Claim[] {
    const subject = filter.subjectPersonId ?? null
    const at = timestamp(filter.at)
    return this.db.prepare(`
      SELECT ${claimProjection} FROM memory_claim AS claim
      WHERE scope_id = ? AND (? IS NULL OR subject_person_id = ?)
        AND (? IS NULL OR ((valid_from IS NULL OR valid_from <= ?) AND (valid_to IS NULL OR ? < valid_to)))
        AND revision = (SELECT MAX(revision) FROM memory_claim
                        WHERE scope_id = claim.scope_id AND id = claim.id)
        AND ${claimEvidenceAvailable}
      ORDER BY recorded_at DESC, id
    `).all(scopeId, subject, subject, at, at, at).map(row => this.claimFromRow(row))
  }

  /** Streams only latest revisions for the exact member and read purpose. */
  *readContextClaims(scopeId: string, subjectPersonId: string, purpose: string, at: number, now: number): Iterable<Claim> {
    const rows = this.db.prepare(`
      SELECT ${claimProjection} FROM memory_claim AS claim
      WHERE scope_id=? AND subject_person_id=? AND recorded_at<=?
        AND EXISTS (SELECT 1 FROM memory_claim_read_context AS access
                    WHERE access.scope_id=claim.scope_id AND access.claim_id=claim.id
                      AND access.claim_revision=claim.revision AND access.purpose=?)
        AND (valid_from IS NULL OR valid_from<=?) AND (valid_to IS NULL OR ?<valid_to)
        AND origin IN ('observed','reported') AND state<>'retracted'
        AND revision=(SELECT MAX(revision) FROM memory_claim WHERE scope_id=claim.scope_id AND id=claim.id)
        AND ${claimEvidenceAvailable}
      ORDER BY recorded_at DESC, id
    `).iterate(scopeId, subjectPersonId, now, purpose, at, at)
    for (const row of rows) yield this.claimFromRow(row)
  }

  getGrant(scopeId: string, id: string): Grant | undefined {
    const row = this.db.prepare(`SELECT ${grantProjection} FROM memory_grant WHERE scope_id = ? AND id = ?`).get(scopeId, id)
    return row && this.grantFromRow(row)
  }

  putGrant(input: Grant): Grant {
    const restrictionsJson = optionalJson(input.restrictions)
    const revokedAt = timestamp(input.revokedAt)
    return this.transaction(() => {
      if (this.isEvidenceWithdrawn(input.scopeId, input.confirmationEvidenceId)) {
        throw new Error('Cannot authorize from withdrawn evidence')
      }
      const result = this.db.prepare(`
        INSERT INTO memory_grant (
          scope_id, id, granted_by_person_id, subject_person_id, grantee_ref, purpose, operation,
          confirmation_evidence_id, valid_from, valid_to, revoked_at, restrictions_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope_id, id) DO NOTHING
      `).run(
        input.scopeId, input.id, input.grantedByPersonId, input.subjectPersonId, input.granteeRef, input.purpose, input.operation,
        input.confirmationEvidenceId, timestamp(input.validFrom), timestamp(input.validTo), revokedAt, restrictionsJson,
      )
      const stored = this.getGrant(input.scopeId, input.id)!
      if (!result.changes) {
        const normalized = { ...input, revokedAt: input.revokedAt ?? stored.revokedAt, restrictions: restrictionsJson === null ? undefined : JSON.parse(restrictionsJson) }
        if (!isDeepStrictEqual(stored, Object.fromEntries(Object.entries(normalized).filter(([, value]) => value !== undefined)))) {
          throw new Error('A grant is immutable except for revocation')
        }
      }
      return stored
    })
  }

  listGrants(scopeId: string, at = Date.now()): Grant[] {
    const when = timestamp(at)
    return this.db.prepare(`
      SELECT ${grantProjection} FROM memory_grant AS grant_record
      WHERE scope_id = ? AND valid_from <= ?
        AND (valid_to IS NULL OR ? < valid_to) AND (revoked_at IS NULL OR ? < revoked_at)
        AND NOT EXISTS (
          SELECT 1 FROM memory_evidence_withdrawal AS withdrawn
          WHERE withdrawn.scope_id = grant_record.scope_id AND withdrawn.evidence_id = grant_record.confirmation_evidence_id
        )
      ORDER BY valid_from DESC, id
    `).all(scopeId, when, when, when).map(row => this.grantFromRow(row))
  }

  revokeGrant(scopeId: string, id: string, revokedAt: number): Grant | undefined {
    return this.transaction(() => {
      this.db.prepare(`
        UPDATE memory_grant SET revoked_at = ?
        WHERE scope_id = ? AND id = ? AND (revoked_at IS NULL OR ? < revoked_at)
      `).run(timestamp(revokedAt), scopeId, id, timestamp(revokedAt))
      return this.getGrant(scopeId, id)
    })
  }

  private evidenceFromRow(row: Row): Evidence {
    const { payloadJson, ...columns } = row
    const evidence = withoutNulls<EvidenceRow>(columns)
    const children = [evidence.scopeId, evidence.id] as const
    const parentIds = this.db.prepare(`
      SELECT parent_id FROM memory_evidence_parent WHERE scope_id = ? AND evidence_id = ? ORDER BY parent_id
    `).all(...children).map(row => row.parent_id as string)
    const participants = this.db.prepare(`
      SELECT ref, relation, person_id AS personId FROM memory_evidence_participant
      WHERE scope_id = ? AND evidence_id = ? ORDER BY ref, relation
    `).all(...children).map(row => withoutNulls<EvidenceParticipant>(row))
    return {
      ...evidence,
      ...(typeof payloadJson === 'string' ? { payload: JSON.parse(payloadJson) as JsonValue } : {}),
      ...(parentIds.length ? { parentIds } : {}),
      ...(participants.length ? { participants } : {}),
    }
  }

  private claimFromRow(row: Row): Claim {
    const { valueJson, ...columns } = row
    const claim = withoutNulls<ClaimRow>(columns)
    const evidence = this.db.prepare(`
      SELECT evidence_id AS evidenceId, stance FROM memory_claim_evidence
      WHERE scope_id = ? AND claim_id = ? AND claim_revision = ?
    `).all(claim.scopeId, claim.id, claim.revision).map(row => withoutNulls<ClaimEvidence>(row)).sort(compareClaimEvidence)
    return { ...claim, value: JSON.parse(valueJson as string) as JsonValue, evidence }
  }

  private grantFromRow(row: Row): Grant {
    const { restrictionsJson, ...columns } = row
    return {
      ...withoutNulls<GrantRow>(columns),
      ...(typeof restrictionsJson === 'string' ? { restrictions: JSON.parse(restrictionsJson) as JsonValue } : {}),
    }
  }
}

function compareClaimEvidence(left: ClaimEvidence, right: ClaimEvidence): number {
  if (left.evidenceId !== right.evidenceId) return left.evidenceId < right.evidenceId ? -1 : 1
  if (left.stance === right.stance) return 0
  return left.stance < right.stance ? -1 : 1
}
