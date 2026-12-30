import { archiveDays, homeRunVisible, sourceId } from '../scripts/home/archive.mjs'
import { sceneRef, serviceRows } from './household-graph.ts'
import type { HouseholdMemoryItem } from './household-memory.ts'
import { canCite, evidenceLimits, trusted } from './agreements.ts'
import type { Agreement, Definition, Grant, Run, Source } from './agreements.ts'
import type { RunStore } from './run-store.ts'

type OriginKind = 'device' | 'external' | 'unknown'
type ContextKind = 'created' | 'edited' | 'started'
type ContextItem = { kind: ContextKind; at: number } & (
  | { channel: 'voice'; turnId: string }
  | { channel: 'home'; text: string }
)
interface Link {
  source: Source
  kind: 'created' | 'edited'
}
interface Clue {
  kind: Link['kind'] | 'premise'
  channel: Source['channel']
  source?: HouseholdMemoryItem['kind'] | 'parent'
  id?: string
  runId?: string
  eventId?: string
  agreementId?: string
  playback?: string
  uncertain?: boolean
  at: number
  text?: string
  nickname?: string
  excerpt?: string
  turnId?: string
  homeIntent?: Source['homeIntent']
}
interface Audit { seq: number; event: string; ref: string; at: number }

const clean = (text: string) => text.replace(/\b(?:ou|oc|om|on|cli)_[\w-]+/g, '[已隐藏]')

// Keep saved requirements separate from original messages, identities and
// private report destinations. Run snapshots have their own disclosure scope.
export function homeDefinition(d: Definition, detailed = true) {
  return {
    title: clean(d.title), seconds: d.durationSeconds, clock: d.clock, recurring: d.recurring,
    startWhen: detailed ? clean(d.startWhen) : '', finishWhen: detailed ? clean(d.finishWhen) : '',
    activity: detailed && d.activity ? clean(d.activity) : '', assistance: detailed ? d.assistance.map(clean) : [],
    goals: d.goals.map(t => clean(t.label)),
    requirements: d.goals.map(t => ({
      label: clean(t.label), thresholdSeconds: t.thresholdSeconds, notify: t.notify,
      ...(detailed ? { condition: clean(t.condition), reminder: clean(t.reminder) } : {}),
    })),
  }
}

// RunControl.install logs the agreement id, optionally the new run id, then
// apply logs the source id in the SAME SQLite transaction. The final result
// of "create and start" is just "started". Verify all identifiers before
// resolving these dual-purpose sources. Neither title nor timestamp is a key.
function auditLinks(events: Audit[], origins: Map<string, Source>, since: number) {
  const changes = new Map<string, Link['kind']>()
  const order = new Map<string, number>()
  const linked = new Set<number>()
  for (let i = 0; i < events.length; i++) {
    const end = events[i]!
    const s = origins.get(end.ref)
    const outcome = s?.outcome
    if (!s || !outcome?.ok || !outcome.agreementId || outcome.status !== end.event) continue
    order.set(s.id, end.seq)
    const start = end.event === 'started'
    if (start && (events[i + 1]?.event !== 'started' || events[i + 1]?.ref !== outcome.runId)) continue
    const offset = start ? 2 : 1
    const change = events[i + offset]
    if (!change || change.seq !== end.seq - offset || change.ref !== outcome.agreementId) continue
    if (change.event === 'installed' || change.event === 'revised') {
      changes.set(s.id, change.event === 'installed' ? 'created' : 'edited')
      linked.add(change.seq)
    }
  }
  const gaps = new Set(events.filter(e => e.at >= since && (e.event === 'installed' || e.event === 'revised') &&
    !linked.has(e.seq)).map(e => e.ref))
  return { changes, order, gaps }
}

