import { createHash, randomUUID } from 'node:crypto'
import { canCite, describeRun, duration, elapsedMs, evidenceFingerprint, evidenceLimits, fail, meetingTime, ok, trusted } from './agreements.ts'
import type { Action, Agreement, Definition, Grant, Plan, Result, Run, Source, Track, Vote } from './agreements.ts'
import { eligible, finishTrack, openEpisode, recordVote, tickAt } from './episodes.ts'
import { buildReport } from './run-report.ts'
import type { ActionLifecycleHook } from './scenario-engine.ts'
import type { RunStore } from './run-store.ts'

function tracks(definition: Definition, from: number, version: number) {
  return definition.goals.map((goal, i): Track => ({
    goal, from, id: `${version}.${i}`, recent: [], episodes: [],
  }))
}

function identify<T extends { id: string }>(items: T[], id: string | null | undefined, title: (t: T) => string) {
  const matches = id ? items.filter(t => t.id === id || title(t) === id) : items
  return matches.length === 1 ? matches[0] : undefined
}

function key(...args: unknown[]) {
  return createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 32)
}

function groupScope(s?: Source) {
  return s?.channel === 'feishu' && s.chat ? key(s.epoch, s.appId, s.tenantKey, s.chat) : undefined
}

export type Reading = { id: string; value: Vote; reason: string; preceding?: { at: number; value: Vote } }
type NewAction = Pick<Action, 'purpose' | 'content'> & Partial<Pick<Action, 'channel' | 'run' | 'sourceId' | 'track' | 'validUntil' | 'recipient' | 'observationEpoch'>>

export class RunControl {
  private readonly hooks = new Map<string, ActionLifecycleHook>()
  constructor(readonly store: RunStore, readonly now: () => number = Date.now) {}
  registerHook(hook: ActionLifecycleHook) {
    this.hooks.set(hook.id, hook)
    return () => {
      if (this.hooks.get(hook.id) === hook) this.hooks.delete(hook.id)
    }
  }
  hookFor(purpose: Action['purpose']) {
    for (const hook of this.hooks.values()) {
      if (hook.purpose === purpose) return hook
    }
  }
  isReserved(s: Source, plan: Plan) {
    for (const hook of this.hooks.values()) {
      const reason = hook.reserveIntent?.(s, plan)
      if (reason) return reason
    }
  }
  canDispatch(a: Action) {
    const hook = this.hookFor(a.purpose)
    return !hook?.dispatch || hook.dispatch(a)
  }
  notifyDeferred(a: Action) {
    const hook = this.hookFor(a.purpose)
    if (!hook?.deferred) return false
    hook.deferred(a.id)
    return true
  }
  notifyStarted(a: Action, at: number) {
    this.hookFor(a.purpose)?.started?.(a, at)
  }
  get grant() { return this.store.get('grant')! }
  open() { return this.store.open(this.grant.epoch) }
  waiting() { return this.store.list('agreement', this.grant.epoch).filter(a => a.state === 'waiting') }

  private scope(a: Agreement) {
    if (a.channel !== 'feishu') return
    return a.groupScope ?? groupScope(this.store.get('origin', a.sourceId))
  }

  // The global binding can listen to multiple groups. Each incoming group
  // still gets its own candidate list, even for the same sender and title.
  candidates(s: Source) {
    const agreements = this.waiting()
    const runs = this.open()
    if (s.channel !== 'feishu') return { agreements, runs }
    const group = groupScope(s)
    const visible = agreements.filter(a => a.channel === 'voice' || (group && this.scope(a) === group))
    const ids = new Set(visible.map(a => a.id))
    return { agreements: visible, runs: runs.filter(r => ids.has(r.agreement)) }
  }

  setGrant(change: Omit<Grant, 'epoch' | 'since'>) {
    const old = this.store.get('grant')
    const at = this.now()
    return this.store.atomic(() => {
      if (old) {
        for (const a of this.store.pending(old.epoch)) this.cancel(a, 'permission_changed')
        for (const r of this.open()) {
          r.state = 'revoked'
          r.end = at
          r.reason = '权限变更'
          this.store.save('run', r)
        }
        for (const a of this.waiting()) this.store.save('agreement', { ...a, state: 'disabled' })
      }
      const g: Grant = { ...change, epoch: (old?.epoch ?? 0) + 1, since: at }
      this.store.save('grant', g)
      this.store.log(g.epoch, at, 'grant', g.device, g.active ? '已绑定' : '已停用')
      return g
    })
  }

