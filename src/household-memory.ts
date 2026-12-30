import type { openArchive } from '../scripts/home/archive.mjs'
import type { Grant, SceneReference } from './agreements.ts'

type Archive = Pick<ReturnType<typeof openArchive>, 'scope' | 'feed'>

export interface HouseholdMemoryItem {
  kind: SceneReference['kind']
  at: number
  // Local Home handles, for rechecking visibility before using an excerpt.
  runId?: string
  turnId?: string
  eventId?: string
  agreementId?: string
  nickname?: string
  activity?: string
  state?: string
  clock?: 'observed' | 'elapsed'
  elapsedSeconds?: number
  observedSeconds?: number
  targetSeconds?: number
  topic?: string
  text?: string
  answer?: string
  playback?: string
  label?: string
  reason?: string
  uncertain?: boolean
  imageCount?: number
}

function checkGrant(archive: Archive, grant: Grant) {
  const scope = archive.scope()
  if (!grant.active || !scope.active || !scope.device || scope.device !== grant.device ||
    scope.epoch !== grant.epoch || scope.since !== grant.since || scope.observe !== grant.observe)
    throw new Error('家庭授权已变化')
}

const fields = ['activity', 'topic', 'text', 'answer', 'label', 'reason'] as const
const clean = (s: string) => s.replace(/\b(?:ou|oc|om|on|cli)_[\w-]+/gi, '[已隐藏]')
  .replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim()

// Look up evidence in the exact same projection as Home. No second copy or
// read-through cache: removal, expiry and unshare take effect on the next call.
export function householdRows(archive: Archive, grant: Grant,
  input: { since?: number; now?: number } = {}) {
  checkGrant(archive, grant)
  const data = archive.feed({ limit: 1 }) // limit applies to image metadata, not to turns
  checkGrant(archive, grant)

  const now = input.now ?? Date.now()
  const since = Math.max(grant.since, now - Math.min(data.days || 7, 7) * 86_400_000, input.since ?? 0)
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(now)) throw new Error('时间无效')
  const runs = new Map(data.runs.map(r => [r.id, r]))
  const rows: HouseholdMemoryItem[] = []
  function add(row: HouseholdMemoryItem) {
    if (row.at < since || row.at > now) return
    const run = row.runId && runs.get(row.runId)
    if (row.runId && !run) return
    if (run) {
      row.activity = run.title
      row.agreementId = run.agreement
    }
    for (const key of fields) if (row[key]) row[key] = clean(row[key])
    rows.push(row)
  }
  for (const r of data.runs) {
    add({ kind: 'run', runId: r.id, at: r.start, state: r.state, clock: r.clock,
      elapsedSeconds: r.elapsedSeconds, observedSeconds: r.observedSeconds, targetSeconds: r.targetSeconds })
  }
  // The archive merges gateway and Host transcripts by turn id. It also folds a
  // spoken reminder into its observation event, so do not replay raw say turns.
  for (const t of data.turns) {
    if (t.kind !== 'voice' || t.device !== grant.device || !(t.text || t.answer)) continue
    add({ kind: 'voice', at: t.at, runId: t.run, turnId: t.id, text: t.text, answer: t.answer,
      topic: t.topic, playback: t.playback, imageCount: t.imageCount })
  }
  for (const e of data.events) {
    if (e.device !== grant.device) continue
    const ref = { at: e.at, runId: e.run, eventId: e.id }
    if (e.kind === 'report') {
      const text = runs.get(e.run)?.report
      if (text) add({ ...ref, kind: 'report', text })
    } else if (e.kind === 'observation' && grant.observe) {
      add({ ...ref, kind: 'observation', label: e.label, reason: e.reason, uncertain: e.uncertain,
        turnId: e.turnId, text: e.text, playback: e.playback })
    } else if (e.kind === 'say') {
      add({ ...ref, kind: 'say', turnId: e.turnId, text: e.text, playback: e.playback })
    }
  }

  return { since, rows }
}

