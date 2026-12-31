import { createHash } from 'node:crypto'
import { sourceId } from '../scripts/home/archive.mjs'
import type { Agreement, Grant, SceneReference } from './agreements.ts'
import { selectMemory, type HouseholdMemoryItem, type MemoryQuery } from './household-memory.ts'
import type { RunStore } from './run-store.ts'
import { voiceTasks } from './voice-task.ts'

type Row = HouseholdMemoryItem
const searchable = (row: Row) => [row.activity, row.topic, row.text, row.answer, row.label, row.reason].filter(Boolean).join(' ')
type GroupClue = { channel: string; text?: string; nickname?: string; at: number; source?: string }
const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32)
const clean = (text: string) => text.replace(/\b(?:ou|oc|om|on|cli)_[\w-]+/gi, '[已隐藏]').trim()

// Use the archive's public playback identities. Neither an inferred topic nor
// proximity in time can substitute for a real task, run or agreement edge.
export function sceneRef(row: Row): SceneReference {
  return { kind: row.kind, at: row.at,
    id: digest(row.kind, row.at, row.eventId ?? row.turnId ?? row.runId) }
}

export function serviceRows(rules: Agreement[], clues: Record<string, GroupClue[]>): Row[] {
  const rows: Row[] = []
  for (const rule of rules) {
    const { title, startWhen, goals } = rule.definition
    const agreementId = rule.id
    rows.push({ kind: 'service', agreementId, eventId: digest(agreementId, rule.revision), at: rule.updated,
      activity: clean(title), text: clean([title, startWhen, ...goals.map(goal => goal.label)].join(' · ')) })
    if (rule.channel !== 'feishu') continue
    // Only the authorized group projection, never the underlying inbox.
    for (const clue of clues[agreementId] ?? []) {
      if (clue.channel !== 'feishu' || clue.source || !clue.text) continue
      rows.push({ kind: 'feishu', at: clue.at, agreementId, eventId: digest(agreementId, clue.at, clue.text, clue.nickname),
        text: clean(clue.text), nickname: clue.nickname && clean(clue.nickname), activity: clean(title) })
    }
  }
  return rows
}

export function taskLinks(store: RunStore, grant: Grant, now: number, scene: Row[]) {
  const links = new Map<string, Set<string>>()
  const turns = new Map(scene.filter(i => i.turnId).map(i => [i.turnId, i]))
  const link = (a: string, b: string) => {
    for (const [from, to] of [[a, b], [b, a]] as const) {
      const peers = links.get(from) ?? new Set<string>()
      peers.add(to)
      links.set(from, peers)
    }
  }
  for (const t of voiceTasks(store, grant, now)) {
    const question = sourceId(grant, t.turnId)
    if (turns.get(question)?.kind !== 'voice') continue
    const reply = t.actionId && digest(grant.epoch, grant.device, 'say', t.actionId)
    const audible = reply && turns.get(reply)?.kind === 'say' ? reply : undefined
    if (audible) link(question, audible)
    else if (t.kind === 'search') link(question, question)
    for (const id of t.followups ?? []) {
      const turn = sourceId(grant, id)
      if (turns.get(turn)?.kind !== 'voice') continue
      link(question, turn)
      if (audible) link(audible, turn)
    }
  }
  return links
}

/** Per-request view over authorized SQLite records. Only the aliases the
 * Router actually saw can resolve to a persistent reference. */
export class HouseholdGraph {
  private shown = new Map<string, Row>()
  private aliases = new Map<string, string>()
  private premises = new Map<string, Set<string>>()
  private tasks: Map<string, Set<string>>
  private rows: Row[]

  constructor(private rules: Agreement[], scene: Row[], clues: Record<string, GroupClue[]>,
    store: RunStore, grant: Grant, now: number) {
    this.tasks = taskLinks(store, grant, now, scene)
    this.rows = [...scene, ...serviceRows(rules, clues)]
    for (const rule of rules) {
      const origin = store.get('origin', rule.sourceId)
      if (!origin || origin.epoch !== grant.epoch || origin.channel !== 'home' ||
        !clues[rule.id]?.some(c => c.channel === 'home' && !c.source && c.at === origin.at)) continue
      this.premises.set(rule.id, new Set([...(origin.homeEvidence ?? []),
        ...(origin.sceneEvidence?.map(e => e.id) ?? []),
        ...(origin.homeIntent === 'request' ? [origin.id.slice('home:'.length)] : [])]))
    }
  }