  stopAutomation() {
    const g = this.grant
    const now = this.now()
    return this.store.atomic(() => {
      const pending = this.store.pending(g.epoch)
      for (const a of pending) this.cancel(a, 'standalone')
      for (const r of [...this.open(), ...this.store.ending(g.epoch)]) {
        if (!r.end) {
          r.end = now
          r.state = 'revoked'
          r.reason = '切换为仅对话'
          for (const t of r.tracks.filter(t => !t.until)) finishTrack(t, now)
        }
        delete r.pendingReportAt
        r.share = false
        r.report = buildReport(this.store, r, true)
        this.store.save('run', r)
        this.store.log(g.epoch, now, 'standalone', r.id, '停止观察和待发送动作')
      }
      for (const s of this.store.list('origin', g.epoch)) {
        if (!s.outcome) this.store.save('origin', { ...s, outcome: fail('denied', '已切换到仅对话') })
      }
      return pending.map(a => a.id)
    })
  }

  queue(a: NewAction, discriminator = '') {
    const at = this.now()
    const epoch = this.grant.epoch
    const id = 'run-' + key(epoch, a.run, a.sourceId, a.purpose, a.track, discriminator)
    if (!this.store.get('action', id)) {
      const value: Action = {
        channel: 'voice', at, validUntil: at + 30_000, phase: 'queued', ...a, updated: at, epoch, id,
      }
      this.store.save('action', value)
      this.store.log(epoch, at, 'queued', id, a.purpose)
    }
    return id
  }

  cancel(a: Action, result: string) {
    a.phase = 'cancelled'
    a.result = result
    a.updated = this.now()
    this.store.save('action', a)
    this.store.log(a.epoch, a.updated, 'cancelled', a.id, result)
  }

  private withdraw(run: Run, onlyPrivate = false) {
    for (const a of this.store.pending(run.epoch))
      if (a.run === run.id && (!onlyPrivate || a.channel === 'private')) this.cancel(a, 'withdrawn')
  }

  private begin(s: Source, a: Agreement, now: number): Result {
    const d = a.definition
    const prior = this.open().find(r => r.agreement === a.id)
    if (prior) return ok('duplicate', describeRun(prior, now), prior.id, a.id)
    if (!this.grant.observe && (d.goals.length || d.clock === 'observed')) return fail('denied', '当前未授权画面观察，请先确认观察范围。')
    const recipient = a.channel === 'feishu' && a.creator.startsWith('ou_') ? a.creator : this.grant.owner
    const r: Run = {
      id: randomUUID(), epoch: a.epoch, agreement: a.id, version: a.revision, definition: d,
      sourceId: s.id, start: s.at, last: s.at, state: 'running', pauses: [], revisions: [],
      tracks: tracks(d, s.at, 1), observedSeconds: 0, muted: false, recipient,
      share: !!(this.grant.share && recipient && d.feedback === 'requester'),
    }
    this.store.save('run', r)
    this.store.log(r.epoch, now, 'started', r.id, d.title)
    return ok('started', d.title + '已开始' + (d.durationSeconds ? '，目标' + duration(d.durationSeconds) : '') +
      (r.tracks.length ? '，将观察' + r.tracks.map(t => t.goal.label).join('、') : '') +
      (r.share ? '，结束后会给已授权的委托人发摘要' : '，仅在本地总结') +
      (d.durationSeconds ? '。到点后30秒内未回应会自动结束。' : '。'), r.id, a.id)
  }

