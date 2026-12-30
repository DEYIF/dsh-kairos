import type { Vote } from '../agreements.ts'
import type { Esp32Health } from '../esp32-kind.ts'
import type { Behavior, Cue, Persona, Settings, Stage } from './settings.ts'

export type Device = Esp32Health & { videoDisabled?: boolean; standalone?: boolean; omniReady?: boolean; frameAt?: string; studyVersion?: string }
export type Dataset = 'home' | 'special' | 'A' | 'B'
export type Scope = { id: string; epoch: number; device: string; updated: number; dataset: Dataset; chat?: string }
export type Display = { v: number; settings: Settings; style: Persona; guide: string }
export type Clue = { id: string; at: number; from: 'home' | 'feishu'; text: string }
export type Service = Display & {
  id: string; epoch: number; device: string; dataset: Dataset; updated: number; at: number; enabled: boolean
  live?: string; clues: Clue[]; last?: Display
  recentWelcomes?: string[]
  fence: number; waitingSince?: number; awaySince?: number; unclearSince?: number
  stamp?: number; lastValid?: number; evidence?: Vote; measuredAt?: number; view?: Frame
  lastSpoken?: number; lastKind?: Partial<Record<Behavior, number>>; connected?: string
}
export type Frame = {
  seat: Vote; reason: string; phone: Vote; posture: Vote; idle: Vote
  details?: Partial<Record<Behavior, string>>
}
export type EpisodeState = { since?: number; normal?: number; latched?: boolean; hit?: string }
export type StudyRun = Display & {
  id: string; epoch: number; service: string; start: number; end?: number; reason?: string; method: 'auto' | 'parent'
  pause?: 'away' | 'parent'; pauses: { start: number; end?: number; by: 'away' | 'parent' }[]
  present: number; away: number; leaves: number; lastCoverage?: number
  stages: Partial<Record<Stage | 'welcome', number>>
  tracks: Partial<Record<Behavior, EpisodeState>>
  versions: { at: number; version: number; fields: string[] }[]
  focus?: { id: string; practice: boolean; since: number }
  pending?: { style: Partial<Persona>; version: number }
  lastTurn?: number; workingUntil?: number; lastLeave?: number
}
export type EventKind = Cue | 'note' | 'practice' | 'announcement' | 'photo' | 'pause' | 'resume' | 'feedback' | 'version' | 'close' | 'view' | 'leave'
export type StudyEvent = {
  id: string; epoch: number; run: string; service: string; at: number; kind: EventKind; body: string
  start?: number; decided?: number; deadline?: number; reason?: string; image?: string; action?: string; due?: number
  skip?: string; priority?: number; question?: string; retries?: number; retryAt?: number
}
export type Turn = {
  id: string; epoch: number; service: string; run: string; at: number; text: string; answer?: string
  playback?: string; result: { ok: boolean; status: string; summary: string }; question?: string; feedback?: boolean
}
export interface StudyKinds {
  study_scope: Scope
  study: Service
  study_run: StudyRun
  study_turn: Turn
  study_event: StudyEvent
  study_question: import('./math.ts').Question
}
export function elapsed(run: StudyRun, now: number) {
  const end = run.end ?? now
  return Math.max(0, end - run.start - run.pauses.reduce((sum,p) => sum + Math.max(0, (p.end ?? end) - p.start), 0))
}
export function coverage(run: StudyRun, now: number) {
  return { present: run.present, away: run.away, unknown: Math.max(0, (run.end ?? now) - run.start - run.present - run.away) }
}
export const titles: Record<EventKind, string> = {
  welcome: '开场', phone: '操作手机', posture: '坐姿提醒', idle: '停笔关怀', invite: '邀请提问', cheer: '阶段鼓励',
  stretch: '休息关怀', goal: '达到目标', note: '个人提醒', practice: '再练一题', announcement: '家长喊话',
  photo: '现场照片', pause: '暂停', resume: '恢复', feedback: '学生反馈', version: '设置生效', close: '本场小结',
  view: '视野异常', leave: '离座',
}
export const maxStep = 1650
export const maxAge = 5500
