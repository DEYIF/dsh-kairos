import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Called in the gateway's archive worker. An absent, stale or unreadable grant
// always clears both optional settings without modifying the run database.
export function readHomeProfile(root, deviceId) {
  const empty = { text: '', persona: '' }
  if (!root || !deviceId) return empty
  let db
  try {
    const file = readFileSync(join(root, 'home-preference.json'), 'utf8').replace(/^\uFEFF/, '')
    const { device, epoch, text, persona } = JSON.parse(file)
    if (device !== deviceId || !Number.isSafeInteger(epoch)) return empty
    db = new DatabaseSync(join(root, 'runs.sqlite'), { readOnly: true })
    const row = db.prepare("SELECT body FROM records WHERE kind='grant' AND id='current'").get()
    if (!row) return empty
    const grant = JSON.parse(row.body)
    if (grant.active !== true || grant.device !== deviceId || grant.epoch !== epoch) return empty
    return {
      text: typeof text === 'string' ? text.trim().slice(0, 500) : '',
      persona: typeof persona === 'string' ? persona.trim().slice(0, 800) : '',
    }
  } catch { return empty }
  finally { db?.close() }
}

export function readHomePreference(root, deviceId) {
  return readHomeProfile(root, deviceId).text
}

// The gateway also needs the permission boundary before a run exists.
// Never include parent messages, group context, answers or an old workbook.
export function readStudyProfile(root, deviceId, { includeWaiting = false } = {}) {
  let db
  if (!root || !deviceId) return
  try {
    db = new DatabaseSync(join(root, 'runs.sqlite'), { readOnly: true })
    db.exec('BEGIN')
    const get = db.prepare('SELECT body FROM records WHERE kind=? AND id=?')
    const load = (kind, id) => JSON.parse(get.get(kind,id)?.body || 'null')
    const g = load('grant','current')
    if (!g?.active || !g.observe || g.device !== deviceId) return
    const entries = kind => db.prepare('SELECT body FROM records WHERE kind=? AND epoch=?')
      .all(kind, g.epoch).map(r => JSON.parse(r.body)).filter(s => s.device === deviceId)
    const scope = entries('study_scope')[0]
    const s = entries('study').find(v => v.dataset === (scope?.dataset || 'home'))
    if (!s?.enabled) return
    if (!s.live) return includeWaiting ? { state: 'waiting', guide: '', focus: '' } : undefined
    const r = load('study_run',s.live)
    if (!r || r.epoch !== g.epoch || r.service !== s.id || r.end || typeof r.guide !== 'string' || r.guide.length > 2000)
      return includeWaiting ? { state: 'unknown', guide: '', focus: '' } : undefined
    let focus = ''
    if (r.focus && !r.pause) {
      const q = load('study_question',r.focus.id)
      if (q && !q.removed && q.service === s.id && q.run === r.id) {
        let math = q.math
        if (r.focus.practice) {
          const e = q.practice && load('study_event', q.practice.event)
          const a = e?.action && load('action',e.action)
          math = a?.phase === 'confirmed' && a.result === 'played' ? q.practice.math : undefined
        }
        if (math && Number.isInteger(math.a) && Number.isInteger(math.b) && ['+','-'].includes(math.op))
          focus = '正在讨论的题目为 ' + math.a + math.op + math.b + '。新答案仍须调用 study_student 核对。'
      }
    }
    if (!r.settings.tutoring || !r.settings.workbook) focus = '不保存新题和答案。'
    if (r.pause) focus = '本场暂停中。普通问题可以回答，不主动讲题或声称记下了提醒。'
    return { state: r.pause ? 'paused' : 'live', guide: r.guide, focus, version: r.id + '/' + r.v }
  } catch {
    // A transient database failure cannot lift a student restriction.
    if (includeWaiting) return { state: 'unknown', guide: '', focus: '' }
  }
  finally { db?.close() }
}