  private formation(s: Source, plan: Plan, result: Result, now: number): Source['formation'] {
    if (s.channel !== 'feishu' || !result.ok || !result.agreementId ||
      (plan.kind !== 'create' && plan.kind !== 'revise')) return
    // Inspect what was written. A duplicate may merely start an existing agreement.
    const saved = this.store.get('agreement', result.agreementId)?.sourceId === s.id
    const run = result.runId ? this.store.get('run', result.runId) : undefined
    const revised = run?.revisions.at(-1)?.sourceId === s.id
    if (!saved && !revised) return
    const current = revised || run?.sourceId === s.id
    const future = saved && (!current || plan.definition?.recurring)
    const evidence: NonNullable<Source['formation']>['evidence'] = []
    const grant = this.grant
    for (const item of Array.isArray(plan.evidence) ? plan.evidence : []) {
      if (!item) continue
      const { sourceId, start, end, fingerprint } = item
      if (typeof sourceId !== 'string' || !Number.isInteger(start) || !Number.isInteger(end) ||
        start < 0 || end <= start || end - start > evidenceLimits.length || end > evidenceLimits.visible ||
        evidence.some(e => e.sourceId === sourceId)) continue
      const prior = this.store.get('origin', sourceId)
      if (!prior || prior.id !== sourceId || !canCite(grant, s, prior, now) ||
        prior.text.length < end || !prior.text.slice(start, end).trim() || evidenceFingerprint(prior) !== fingerprint) continue
      evidence.push({ sourceId, start, end })
      if (evidence.length === evidenceLimits.count) break
    }
    return { kind: plan.kind, apply: current ? future ? 'both' : 'current' : 'future', evidence }
  }

  private revise(r: Run, a: Agreement, s: Source, d: Definition) {
    if (s.at < r.last) return
    this.withdraw(r)
    for (const t of r.tracks.filter(t => !t.until)) {
      finishTrack(t, s.at)
      t.until = s.at
    }
    r.revisions.push({ sourceId: s.id, at: s.at, version: r.version, definition: r.definition })
    r.tracks.push(...tracks(d, s.at, r.revisions.length + 1))
    r.definition = d
    r.version = a.revision
    r.last = s.at
    if (d.feedback === 'local') r.share = false
    if (r.state === 'due' || r.state === 'extended') r.state = 'running'
    delete r.due
    delete r.asked
    this.store.save('run', r)
  }

  private install(s: Source, p: Plan, now: number, homePreset?: Pick<Agreement, 'id' | 'revision'>) {
    const d = p.definition
    if (!d || !s.text.includes(d.quote)) return fail('clarify', '请再说一次具体要求，原始依据不完整。')
    if (!d.goals.length && !d.durationSeconds) return fail('clarify', '希望我在什么时候、留意什么情况？')
    const prev = p.kind === 'revise' ? identify(this.candidates(s).agreements, p.target, a => a.definition.title) : undefined
    if (p.kind === 'revise' && !prev) return fail('clarify', '要修改哪一项约定？')
    // Supplied only by the paired Home confirmation path, after rechecking
    // group visibility. It cannot be requested through model output.
    const localPreset = prev && s.channel === 'home' && prev.channel === 'feishu' &&
      p.apply === 'future' && !p.startNow && homePreset?.id === prev.id && homePreset.revision === prev.revision
    if (prev && (s.at < prev.updated || (s.channel !== 'feishu' && !localPreset &&
      (prev.creator !== s.actor || prev.channel === 'feishu'))))
      return fail('denied', '请由原委托人修改这项约定。')
    if (prev && localPreset) {
      d.feedback = prev.definition.feedback
      d.recurring = prev.definition.recurring
      d.subject = prev.definition.subject
    }
    if (!prev) {
      const duplicate = this.candidates(s).agreements.find(a => a.creator === s.actor && a.definition.quote === d.quote)
      if (duplicate) return p.startNow ? this.begin(s, duplicate, now) : ok('duplicate', '已有相同约定。', undefined, duplicate.id)
    }
    if (s.channel === 'voice' && !this.grant.owner) d.feedback = 'local'
    const a: Agreement = {
      id: prev?.id ?? randomUUID(), creator: localPreset ? prev!.creator : s.actor,
      channel: localPreset ? 'feishu' : s.channel, sourceId: s.id, epoch: s.epoch,
      groupScope: localPreset ? this.scope(prev!) : groupScope(s),
      origin: {
        createdFrom: !prev ? s.channel : prev.origin?.createdFrom ?? (prev.revision === 1 ? prev.channel : undefined),
        updatedFrom: s.channel,
        homeIntent: s.channel === 'home' ? s.homeIntent ?? 'confirmed' : prev?.origin?.homeIntent,
      },
      revision: (prev?.revision ?? 0) + 1, updated: s.at, state: 'waiting', definition: d,
    }
    const live = this.open().find(r => r.agreement === a.id)
    if (prev && p.apply === 'current' && !live) return fail('clarify', '当前没有这项活动在进行。')
    if (live && p.apply !== 'future' && s.at < live.last) return fail('denied', '修订消息已过期。')
    if (!prev || p.apply !== 'current') this.store.save('agreement', a)
    if (live && p.apply !== 'future') this.revise(live, a, s, d)
    this.store.log(a.epoch, now, prev ? 'revised' : 'installed', a.id, d.title)
    if (p.startNow) return this.begin(s, a, now)
    return ok(prev ? 'updated' : 'installed', (prev ? '已更新' : '已记下') + d.title +
      (d.durationSeconds ? '，目标' + duration(d.durationSeconds) : '') +
      (d.goals.length ? '，留意' + d.goals.map(t => t.label).join('、') : '') +
      (live ? '。' : '。等待' + d.startWhen + '。'), live?.id, a.id)
  }

