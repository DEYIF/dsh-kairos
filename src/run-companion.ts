import { promptText } from './prompt-text.ts'
import { readFileSync, statSync } from 'node:fs'
import { readHomeProfile } from '../scripts/home/preference.mjs'
import { meetingTime, type Run } from './agreements.ts'
import type { Esp32Health, Esp32MemoryFrame } from './esp32-kind.ts'
import { openEpisode } from './episodes.ts'
import type { RunControl } from './run-control.ts'
import type { VisionEpisode } from './run-vision.ts'
import type { RunStore } from './run-store.ts'

export interface ActivityEvent {
  runId: string
  epoch: number
  kind: 'milestone' | 'observation' | 'report'
  packet: unknown
  valid: () => boolean
  signal: AbortSignal
  goal?: { condition: string; label: string }
  frames?: readonly Esp32MemoryFrame[]
}
export type ActivityDecision = { action: 'quiet' | 'wait' | 'unavailable' | 'speak' | 'report'; text?: string }
export interface ActivityDecider {
  decide(event: ActivityEvent): Promise<ActivityDecision>
}

export type CompanionKind = 'record' | 'cheer' | 'praise'
type Health = Esp32Health & { standalone?: boolean }

export interface PersonaInfo {
  text: string
  path?: string
  title: string
  loaded: boolean
}

export interface CompanionStats {
  personaLoaded: boolean
  personaPath?: string
  personaTitle: string
  personaPreview: string
  cheers: number
  praises: number
  records: number
  lastTriggerAt?: number
  lastKind?: CompanionKind
}


let cached: { path: string; mtimeMs: number; info: PersonaInfo } | undefined

