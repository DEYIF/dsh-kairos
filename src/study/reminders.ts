import { randomUUID } from 'node:crypto'
import type { Action } from '../agreements.ts'
import type { RunControl } from '../run-control.ts'
import { elapsed, maxAge, type Device, type EventKind, type Frame, type Service, type StudyEvent, type StudyRun } from './model.ts'
import { behaviors, speak, stages, type Behavior, type Cue } from './settings.ts'

const priority = { announcement: 0, practice: 1, note: 2, phone: 3, posture: 4, idle: 5, goal: 6, welcome: 7, invite: 8, stretch: 9, cheer: 10 }
const behavior = (kind: EventKind): kind is Behavior => behaviors.some(k => k === kind)
const automatic = (kind: EventKind) => kind !== 'announcement' && kind !== 'practice'
export const actionLabel = (action?: Action) => {
  if (!action) return ''
  if (action.phase === 'confirmed' && action.result === 'played') return '已播完'
  if (action.result === 'interrupted') return '被打断'
  if (action.phase === 'uncertain') return '未确认'
  if (action.phase === 'submitted') return action.deviceStartedAt ? '设备已开口' : action.startedAt ? '已开始下发音频' : '已下发，等待回执'
  if (action.phase === 'queued') return '已排队'
  if (action.result === 'expired' || action.result === 'stale') return '已过期'
  return action.phase === 'cancelled' ? '已取消' : '未播出'
}

export class Reminders {
  constructor(private c: RunControl, private withdraw: (key: string) => void) {}

  event(r: StudyRun, kind: EventKind, body: string, extra: Partial<StudyEvent> = {}) {
    const entry: StudyEvent = { id: randomUUID(), epoch: r.epoch, run: r.id, service: r.service,
      at: this.c.now(), kind, body, ...extra }
    this.c.store.save('study_event', entry)
    this.c.store.log(r.epoch, this.c.now(), 'study_' + kind, entry.id, entry.skip || '')
    return entry
  }

  cue(r: StudyRun, kind: Cue, extra: Partial<StudyEvent> = {}) {
    const now = this.c.now()
    return this.event(r, kind, speak(kind, r.style), { decided: now, priority: priority[kind],
      deadline: now + (kind === 'welcome' ? 20_000 : behavior(kind) ? 8500 : 12_000), ...extra })
  }

  note(r: StudyRun, body: string, due: number) {
    return this.event(r, 'note', body, { priority: priority.note, due, deadline: due + 8500 })
  }

  request(r: StudyRun, kind: 'announcement' | 'practice', body: string, question?: string) {
    return this.event(r, kind, body, { priority: priority[kind], deadline: this.c.now() + 20_000, question })
  }

  cancel(event: StudyEvent, reason: string) {
    if (event.skip) return
    if (event.action) {
      const a = this.c.store.get('action', event.action)
      if (!a || !['submitted','queued'].includes(a.phase) || a.startedAt) return
      this.c.cancel(a, reason)
      this.withdraw(a.id)
    }
    event.skip = reason
    this.c.store.save('study_event', event)
  }

  cancelWhere(r: StudyRun, reason: string, test: (e: StudyEvent) => boolean = () => true) {
    for (const e of this.c.store.related('study_event', r.id))
      if (e.priority !== undefined && !e.skip && test(e)) this.cancel(e, reason)
  }

  clear(r: StudyRun, reason: string, end = false) {
    const now = this.c.now()
    this.cancelWhere(r, reason, e => end || e.kind !== 'note' || (e.due ?? 0) <= now || !!e.action)
    for (const state of Object.values(r.tracks)) {
      delete state.since
      delete state.normal
    }
  }

  observe(s: Service, r: StudyRun, at: number, frame: Frame, busy: boolean, save: () => string | undefined) {
    const now = this.c.now()
    for (const key of behaviors) {
      const state = r.tracks[key] ??= {}
      const vote = frame.seat !== 'yes' || (key === 'idle' && (busy || (r.workingUntil ?? 0) >= at)) ? 'unknown' : frame[key]
      if (!r.settings[key] || vote !== 'yes') {
        if (state.hit) {
          const hit = this.c.store.get('study_event', state.hit)
          if (hit) this.cancel(hit, vote === 'no' ? '行为已恢复' : '证据中断或正在讲题')
        }
        delete state.since
        if (vote === 'no') {
          state.normal ??= at
          if (at - state.normal >= r.settings.reset * 1000) {
            state.latched = false
            delete state.hit
          }
        } else delete state.normal
        continue
      }
      delete state.normal
      state.since ??= at
      if (state.latched || at - state.since < r.settings[(key + 'Seconds') as 'phoneSeconds' | 'idleSeconds' | 'postureSeconds'] * 1000) continue
      state.latched = true
      const last = s.lastKind?.[key]
      state.hit = this.cue(r, key, { at, start: state.since, image: save(), reason: frame.details?.[key] || frame.reason,
        skip: last !== undefined && now - last < r.settings.cooldown * 1000 ? '同类提醒间隔未到' : undefined }).id
    }
  }

  nodes(r: StudyRun, reason?: string) {
    if (r.pause || r.end) return
    const now = this.c.now()
    const clock = elapsed(r, now)
    for (const k of stages) {
      const threshold = r.settings[(k + 'Seconds') as 'inviteSeconds' | 'cheerSeconds' | 'stretchSeconds' | 'goalSeconds'] * 1000
      if (r.stages[k] !== undefined || clock < threshold) continue
      r.stages[k] = now
      if (r.settings[k]) this.cue(r, k, { skip: reason ?? (clock - threshold > 3000 ? '节点已过' : undefined) })
    }
  }

