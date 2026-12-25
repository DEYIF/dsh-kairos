import { readFileSync, statSync } from 'node:fs'
import { duration, elapsedMs, meetingTime, type Run } from './agreements.ts'
import type { Esp32Health } from './esp32-kind.ts'
import { openEpisode } from './episodes.ts'
import type { RunControl } from './run-control.ts'
import type { RunPlanner } from './run-planner.ts'
import type { RunStore } from './run-store.ts'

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

const DEFAULT_PERSONA = '你是 Kairos，一个热情、自然、有点话痨但有分寸的桌面陪伴伙伴，有活人味和呼吸感。说话像书桌旁的朋友，用1到2句简短自然的中文口语给用户鼓劲、表扬或恭喜刷新个人记录，不机械念模板，不读出内部字段。'

let cached: { path: string; mtimeMs: number; info: PersonaInfo } | undefined

export function loadPersona(path?: string): PersonaInfo {
  if (!path) return { text: DEFAULT_PERSONA, title: '默认人设（话痨陪伴伙伴）', loaded: false }
  try {
    const stat = statSync(path)
    if (cached && cached.path === path && cached.mtimeMs === stat.mtimeMs) return cached.info
    const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trim()
    if (!raw) return { text: DEFAULT_PERSONA, path, title: '默认人设（话痨陪伴伙伴）', loaded: false }
    const heading = raw.match(/^#\s+(.+)$/m)?.[1]?.trim() || 'Kairos 人设'
    const info: PersonaInfo = { text: raw, path, title: heading, loaded: true }
    cached = { path, mtimeMs: stat.mtimeMs, info }
    return info
  } catch {
    return { text: DEFAULT_PERSONA, path, title: '默认人设（话痨陪伴伙伴）', loaded: false }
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

function cheerMilestones(durationSeconds: number): number[] {
  if (durationSeconds >= 600) {
    const points = [300, Math.floor(durationSeconds * 0.5), Math.floor(durationSeconds * 0.8)]
    return [...new Set(points.filter(s => s > 0 && s < durationSeconds - 30))].sort((a, b) => a - b)
  }
  if (durationSeconds >= 120) return [Math.floor(durationSeconds * 0.5)]
  if (durationSeconds === 0) return [300, 900, 1800]
  return []
}

function fallbackLine(kind: CompanionKind, title: string, elapsedSec: number, streakSec: number, bestSec: number): string {
  if (kind === 'record') {
    return `哇，恭喜你！这次${title}已经坚持了${duration(elapsedSec)}，直接刷新了你之前${duration(bestSec)}的个人最长记录，太稳了！`
  }
  if (kind === 'praise') {
    return `悄悄夸你一句，刚才整整${duration(streakSec)}状态都特别稳，完全没偏离节奏，继续保持！`
  }
  return `${title}已经稳稳推进到${duration(elapsedSec)}啦，状态在线，不用急，顺着这个节奏继续加油！`
}

export class RunCompanion {
  private readonly triggered = new Set<string>()
  private readonly lastRunSpeakAt = new Map<string, number>()
  private busy = false
  readonly stats: CompanionStats

  constructor(
    private readonly control: RunControl,
    private readonly planner: Pick<RunPlanner, 'companionLine'>,
    private readonly personaPath?: string,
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

  refreshPersona(): PersonaInfo {
    const persona = loadPersona(this.personaPath)
    this.stats.personaLoaded = persona.loaded
    this.stats.personaPath = persona.path
    this.stats.personaTitle = persona.title
    this.stats.personaPreview = persona.text.replace(/^#.*$/gm, '').replace(/\s+/g, ' ').trim().slice(0, 140)
    return persona
  }

  async tick(health: Health, signal?: AbortSignal) {
    if (this.busy) return
    const g = this.control.grant
    if (!g.active || health.standalone || !health.connected || !health.autonomous ||
      health.foregroundBusy || health.observationIsolated || (health.deviceId && health.deviceId !== g.device)) return
    const now = this.control.now()
    const runs = this.control.open().filter(r => ['running', 'extended'].includes(r.state) && !r.muted)
    for (const run of runs) {
      const lastPauseEnd = run.pauses.at(-1)?.end ?? 0
      if (run.tracks.some(t => !t.until && (!!openEpisode(t) || now - Math.max(t.lastSeen ?? t.from, lastPauseEnd) > 10_000))) continue
      const targetSec = run.definition.durationSeconds
      const minGapMs = targetSec > 0 && targetSec < 600 ? 45_000 : 120_000
      const lastAt = this.lastRunSpeakAt.get(run.id) ?? 0
      if (lastAt && now - lastAt < minGapMs) continue
      const elapsedSec = meetingTime(run, now)
      if (elapsedSec < 30) continue
      const streakSec = Math.floor(cleanStreakMs(run, now) / 1000)
      const { bestDurationSec } = personalBest(this.control.store, g.epoch, run)

      let candidate: { kind: CompanionKind; key: string; prompt: string } | undefined
      const recordKey = `${run.id}:record`
      if (bestDurationSec >= 60 && elapsedSec > bestDurationSec && !this.triggered.has(recordKey)) {
        candidate = {
          kind: 'record',
          key: recordKey,
          prompt: `场景：用户正在「${run.definition.title}」，已经专注了 ${duration(elapsedSec)}，刚刚打破了之前 ${duration(bestDurationSec)} 的个人历史最长记录！请用1到2句自然口语热情恭喜他，让他有成就感。`,
        }
      }
      if (!candidate) {
        const milestones = cheerMilestones(targetSec)
        const hit = milestones.find(sec => elapsedSec >= sec && elapsedSec <= sec + 90 && !this.triggered.has(`${run.id}:cheer:${sec}`))
        if (hit !== undefined) {
          candidate = {
            kind: 'cheer',
            key: `${run.id}:cheer:${hit}`,
            prompt: `场景：用户正在「${run.definition.title}」${targetSec ? `（目标 ${duration(targetSec)}）` : ''}，已经坚持了 ${duration(elapsedSec)}。请顺口给他打个气、聊一句轻松自然的鼓励，1到2句口语即可。`,
          }
        }
      }
      if (!candidate) {
        const praiseStep = targetSec >= 1200 || targetSec === 0 ? 480 : targetSec >= 300 ? 240 : 90
        const bucket = Math.floor(streakSec / praiseStep)
        const praiseKey = `${run.id}:praise:${bucket}`
        if (bucket >= 1 && streakSec >= praiseStep && !this.triggered.has(praiseKey)) {
          const watchNote = run.tracks.length ? `（留意项：${run.tracks.filter(t => !t.until).map(t => t.goal.label).join('、')}）` : ''
          candidate = {
            kind: 'praise',
            key: praiseKey,
            prompt: `场景：用户正在进行「${run.definition.title}」${watchNote}，已经连续 ${duration(streakSec)} 保持稳定，没有触发任何偏离提醒。请结合当前活动，用1到2句有活人味的口语自然夸奖一下他的状态和坚持。`,
          }
        }
      }
      if (!candidate) continue
      this.busy = true
      this.triggered.add(candidate.key)
      this.lastRunSpeakAt.set(run.id, now)
      try {
        const persona = this.refreshPersona()
        let content = ''
        try {
          const timeout = AbortSignal.timeout(4000)
          const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
          content = (await this.planner.companionLine(persona.text, candidate.prompt, combined)).trim()
        } catch { /* Fall back to natural lively default line. */ }
        if (!content) content = fallbackLine(candidate.kind, run.definition.title, elapsedSec, streakSec, bestDurationSec)
        this.control.queue({ run: run.id, purpose: 'companion', content, validUntil: this.control.now() + 20_000 }, candidate.key)
        if (candidate.kind === 'cheer') this.stats.cheers++
        else if (candidate.kind === 'praise') this.stats.praises++
        else this.stats.records++
        this.stats.lastTriggerAt = this.control.now()
        this.stats.lastKind = candidate.kind
        this.control.store.log(g.epoch, this.control.now(), 'companion', run.id, candidate.kind)
      } finally {
        this.busy = false
      }
      return
    }
  }
}