export interface MemoryQuery {
  query?: string
  queries?: string[]
  limit?: number
}

// These groups only improve recall. Matching a word never implies consent,
// activity recognition, an interruption, or even that an event took place.
const concepts = [
  ['分心', '走神', '注意力不集中', '不专心'], ['打断', '中断', '打岔', '没听完'],
  ['提醒', '提示', '通知'], ['运动', '锻炼', '健身'], ['休息', '暂停', '歇会'],
  ['练习', '排练', '训练'], ['总结', '报告', '复盘'], ['问答', '提问', '咨询'],
  ['疲劳', '累了', '疲惫'], ['开始', '启动', '开启'], ['结束', '完成', '收尾'],
]
const fold = (text: string) => text.normalize('NFKC').toLowerCase()

/** Alternatives are ORed; words in one phrase are ANDed. Exact hits win,
 * followed by known concepts, then overlapping Chinese character pairs. */
export function memoryMatcher(input: MemoryQuery) {
  const alternatives = [input.query ?? '', ...(input.queries ?? []).slice(0, 4)]
    .map(q => fold(q.slice(0, 160)).split(/\s+/).filter(Boolean).slice(0, 8).map(word => {
      const variants = concepts.find(group => group.includes(word)) ?? []
      const pairs = /^[\p{Script=Han}]{4,24}$/u.test(word) ? [...new Set(Array.from(word.slice(1), (_, i) => word.slice(i, i + 2)))] : []
      return { word, variants, pairs }
    })).filter(words => words.length)
  const terms = alternatives.flat().flatMap(({ word, variants }) => [word, ...variants])
  const score = (value: string) => {
    if (!alternatives.length) return 1
    const text = fold(value)
    return Math.max(...alternatives.map(words => Math.min(...words.map(({ word, variants, pairs }) => {
      if (text.includes(word)) return 3
      if (variants.some(t => text.includes(t))) return 2
      return pairs.length >= 3 && pairs.filter(p => text.includes(p)).length >= pairs.length / 2 ? 1 : 0
    }))))
  }
  return { terms, score }
}

export function selectMemory(candidates: HouseholdMemoryItem[], input: MemoryQuery, priority?: (row: HouseholdMemoryItem) => number) {
  const limit = Number.isFinite(input.limit) ? Math.min(24, Math.max(1, Math.floor(input.limit!))) : 12
  const { terms, score } = memoryMatcher(input)
  const rows = candidates.map(row => ({ row, rank: terms.length ? score(fields.map(k => row[k]).join('\n')) : 1,
    priority: priority?.(row) ?? 0 })).filter(item => item.rank)
    .sort((a, b) => b.priority - a.priority || b.rank - a.rank || b.row.at - a.row.at)
  const items: HouseholdMemoryItem[] = []
  let remaining = 7800
  let clipped = false
  for (const item of rows.slice(0, limit)) {
    const row = { ...item.row }
    for (const key of fields) {
      const value = row[key]
      const max = row.kind === 'report' && key === 'text' ? 1200 : 460
      if (!value || value.length <= max) continue
      // Include the matching passage even when it is near the end of a report.
      const lower = value.toLowerCase()
      const hit = terms.find(term => lower.includes(term))
      const start = hit ? Math.max(0, Math.min(value.length - max, lower.indexOf(hit) - 100)) : 0
      row[key] = (start ? '…' : '') + value.slice(start, start + max).toWellFormed() +
        (start + max < value.length ? '…' : '')
      clipped = true
    }
    remaining -= JSON.stringify(row).length + 1
    if (remaining < 0) break
    items.push(row)
  }
  return { total: rows.length, truncated: clipped || items.length < rows.length, items }
}

export function householdMemory(archive: Archive, grant: Grant,
  input: MemoryQuery & { since?: number; now?: number } = {}) {
  const { rows, since } = householdRows(archive, grant, input)
  return { since, ...selectMemory(rows, input) }
}
