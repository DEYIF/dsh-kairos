import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryStore } from './store.ts'

type InboxRequest = { endpointId: string; externalId: string }
export type InboxReminderOwner = 'v2' | 'legacy'

const table = 'v2_inbox_reminder_owner'

export function inboxReminderRoute(endpointId: string, actorKey: string): string {
  return createHash('sha256').update(JSON.stringify(['feishu', endpointId, actorKey])).digest('hex')
}

function sourceId({ endpointId, externalId }: InboxRequest): string {
  return createHash('sha256').update(JSON.stringify(['feishu', endpointId, externalId])).digest('hex')
}

export function initializeInboxReminderOwnership(store: MemoryStore): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    source_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL CHECK(owner IN ('v2', 'legacy')),
    scope_id TEXT, intent_id TEXT, evidence_id TEXT,
    CHECK ((owner = 'v2' AND scope_id IS NOT NULL AND intent_id IS NOT NULL AND evidence_id IS NOT NULL)
      OR (owner = 'legacy' AND scope_id IS NULL AND intent_id IS NULL AND evidence_id IS NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS v2_inbox_owner_basis ON ${table}(scope_id, intent_id, evidence_id);
  CREATE TABLE IF NOT EXISTS v2_inbox_correction_withdrawal (id TEXT PRIMARY KEY) STRICT`)
}

export function ownsInboxReminderBasis(store: MemoryStore, scopeId: string, intentId: string, evidenceId: string): boolean {
  return store.db.prepare(`SELECT 1 FROM ${table} WHERE owner='v2' AND scope_id=? AND intent_id=? AND evidence_id=?`)
    .get(scopeId, intentId, evidenceId) !== undefined
}

export function inboxReminderBasis(store: MemoryStore, request: InboxRequest):
  { scope_id: string; intent_id: string; evidence_id: string } | undefined {
  return store.db.prepare(`SELECT scope_id, intent_id, evidence_id FROM ${table} WHERE owner='v2' AND source_id=?`)
    .get(sourceId(request)) as { scope_id: string; intent_id: string; evidence_id: string } | undefined
}

export function storedInboxReminderOwnership(store: MemoryStore, request: InboxRequest): InboxReminderOwner | undefined {
  const row = store.db.prepare(`SELECT owner FROM ${table} WHERE source_id=?`).get(sourceId(request))
  if (row?.owner === 'v2' || row?.owner === 'legacy') return row.owner
}

export function recordInboxReminderOwnership(store: MemoryStore, request: InboxRequest,
  reminder?: { scopeId: string; intentId: string; evidenceId: string }): InboxReminderOwner {
  const owner = reminder ? 'v2' : 'legacy'
  store.db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?)`)
    .run(sourceId(request), owner, reminder?.scopeId ?? null, reminder?.intentId ?? null, reminder?.evidenceId ?? null)
  return owner
}

/** A rollback host consults the same immutable record without initializing or writing the V2 database. */
export function hasStoredInboxReminderOwnership(dataDir: string, request: InboxRequest): boolean {
  const path = join(dataDir, 'memory-v2', 'kairos.sqlite')
  if (!existsSync(path)) return false
  const store = new MemoryStore(path, { readOnly: true })
  try {
    const available = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
    return Boolean(available && storedInboxReminderOwnership(store, request) === 'v2')
  } finally {
    store.close()
  }
}
