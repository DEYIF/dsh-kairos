import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { fail, ok, trusted, type Action, type Grant, type Source } from '../agreements.ts'
import type { Reading, RunControl } from '../run-control.ts'
import type { VisionSubscriber, VisionWatch } from '../run-vision.ts'
import type { Esp32MemoryFrame } from '../esp32-kind.ts'
import type { HomeDevice } from '../home-device.ts'
import type { openArchive } from '../../scripts/home/archive.mjs'
import { observationId } from '../../scripts/home/archive.mjs'
import { behaviors, checked, defaults, describe, greeting, manuscript, options, original, previewStyle, stages, type EditStyle, type Interpret, type Persona, type Settings } from './settings.ts'
import { hasChildContext, protectedRequest, relatedStudy, reservedVoice, studyNeed } from './intent.ts'
import { coverage, elapsed, maxAge, maxStep, titles, type Dataset, type Device, type Display, type Frame, type Scope, type Service, type StudyRun } from './model.ts'
import { actionLabel, Reminders } from './reminders.ts'
import { StudentTurns, type StudentInput } from './turns.ts'
import { parseMath } from './math.ts'
import { studyChecks, studyFrame } from './vision.ts'

const key = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
const clean = (v: string) => v.replace(/\b(?:ou|oc|om|on|cli)_[\w-]+/gi, '[已隐藏]').trim()
const week = 7 * 86400_000
const contextWindow = 600_000
function studyContext(texts: string[]) {
  return texts.filter(hasChildContext).slice(-3).map(text => clean(text).slice(0, 500))
}
const scopeKey = (g: Grant) => key(g.epoch, g.device)
const serviceKey = (scope: Scope) => key('study', scope.epoch, scope.device, scope.dataset)
const config = (item: Display): Display => ({ v: item.v, settings: item.settings, style: item.style, guide: item.guide })
export function blocked(g: Grant, h?: Device) {
  if (!g.active || !g.observe) return '家庭观察未授权'
  if (!h?.connected || h.deviceId !== g.device) return '设备离线'
  if (h.standalone !== false) return '请切回联合模式'
  if (!h.autonomous) return '设备待机，请在现场按键唤醒'
  if (h.videoDisabled || h.camera === false) return '摄像头已关闭'
  if (!h.observationEpoch || h.observationIsolated) return '现场交互已暂停'
}

type Dependencies = {
  health: () => Device | undefined
  withdraw: (id: string) => void
  archive?: () => ReturnType<typeof openArchive>
  interpret?: Interpret
  editStyle?: EditStyle
  device?: HomeDevice
  timeToLive?: number
}
const mutation = z.strictObject({
  epoch: z.number().int().positive(), service: z.string().length(32), version: z.number().int().positive(),
  action: z.enum(['start','pause','resume','end','enable','disable','settings','preview','apply','undo','reset','cancel','practice','delete','correct','photo','announce']),
  run: z.string().uuid().optional(), target: z.string().uuid().optional(), text: z.string().trim().min(1).max(300).optional(),
  when: z.enum(['now','next']).optional(), changes: options.partial().optional(), draft: z.string().uuid().optional(),
})

