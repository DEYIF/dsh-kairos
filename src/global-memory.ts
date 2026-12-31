import { createHash, randomUUID } from 'node:crypto'
import type { Grant } from './agreements.ts'
import { memoryMatcher, type MemoryQuery } from './household-memory.ts'
import type { RunStore } from './run-store.ts'

export type MemorySource = 'note' | 'voice' | 'feishu' | 'app' | 'vision'
export type MemoryCategory = 'note' | 'fact' | 'preference' | 'agreement'

export interface MemoryItem {
  id: string
  at: number
  source: MemorySource
  category?: MemoryCategory
  text: string
  entities: string[]
  eventIds?: string[]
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

export interface MemoryRecord {
  id: string
  at: number
  epoch: number
  binding: string
  note?: {
    text: string
    entities: string[]
    source?: MemorySource
    category?: MemoryCategory
    eventIds?: string[]
  }
}

export function mentions(text: string, entity: string) {
  const term = normalize(entity)
  const value = normalize(text)
  if (!term || !value.includes(term)) return false
  if (/^[a-z0-9_]+$/.test(term)) return value.split(/[^a-z0-9_]+/).includes(term)
  return true
}

export function sharedEntities(a: MemoryItem, b: MemoryItem) {
  const tags = new Set(b.entities.map(normalize))
  return labels([...a.entities.filter(e => tags.has(normalize(e)) || mentions(b.text, e)),
    ...b.entities.filter(e => mentions(a.text, e))])
}

/** Durable notes require an explicit user operation. Transcripts stay in their expiring archive. */
export class GlobalMemory {
  constructor(private store: RunStore, _now = Date.now) {}

  private current(g: Grant) {
    const current = this.store.get('grant')
    return !!current?.active && !!g.active && current.observe === g.observe && binding(current) === binding(g)
  }

  list(g: Grant): MemoryItem[] {
    if (!this.current(g)) return []
    const owner = binding(g)
    const entries = this.store.list('memory', g.epoch).filter(m => m.binding === owner)
    const notes: MemoryItem[] = entries.flatMap(m => m.note ? [{
      text: m.note.text,
      entities: m.note.entities,
      source: m.note.source ?? 'note',
      category: m.note.category ?? 'note',
      ...(m.note.eventIds?.length ? { eventIds: m.note.eventIds } : {}),
      id: m.id,
      at: m.at,
    }] : [])
    return notes.sort((a, b) => b.at - a.at)
  }

  remember(g: Grant, content: string, tags: string[], at: number) {
    const text = safeText(content)
    if (!this.current(g) || !text || text.length > 1000 || !Number.isSafeInteger(at) || at < g.since) throw new Error('无法保存记忆')
    const entities = labels([...tags, ...Array.from(text.matchAll(/(?:^|\s)#([\p{L}\p{N}_-]{2,48})/gu), m => m[1])])
    const duplicate = this.list(g).find(m => m.source === 'note' && m.text === text &&
      JSON.stringify(m.entities) === JSON.stringify(entities))
    if (duplicate) return duplicate.id
    const id = randomUUID()
    this.store.save('memory', { epoch: g.epoch, binding: binding(g), at, id, note: { text, entities, source: 'note', category: 'note' } })
    return id
  }

  distillSave(g: Grant, entry: { text: string; entities: string[]; source: MemorySource; category: MemoryCategory; eventIds: string[] }, at: number) {
    const text = safeText(entry.text).slice(0, 1000)
    if (!this.current(g) || !text || !Number.isSafeInteger(at)) return undefined
    const norm = normalize(text)
    const duplicate = this.list(g).find(m => normalize(m.text) === norm)
    if (duplicate) return duplicate.id
    const entities = labels(entry.entities)
    const id = randomUUID()
    this.store.save('memory', {
      epoch: g.epoch, binding: binding(g), at, id,
      note: { text, entities, source: entry.source, category: entry.category, eventIds: entry.eventIds.slice(0, 8) },
    })
    return id
  }

  forget(g: Grant, id: string, _at?: number) {
    const item = this.list(g).find(m => m.id === id)
    if (!item) return false
    this.store.deleteNote(g.epoch, id)
    return true
  }

  view(g: Grant) {
    const items = this.list(g)
    return { epoch: g.epoch, active: g.active, items }
  }
}

/** Request-local aliases. Only explicit search/expand calls can put long-term evidence in a private packet. */
export class MemorySearch {
  private shown = new Map<string, MemoryItem>()
  constructor(private memory: GlobalMemory, private grant: Grant) {}

  get ids() { return [...this.shown.values()].map(row => row.id) }
  get used() { return this.shown.size > 0 }

  private allVisible(rows: MemoryItem[]) {
    const available = new Set(rows.map(row => row.id))
    return this.ids.every(id => available.has(id))
  }

  valid() {
    return !this.used || this.allVisible(this.memory.list(this.grant))
  }

  matches(ref: string, text: string) {
    return this.shown.get(ref)?.entities.find(entity => mentions(text, entity))
  }

  read(query: MemoryQuery, ref?: string, context?: string) {
    const anchor = ref && this.shown.get(ref)
    const links: { from: string; to: string; relation: string; entity: string }[] = []
    const matcher = memoryMatcher(query)
    const rows = this.memory.list(this.grant)
    if (this.used && !this.allVisible(rows)) return { items: [], prior: [], links: [], truncated: false }
    const ranked = rows.flatMap(row => {
      if (anchor && anchor.id === row.id) return []
      const entities = anchor ? sharedEntities(anchor, row) : ref && context ?
        row.entities.filter(e => mentions(context, e)) : []
      const rank = ref ? entities.length : matcher.terms.length ? matcher.score([row.text, ...row.entities].join(' ')) : 0
      return rank ? [{ row, rank, entity: entities[0] }] : []
    }).sort((a, b) => b.rank - a.rank || b.row.at - a.row.at)
    const items = ranked.slice(0, 6).map(({ row, entity }) => {
      const alias = [...this.shown].find(([, m]) => m.id === row.id)?.[0] ?? 'M' + (this.shown.size + 1)
      this.shown.set(alias, row)
      if (ref && entity) links.push({ from: ref, to: alias, relation: 'entity', entity })
      return { ref: alias, at: row.at, source: row.source, ...(row.category ? { category: row.category } : {}), text: row.text.slice(0, 460).toWellFormed(), entities: row.entities }
    })
    const prior = [...this.shown].filter(([ref]) => !items.some(i => i.ref === ref))
      .map(([ref, row]) => ({ ref, source: row.source, text: row.text.slice(0, 90).toWellFormed(), at: row.at }))
    return { items, prior, links, truncated: ranked.length > items.length }
  }
}