export function serviceContexts(store: RunStore, g: Grant, now: number, scene?: () => HouseholdMemoryItem[]) {
  const days = Math.min(archiveDays() || 7, 7)
  const since = Math.max(g.since, now - days * 86_400_000)
  const hidden = store.unshared(g.epoch)
  const origins = new Map(store.list('origin', g.epoch).map(s => [s.id, s]))
  const agreements = new Map(store.list('agreement', g.epoch).map(a => [a.id, a]))
  const runs = store.list('run', g.epoch)
  const started = new Set(runs.map(r => r.agreement))
  const visible = new Map<string, Run>()
  const denied: Run[] = []
  const applied = new Set<string>()
  for (const r of runs) {
    if (r.state === 'revoked') hidden.add(r.id)
    if (r.end && r.end < since) continue
    if (homeRunVisible(g, r, origins.get(r.sourceId), hidden, now)) visible.set(r.id, r)
    else denied.push(r)
    for (const edit of r.revisions) applied.add(edit.sourceId)
  }
  const { changes, order, gaps } = auditLinks(store.events(g.epoch, -1) as unknown as Audit[], origins, since)
  const histories = new Map<string, Link[]>()
  for (const s of origins.values()) {
    const outcome = s.outcome
    if (!outcome?.ok || !outcome.agreementId) continue
    const a = agreements.get(outcome.agreementId)
    if (s.formation?.apply === 'current' && s.formation.kind === 'revise' && a?.sourceId !== s.id) continue
    const kind = changes.get(s.id) ?? (s.formation?.kind === 'create' ? 'created'
      : s.formation?.kind === 'revise' ? 'edited'
      : outcome.status === 'installed' ? 'created'
      : outcome.status === 'updated' ? 'edited'
      : a?.sourceId === s.id && outcome.status === 'started' ? (a.revision === 1 ? 'created' : 'edited') : undefined)
    if (!kind) continue
    const links = histories.get(outcome.agreementId) ?? []
    links.push({ kind, source: s })
    histories.set(outcome.agreementId, links)
  }
  for (const [id, links] of histories) {
    const a = agreements.get(id)
    links.reverse() // RunStore returns newest first, including ties.
    if (links.every(l => order.has(l.source.id)))
      links.sort((l, r) => order.get(l.source.id)! - order.get(r.source.id)!)
    // apply=current only updates the run. If the saved revision chain has
    // gaps, keep a live edit out of the future agreement unless directly linked.
    if (!a || a.revision !== links.length || links[0]?.kind !== 'created' || links.at(-1)?.source.id !== a.sourceId)
      histories.set(id, links.filter(l => l.source.id === a?.sourceId || l.source.formation?.apply === 'both' || !applied.has(l.source.id)))
  }

  const retained = (s: Source) => trusted(g, s) && Number.isFinite(s.at) && s.at >= since && s.at <= now + 2000 &&
    (!s.run || !hidden.has(s.run)) && (!s.outcome?.runId || !hidden.has(s.outcome.runId))

  function localItem<K extends ContextKind>(s: Source, kind: K) {
    if (!retained(s) || s.actor !== g.device || (s.run && !visible.has(s.run)) ||
      denied.some(r => s.at >= r.start && s.at <= (r.end ?? Infinity))) return
    if (s.channel === 'voice') return { kind, channel: 'voice' as const, at: s.at, turnId: sourceId(g, s.id) }
    if (s.channel === 'home' && s.outcome?.ok && ['installed', 'updated'].includes(s.outcome.status))
      return { kind, channel: 'home' as const, at: s.at, text: clean(s.text) }
  }

  function context(links: Link[], run?: Run, includeEdits = true) {
    const items = new Map<string, ContextItem>()
    const add = (s: Source | undefined, kind: ContextKind) => {
      if (!s || items.has(s.id)) return
      const item = localItem(s, kind)
      if (item) items.set(s.id, item)
    }
    for (const link of links) add(link.source, link.kind)
    if (run) {
      add(origins.get(run.sourceId), 'started')
      for (const edit of includeEdits ? run.revisions : []) {
        const s = origins.get(edit.sourceId)
        if (s?.at === edit.at && s.run === run.id && s.outcome?.ok && s.outcome.agreementId === run.agreement) add(s, 'edited')
      }
    }
    return [...items.values()].sort((l, r) => l.at - r.at)
  }

  // Only the group inbox writes Feishu origins. Direct messages stop at the
  // bridge's receipt handler. Also require a pinned app and tenant, including
  // on wildcard grants, and keep the entire chain within the creating chat.
  function groupSource(s: Source) {
    return s.channel === 'feishu' && retained(s) && !!g.appId && !!g.tenantKey &&
      /^oc_[\w-]{1,116}$/.test(s.chat ?? '') && (!('chat_type' in s) || s.chat_type === 'group') &&
      (!('chatType' in s) || s.chatType === 'group')
  }

  const visibleAgreements = new Set([...visible.values()].map(r => r.agreement))
  function groupChain(a: Agreement, history: Link[]) {
    const seen = visibleAgreements.has(a.id)
    if ((!seen && (a.state !== 'waiting' || started.has(a.id))) || gaps.has(a.id) ||
      history.length > a.revision || history.at(-1)?.source.id !== a.sourceId) return
    // A retained run may outlive the creation record. Accept only a contiguous
    // suffix ending at the saved version, never a guessed initial message.
    const first = history.findIndex(l => !(l.source.at < since))
    if (first < 0) return
    const links = history.slice(first)
    const partial = links.length < a.revision
    if (partial && (!seen || links.some(l => !changes.has(l.source.id)))) return
    const group = links.find(l => l.source.channel === 'feishu')?.source
    if (!group || !groupSource(group)) return
    if (history.slice(0, first).some(({ source: s }) => s.channel === 'feishu' &&
      (s.chat !== group.chat || s.appId !== group.appId || s.tenantKey !== group.tenantKey))) return
    let creator = group.actor
    for (const [index, { kind, source: s }] of links.entries()) {
      if (kind !== (!partial && index === 0 ? 'created' : 'edited')) return
      if (s.channel === 'home' && retained(s) && s.outcome?.status === 'updated') continue
      if (!groupSource(s) || s.chat !== group.chat) return
      // Feishu revisions may change the requester. A Home preset never does.
      creator = s.actor
    }
    if (creator === a.creator) return links
  }

  function formationClues(links: Link[], group: boolean) {
    const items = new Map<string, Clue>()
    const add = (s: Source, kind: Clue['kind'], excerpt?: string) => {
      const nickname = s.groupNickname?.trim()
      items.set(s.id, { kind, channel: 'feishu', at: s.at, text: clean(s.text),
        ...(nickname && { nickname: clean(nickname) }), ...(excerpt && { excerpt: clean(excerpt) }) })
    }
    for (const { kind, source: s } of links) {
      if (s.channel !== 'feishu') {
        const item = localItem(s, kind)
        if (!item) continue
        if (s.channel === 'home') {
          for (const id of s.homeEvidence ?? []) {
            const prior = store.get('home', id)
            if (!prior || prior.epoch !== g.epoch || prior.role !== 'user' || prior.at < since ||
              prior.at > s.at || prior.runs?.some(run => !visible.has(run))) continue
            items.set('home-evidence:' + id, { channel: 'home', kind: 'premise', source: 'parent', id: sourceId(g, 'parent:' + id),
              text: clean(prior.text), at: prior.at, homeIntent: 'request' })
          }
        }
        items.set(s.id, { ...item, ...(s.homeIntent && { homeIntent: s.homeIntent }) })
        continue
      }
      if (!group) continue
      for (const { sourceId, start, end } of s.formation?.evidence?.slice(0, evidenceLimits.count) ?? []) {
        const prior = origins.get(sourceId)
        if (!prior || items.has(prior.id) || !groupSource(prior) || !canCite(g, s, prior, now) ||
          !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start ||
          end > Math.min(prior.text.length, evidenceLimits.visible) || end - start > evidenceLimits.length) continue
        const excerpt = prior.text.slice(start, end)
        if (excerpt.trim() && excerpt.isWellFormed()) add(prior, 'premise', excerpt)
      }
      add(s, kind)
    }
    return [...items.values()].sort((l, r) => l.at - r.at)
  }

  const groups = new Map<string, Agreement>()
  const clues = new Map<string, Clue[]>()
  for (const a of agreements.values()) {
    let links = histories.get(a.id) ?? []
    if (a.channel === 'feishu') {
      const chain = groupChain(a, links)
      if (!chain) continue
      links = chain
      if (a.state === 'waiting') groups.set(a.id, a)
    } else if (!g.active || a.creator !== g.device || (a.state !== 'waiting' && !visibleAgreements.has(a.id))) continue
    const items = formationClues(links, a.channel === 'feishu')
    if (items.length) clues.set(a.id, items)
  }

  function eligibleGroup(a: Agreement) {
    const saved = groups.get(a.id)
    return !!saved && a.epoch === g.epoch && a.channel === 'feishu' && a.state === 'waiting' &&
      saved.revision === a.revision && saved.sourceId === a.sourceId && saved.creator === a.creator
  }

  // Look up pointers only after resolving authorized service revisions. A
  // cited clue is never itself a source, so there is no recursive disclosure.
  const references = new Map<string, HouseholdMemoryItem>()
  const pending = [...clues.keys()].flatMap(id => (histories.get(id) ?? []).filter(({ source }) =>
    source.channel === 'home' && source.sceneEvidence?.length && localItem(source, 'created'))
    .map(({ source }) => ({ id, source })))
  if (pending.length) {
    const rules = [...agreements.values()].filter(a => a.state === 'waiting' &&
      (a.channel === 'feishu' ? eligibleGroup(a) : g.active && a.creator === g.device))
    const records = serviceRows(rules, Object.fromEntries(clues))
    if (scene) records.push(...scene())
    for (const row of records) if (row.at >= since && row.at <= now) references.set(sceneRef(row).id, row)
  }
  for (const { id, source } of pending) {
    const items = clues.get(id)!
    for (const ref of source.sceneEvidence!.slice(0, 8)) {
      const row = references.get(ref.id)
      if (!row || row.at !== ref.at || row.kind !== ref.kind || row.at > source.at ||
        items.some(item => item.id === ref.id) || (row.runId && !visible.has(row.runId))) continue
      const channel = row.kind === 'feishu' ? 'feishu' : row.kind === 'service' ? 'home' : 'voice'
      const text = [row.label, row.reason, row.text, row.answer && 'Kairos · ' + row.answer]
        .filter(Boolean).join(' · ') || row.activity
      if (!text) continue
      items.push({ channel, kind: 'premise', source: row.kind, id: ref.id, at: row.at, text: clean(text),
        nickname: row.nickname, eventId: row.kind === 'observation' ? row.eventId : undefined, turnId: row.turnId, runId: row.runId, playback: row.playback,
        uncertain: row.uncertain, agreementId: row.kind === 'service' || row.kind === 'feishu' ? row.agreementId : undefined })
    }
    items.sort((l, r) => l.at - r.at || Number(r.kind === 'premise') - Number(l.kind === 'premise'))
  }

  function snapshot(r: Run) {
    const a = agreements.get(r.agreement)
    const initial = r.revisions[0]?.version ?? r.version
    const start = order.get(r.sourceId)
    const links = (histories.get(r.agreement) ?? []).filter(({ source: s }) => {
      const seq = order.get(s.id)
      return seq !== undefined && start !== undefined ? seq <= start : s.id === r.sourceId || s.at < r.start
    })
    const saved = a?.revision === initial ? origins.get(a.sourceId)
      : links.length === initial && links[0]?.kind === 'created' ? links.at(-1)?.source : undefined
    const last = r.revisions.at(-1)
    const origin = last ? origins.get(last.sourceId) : saved
    const verified = origin?.epoch === g.epoch && origin.outcome?.ok && origin.outcome.agreementId === r.agreement &&
      (last ? origin.run === r.id && origin.at === last.at : a?.sourceId !== origin.id ||
        (a.creator === origin.actor && a.channel === origin.channel))
    let originKind: OriginKind = 'unknown'
    if ((r.recipient && r.recipient !== g.owner) || (origin?.channel === 'feishu' && origin.actor !== g.owner))
      originKind = 'external'
    else if (verified && origin.actor === g.device && (origin.channel === 'voice' || origin.channel === 'home'))
      originKind = 'device'
    const detailed = originKind === 'device'
    return {
      ...homeDefinition(r.definition, detailed), muted: r.muted, revision: r.version, originKind,
      context: context(detailed ? links : [], r, detailed),
    }
  }

  return {
    eligibleGroup,
    cluesByAgreement: Object.fromEntries(clues),
    forAgreement: (a: Agreement) => clues.has(a.id) ? context(histories.get(a.id) ?? []) : [],
    runContexts: Object.fromEntries([...visible].map(([id, run]) => [id, snapshot(run)])),
  }
}