  private command(s: Source, p: Plan, now: number): Result {
    const op = p.operation
    if (s.channel === 'home') {
      // A Home stop only disables the exact future agreement. A live run
      // already owns its own copy and must finish on its original terms.
      const a = this.waiting().find(item => item.id === p.target && item.channel !== 'feishu' && item.creator === s.actor)
      if (!a || s.at < a.updated || op !== 'stop' || p.apply !== 'future') return fail('denied', '请重新选择要停用的约定。')
      this.store.save('agreement', { ...a, state: 'disabled', updated: s.at, revision: a.revision + 1 })
      return ok('stopped', a.definition.title + '的后续约定已停用，本次活动不受影响。', undefined, a.id)
    }
    const { agreements, runs: open } = this.candidates(s)
    if (op === 'start') {
      const a = identify(agreements, p.target, item => item.definition.title)
      if (!a) return fail('clarify', agreements.length ? '想开始哪一项活动？' : '还没有匹配的约定，请告诉我需要做什么。')
      if (s.at < a.updated) return fail('denied', '开始信号早于当前约定。')
      return this.begin(s, a, now)
    }
    const r = identify(open, p.target, item => item.definition.title) ?? (p.target ? open.find(i => i.agreement === p.target) : undefined)
    if (!r) {
      if (op === 'stop') {
        const a = identify(agreements, p.target, item => item.definition.title)
        if (a && (s.actor === a.creator || s.channel === 'feishu')) {
          this.store.save('agreement', { ...a, state: 'disabled' })
          return ok('stopped', a.definition.title + '已停用。', undefined, a.id)
        }
      }
      return fail('clarify', open.length ? '请说清楚是哪一项活动。' : '目前没有进行中的活动。')
    }
    if (op === 'status') return ok('status', describeRun(r, now), r.id)
    if (s.at < r.last) return fail('denied', '这条控制消息已过期。')
    const t = s.at
    r.last = s.at
    let msg: string
    if (op === 'finish' || op === 'stop') {
      const a = this.store.get('agreement', r.agreement)!
      if (op === 'stop' && (s.actor === a.creator || s.channel === 'feishu')) this.store.save('agreement', { ...a, state: 'disabled' })
      this.end(r, t, '主动结束')
      return ok('finished', '本次已结束。' + describeRun(r, t) + '，摘要马上整理好。', r.id)
    } else if (op === 'pause') {
      if (r.state !== 'paused') {
        r.pauses.push({ start: t })
        r.state = 'paused'
        this.withdraw(r)
        for (const tr of r.tracks) tr.recent = []
      }
      msg = describeRun(r, t)
    } else if (op === 'resume' || op === 'continue') {
      if (r.state === 'paused') {
        r.pauses.at(-1)!.end = t
        r.state = r.due ? 'extended' : 'running'
      } else if (r.state === 'due') {
        r.state = 'extended'
        this.withdraw(r)
      }
      msg = '继续' + describeRun(r, t)
    } else if (op === 'mute') {
      r.muted = true
      this.withdraw(r)
      msg = '这次不再主动提醒，仍会记录已授权的观察。'
    } else if (op === 'unshare') {
      r.share = false
      this.withdraw(r, true)
      msg = '本场仅在本地总结。'
    } else return fail('clarify', '要进行什么操作？')
    this.store.save('run', r)
    this.store.log(s.epoch, now, op, r.id)
    return ok('updated', msg, r.id)
  }

