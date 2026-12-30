import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dayMs = 86_400_000
const emptyScope = { epoch: 0, device: '', since: 0, active: false, observe: false }
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
const clean = s => String(s ?? '').replace(/\b(ou|oc|cli)_[\w-]+/g, '[已隐藏]')
const interval = (r, at) => r.start <= at && at <= (r.end ?? Infinity)
const turnId = (g, kind, key) => digest(g.epoch, g.device, kind, key)
export const observationId = (epoch, device, at) => digest(epoch, device, at, 'observation', null)
export function sourceId(g, id) {
  const prefix = 'voice:' + g.device + ':'
  return turnId(g, 'voice', id.startsWith(prefix) ? id.slice(prefix.length) : id)
}

export function archiveDays(value = process.env.KAIROS_HOME_DAYS) {
  return /^\d+$/.test(value ?? '') && Number.isSafeInteger(Number(value) * dayMs) ? Number(value) : 7
}

// Both the archive and upcoming services must authorize the actual start.
// The recipient comes from the agreement creator and cannot identify a speaker.
export function homeRunVisible(g, run, origin, unshared, now) {
  if (!g.active || run.epoch !== g.epoch || run.state === 'revoked' || unshared.has(run.id) ||
    !Number.isFinite(run.start) || run.start < Math.max(g.since, now - 7 * dayMs) || !origin || origin.epoch !== g.epoch ||
    origin.id !== run.sourceId || origin.at !== run.start) return false
  if (origin.channel === 'voice') return !!g.device && origin.actor === g.device
  return origin.channel === 'feishu' && !!g.owner && origin.actor === g.owner && run.recipient === g.owner &&
    !!origin.chat && (g.chat === '*' || g.chat === origin.chat) &&
    (!g.appId || g.appId === origin.appId) && (!g.tenantKey || g.tenantKey === origin.tenantKey)
}