export function loadPersona(path?: string): PersonaInfo {
  if (!path) return { text: promptText('persona-default'), title: '默认人设（话痨陪伴伙伴）', loaded: false }
  try {
    const stat = statSync(path)
    if (cached && cached.path === path && cached.mtimeMs === stat.mtimeMs) return cached.info
    const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trim()
    if (!raw) return { text: promptText('persona-default'), path, title: '默认人设（话痨陪伴伙伴）', loaded: false }
    const heading = raw.match(/^#\s+(.+)$/m)?.[1]?.trim() || 'Kairos 人设'
    const info: PersonaInfo = { text: raw, path, title: heading, loaded: true }
    cached = { path, mtimeMs: stat.mtimeMs, info }
    return info
  } catch {
    return { text: promptText('persona-default'), path, title: '默认人设（话痨陪伴伙伴）', loaded: false }
  }
}

export function cleanStreakMs(run: Run, now: number): number {
  let latestDistraction = run.start
  for (const track of run.tracks) {
    for (const ep of track.episodes) {
      if (!ep.end) return 0
      if (ep.end > latestDistraction) latestDistraction = ep.end
    }
  }
  const end = Math.min(now, run.end ?? now)
  if (end <= latestDistraction) return 0
  const paused = run.pauses.reduce((sum, p) => {
    const pStart = Math.max(p.start, latestDistraction)
    const pEnd = Math.min(p.end ?? end, end)
    return sum + Math.max(0, pEnd - pStart)
  }, 0)
  return Math.max(0, end - latestDistraction - paused)
}

export function personalBest(store: RunStore, epoch: number, run: Run): { bestDurationSec: number; bestCleanStreakSec: number } {
  const closed = store.list('run', epoch, 200).filter(r => r.id !== run.id && r.state === 'closed' && r.end)
  const sameTitle = closed.filter(r => r.definition.title === run.definition.title)
  const pool = sameTitle.length ? sameTitle : closed
  let bestDurationSec = 0
  let bestCleanStreakSec = 0
  for (const prior of pool) {
    const dur = meetingTime(prior, prior.end!)
    if (dur > bestDurationSec) bestDurationSec = dur
    const streak = Math.floor(cleanStreakMs(prior, prior.end!) / 1000)
    if (streak > bestCleanStreakSec) bestCleanStreakSec = streak
  }
  return { bestDurationSec, bestCleanStreakSec }
}

export function cheerMilestones(durationSeconds: number): number[] {
  if (durationSeconds >= 600) {
    const points = [300, Math.floor(durationSeconds * 0.5), Math.floor(durationSeconds * 0.8)]
    return [...new Set(points.filter(s => s > 0 && s < durationSeconds - 30))].sort((a, b) => a - b)
  }
  if (durationSeconds >= 120) return [Math.floor(durationSeconds * 0.5)]
  if (durationSeconds === 0) return [300, 900, 1800]
  return []
}

function available(h: Health | undefined, device: string) {
  return h && !h.standalone && h.connected && h.autonomous && !h.foregroundBusy &&
    !h.observationIsolated && (!h.deviceId || h.deviceId === device)
}

function safeText(text: string | undefined, limit: number) {
  return text?.trim() && text.length <= limit && !/[<>\u0000-\u001f]|(?:ou_|oc_|cli_)\w+|https?:\/\//i.test(text) ? text.trim() : undefined
}

export class RunCompanion {
  private readonly triggered = new Set<string>()
  private readonly lastRunSpeakAt = new Map<string, number>()
  private busy = false
  readonly stats: CompanionStats

  constructor(
    private readonly control: RunControl,
    private readonly worker: ActivityDecider,
    private readonly personaPath?: string,
    private readonly homeRoot?: string,
    private readonly health?: () => Health | undefined,
  ) {
    const persona = loadPersona(personaPath)
    this.stats = {
      personaLoaded: persona.loaded,
      personaPath: persona.path,
      personaTitle: persona.title,
      personaPreview: persona.text.replace(/^#.*$/gm, '').replace(/\s+/g, ' ').trim().slice(0, 140),
      cheers: 0,
      praises: 0,
      records: 0,
    }
  }

  nextCheer(run: Run, now: number) {
    const elapsed = meetingTime(run, now)
    return cheerMilestones(run.definition.durationSeconds)
      .find(sec => sec > elapsed && !this.triggered.has(`${run.id}:cheer:${sec}`))
  }

  refreshPersona(): PersonaInfo {
    const persona = loadPersona(this.personaPath)
    this.stats.personaLoaded = persona.loaded
    this.stats.personaPath = persona.path
    this.stats.personaTitle = persona.title
    this.stats.personaPreview = persona.text.replace(/^#.*$/gm, '').replace(/\s+/g, ' ').trim().slice(0, 140)
    return persona
  }

  private context(run: Run, reminderTrack?: string) {
    const { store, grant } = this.control
    const recentVoice = store.list('origin', run.epoch, 32)
      .filter(s => s.channel === 'voice' && s.actor === grant.device && s.at >= run.start &&
        s.at <= (run.end ?? this.control.now()) && (!s.run || s.run === run.id))
      .slice(0, 4).reverse().map(s => ({ text: s.text.slice(0, 200), answer: s.answer?.slice(0, 200) }))
    const played = store.related('action', run.id).filter(a => a.result === 'played' &&
      (!reminderTrack || (a.purpose === 'reminder' && a.track === reminderTrack))).slice(-3)
      .map(a => ({ secondsAgo: Math.floor((this.control.now() - a.at) / 1000), text: a.content.slice(0, 160) }))
    return { title: run.definition.title, targetSec: run.definition.durationSeconds, elapsedSec: meetingTime(run, run.end ?? this.control.now()),
      recentVoice, played, persona: this.refreshPersona().text.slice(0, 3000),
      style: this.homeRoot ? readHomeProfile(this.homeRoot, grant.device) : undefined }
  }

  private async propose(run: Run, event: Pick<ActivityEvent, 'kind' | 'packet' | 'frames' | 'goal'>,
    check: (live: Run) => boolean, signal?: AbortSignal): Promise<ActivityDecision> {
    const timeout = AbortSignal.timeout(event.kind === 'report' ? 20_000 : event.kind === 'observation' ? 6000 : 9000)
    const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout
    const valid = () => {
      if (deadline.aborted || (this.health && !this.health())) return false
      const g = this.control.grant
      if (!g.active || run.epoch !== g.epoch) return false
      const live = this.control.store.get('run', run.id)
      return !!live && live.version === run.version && live.last === run.last && check(live)
    }
    const unavailable = { action: 'unavailable' } as const
    if (!valid()) return unavailable
    try {
      const decision = await this.worker.decide({ ...event, runId: run.id, epoch: run.epoch, signal: deadline, valid })
      if (decision.action === 'quiet' || decision.action === 'wait') return { action: decision.action }
      if (!valid() || decision.action === 'unavailable') return unavailable
      const report = event.kind === 'report'
      const text = safeText(decision.text, report ? 480 : 140)
      return text && decision.action === (report ? 'report' : 'speak') ? { action: decision.action, text } : { action: 'quiet' }
    } catch { return unavailable }
    finally {
      if (event.kind === 'observation' && timeout.aborted && !signal?.aborted && this.control.grant.epoch === run.epoch)
        this.control.store.log(run.epoch, this.control.now(), 'observation_timeout', run.id)
    }
  }

  // Never speak from the cached trigger alone. A preset is a last resort for
  // a failed handoff, with three consecutive independent positives required.
  private preset(run: Run, trackId: string, confirmedAt: number) {
    const { grant, store } = this.control
    if (!grant.active || !grant.observe || grant.epoch !== run.epoch ||
      (this.health && !available(this.health(), grant.device))) return
    const live = store.get('run', run.id)
    if (!live || live.version !== run.version || live.last !== run.last || live.muted ||
      !['running', 'extended'].includes(live.state)) return
    const track = live.tracks.find(t => t.id === trackId && !t.until)
    if (!track?.goal.notify || track.recent.length !== 3 || !track.recent.every(p => p.value === 'yes')) return
    const ep = openEpisode(track)
    const text = safeText(track.goal.reminder, 100)
    const now = this.control.now()
    if (!text || !ep || ep.confirmedAt !== confirmedAt || (ep.uncertain && track.goal.thresholdSeconds) ||
      store.related('action', run.id).some(a => a.track === trackId && a.purpose === 'reminder' &&
        a.result === 'played' && now - a.updated < 60_000)) return
    if (!this.control.remind(run.id, trackId, confirmedAt, text)) return
    store.log(run.epoch, now, 'observation_preset', run.id, trackId + (ep.review === 'preset' ? ' recovered' : ' unavailable'))
    return true
  }

  async observation(event: VisionEpisode, signal?: AbortSignal) {
    const { runId, trackId, confirmedAt, frames } = event
    const run = this.control.store.get('run', runId)
    const track = run?.tracks.find(t => t.id === trackId && !t.until)
    if (!run || !track || signal?.aborted) return
    const ep = openEpisode(track)
    if (!ep || ep.confirmedAt !== confirmedAt || ep.decisionAt === undefined || ep.action) return
    const canSpeak = !run.muted && track.goal.notify
    if (ep.review === 'preset') {
      if (!this.preset(run, trackId, confirmedAt)) this.control.store.log(run.epoch, this.control.now(),
        'observation_preset', run.id, trackId + ' suppressed')
      return
    }
    const decision = await this.propose(run, {
      kind: 'observation', frames, goal: { label: track.goal.label, condition: track.goal.condition },
      packet: { ...this.context(run, trackId), goal: track.goal, reason: event.reason.slice(0, 240), canSpeak,
        confirmed: true, repeated: ep.review === 'used', recentHits: track.recent.filter(p => p.value === 'yes').length,
        durationSec: Math.floor((ep.decisionAt - event.start) / 1000), uncertain: !!ep.uncertain },
    }, live => {
      const current = live.tracks.find(t => t.id === trackId && !t.until)
      // A transient missing frame must not revoke the Worker's ability to
      // finish verifying the original evidence or to explicitly choose quiet.
      // RunControl.remind still requires a fresh, positive latest sample.
      const active = current && openEpisode(current)
      return this.control.grant.observe && !live.end && ['running', 'extended'].includes(live.state) &&
        active?.confirmedAt === confirmedAt && active.decisionAt === ep.decisionAt && !active.action
    }, signal)
    if (!canSpeak || signal?.aborted) return
    if (decision.action === 'speak' && decision.text) {
      if (this.health && !available(this.health(), this.control.grant.device))
        return this.control.observationResult(run, trackId, confirmedAt, 'busy')
      if (this.control.remind(runId, trackId, confirmedAt, decision.text)) return
    }
    if (decision.action === 'unavailable' && this.preset(run, trackId, confirmedAt)) return
    this.control.observationResult(run, trackId, confirmedAt,
      decision.action === 'quiet' || decision.action === 'wait' ? decision.action : 'unavailable')
  }

  async report(run: Run, signal?: AbortSignal) {
    if (!run.report) return
    const { text } = await this.propose(run, { kind: 'report', packet: { title: run.definition.title, facts: run.report } },
      live => live.state === 'closed' && live.report === run.report && live.end === run.end, signal)
    // The private delivery already owns its independently permission-filtered copy.
    if (text) {
      const current = this.control.store.get('run', run.id)
      if (current?.state === 'closed' && current.report === run.report && current.epoch === this.control.grant.epoch)
        this.control.store.save('run', { ...current, report: current.report + '\nKairos 回顾 · ' + text })
    }
  }

  async tick(health: Health, signal?: AbortSignal) {
    if (this.busy || signal?.aborted) return
    const g = this.control.grant
    if (!g.active || !available(health, g.device)) return
    const now = this.control.now()
    for (const run of this.control.open()) {
      const clear = (r: Run) => !r.muted && ['running', 'extended'].includes(r.state) &&
        !r.tracks.some(t => !t.until && (openEpisode(t) ||
          this.control.now() - Math.max(t.lastSeen ?? t.from, r.pauses.at(-1)?.end ?? 0) > 10_000))
      if (!clear(run)) continue
      const target = run.definition.durationSeconds
      const elapsed = meetingTime(run, now)
      if (elapsed < 30 || now - (this.lastRunSpeakAt.get(run.id) ?? -Infinity) < (target && target < 600 ? 45_000 : 120_000)) continue
      const streakSec = Math.floor(cleanStreakMs(run, now) / 1000)
      const { bestDurationSec } = personalBest(this.control.store, g.epoch, run)
      const bucket = Math.floor(streakSec / (target >= 1200 || !target ? 480 : target >= 300 ? 240 : 90))
      const events: [CompanionKind, number][] = []
      if (bestDurationSec >= 60 && elapsed > bestDurationSec) events.push(['record', 0])
      for (const sec of cheerMilestones(target)) if (elapsed >= sec && elapsed <= sec + 90) events.push(['cheer', sec])
      if (bucket) events.push(['praise', bucket])
      const hit = events.find(([kind, n]) => !this.triggered.has([run.id, kind, n].join(':')))
      if (!hit) continue
      const [kind] = hit
      const key = [run.id, ...hit].join(':')
      this.busy = true
      this.triggered.add(key)
      this.lastRunSpeakAt.set(run.id, now)
      try {
        const { text: content } = await this.propose(run, { kind: 'milestone',
          packet: { ...this.context(run), kind, streakSec, bestDurationSec, canSpeak: true } },
        live => clear(live) && !!available(this.health ? this.health() : health, g.device), signal)
        if (!content) return
        this.control.queue({ run: run.id, purpose: 'companion', content, validUntil: this.control.now() + 20_000 }, key)
        this.stats[({ cheer: 'cheers', praise: 'praises', record: 'records' } as const)[kind]]++
        this.stats.lastTriggerAt = this.control.now()
        this.stats.lastKind = kind
        this.control.store.log(g.epoch, this.control.now(), 'companion', run.id, kind)
      } finally { this.busy = false }
      return
    }
  }
}