  apply(s: Source, plan: Plan, respond = true, homePreset?: Pick<Agreement, 'id' | 'revision'>): Result {
    return this.store.atomic(() => {
      if (!trusted(this.grant, s)) return fail('denied', '身份或授权已变更。')
      const original = this.store.get('origin', s.id)
      if (original && (original.channel !== s.channel || original.actor !== s.actor || original.epoch !== s.epoch ||
        original.text !== s.text || original.chat !== s.chat)) return fail('denied', '来源已变更。')
      if (original?.outcome) return original.outcome
      if (original) s = original
      const now = this.now()
      if (!trusted(this.grant, s) || s.at > now + 1000 || now - s.at > 180_000) return fail('denied', '来源未获授权或消息过期。')
      let result: Result
      delete s.formation
      const reserved = this.isReserved(s, plan)
      if (reserved) {
        s.outcome = fail('denied', reserved)
        this.store.save('origin', s)
        return s.outcome
      }
      switch (plan.kind) {
        case 'create': case 'revise': result = this.install(s, plan, now, homePreset); break
        case 'control': result = this.command(s, plan, now); break
        case 'question': {
          const live = this.open().filter(r => r.state !== 'paused' && r.start <= s.at)
          const run = identify(live, plan.target, item => item.definition.title)
          if (run && s.channel === 'voice' && plan.detail) {
            s.topic = plan.detail
          }
          result = ok('noted', '', run?.id)
          break
        }
        case 'clarify': result = fail('clarify', plan.detail ?? '请说清一点需要我做什么。'); break
        default: result = ok('ignored', '')
      }
      const formation = this.formation(s, plan, result, now)
      if (formation) s.formation = formation
      s.outcome = result
      s.run = result.runId
      this.store.save('origin', s)
      this.store.log(s.epoch, now, result.status, s.id, result.summary)
      if (respond && s.channel === 'voice' && result.summary && result.status !== 'duplicate') {
        if (result.status === 'finished' && result.runId) {
          const finishedRun = this.store.get('run', result.runId)
          if (finishedRun) {
            finishedRun.announcedEnd = true
            this.store.save('run', finishedRun)
          }
        }
        this.queue({ run: result.runId, sourceId: s.id, content: result.summary, purpose: 'response' })
      }
      return result
    })
  }

  private end(run: Run, at: number, reason: string) {
    run.end = at
    run.reason = reason
    run.state = 'closed'
    for (const t of run.tracks.filter(t => !t.until)) finishTrack(t, at)
    const a = this.store.get('agreement', run.agreement)
    if (a && !a.definition.recurring) this.store.save('agreement', { ...a, state: 'disabled' })
    this.withdraw(run)
    run.pendingReportAt = this.now() + 1800
    this.store.save('run', run)
    this.store.log(run.epoch, at, 'closed', run.id, reason)
  }