export class StudyService implements VisionSubscriber {
  readonly reminders: Reminders
  readonly turns: StudentTurns
  private drafts = new Map<string, { id: string; version: number; until: number; style: Partial<Persona>; settings: Partial<Settings> }>()
  private readyAt: number
  private lastCheck = 0
  private initialized = ''
  private closed = false
  private unregisterHook: () => void
  constructor(readonly c: RunControl, readonly deps: Dependencies) {
    this.readyAt = c.now()
    this.reminders = new Reminders(c, deps.withdraw)
    this.turns = new StudentTurns(c, this.reminders)
    this.unregisterHook = c.registerHook({
      id: 'study',
      purpose: 'study',
      permit: a => this.permit(a),
      dispatch: a => this.permit(a, true),
      deferred: id => this.reminders.defer(id),
      started: (a, at) => {
        const s = this.current()
        if (!s || !a.run || a.run !== s.live || a.track === 'practice' || a.track === 'announcement') return
        s.lastSpoken = Math.max(s.lastSpoken ?? 0, at)
        for (const k of behaviors) if (a.track === k) (s.lastKind ??= {})[k] = s.lastSpoken
        this.store.save('study', s)
      },
      reserveIntent: (source, plan) => {
        if (!['create','revise','control'].includes(plan.kind)) return undefined
        const service = this.current()
        const title = [plan.definition?.title, plan.definition?.subject, plan.target].join(' ')
        if (/伴学|学习陪伴|作业陪伴/.test(title)) return '伴学由配对家长在家庭应用里管理。'
        if (!service || !service.enabled) return undefined
        if ((source.channel === 'voice' && !!service.live) ||
          (relatedStudy(title + source.text) && (plan.kind !== 'control' || protectedRequest(source.text))))
          return '伴学由配对家长在家庭应用里管理。'
        return undefined
      },
    })
  }
  get store() { return this.c.store }
  close() {
    this.closed = true
    this.unregisterHook()
  }
  watch(_at: number): VisionWatch | undefined {
    const obs = this.observation()
    if (!obs) return undefined
    return {
      id: 'study',
      key: obs.key,
      from: obs.from,
      intervalMs: 1000,
      maxAgeMs: maxAge,
      needsPair: obs.behaviors.includes('idle'),
      checks: studyChecks(obs.behaviors),
    }
  }
  onReadings(key: string, at: number, rows: Reading[], frame: Esp32MemoryFrame, paired: boolean, foregroundBusy: boolean) {
    this.observe(key, at, studyFrame(rows, paired), frame, foregroundBusy)
  }
  scope(): Scope {
    const g = this.c.grant
    const id = scopeKey(g)
    return this.store.get('study_scope', id) ?? { id, epoch: g.epoch, device: g.device, dataset: 'home', updated: g.since,
      chat: g.chat && g.chat !== '*' ? g.chat : undefined }
  }
  select(dataset: Dataset, chat?: string) {
    const g = this.c.grant
    if (!g.active || (chat && (chat === '*' || !g.chat || g.chat !== '*' && chat !== g.chat))) throw new Error('群不在现有授权内。')
    const prior = this.scope()
    const s = this.current()
    if (s?.live || this.deps.health()?.foregroundBusy || this.store.pending(g.epoch).some(a => a.purpose === 'study'))
      throw new Error('请先结束本场并等待播报结束。')
    if (s) {
      this.breakSeries(s)
      s.fence = this.c.now()
      this.store.save('study', s)
    }
    this.store.save('study_scope', { ...prior, dataset, chat: chat ?? prior.chat, updated: this.c.now() })
    this.initialized = ''
    this.readyAt = this.c.now()
  }
  current() {
    if (this.closed) return
    const scope = this.scope()
    const s = this.store.get('study', serviceKey(scope))
    if (s?.device === scope.device && s.epoch === scope.epoch && s.dataset === scope.dataset) return s
  }
  live(s = this.current()) {
    const r = s?.live ? this.store.get('study_run', s.live) : undefined
    return r && r.service === s?.id && !r.end && r.epoch === s.epoch ? r : undefined
  }
  private install(scope: Scope, id: string, at: number, from: 'home' | 'feishu', text: string) {
    const now = this.c.now()
    const s: Service = this.current() ?? {
      id: serviceKey(scope), epoch: scope.epoch, device: scope.device, dataset: scope.dataset, v: 1, enabled: true,
      at: now, updated: now, settings: defaults, style: original, guide: manuscript(original), fence: now - 1500, clues: [],
    }
    if (!s.clues.some(item => item.id === id)) {
      s.clues = [...s.clues.filter(item => item.at >= now - week), { id, from, at, text: clean(text).slice(0, 500) }].slice(-48)
      this.store.save('study', s)
      this.store.log(s.epoch, now, s.clues.length > 1 ? 'study_clue' : 'study_installed', s.id, from)
    }
    return s
  }
  async home(epoch: number, text: string) {
    const scope = this.scope()
    const g = this.c.grant
    if (!g.active || g.epoch !== epoch || text.startsWith('/')) return false
    const current = this.current()
    const at = this.c.now()
    const recent = studyContext(this.store.list('home', epoch, 12).reverse()
      .filter(e => e.role === 'user' && (!e.study || e.study === current?.id) &&
        e.at >= Math.max(g.since, scope.updated, at - contextWindow) && e.at <= at).map(e => e.text))
    const context = !!current || !!recent.length || /孩子|儿子|女儿|学生/.test(g.subject ?? '')
    const need = await studyNeed(text, context, this.deps.interpret, recent)
    if (!need && !(current && (relatedStudy(text) && protectedRequest(text) || /伴学/.test(text)))) return false
    if (this.closed || !this.c.grant.active || this.c.grant.epoch !== epoch || this.scope().updated !== scope.updated) throw new Error('授权或数据已变化。')
    this.store.atomic(() => {
      const id = randomUUID()
      const s = need ? this.install(scope, key(id), at, 'home', text) : this.current()!
      this.store.save('home', { id, epoch, at, role: 'user', text: clean(text), study: s.id })
      const message = !s.enabled ? '家庭伴学已停用。可在详情里重新启用，之前的设置都保留着。' :
        !need ? '在家庭伴学详情里可以查看记录、控制本场和调整陪伴方式。' :
        '写作业时我来陪他。坐到桌前我就开始，留意手机和坐姿，遇到难题陪他一步步想。'
      this.store.save('home', { id: 'reply:' + id, epoch, at: this.c.now(), role: 'assistant', text: message, serviceId: 'study', study: s.id })
    })
    return true
  }
  async group(s: Source) {
    const scope = this.scope(), g = this.c.grant
    if (s.channel !== 'feishu' || !trusted(g, s) || s.at < Math.max(scope.updated, this.c.now() - 180000)) return false
    const allowed = !!scope.chat && scope.chat === s.chat && scope.chat !== '*'
    const recent = allowed ? studyContext(this.store.plannerContext(g, s)
      .filter(p => !p.replyTo && trusted(g, p) && p.at >= Math.max(scope.updated, s.at - contextWindow))
      .map(p => p.text)) : []
    const context = allowed && (!!this.current() || !!recent.length || /孩子|儿子|女儿|学生/.test(g.subject ?? ''))
    const relevant = relatedStudy(s.text)
    const requested = !s.replyTo && await studyNeed(s.text, context, allowed ? this.deps.interpret : undefined, recent)
    if (!requested && !(relevant && (protectedRequest(s.text) || /伴学/.test(s.text) || s.replyTo)) &&
      !(allowed && this.current() && protectedRequest(s.text) && /报告|总结|发我|结束|静音|停掉|时长/.test(s.text))) return false
    if (this.closed) return true
    this.store.atomic(() => {
      const existing = this.store.get('origin', s.id)
      if (existing?.outcome) return
      const current = this.scope()
      const okNow = requested && allowed && current.updated === scope.updated && current.chat === s.chat &&
        current.dataset === scope.dataset && trusted(this.c.grant, s)
      if (okNow) this.install(scope, key(s.id), s.at, 'feishu', s.text)
      // Retain the turn identity for deduplication without passing its text to the general planner.
      this.store.save('origin', { ...s, text: '', study: serviceKey(scope), outcome: ok(okNow ? 'study' : 'ignored', '') })
    })
    return true
  }