// The gateway may start before the host. Never create, migrate or write the host's RunStore.
export function openArchive(root, { now = Date.now, days = archiveDays() } = {}) {
  const path = join(root, 'runs.sqlite')
  let host
  const db = new DatabaseSync(join(root, 'home.sqlite'))
  db.exec('PRAGMA busy_timeout=500; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL')
  db.exec(
    "CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY, epoch INTEGER, device TEXT, at INTEGER, kind TEXT, " +
    "text TEXT NOT NULL DEFAULT '', answer TEXT NOT NULL DEFAULT '', playback TEXT NOT NULL DEFAULT '');" +
    'CREATE INDEX IF NOT EXISTS by_turn ON turns(epoch,device,at DESC);' +
    'CREATE TABLE IF NOT EXISTS images(id TEXT PRIMARY KEY, epoch INTEGER, device TEXT, at INTEGER, began INTEGER, ' +
    'kind TEXT, turnId TEXT, runs TEXT, bytes BLOB NOT NULL);' +
    // Keep gallery scans in the covering index, without retrieving any JPEG payload.
    'CREATE INDEX IF NOT EXISTS by_gallery ON images(epoch,device,at DESC,id DESC,kind,turnId,runs,began);' +
    'CREATE INDEX IF NOT EXISTS by_expiry ON images(at)'
  )

  const cutoff = () => days ? now() - days * dayMs : 0
  let nextCleanup = 0
  function cleanup() {
    if (!days || now() < nextCleanup) return
    nextCleanup = now() + 60_000
    const before = cutoff()
    db.prepare('DELETE FROM turns WHERE at < ?').run(before)
    db.prepare('DELETE FROM images WHERE at < ?').run(before)
  }

  function readGrant() {
    if (!host) {
      if (!existsSync(path)) return
      host = new DatabaseSync(path, { readOnly: true })
      host.exec('PRAGMA busy_timeout=500')
    }
    if (!host.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='records'").get()) return
    const row = host.prepare("SELECT body FROM records WHERE kind='grant' AND id='current'").get()
    if (row) return JSON.parse(row.body)
  }
  function grant() {
    cleanup()
    return readGrant()
  }
  // data_version detects other writers. total_changes covers writes made via
  // this connection. Polling neither enumerates history nor triggers retention.
  function changeKey() {
    const g = readGrant()
    return digest(host?.prepare('PRAGMA data_version').get().data_version,
      db.prepare('PRAGMA data_version').get().data_version, db.prepare('SELECT total_changes() AS n').get().n,
      g?.epoch, g?.active, g?.device, g?.since, g?.observe)
  }
  function scope() {
    const { epoch, device, since, active, observe } = grant() ?? emptyScope
    return { epoch, device, since, active, observe }
  }
  function authorized(g, device, at) {
    return !!g?.active && g.device === device && at >= Math.max(g.since, cutoff()) && at <= now() + 2000
  }

  const saveTurn = db.prepare(
    'INSERT INTO turns(id,epoch,device,at,kind,text,answer,playback) VALUES(?,?,?,?,?,?,?,?) ' +
    "ON CONFLICT(id) DO UPDATE SET text=coalesce(nullif(excluded.text,''),text)," +
    "answer=coalesce(nullif(excluded.answer,''),answer),playback=coalesce(nullif(excluded.playback,''),playback)"
  )
  function turn({ deviceId, turnId: key, at, text, answer, playback, kind = 'voice' }) {
    const g = grant()
    const time = Date.parse(at)
    if (!key || !authorized(g, deviceId, time) || !['voice','say'].includes(kind)) return false
    saveTurn.run(turnId(g, kind, key), g.epoch, deviceId, time, kind, text ?? '', answer ?? '', playback ?? '')
    return true
  }
  const saveImage = db.prepare(
    'INSERT INTO images(id,epoch,device,at,began,kind,turnId,runs,bytes) VALUES(?,?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(id) DO UPDATE SET runs=(SELECT json_group_array(value) FROM ' +
    '(SELECT value FROM json_each(images.runs) UNION SELECT value FROM json_each(excluded.runs))) ' +
    'WHERE images.runs<>excluded.runs'
  )
  function image({ deviceId, turnId: key, capturedAt, at = capturedAt, bytes, kind, runs = [] }) {
    const g = grant()
    const time = Date.parse(capturedAt)
    const began = Date.parse(at)
    if (!g?.observe || !authorized(g, deviceId, time) || !authorized(g, deviceId, began)) return false
    if (!['question','inspect','observation'].includes(kind) || !Buffer.isBuffer(bytes) || !bytes.length) return false
    const ref = key ? turnId(g, 'voice', key) : null
    // RunVision uses a preceding frame as evidence for several consecutive checks.
    const id = kind === 'observation' && !ref ? observationId(g.epoch, deviceId, time)
      : digest(g.epoch, deviceId, time, kind, ref)
    saveImage.run(id, g.epoch, deviceId, time, began, kind, ref, JSON.stringify(runs), bytes)
    return true
  }

  function records(g, kind, since = 0) {
    return host.prepare('SELECT body FROM records WHERE kind=? AND epoch=? AND at>=? ORDER BY at DESC,rowid DESC')
      .all(kind, g.epoch, since).map(row => JSON.parse(row.body))
  }

  // Local owner access is separate from Feishu delivery. Never copy private messages, other
  // members' requests, revoked runs, or content from an explicitly unshared activity.
  function access(g, forPicture = false) {
    // RunStore only retains seven days of unshare audit records. Do not show files
    // outside that window even if manual cleanup is configured for the JPEG archive.
    const time = now()
    const horizon = time - 7 * dayMs
    const since = Math.max(g.since, cutoff(), horizon)
    const hidden = new Set(host.prepare("SELECT ref FROM audit WHERE epoch=? AND event='unshare'").all(g.epoch).map(r => r.ref))
    const all = records(g, 'run').filter(r => !r.end || r.end >= since)
    const start = host.prepare("SELECT body FROM records WHERE epoch=? AND kind='origin' AND id=?")
    const allowed = []
    const denied = []
    // Study sessions use a separate ledger. Do not project any of their media or
    // speech into general household memory, even when a normal run overlaps.
    const selection = records(g, 'study_scope').find(s => s.device === g.device)
    const services = records(g, 'study')
    const selected = services.find(s => s.device === g.device && s.dataset === (selection?.dataset ?? 'home'))
    const studyRuns = records(g, 'study_run').filter(r => !r.end || r.end >= since)
    for (const r of studyRuns) {
      if (forPicture && selected && selected.id === r.service && r.start >= g.since &&
          ['parent', 'auto'].includes(r.method) && !hidden.has(r.id)) continue
      denied.push(r)
    }
    for (const r of all) {
      const row = typeof r.sourceId === 'string' && start.get(g.epoch, r.sourceId)
      if (homeRunVisible(g, r, row && JSON.parse(row.body), hidden, time)) allowed.push(r)
      else denied.push(r)
    }
    const visible = new Set(allowed.map(r => r.id))
    const deniedTurns = new Set()
    const blocked = at => denied.some(r => interval(r, at))
    const clause = ['epoch=?', 'device=?', 'at>=?', 'began>=?']
    const args = [g.epoch, g.device, since, since]
    const exclude = services.filter(s => !forPicture || s.id !== selected?.id).map(s => s.id)
    if (exclude.length) {
      clause.push('NOT EXISTS (SELECT 1 FROM json_each(images.runs) WHERE value IN (SELECT value FROM json_each(?)))')
      args.push(JSON.stringify(exclude))
    }
    if (!g.observe) clause.push('0')
    if (denied.length) {
      // A delayed announcement can arrive after a run ends. Do not reintroduce
      // a hidden RunStore record via its counterpart in the gateway archive.
      const keys = host.prepare("SELECT kind,id FROM records WHERE epoch=? AND kind IN ('origin','action') " +
        "AND json_extract(body,'$.run') IN (SELECT value FROM json_each(?))")
        .all(g.epoch, JSON.stringify(denied.map(r => r.id)))
      for (const k of keys) deniedTurns.add(k.kind === 'origin' ? sourceId(g, k.id) : turnId(g, 'say', k.id))
      clause.push('(turnId IS NULL OR turnId NOT IN (SELECT value FROM json_each(?)))')
      args.push(JSON.stringify([...deniedTurns]))
      clause.push('NOT EXISTS (SELECT 1 FROM json_each(?) d WHERE ' +
        "at BETWEEN d.value->>'$.start' AND d.value->>'$.end' OR began BETWEEN d.value->>'$.start' AND d.value->>'$.end' " +
        "OR instr(runs, d.value->>'$.id'))")
      args.push(JSON.stringify(denied.map(r => ({ id: r.id, start: r.start, end: r.end ?? Number.MAX_SAFE_INTEGER }))))
    }
    return { since, allowed, visible, blocked, deniedTurns, clause, args }
  }

  function picture(id) {
    const g = grant()
    if (!g?.active || !g.observe || !/^[a-f0-9]{32}$/.test(id)) return
    const { clause, args } = access(g, true)
    const row = db.prepare('SELECT bytes FROM images WHERE id=? AND ' + clause.join(' AND ')).get(id, ...args)
    if (row) return Buffer.from(row.bytes)
  }

  // Cards are projections of the same records as the activity detail, not a second
  // notification log. An episode keeps its identity while its end and receipt arrive.
  function eventsFor(g, access, byId, turns, actions) {
    const { allowed, since, blocked, clause, args } = access
    const events = []
    const announcements = new Map()
    for (const t of turns) {
      if (t.kind !== 'say' || !t.answer || !['played','interrupted','uncertain'].includes(t.playback)) continue
      const a = actions.get(t.id)
      // DSH can speak directly through /say or queue a completion without a
      // sourceId. Only an immediate acknowledgement is part of the voice exchange.
      if (a?.purpose === 'response' && a.sourceId) continue
      announcements.set(t.id, { id: t.id, kind: 'say', at: t.at, device: g.device, run: t.run,
        turnId: t.id, text: t.answer, playback: t.playback, purpose: a?.purpose })
    }

    const summaries = new Map(host.prepare("SELECT ref,at FROM audit WHERE epoch=? AND event='summary' AND at>=?")
      .all(g.epoch, since).map(r => [r.ref, r.at]))
    const sample = host.prepare("SELECT reason FROM samples WHERE run=? AND track=? AND frame=? AND at=? AND value='yes'")
    const image = db.prepare("SELECT id FROM images WHERE kind='observation' AND at=? AND " +
      'EXISTS (SELECT 1 FROM json_each(images.runs) WHERE value=?) AND ' + clause.join(' AND '))
    for (const r of allowed) {
      if (!byId.has(r.id)) continue
      if (r.state === 'closed' && r.report?.trim() && r.end >= since) {
        events.push({ id: digest(g.epoch, g.device, 'report', r.id), kind: 'report',
          run: r.id, device: g.device, at: summaries.get(r.id) ?? r.end })
      }
      if (!g.observe) continue
      for (const track of r.tracks) for (const episode of track.episodes) {
        const at = episode.confirmedAt
        if (!Number.isSafeInteger(at) || at < since || !interval(r, at) || blocked(at)) continue
        // RunVision passes the current frame's capturedAt verbatim to RunControl.
        // The preceding frame, a nearby image or a different run cannot substitute.
        const hit = sample.get(r.id, track.id, new Date(at).toISOString(), at)
        const imageId = hit && image.get(at, r.id, ...args)?.id
        const ref = episode.action && turnId(g, 'say', episode.action)
        const reminder = ref && announcements.get(ref)
        if (reminder) announcements.delete(ref)
        events.push({ id: digest(g.epoch, g.device, r.id, track.id, at), kind: 'observation', at, run: r.id,
          device: g.device, label: clean(track.goal.label), reason: hit && clean(hit.reason), imageId,
          start: episode.start, end: episode.end, uncertain: !!episode.uncertain,
          turnId: reminder?.turnId, text: reminder?.text, playback: reminder?.playback, spokenAt: reminder?.at })
      }
    }
    return events.concat([...announcements.values()]).sort((a,b) => b.at - a.at || a.id.localeCompare(b.id))
  }

  function feed({ run, turnId: selectedTurn, kind, before, limit = 100 } = {}) {
    const g = grant()
    const empty = { runs: [], turns: [], images: [], events: [], imageCount: 0, days }
    if (!g?.active) return empty
    const permissions = access(g)
    const { since, allowed, visible, blocked, deniedTurns, clause, args } = permissions
    if (run && !visible.has(run)) return empty
    const runs = allowed.filter(r => !run || run === r.id).map(r => {
      const end = r.end ?? now()
      const paused = r.pauses.reduce((sum, p) => sum + Math.max(0, Math.min(end, p.end ?? end) - p.start), 0)
      return {
        id: r.id, title: clean(r.definition.title), state: r.state, start: r.start, end: r.end,
        elapsedSeconds: Math.max(0, Math.floor((end - r.start - paused) / 1000)),
        targetSeconds: r.definition.durationSeconds, observedSeconds: r.observedSeconds,
        goals: r.definition.goals.map(goal => clean(goal.label)), clock: r.definition.clock,
        report: r.report && clean(r.report), agreement: r.agreement, imageCount: 0, turnCount: 0,
      }
    })
    const byId = new Map(runs.map(r => [r.id, r]))
    const allTurns = new Map()
    const addTurn = t => {
      if (blocked(t.at) || deniedTurns.has(t.id) || (t.run && !visible.has(t.run))) return
      t.run ??= allowed.find(r => interval(r, t.at))?.id
      allTurns.set(t.id, { ...t, device: g.device, imageCount: 0 })
    }
    // Fill previously recorded speech and receipts, then prefer full gateway transcripts.
    for (const s of records(g, 'origin', since)) {
      if (s.channel !== 'voice' || s.actor !== g.device) continue
      addTurn({ id: sourceId(g, s.id), kind: 'voice', at: s.at,
        run: s.run, text: s.text, answer: s.answer, playback: s.playback, topic: s.topic })
    }
    const actions = new Map()
    for (const a of records(g, 'action', since)) {
      if (a.channel !== 'voice' || a.purpose === 'study') continue
      const id = turnId(g, 'say', a.id)
      actions.set(id, a)
      if (!['played','interrupted','uncertain'].includes(a.result)) continue
      addTurn({ id, kind: 'say', at: a.at,
        run: a.run, text: '', answer: a.content, playback: a.result })
    }
    for (const t of db.prepare('SELECT * FROM turns WHERE epoch=? AND device=? AND at>=?').all(g.epoch, g.device, since)) {
      const prior = allTurns.get(t.id)
      addTurn({ id: t.id, kind: t.kind, at: t.at, run: prior?.run ?? actions.get(t.id)?.run, topic: prior?.topic, text: t.text || prior?.text,
        answer: t.answer || prior?.answer, playback: t.playback || prior?.playback })
    }
    const turns = [...allTurns.values()].filter(t => (!run || t.run === run) && (!selectedTurn || t.id === selectedTurn))
      .sort((a,b) => b.at - a.at)
    for (const t of turns) {
      t.text = clean(t.text)
      t.answer = clean(t.answer)
      t.topic = t.topic && clean(t.topic)
      t.playback ||= 'pending'
      const r = byId.get(t.run)
      if (r) r.turnCount++
    }
    const events = selectedTurn || kind || before ? [] : eventsFor(g, permissions, byId, turns, actions)
    if (run) {
      const r = byId.get(run)
      clause.push("(instr(runs,?) OR turnId IN (SELECT value FROM json_each(?)) OR (runs='[]' AND began BETWEEN ? AND ? " +
        'AND (turnId IS NULL OR turnId NOT IN (SELECT value FROM json_each(?)))))')
      args.push(run, JSON.stringify(turns.map(t => t.id)), r.start, r.end ?? Number.MAX_SAFE_INTEGER, JSON.stringify([...allTurns.keys()]))
    }
    if (selectedTurn) {
      clause.push('turnId=?')
      args.push(selectedTurn)
    }
    if (kind === 'interaction') clause.push("kind IN ('question','inspect')")
    else if (kind) {
      clause.push('kind=?')
      args.push(kind)
    }
    const matching = ' FROM images WHERE ' + clause.join(' AND ')
    const related = row => {
      const explicit = JSON.parse(row.runs)
      if (explicit.length) return explicit.filter(id => byId.has(id))
      const id = allTurns.get(row.turnId)?.run ?? runs.find(r => interval(r, row.began))?.id
      return id ? [id] : []
    }
    // Group the many observation frames in SQLite, keeping the JS result bounded by
    // the number of activities + interactions. Only the requested page carries images.
    let imageCount = 0
    for (const row of db.prepare('SELECT id,turnId,runs,began,kind,count(*) AS n,max(at) AS latest' + matching +
      ' GROUP BY runs,turnId,kind ORDER BY latest DESC').iterate(...args)) {
      imageCount += row.n
      const t = allTurns.get(row.turnId)
      if (t && row.kind !== 'observation') {
        if (!t.imageId || (t.imageKind !== 'inspect' && row.kind === 'inspect')) {
          t.imageId = row.id
          t.imageKind = row.kind
        }
        t.imageCount += row.n
      }
      for (const id of related(row)) {
        const r = byId.get(id)
        if (r) r.imageCount += row.n
      }
    }
    if (before) {
      const cursor = /^(\d+)-([a-f0-9]{32})$/.exec(before)
      if (!cursor) throw new Error('无效翻页位置')
      clause.push('(at,id)<(?,?)')
      args.push(Number(cursor[1]), cursor[2])
    }
    const size = Math.min(500, Math.max(1, Math.floor(Number(limit) || 100)))
    const rows = db.prepare('SELECT id,turnId,kind,at,runs,began FROM images WHERE ' + clause.join(' AND ') +
      ' ORDER BY at DESC,id DESC LIMIT ?').all(...args, size + 1)
    const images = rows.slice(0, size).map(row => ({ id: row.id, at: row.at, kind: row.kind, device: g.device,
      turnId: row.turnId ?? undefined, run: related(row)[0] }))
    const last = images.at(-1)
    const nextBefore = rows.length > size ? last.at + '-' + last.id : undefined
    return { runs, turns, images, events, nextBefore, imageCount, days }
  }

  return { scope, changeKey, turn, image, feed, picture, close() { host?.close(); db.close() } }
}
