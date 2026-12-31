import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Grant } from './agreements.ts'

/** Read-only boundary with the Python service. No model calls, embedding vectors or raw logs enter DSH. */
export interface MemoryItem {
  id: string
  at: number
  source: 'note' | 'voice' | 'feishu'
  text: string
  entities: string[]
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const binding = (g: Grant) => digest([g.epoch, g.since, g.owner, g.device, g.chat, g.appId, g.tenantKey])
export const safeText = (value: string) => value.replace(/\b(?:ou|oc|om|on|cli)_[\w-]+/gi, '[已隐藏]')
  .replace(/[\u0000-\u001f]/g, ' ').trim()
export const normalize = (s: string) => s.normalize('NFKC').toLowerCase().trim()

export function labels(values: unknown) {
  if (!Array.isArray(values)) return []
  const result = new Map<string, string>()
  for (const value of values) {
    if (typeof value !== 'string') continue
    const text = safeText(value)
    if (text.length < 2 || text.length > 48 || text.includes('[已隐藏]')) continue
    result.set(normalize(text), text)
    if (result.size === 12) break
  }
  return [...result.values()]
}

type ObjectMap = Record<string, unknown>
function object(value: unknown): value is ObjectMap {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function memoItems(snapshot: unknown, g: Grant, hidden?: ReadonlySet<string>): MemoryItem[] {
  if (!g.active || !g.device || !Number.isSafeInteger(g.since) || !Number.isSafeInteger(g.epoch) ||
    !object(snapshot) || snapshot.formationVersion !== 2) return []
  const { sources, cache, revoked } = snapshot
  if (!object(sources) || !object(cache) || !object(revoked)) return []
  const eligible = new Map<string, { item: MemoryItem; revision: string; dependencies: ObjectMap }>()
  for (const [id, s] of Object.entries(sources)) {
    if (!object(s) || !id || id !== s.sourceId || Object.hasOwn(revoked, id) ||
      typeof s.revision !== 'string' || !s.revision || typeof s.occurredAt !== 'string') continue
    // Only purposefully bound inputs are eligible. Older ledgers had no Kairos epoch.
    const meta = s.metadata
    if (!object(meta) || meta.kairosEpoch !== g.epoch || !/(?:Z|[+-]\d\d:\d\d)$/.test(s.occurredAt)) continue
    const owner = s.modality === 'feishu' && !!g.owner && s.actor === g.owner &&
      typeof s.conversationId === 'string' && !!s.conversationId && (g.chat === '*' || s.conversationId === g.chat) &&
      (!g.appId || meta.appId === g.appId) && (!g.tenantKey || meta.tenantKey === g.tenantKey)
    const device = s.modality === 'voice' && g.observe && s.actor === g.device
    if (!owner && !device) continue
    const entry = cache[id + '@' + s.revision]
    if (!object(entry) || entry.sourceId !== id || entry.revision !== s.revision || entry.decision !== 'write' ||
      typeof entry.rewrite !== 'string' || !object(entry.contextRevisions ?? {})) continue
    const at = Date.parse(s.occurredAt)
    const text = safeText(entry.rewrite)
    if (!Number.isSafeInteger(at) || at < g.since || !text) continue
    const entities = labels(entry.entities)
    // Change the opaque reference whenever the underlying evidence changes.
    const key = digest([id, s.revision, s.modality, s.actor, s.conversationId, s.occurredAt, s.text, entry.rewrite, entry.entities, entry.contextRevisions])
    eligible.set(id, { revision: s.revision, dependencies: (entry.contextRevisions ?? {}) as ObjectMap,
      item: { id: key, source: owner ? 'feishu' : 'voice', at, text: text.slice(0, 1000).toWellFormed(), entities } })
  }

  // A resolved reference can contain a second person's information. Require the entire
  // dependency chain to be current and visible to the same binding.
  const accepted = new Map<string, MemoryItem>()
  const visiting = new Set<string>()
  function visit(id: string): MemoryItem | undefined {
    if (accepted.has(id)) return accepted.get(id)
    const row = eligible.get(id)
    if (!row || visiting.has(id)) return
    visiting.add(id)
    try {
      const dependencies: string[] = []
      for (const [dep, version] of Object.entries(row.dependencies)) {
        if (!version || eligible.get(dep)?.revision !== version) return
        const parent = visit(dep)
        if (!parent || parent.at > row.item.at) return
        dependencies.push(parent.id)
      }
      const item = dependencies.length ? { ...row.item, id: digest([row.item.id, dependencies]) } : row.item
      // A dependent rewrite can contain facts from its parent. Exclude the
      // parent during traversal so its descendants cannot reintroduce it.
      if (hidden?.has(item.id)) return
      accepted.set(id, item)
      return item
    } finally { visiting.delete(id) }
  }
  for (const id of eligible.keys()) visit(id)
  return [...accepted.values()]
}

export class MemoLedger {
  private current?: { key: string; rows: MemoryItem[] }

  read(dir: string | undefined, grant: Grant, hidden?: ReadonlySet<string>): MemoryItem[] {
    if (!dir || !grant.active) return []
    try {
      const ledger = join(dir, 'memory', 'ledger.json')
      const stat = statSync(ledger)
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('Invalid memory snapshot')
      const bytes = readFileSync(ledger)
      if (bytes.length !== stat.size) throw new Error('Memory snapshot changed during read')
      // A revision or revocation can change without changing the file size or
      // timestamps. Reuse parsed rows only for the exact bytes we just read.
      const hash = createHash('sha256').update(bytes).digest('hex')
      const key = digest([binding(grant), grant.observe, ledger, hash, hidden && [...hidden].sort()])
      if (this.current?.key !== key) {
        const snapshot: unknown = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
        this.current = { key, rows: memoItems(snapshot, grant, hidden) }
      }
      return this.current.rows
    } catch {
      // A missing or partially replaced snapshot must never serve a previous result.
      this.current = undefined
      return []
    }
  }
}