  private permit(a: Action, dispatch = false) {
    const s = this.current(), r = this.live(s), h = this.deps.health()
    if (!s || !r || !h || blocked(this.c.grant, h) || !this.reminders.permit(s, r, h, a)) return false
    if (!dispatch) return true
    if (h.foregroundBusy && !a.startedAt) {
      this.reminders.defer(a.id)
      return false
    }
    return this.reminders.dispatch(r, a)
  }
  private breakSeries(s: Service, r?: StudyRun, unclearSince?: number) {
    delete s.waitingSince
    delete s.awaySince
    delete s.stamp
    delete s.evidence
    delete s.view
    if (unclearSince === undefined) delete s.unclearSince
    else s.unclearSince = unclearSince
    if (r) {
      delete r.lastCoverage
      for (const t of Object.values(r.tracks)) { delete t.since; delete t.normal }
    }
  }
  private start(s: Service, at: number, method: StudyRun['method'], first?: number, image?: string) {
    if (s.live) return this.live(s)!
    const r: StudyRun = { ...config(s), guide: manuscript(s.style), id: randomUUID(), service: s.id, epoch: s.epoch, start: at, method,
      pauses: [], present: 0, away: 0, leaves: 0, versions: [{ at, version: s.v, fields: ['开场'] }],
      stages: { welcome: at }, tracks: {}, lastCoverage: at }
    s.live = r.id
    delete s.waitingSince
    delete s.awaySince
    if (r.settings.welcome) {
      const body = greeting(r.style, s.recentWelcomes)
      this.reminders.cue(r, 'welcome', { start: first, at, image, body })
      s.recentWelcomes = [body, ...(s.recentWelcomes ?? [])].slice(0, 4)
    } else this.reminders.event(r, 'welcome', '本场开始', { start: first, at, image, skip: '开场问候已关闭' })
    this.store.save('study_run', r)
    this.store.save('study', s)
    return r
  }
  private pause(r: StudyRun, at: number, by: 'away' | 'parent', first?: number) {
    if (r.pause === by) return
    if (!r.pause) r.pauses.push({ start: at, by })
    r.pause = by
    this.reminders.clear(r, '本场已暂停')
    this.reminders.event(r, 'pause', by === 'parent' ? '家长暂停' : '离座自动暂停', { at, start: first })
  }
  private resume(r: StudyRun, at: number, by: 'auto' | 'parent') {
    if (!r.pause) return
    const last = r.pauses.at(-1)
    if (last && !last.end) last.end = at
    delete r.pause
    this.reminders.event(r, 'resume', by === 'parent' ? '家长恢复' : '重新入座，续上本场', { at })
  }
  private end(s: Service, r: StudyRun, at: number, reason: string) {
    if (r.end || s.live !== r.id) return
    const pause = r.pauses.at(-1)
    if (pause && !pause.end) pause.end = at
    r.end = at
    r.reason = reason
    delete r.pause
    delete r.pending
    delete r.focus
    delete s.live
    this.reminders.clear(r, '本场已结束', true)
    this.reminders.event(r, 'close', reason, { at })
    this.breakSeries(s)
    this.store.save('study_run', r)
    this.store.save('study', s)
  }