  resolve(ref: string) {
    const item = this.shown.get(ref)
    if (item) return sceneRef(item)
  }

  context(ref: string) {
    const row = this.shown.get(ref)
    if (row) return searchable(row)
    if (ref.startsWith('A')) {
      const rule = this.rules[Number(ref.slice(1)) - 1]?.definition
      if (rule) return [rule.title, rule.subject, rule.startWhen, ...rule.goals.map(g => g.label)].join(' ')
    }
  }

  read(query: MemoryQuery, relatedTo?: string, parentId?: string, matchEntity?: (text: string) => string | undefined) {
    const anchor = relatedTo && this.shown.get(relatedTo)
    const agreement = relatedTo?.startsWith('A') ? this.rules[Number(relatedTo.slice(1)) - 1]?.id : undefined
    const relation = (row: Row) => {
      if (matchEntity?.(searchable(row))) return 'entity'
      if (agreement && agreement === row.agreementId) return 'service'
      if (agreement && this.premises.get(agreement)?.has(sceneRef(row).id)) return 'premise'
      if (parentId && row.agreementId && this.premises.get(row.agreementId)?.has(parentId)) return 'premise'
      if (!anchor || sceneRef(anchor).id === sceneRef(row).id) return
      if (anchor.turnId && row.turnId && this.tasks.get(anchor.turnId)?.has(row.turnId)) return 'task'
      if (anchor.runId && anchor.runId === row.runId) return 'activity'
      if (anchor.agreementId && anchor.agreementId === row.agreementId) return 'service'
      if ((anchor.kind === 'service' && anchor.agreementId && this.premises.get(anchor.agreementId)?.has(sceneRef(row).id)) ||
        (row.kind === 'service' && row.agreementId && this.premises.get(row.agreementId)?.has(sceneRef(anchor).id))) return 'premise'
    }
    const scope = relatedTo ? this.rows.filter(relation) : this.rows.filter(row =>
      !!query.query || !!query.queries?.length || (row.kind !== 'feishu' && row.kind !== 'service'))
    const selected = selectMemory(scope, query, relatedTo ? row => {
      const edge = relation(row)
      return edge === 'task' || edge === 'premise' ? 2 : ['service', 'report', 'feishu'].includes(row.kind) ? 1 : 0
    } : undefined)
    const links: { from: string; to: string; relation: string; entity?: string }[] = []
    const scene = selected.items.map(row => {
      const { runId, turnId, eventId, agreementId, ...details } = row
      const key = sceneRef(row).id
      const ref = this.aliases.get(key) ?? 'S' + (this.shown.size + 1)
      this.aliases.set(key, ref)
      this.shown.set(ref, row)
      const edge = relatedTo && relation(row)
      if (edge && relatedTo) links.push({ from: relatedTo, to: ref, relation: edge,
        ...(edge === 'entity' && { entity: matchEntity?.(searchable(row)) }) })
      const rule = this.rules.findIndex(a => a.id === agreementId)
      return { ...details, ref, ...(rule >= 0 && { service: 'A' + (rule + 1) }) }
    })
    const anchorAgreement = agreement || (anchor && anchor.agreementId)
    return {
      scene, links, truncated: selected.truncated,
      parentIds: anchorAgreement ? this.premises.get(anchorAgreement) : undefined,
      runs: selected.items.flatMap(row => row.runId ? [row.runId] : []),
      prior: [...this.shown].filter(([ref]) => !scene.some(item => item.ref === ref))
        .map(([ref, item]) => ({ ref, kind: item.kind, at: item.at,
          text: (item.text || item.label || item.activity || '').slice(0, 90) })),
    }
  }
}