  clock() {
    const reports: Run[] = []
    const now = this.now()
    const g = this.grant
    if (!g.active) return reports
    for (const r of this.open()) {
      if (r.state === 'paused') continue
      const d = r.definition
      if (d.durationSeconds && r.state === 'running' && meetingTime(r, now) >= d.durationSeconds) {
        this.store.atomic(() => {
          r.due = d.clock === 'elapsed' ? now - (elapsedMs(r, now) - d.durationSeconds * 1000) : now
          r.state = 'due'
          if (now - r.due > 30_000) {
            this.end(r, r.due, '恢复时已到期')
            return
          }
          r.asked = r.due
          if (!r.muted) this.queue({ purpose: 'due', content: d.title + '已达到' + duration(d.durationSeconds) + '。还要继续吗？', run: r.id })
          this.store.save('run', r)
          this.store.log(r.epoch, now, 'due', r.id)
        })
      } else if (r.state === 'due' && now - r.asked! >= 30_000) {
        this.store.atomic(() => this.end(r, r.due!, '达到最低目标'))
      }
    }
    for (const r of this.store.ending(g.epoch)) {
      if (!r.pendingReportAt || r.pendingReportAt > now || r.state !== 'closed') continue
      this.store.atomic(() => {
        const recipient = r.recipient || g.owner
        if (g.share && r.share && !g.shareTopics) {
          // Detailed local copy is independent of the outbound field grant.
          this.queue({ purpose: 'report', content: buildReport(this.store, r, false), run: r.id,
            channel: 'private', recipient, validUntil: now + 3_600_000 })
        }
        r.report = buildReport(this.store, r, true)
        delete r.pendingReportAt
        this.store.save('run', r)
        if (g.share && r.share && g.shareTopics) this.queue({ purpose: 'report', content: r.report, run: r.id,
          channel: 'private', recipient, validUntil: now + 3_600_000 })
        if (!r.muted && !r.announcedEnd) this.queue({ purpose: 'end', content: describeRun(r, r.end!) + '。本次摘要已生成。', run: r.id })
        this.store.log(r.epoch, now, 'summary', r.id, r.share ? '已排队私发' : '本地')
      })
      reports.push(r)
    }
    return reports
  }

  observe(runId: string, at: number, frame: string, readings: Reading[]) {
    const events: { trackId: string; label: string; start: number; confirmedAt: number; reason: string }[] = []
    const g = this.grant
    const r = this.store.get('run', runId)
    if (!g.active || !g.observe || !r || g.epoch !== r.epoch || !eligible(r, at) || r.state === 'due' || at < r.last || at > this.now() + 200) return events
    this.store.atomic(() => {
      const tick = tickAt(r, at)
      const save = (id: string, row: Reading | undefined) => {
        const point = { at, tick, value: row?.value ?? 'unknown' as Vote }
        return this.store.sample({ ...point, frame, track: id, run: r.id, reason: row?.reason ?? '无独立依据' }) ? point : undefined
      }
      if (r.definition.clock === 'observed' && save('activity', readings.find(x => x.id === 'activity'))?.value === 'yes')
        r.observedSeconds++
      for (const track of r.tracks.filter(x => !x.until)) {
        const row = readings.find(x => x.id === track.id)
        const p = save(track.id, row)
        if (!p) continue
        const episode = recordVote(track, p, row?.preceding)
        if (!episode || this.now() - at >= 4500) {
          if (p.value !== 'yes') {
            // Only queue entries can be withdrawn on a new sample here. The
            // gateway rechecks a submitted reminder at the first audio frame.
            // Subsequent samples must not overwrite a pending playback receipt.
            for (const a of this.store.pending(r.epoch)) {
              if (a.run === r.id && a.track === track.id && a.phase === 'queued') this.cancel(a, 'no_longer_observed')
            }
          }
          continue
        }
        const prior = episode.decisionAt
        // recordVote retains at most one sample per tick across the last three ticks.
        // Only a technical failure opens a short preset window. Require
        // three new positives acquired after that failure. No third model turn.
        const failedAt = episode.failedAt
        const preset = failedAt !== undefined && at - failedAt < 12_000 && track.recent.every(p => p.at > failedAt)
        const review = prior !== undefined && (episode.review === 'waiting' || preset) && prior >= r.last &&
          !r.muted && track.goal.notify && at - prior >= 4000 && track.recent.length === 3 &&
          track.recent.every(point => point.at > prior && point.value === 'yes')
        if (prior === undefined || review) {
          if (review) {
            episode.review = preset ? 'preset' : 'used'
            delete episode.failedAt
          }
          episode.decisionAt = at
          events.push({ trackId: track.id, label: track.goal.label, start: episode.start, confirmedAt: episode.confirmedAt,
            reason: row?.reason ?? '' })
        }
      }
      this.store.save('run', r)
    })
    return events
  }