  // A generation changes on physical mode switches, grant and parent changes.
  // Auto start/pause keep the same generation so the next in-flight frame remains usable.
  observation() {
    const s = this.current(), h = this.deps.health()
    if (!s?.enabled || !h || blocked(this.c.grant, h)) return
    const r = this.live(s)
    const cfg = r?.settings ?? s.settings
    if (!r && !cfg.autoStart) return
    // A gateway can still have a cached frame from before the host restarted.
    return { key: [s.id, s.fence, h.observationEpoch, this.readyAt].join('/'), from: Math.max(this.c.grant.since, s.fence, s.at, this.readyAt),
      behaviors: r && !r.pause ? behaviors.filter(k => cfg[k]) : [] }
  }

  observe(token: string, at: number, frame: Frame, source?: Esp32MemoryFrame, foreground = false) {
    const current = this.observation()
    if (!current || token !== current.key || !Number.isSafeInteger(at) || at < current.from) return
    const now = this.c.now()
    if (at > now + 200 || now - at >= maxAge) return
    const s = this.current()!
    let r = this.live(s)
    if (s.stamp !== undefined && at <= s.stamp) return
    const cfg = r?.settings ?? s.settings
    const h = this.deps.health()!
    const busy = !!(foreground || h.foregroundBusy)
    let image: string | undefined
    const save = () => {
      if (image || !source || !this.deps.archive || !r || source.deviceId !== s.device || Date.parse(source.capturedAt) !== at) return image
      try {
        if (this.deps.archive().image({ ...source, deviceId: s.device, kind: 'observation', runs: [r.id] }))
          image = observationId(s.epoch, s.device, at)
      } catch { this.store.log(s.epoch, now, 'study_image_error', r.id) }
      return image
    }
    this.store.atomic(() => {
      const before = s.stamp
      const missing = before !== undefined && (at - before > maxStep || Math.floor(at/1000) > Math.floor(before/1000) + 1)
      if (missing) {
        // A missing sample breaks affirmative evidence but cannot restore visibility.
        this.breakSeries(s, r, s.unclearSince)
        if (r) this.reminders.clear(r, '缺帧，证据中断')
      }
      if (r && before !== undefined && !missing && r.lastCoverage !== undefined && frame.seat === s.evidence) {
        const delta = Math.max(0, at - Math.max(r.lastCoverage, before, r.start))
        if (frame.seat === 'yes') r.present += delta
        if (frame.seat === 'no') r.away += delta
      }
      s.stamp = at
      s.measuredAt = now
      s.evidence = frame.seat
      s.view = frame
      if (frame.seat === 'unknown') {
        delete s.awaySince
        delete s.waitingSince
        s.unclearSince ??= at
      } else {
        delete s.unclearSince
        s.lastValid = at
        if (r?.pause !== 'parent') {
          if (frame.seat === 'yes') {
            delete s.awaySince
            s.waitingSince ??= at
            if (at - s.waitingSince >= cfg.seat * 1000) {
              if (!r && s.enabled && cfg.autoStart) {
                r = this.start(s, at, 'auto', s.waitingSince)
                const entry = this.store.related('study_event', r.id)[0]!
                entry.image = save()
                entry.reason = frame.reason
                this.store.save('study_event', entry)
              } else if (r?.pause === 'away') this.resume(r, at, 'auto')
            }
          } else {
            delete s.waitingSince
            s.awaySince ??= at
            const left = at - s.awaySince
            if (left >= cfg.leave * 1000) {
              if (r && r.pause !== 'away' && (r.lastLeave === undefined || r.lastLeave < s.awaySince)) {
                r.leaves++
                r.lastLeave = at
                this.reminders.event(r, 'leave', '明确离座', { at, start: s.awaySince, image: save(), reason: frame.reason })
                if (cfg.autoPause) this.pause(r, at, 'away', s.awaySince)
              }
            }
            if (r && cfg.autoEnd && left >= cfg.end * 1000) {
              this.end(s, r, at, '离座自动小结')
              return
            }
          }
        } else {
          delete s.waitingSince
          delete s.awaySince
        }
      }
      if (r) {
        r.lastCoverage = at
        if (!r.pause) this.reminders.observe(s, r, at, frame, busy, save)
        this.store.save('study_run', r)
      }
      this.store.save('study', s)
    })
  }