  private invalid(s: Service, r: StudyRun, e: StudyEvent, now: number) {
    if (!s.enabled || r.end || s.live !== r.id) return '本场已结束'
    if ((e.deadline ?? 0) <= now) return '等待超时'
    if (r.pause && e.kind !== 'announcement') return '本场已暂停'
    if (e.kind === 'announcement') return
    if (s.stamp === undefined || now - s.stamp > maxAge || s.evidence !== 'yes') return '不在座或画面无法确认'
    if (behavior(e.kind)) {
      if (!r.settings[e.kind] || r.tracks[e.kind]?.hit !== e.id || s.view?.[e.kind] !== 'yes') return '行为已恢复或设置已变'
      const last = s.lastKind?.[e.kind]
      if (last !== undefined && now - last < r.settings.cooldown * 1000) return '同类提醒间隔未到'
    }
    if (e.kind === 'practice' && (!r.focus?.practice || r.focus.id !== e.question)) return '已经切题'
    if (e.kind === 'note' && !r.settings.notes) return '个人提醒已关闭'
  }

  private cooling(s: Service, r: StudyRun, e: StudyEvent) {
    return automatic(e.kind) && s.lastSpoken !== undefined && this.c.now() - s.lastSpoken < r.settings.gap * 1000
  }

  permit(s: Service, r: StudyRun, device: Device, a: Action) {
    const e = a.sourceId && this.c.store.get('study_event', a.sourceId)
    if (!e || e.action !== a.id || e.skip || a.run !== r.id || a.channel !== 'voice' ||
      a.observationEpoch !== device.observationEpoch || this.invalid(s, r, e, this.c.now()) || this.cooling(s, r, e)) return false
    return true
  }

  // A busy refusal is a definitive non-delivery. Keep the same event and
  // original deadline, retire this Outbox ID, and re-check all evidence later.
  defer(id: string) {
    this.c.store.atomic(() => {
      const a = this.c.store.get('action', id)
      if (!a || a.purpose !== 'study' || a.phase !== 'submitted' || a.deviceStartedAt !== undefined ||
        !a.sourceId || a.epoch !== this.c.grant.epoch) return
      const e = this.c.store.get('study_event', a.sourceId)
      if (!e || e.action !== id || e.run !== a.run || e.skip) return
      this.c.cancel(a, 'busy_before_play')
      delete e.action
      e.retries = (e.retries ?? 0) + 1
      e.retryAt = this.c.now() + Math.min(2500, e.retries * 800)
      const r = this.c.store.get('study_run', e.run)
      if (!r || r.end || r.pause && e.kind !== 'announcement') e.skip = '本场已结束或暂停'
      else if (r.versions.some(v=>v.at > a.at)) e.skip = '设置已变化'
      else if (e.retryAt >= (e.deadline ?? 0)) e.skip = '等待前台空闲超时'
      this.c.store.save('study_event', e)
    })
  }

  // Called after synthesis, immediately before the gateway sends the first audio frame.
  dispatch(r: StudyRun, a: Action) {
    const e = this.c.store.get('study_event', a.sourceId!)
    if (!e || a.startedAt !== undefined || e.skip) return false
    const now = this.c.now()
    a.startedAt = now
    this.c.store.save('action', a)
    this.c.store.log(r.epoch, now, 'study_dispatch', a.id, e.kind)
    return true
  }

  tick(s: Service, r: StudyRun, h: Device, blocked?: string) {
    const now = this.c.now()
    const events = this.c.store.related('study_event', r.id)
    const waiting: StudyEvent[] = []
    let playing = false
    for (const e of events) {
      if (e.priority === undefined || e.skip || (e.due ?? 0) > now) continue
      if (e.action) {
        const a = this.c.store.get('action', e.action)
        if (a?.phase === 'submitted' && now - (a.submittedAt ?? a.at) > 32_000) {
          this.c.store.save('action', { ...a, updated: now, phase: 'uncertain', result: 'uncertain' })
        } else if (a?.phase === 'submitted' || a?.phase === 'queued') {
          if (!a.startedAt && (blocked || this.invalid(s, r, e, now))) this.cancel(e, blocked || this.invalid(s, r, e, now)!)
          else playing = true
        }
        continue
      }
      const reason = blocked || this.invalid(s, r, e, now)
      if (reason) {
        if (e.kind === 'welcome' && !s.stamp && !blocked && now < e.deadline!) continue
        this.cancel(e, reason)
        continue
      }
      if ((e.retryAt ?? 0) <= now) waiting.push(e)
    }
    if (!waiting.length) return
    const busy = h.foregroundBusy || playing || this.c.store.pending(r.epoch).some(a => a.purpose === 'announcement')
    waiting.sort((a, b) => a.priority! - b.priority! || a.at - b.at)
    let selected = false
    for (const e of waiting) {
      // Keep fresh cues waiting through short exchanges. A stale cue never
      // gets a new lifetime, even when the gateway had to refuse it.
      if (busy) continue
      if (selected || this.cooling(s, r, e)) {
        if (selected && e.priority! >= priority.phone && e.kind !== 'welcome')
          this.cancel(e, '优先播报其他提醒')
        else if (this.cooling(s, r, e) && s.lastSpoken! + r.settings.gap * 1000 >= e.deadline!)
          this.cancel(e, '自动开口间隔未到')
        continue
      }
      e.decided ??= now
      delete e.retryAt
      e.action = this.c.queue({ purpose: 'study', content: e.body, sourceId: e.id, run: r.id,
        track: e.kind, validUntil: e.deadline, observationEpoch: h.observationEpoch }, e.retries ? 'retry-' + e.retries : '')
      this.c.store.save('study_event', e)
      selected = true
    }
  }
}