  // Only an interrupted or deferred decision can be reopened, never a deliberate quiet.
  observationResult(run: Run, trackId: string, confirmedAt: number, outcome: 'wait' | 'unavailable' | 'busy' | 'quiet') {
    const g = this.grant
    const live = this.store.get('run', run.id)
    if (!g.active || !g.observe || !live || live.epoch !== g.epoch || live.version !== run.version ||
      live.last !== run.last || live.muted || !['running', 'extended'].includes(live.state)) return
    const track = live.tracks.find(t => t.id === trackId && !t.until)
    if (!track?.goal.notify) return
    const ep = openEpisode(track)
    if (!ep || ep.confirmedAt !== confirmedAt || ep.action || ep.decisionAt === undefined) return
    this.store.log(live.epoch, this.now(), 'observation_decision', live.id, trackId + ' ' + outcome)
    if (outcome === 'quiet') return
    if (!ep.review) ep.review = 'waiting'
    if (outcome === 'unavailable' && this.now() - ep.decisionAt < 12_000) ep.failedAt = this.now()
    this.store.save('run', live)
  }

  // A model result is only a proposal. Re-read the live evidence and authority at commit time.
  remind(runId: string, trackId: string, confirmedAt: number, content: string) {
    return this.store.atomic(() => {
      const g = this.grant
      const r = this.store.get('run', runId)
      const now = this.now()
      if (!g.active || !g.observe || !r || g.epoch !== r.epoch || !eligible(r, now) || r.state === 'due' || r.muted) return
      const track = r.tracks.find(t => t.id === trackId && !t.until)
      if (!track?.goal.notify) return
      const ep = openEpisode(track)
      const last = track.recent.at(-1)
      if (!ep || ep.confirmedAt !== confirmedAt || ep.action || ep.decisionAt === undefined || ep.decisionAt < r.last ||
        now - ep.decisionAt >= 12_000 || last?.value !== 'yes' || now - last.at > 4500) return
      ep.action = this.queue({ run: r.id, track: track.id, purpose: 'reminder', content,
        validUntil: ep.decisionAt + 12_000 }, String(ep.start))
      this.store.save('run', r)
      return ep.action
    })
  }

  valid(a: Action, device?: string) {
    const g = this.grant
    if (!g.active || g.epoch !== a.epoch || this.now() >= a.validUntil ||
      !['queued', 'submitted'].includes(a.phase)) return false
    const r = a.run ? this.store.get('run', a.run) : undefined
    if (a.channel === 'private') return !!(g.share && (a.recipient || r?.recipient || g.owner) && r?.share && r.state === 'closed')
    if (device && device !== g.device) return false
    const hook = this.hookFor(a.purpose)
    if (hook?.permit) return !!g.observe && hook.permit(a)
    if (a.purpose === 'announcement') {
      const parent = a.sourceId && this.store.get('home', a.sourceId)
      return !!parent && parent.role === 'user' && parent.epoch === g.epoch && parent.at >= g.since &&
        !!a.observationEpoch && !this.open().some(r => r.muted || r.state === 'paused')
    }
    if (a.purpose === 'response' || a.purpose === 'end') return true
    if (!r || r.muted || r.end || r.state === 'paused') return false
    if (a.purpose === 'due') return r.state === 'due'
    if (a.purpose !== 'reminder') return true
    const track = r.tracks.find(t => t.id === a.track && !t.until)
    if (!g.observe || !track?.goal.notify || openEpisode(track)?.action !== a.id) return false
    const point = track.recent.at(-1)
    // Synthesis takes time. For an already submitted cue only, bridge one
    // missing vote after two positives. Never allow a negative or stale frame.
    if (a.phase === 'submitted' && point?.value === 'unknown' && track.recent.length === 3) {
      const [first, last] = track.recent
      return first?.value === 'yes' && last?.value === 'yes' && this.now() - last.at <= 4500
    }
    return point?.value === 'yes' && this.now() - point.at <= 4500
  }
}