  tick() {
    const s = this.current()
    if (!s?.enabled) return
    const r = this.live(s), now = this.c.now(), h = this.deps.health()
    const reason = blocked(this.c.grant, h)
    const connected = reason ? undefined : h?.observationEpoch
    const boot = this.initialized !== s.id
    const change = s.connected !== connected
    if (boot || change) {
      this.initialized = s.id
      this.store.atomic(() => {
        this.breakSeries(s, r)
        if (r) {
          if (!boot || r.start < this.readyAt || reason) this.reminders.clear(r, reason ?? '设备会话已切换')
          this.store.save('study_run', r)
        }
        for (const a of this.store.pending(s.epoch)) if (a.purpose === 'study' && (boot || a.run === r?.id)) {
          if (a.phase === 'submitted') this.store.save('action', { ...a, phase: 'uncertain', result: 'uncertain', updated: now })
          else this.c.cancel(a, 'device_changed')
          this.deps.withdraw(a.id)
        }
        s.connected = connected
        if (change && !boot) s.fence = now
        this.store.save('study', s)
      })
    }
    if (!r || now - this.lastCheck < 200) return
    this.lastCheck = now
    // A subsequent capture can still arrive within its own deadline even if
    // the previous result has just become too old for display or playback.
    const interrupted = s.stamp !== undefined && now - s.stamp >= maxAge + maxStep
    this.store.atomic(() => {
      const before = JSON.stringify(r)
      if (interrupted) {
        this.breakSeries(s, r, s.unclearSince ?? s.measuredAt ?? s.stamp)
        this.reminders.clear(r, '长时间缺帧')
        this.store.save('study', s)
      }
      if (r.pending && !reason && !h?.foregroundBusy && !this.store.pending(r.epoch).some(a => a.purpose === 'study' && a.startedAt)) {
        this.applyStyle(r, r.pending.style, r.pending.version)
      }
      this.reminders.nodes(r, reason)
      this.reminders.tick(s, r, h ?? { connected: false, autonomous: false }, reason)
      if (before !== JSON.stringify(r)) this.store.save('study_run', r)
    })
  }

  student(source: Source, input: StudentInput = {}, operation?: string) {
    if (source.channel !== 'voice' || !trusted(this.c.grant, source)) return
    const s = this.current(), r = this.live(s)
    const prior = this.store.get('study_turn', source.id)
    if (prior && (!r || r.id !== prior.run)) return fail('stale', '这次作答所属的场次已结束。')
    if (s && !r && this.store.list('study_run', source.epoch, 4).some(session =>
      session.service === s.id && session.start <= source.at && session.end && source.at <= session.end))
      return fail('stale', '这次作答所属的场次已结束。')
    if (!s?.enabled || !r) {
      if (operation === 'study' || (s && reservedVoice(source.text)))
        return fail('denied', '当前没有正在进行的伴学，请家长在应用里管理。')
      return
    }
    if (source.at < r.start || source.at < this.scope().updated || (source.observationEpoch && this.deps.health()?.observationEpoch !== source.observationEpoch))
      return fail('stale', '本轮已失效。')
    const result = this.store.atomic(() => this.turns.process(r, source, input))
    if (operation === 'status') return ok('status', '本场' + (r.pause ? '已暂停' : '进行中') + '，已计时' + Math.floor(elapsed(r, this.c.now()) / 1000) + '秒。')
    if (operation && operation !== 'study') return fail('denied', '只有配对家长可以调整伴学。本场规则没有变更。')
    return result
  }

  private applyStyle(r: StudyRun, patch: Partial<Persona>, version: number) {
    const style = { ...r.style, ...patch }
    const guide = manuscript(style)
    r.style = style
    r.guide = guide
    r.v = Math.max(r.v, version)
    delete r.pending
    this.reminders.event(r, 'version', '陪伴方式已更新到第 ' + version + ' 版')
    this.reminders.cancelWhere(r, '陪伴方式已变化', e => !!e.priority && e.priority >= 3)
  }
  private revise(s: Service, r: StudyRun | undefined, changes: Partial<Settings>, style: Partial<Persona>, apply: boolean) {
    if (!Object.keys(changes).length && !Object.keys(style).length) throw new Error('还没有选中要调整的内容。')
    const next = checked({ ...s.settings, ...changes })
    const live = r && apply ? checked({ ...r.settings, ...changes }) : undefined
    const p = { ...s.style, ...style }
    const guide = manuscript(p)
    const now = this.c.now()
    s.last = config(s)
    s.v++
    s.settings = next
    s.style = p
    s.guide = guide
    s.updated = now
    if (!r) {
      s.fence = now
      this.breakSeries(s)
      return
    }
    if (!live) return
    const fields = [...Object.keys(changes), ...Object.keys(style)]
    const changed = (k: string) => fields.includes(k) || fields.includes(k + 'Seconds')
    for (const k of behaviors) if (changed(k) || fields.some(f => ['cooldown','reset','gap'].includes(f))) {
      delete r.tracks[k]
      this.reminders.cancelWhere(r, '本项设置已变更', e => e.kind === k)
    }
    for (const k of stages) if (changed(k)) {
      this.reminders.cancelWhere(r, '节点已调整', e => e.kind === k)
      if (elapsed(r, now) >= live[(k + 'Seconds') as 'inviteSeconds' | 'cheerSeconds' | 'stretchSeconds' | 'goalSeconds'] * 1000)
        r.stages[k] ??= now
    }
    if (changes.notes === false) this.reminders.cancelWhere(r, '家长关闭了个人提醒', e => e.kind === 'note')
    if (changes.welcome === false) this.reminders.cancelWhere(r, '已关闭开场问候', e => e.kind === 'welcome')
    if (changes.tutoring === false || changes.workbook === false) {
      delete r.focus
      this.reminders.cancelWhere(r, '辅导或错题记录已关闭', e => e.kind === 'practice')
    }
    if (['seat','leave','end','autoEnd','autoPause','unclear'].some(changed)) this.breakSeries(s, r)
    r.settings = live
    if (Object.keys(changes).length) {
      s.fence = now
      r.v = s.v
    }
    r.versions.push({ at: now, version: s.v, fields })
    if (Object.keys(style).length) {
      const patch = { ...r.pending?.style, ...style }
      if (this.deps.health()?.foregroundBusy || this.store.pending(r.epoch).some(a=>a.purpose==='study' && a.startedAt)) r.pending = { style: patch, version: s.v }
      else this.applyStyle(r, patch, s.v)
    } else this.reminders.event(r, 'version', '本场设置已更新到第 ' + s.v + ' 版')
    this.store.save('study_run', r)
  }

  async command(payload: unknown) {
    const input = mutation.parse(payload)
    const { action, target, text, when } = input
    const s = this.current()
    const g = this.c.grant
    if (!g.active || !s || input.service !== s.id || input.epoch !== s.epoch) throw new Error('家庭授权或数据已变化，请刷新。')
    const r = this.live(s)
    if (s.v !== input.version) throw new Error('设置已由其他页面更新，请刷新后重试。')
    if (action !== 'start' && action !== 'enable' && r?.id !== input.run) throw new Error('场次已变化，请刷新。')
    const now = this.c.now()
    const reason = blocked(g, this.deps.health())
    if (!s.enabled && ['start','practice','photo','announce','resume'].includes(action)) throw new Error('请先启用家庭伴学。')
    if (reason && ['start','resume','practice','photo','announce'].includes(action)) throw new Error(reason)
    const unchanged = () => {
      if (this.closed) return false
      const latest = this.current()
      return this.c.grant.active && latest?.enabled === s.enabled && latest?.id === s.id && latest.v === s.v && latest.live === s.live
    }
    if (action === 'preview') {
      if (!text) throw new Error('请说说你想怎么改。')
      const preview = await previewStyle(s.style, text, this.deps.editStyle, unchanged)
      if (!unchanged()) throw new Error('设置已经变化，请重新预览。')
      const draft = randomUUID()
      for (const [id, v] of this.drafts) if (v.until < now || this.drafts.size >= 20) this.drafts.delete(id)
      this.drafts.set(draft, { id: s.id, version: s.v, style: preview.style, settings: preview.settings, until: now + 600000 })
      return { draft, before: preview.before, after: preview.after, summary: preview.summary, changes: preview.settings }
    }
    if (action === 'announce' && !r && this.deps.device) {
      if (!text || text.length > 140 || /[<>\x00-\x1f]|(?:ou_|oc_|cli_)\w+|https?:\/\//i.test(text))
        throw new Error('请使用 140 字以内的单行短句，不要带链接或标签。')
      await this.deps.device.shortcut(g.epoch, '/喊话 ' + text)
      if (!unchanged()) throw new Error('设备或场次已变化，请在聊天页核对回执。')
      return { ok: true, inChat: true }
    }
    if (action === 'photo') {
      if (!this.deps.device) throw new Error('拍照服务不可用。')
      const shot = await this.deps.device.snapshot(s.epoch, r?.id ?? s.id)
      if (!unchanged() || blocked(this.c.grant, this.deps.health())) throw new Error('设备或场次已变化，未返回画面。')
      if (!shot.imageId) throw new Error(shot.text)
      if (r) this.reminders.event(r, 'photo', '家长拍摄', { image: shot.imageId })
      return { image: shot.imageId }
    }
    return this.store.atomic(() => {
      switch (action) {
        case 'start':
          if (!r) {
            s.fence = now
            this.start(s, now, 'parent')
          }
          break
        case 'pause': case 'resume': case 'end':
          if (!r) throw new Error('没有正在进行的场次。')
          if (action === 'end') this.end(s, r, now, '家长结束')
          else {
            if (action === 'pause') this.pause(r, now, 'parent')
            else this.resume(r, now, 'parent')
            this.breakSeries(s, r)
            this.store.save('study_run', r)
          }
          s.fence = now
          break
        case 'enable': case 'disable':
          if (action === 'disable' && r) this.end(s, r, now, '家长停用服务')
          s.enabled = action === 'enable'
          s.fence = now
          this.breakSeries(s)
          break
        case 'settings': this.revise(s, r, input.changes ?? {}, {}, when === 'now'); break
        case 'reset': this.revise(s, r, {}, original, when === 'now'); break
        case 'undo': {
          if (!s.last) throw new Error('没有可撤销的改动。')
          const changed = Object.fromEntries(Object.entries(s.last.settings).filter(([k,v]) => s.settings[k as keyof Settings] !== v))
          const style = Object.fromEntries(Object.entries({ ...original, ...s.last.style })
            .filter(([k,v]) => JSON.stringify(s.style[k as keyof Persona]) !== JSON.stringify(v)))
          this.revise(s, r, changed, style, when === 'now')
          delete s.last
          break
        }
        case 'apply': {
          const draft = input.draft && this.drafts.get(input.draft)
          if (!draft || draft.id !== s.id || draft.version !== s.v || draft.until < now) throw new Error('预览已失效，请重新生成。')
          this.revise(s, r, draft.settings, draft.style, when === 'now')
          this.drafts.delete(input.draft!)
          break
        }
        case 'announce': {
          if (!text || text.length > 140 || /[<>\x00-\x1f]|(?:ou_|oc_|cli_)\w+|https?:\/\//i.test(text))
            throw new Error('请使用 140 字以内的单行短句，不要带链接或标签。')
          if (!r) throw new Error('请先开场，或从聊天页的设备菜单喊话。')
          if (this.store.related('study_event', r.id).some(e => {
            if (e.kind !== 'announcement' || e.skip || (e.deadline ?? 0) <= now) return false
            return !e.action || ['queued','submitted'].includes(this.store.get('action', e.action)?.phase ?? '')
          })) throw new Error('上一次喊话还在处理中。')
          this.reminders.request(r, 'announcement', text)
          break
        }
        case 'cancel': {
          const e = target && this.store.get('study_event', target)
          if (!e || !r || e.run !== r.id || e.service !== s.id || e.kind !== 'note') throw new Error('个人提醒已失效。')
          this.reminders.cancel(e, '家长取消')
          if (!e.skip) throw new Error('提醒已下发或已结束。')
          break
        }
        case 'practice': case 'delete': case 'correct': {
          const q = target && this.store.get('study_question', target)
          if (!q || q.service !== s.id || q.epoch !== g.epoch || q.removed) throw new Error('这道题已不可用。')
          if (action === 'practice') {
            if (!r || q.run !== r.id) throw new Error('再练需要在原场次进行。')
            this.turns.practice(r, q)
          } else {
            if (r?.focus?.id === q.id) {
              this.reminders.cancelWhere(r, '原题有变化', e => e.kind === 'practice' && e.question === q.id)
              delete r.focus
              this.store.save('study_run', r)
            }
            if (action === 'delete') {
              this.store.save('study_question', { ...q, prompt: '', math: undefined, hint: undefined, practice: undefined,
                attempts: [], removed: true, updated: now })
            } else {
              const parsed = text && parseMath(text)
              if (!parsed || parsed.after) throw new Error('请写清两位数加减算式，不要写答案。')
              q.math = parsed.math
              q.prompt = q.math.text
              q.verified = true
              q.source = '家长更正'
              q.updated = now
              for (const attempt of q.attempts) attempt.correct = attempt.value === q.math.answer
              q.status = !q.attempts.length ? '待帮助' : q.attempts[0]!.correct ? '首答正确' :
                q.attempts.some(a => a.correct) ? '已订正' : '待订正'
              this.store.save('study_question', q)
            }
          }
          break
        }
      }
      this.store.save('study', s)
      this.store.log(s.epoch, now, 'study_parent', s.id, action)
      return { ok: true, queued: action === 'announce' || action === 'practice', version: s.v, run: s.live }
    })
  }

  status(paired = false) {
    const scope = this.scope(), g = this.c.grant, s = this.current(), h = this.deps.health()
    const r = this.live(s), now = this.c.now()
    const cfg = r?.settings ?? s?.settings
    const reason = blocked(g, h)
    const watching = !reason && !!s?.enabled && !!(r || cfg?.autoStart)
    const stale = !watching || s?.stamp === undefined || now - s.stamp >= maxAge
    // Unknown images count from capture. Missing judgments count from the last
    // response, so a slow but steady feed does not flash a camera warning.
    const unclearSince = s && (s.unclearSince ?? (stale ? Math.max(this.readyAt, s.at, s.fence, s.measuredAt ?? 0) : undefined))
    const unclear = watching && !!cfg && unclearSince !== undefined && now - unclearSince >= cfg.unclear * 1000
    const since = s?.evidence === 'no' ? s.awaySince : s?.evidence === 'yes' ? s.waitingSince : s?.unclearSince
    const continuousMs = !stale && since !== undefined ? Math.max(0, s.stamp! - since) : undefined
    // Only the authenticated Home view may receive model-generated scene details.
    const viewReason = !paired || !watching ? undefined : !stale ? clean(s.view?.reason ?? '') :
      unclear ? '未收到新的画面判断，请检查镜头和连接' : undefined
    const status = !s ? '未启用' : !s.enabled ? '已停用' : reason || (r?.pause === 'parent' ? '家长暂停' : unclear ? '看不清' :
      r?.pause === 'away' ? '离座暂停' : r ? '伴学中' : s.settings.autoStart ? '等待入座' : '等待家长开场')
    return { dataset: scope.dataset, assigned: !!scope.chat, installed: !!s, enabled: !!s?.enabled, status,
      online: !!h?.connected, camera: !reason && !!h?.frameAt && now - Date.parse(h.frameAt) < 3000,
      busy: !!h?.foregroundBusy, ready: !!h?.omniReady, reason, unclear, now, epoch: g.epoch,
      voiceApplied: !!r && h?.studyVersion === r.id + '/' + r.v,
      version: s?.v, live: r?.id, activeVersion: r?.v, lastValid: s?.lastValid, sample: s?.stamp,
      evidence: !stale ? s.evidence : undefined, viewReason, continuousMs,
      latency: s?.stamp && s.measuredAt ? s.measuredAt - s.stamp : undefined,
      elapsed: r ? elapsed(r, now) : undefined, goal: cfg?.goalSeconds, pause: r?.pause,
      left: !stale && r && s?.awaySince !== undefined && cfg?.autoEnd ? Math.max(0, s.awaySince + cfg.end * 1000 - s.stamp!) : undefined }
  }

  evidence() {
    const d = this.view()
    if (!('runs' in d)) return { dataset: d.dataset, installed: false, runs: [] }
    return {
      dataset: d.dataset, installed: true, enabled: d.enabled, version: d.version,
      settings: d.settings, sources: d.clues.map(c => c.from), runs: d.runs.map((r, i) => ({
        number: d.runs.length - i, method: r.method, durationMs: r.elapsed, coverageMs: r.coverage,
        finished: !!r.end, leaves: r.leaves, played: r.played, wrong: r.wrong, corrected: r.corrected,
        verify: r.verify, help: r.help, feedback: r.feedback,
        events: r.events.map((e, j) => {
          const offset = (at?: number) => at === undefined ? undefined : at - r.start
          return { number: j + 1, type: e.kind, firstMs: offset(e.start), atMs: offset(e.at), decisionMs: offset(e.decided),
            queuedMs: offset(e.queued), submitMs: offset(e.sent), dispatchMs: offset(e.started),
            deviceStartMs: offset(e.deviceStarted), receiptMs: offset(e.settled), result: e.receipt, pictureRecorded: !!e.image }
        }),
      })),
    }
  }

  view() {
    const s = this.current(), g = this.c.grant, status = this.status(true)
    if (!s || !g.active) return status
    const since = status.now - (this.deps.timeToLive ?? week)
    const questions = this.store.list('study_question', g.epoch).filter(q => q.service === s.id && !q.removed)
    const sessions = this.store.list('study_run', g.epoch).filter(r => r.service === s.id && (!r.end || r.end >= since))
    const runs = sessions.map(r => {
      const events = this.store.related('study_event', r.id).filter(e => e.service === s.id && e.at >= since).map(e => {
        const a = e.action ? this.store.get('action', e.action) : undefined
        const receipt = e.skip || actionLabel(a) || (e.priority === undefined ? '' : (e.due ?? 0) > status.now ? '未到时间' :
          status.busy || e.retryAt ? '等待前台空闲' : '等待空闲')
        return { id: e.id, kind: e.kind, title: titles[e.kind], body: clean(e.body), at: e.at, start: e.start,
          decided: e.decided, reason: clean(e.reason ?? ''), due: e.due, image: g.observe ? e.image : undefined, receipt,
          queued: a?.at, sent: a?.submittedAt, started: a?.startedAt, deviceStarted: a?.deviceStartedAt,
          settled: a && (!['queued','submitted','cancelled'].includes(a.phase) || a.result === 'interrupted') ? a.updated : undefined,
          played: a?.phase === 'confirmed' && a.result === 'played', cancellable: e.kind === 'note' && !e.skip &&
            !r.end && (!a || !a.startedAt && ['submitted','queued'].includes(a.phase)) }
      })
      const turns = this.store.related('study_turn', r.id).filter(t => t.at >= since && t.service === s.id)
        .map(t => ({ id: key(t.id), at: t.at, text: clean(t.text), answer: clean(t.answer ?? ''), playback: t.playback, feedback: t.feedback }))
      const book = questions.filter(q => q.run === r.id)
      const wrong = book.filter(q => q.attempts[0]?.correct === false)
      return { id: r.id, start: r.start, end: r.end, reason: r.reason, method: r.method, elapsed: elapsed(r, status.now),
        coverage: coverage(r, status.now), pauses: r.pauses, leaves: r.leaves, versions: r.versions, version: r.v, pending: r.pending?.version,
        goal: r.settings.goalSeconds, events, turns, played: events.filter(e => e.played).length, feedback: turns.filter(t => t.feedback).length,
        wrong: wrong.length, corrected: wrong.filter(q => q.attempts.some(a => a.correct)).length,
        help: book.filter(q => q.status === '待帮助').length, verify: book.filter(q => q.status === '待核实').length }
    })
    const active = this.live(s)
    return { ...status, id: s.id, at: s.at, settings: s.settings, style: describe(s.style), undo: !!s.last,
      activeSettings: active?.settings, activeStyle: active && describe(active.style), runs,
      clues: s.clues.filter(c => c.at >= since && (c.from === 'home' || !!this.scope().chat)), questions: questions.map(q => ({
        ...q, prompt: clean(q.prompt), attempts: q.attempts.map(({ turn: _turn, ...a }) => a),
        practice: q.practice && { ...q.practice, attempts: q.practice.attempts.map(({ turn: _turn, ...a }) => a) },
      })) }
  }
}
