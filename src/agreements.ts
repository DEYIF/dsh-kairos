import { createHash } from 'node:crypto'
import { z } from 'zod'

const field = (max = 160) => z.string().trim().min(1).max(max)
export const goalSchema = z.object({
  label: field(60),
  condition: field(500),
  reminder: field(100),
  notify: z.boolean().default(true),
  thresholdSeconds: z.number().int().nonnegative().max(86400).default(0),
})
export const definitionSchema = z.object({
  title: field(80),
  quote: field(500),
  subject: field(60),
  startWhen: field(),
  finishWhen: field().default('现场明确结束'),
  durationSeconds: z.number().int().nonnegative().max(86400).default(0),
  clock: z.enum(['elapsed', 'observed']).default('elapsed'),
  activity: z.string().trim().max(300).nullish(),
  goals: z.array(goalSchema).max(8).default([]),
  assistance: z.array(field()).max(6).default([]),
  recurring: z.boolean().default(true),
  feedback: z.enum(['requester', 'local']).default('local'),
}).refine(d => d.clock !== 'observed' || !!d.activity, '观察计时需要可见活动条件')
export type Definition = z.infer<typeof definitionSchema>
export type Goal = z.infer<typeof goalSchema>
export const operations = ['start', 'pause', 'resume', 'finish', 'status', 'continue', 'stop', 'mute', 'unshare'] as const
export type Operation = typeof operations[number]
export const commandSchema = z.object({
  operation: z.enum(operations),
  target: field().optional(),
})
export const planSchema = z.object({
  kind: z.enum(['create', 'revise', 'control', 'question', 'clarify', 'ignore']),
  definition: definitionSchema.nullish(),
  target: field().nullish(),
  operation: z.enum(operations).nullish(),
  startNow: z.boolean().default(false),
  apply: z.enum(['future', 'current', 'both']).default('future'),
  detail: field(230).nullish(),
  offer: field(120).nullish(),
})
// Offsets use String.slice on the original message. No second copy of the text.
interface EvidenceSpan { sourceId: string; start: number; end: number }
export type Plan = z.infer<typeof planSchema> & {
  // Resolved against the Router's input, never accepted as raw model-provided source IDs.
  evidence?: (EvidenceSpan & { fingerprint: string })[]
}

export interface Grant {
  epoch: number
  device: string
  owner?: string
  chat?: string
  appId?: string
  tenantKey?: string
  active: boolean
  observe: boolean
  share: boolean
  shareTopics: boolean
  since: number
  subject?: string
}
/** An opaque fingerprint, resolved against currently visible records before display. */
export interface SceneReference {
  kind: 'run' | 'voice' | 'say' | 'observation' | 'report' | 'service' | 'feishu'
  id: string
  at: number
}
export interface Source {
  id: string
  study?: string
  studyChecked?: boolean
  channel: 'voice' | 'feishu' | 'home'
  observationEpoch?: string
  epoch: number
  actor: string
  chat?: string
  groupNickname?: string
  nicknameSource?: string
  appId?: string
  tenantKey?: string
  replyTo?: string
  revision?: string
  at: number
  text: string
  received: number
  outcome?: Result
  run?: string
  topic?: string
  frontPending?: boolean
  playback?: string
  answer?: string
  attempts?: number
  homeIntent?: 'confirmed' | 'request' | 'discovery'
  homeEvidence?: string[]
  sceneEvidence?: SceneReference[]
  formation?: { kind: 'create' | 'revise'; apply: Plan['apply']; evidence: EvidenceSpan[] }
}
export interface Agreement {
  id: string
  epoch: number
  revision: number
  updated: number
  sourceId: string
  creator: string
  channel: Source['channel']
  groupScope?: string
  state: 'waiting' | 'disabled'
  definition: Definition
  origin?: {
    createdFrom?: Source['channel']
    updatedFrom: Source['channel']
    homeIntent?: Source['homeIntent']
  }
}
export interface Episode {
  start: number
  end?: number
  confirmedAt: number
  decisionAt?: number
  review?: 'waiting' | 'used' | 'preset'
  failedAt?: number
  action?: string
  uncertain?: boolean
}
export type Vote = 'yes' | 'no' | 'unknown'
export interface Point { at: number; tick: number; value: Vote }
export interface Track {
  goal: Goal
  id: string
  episodes: Episode[]
  recent: Point[]
  onset?: number
  lastSeen?: number
  lastClear?: number
  gapSince?: number
  gapNotice?: number
  from: number
  until?: number
}
export interface Run {
  id: string
  epoch: number
  agreement: string
  version: number
  definition: Definition
  sourceId: string
  start: number
  last: number
  state: 'running' | 'paused' | 'due' | 'extended' | 'closed' | 'revoked'
  pauses: { start: number; end?: number }[]
  revisions: { sourceId: string; at: number; version: number; definition: Definition }[]
  tracks: Track[]
  end?: number
  reason?: string
  due?: number
  asked?: number
  observedSeconds: number
  notice?: string
  muted: boolean
  share: boolean
  recipient?: string
  report?: string
  offerAt?: number
  pendingReportAt?: number
  announcedEnd?: boolean
}
export interface Action {
  id: string
  epoch: number
  run?: string
  sourceId?: string
  channel: 'voice' | 'private'
  purpose: 'start' | 'end' | 'due' | 'report' | 'reminder' | 'gap' | 'response' | 'offer' | 'companion' | 'announcement' | 'study'
  startedAt?: number
  deviceStartedAt?: number
  submittedAt?: number
  observationEpoch?: string
  content: string
  at: number
  validUntil: number
  track?: string
  recipient?: string
  phase: 'queued' | 'submitted' | 'confirmed' | 'cancelled' | 'failed' | 'uncertain'
  result?: string
  updated: number
  messageId?: string
  readAt?: string
}
export interface Result { ok: boolean; status: string; summary: string; runId?: string; agreementId?: string }
export const fail = (status: string, summary: string): Result => ({ ok: false, status, summary })
export const ok = (status: string, summary: string, runId?: string, agreementId?: string): Result =>
  ({ ok: true, status, summary, runId, agreementId })

export function trusted(grant: Grant, s: Source) {
  return grant.active && s.epoch === grant.epoch && s.at >= grant.since &&
    (s.channel === 'voice' || s.channel === 'home' ? s.actor === grant.device
      : !!s.chat && (grant.chat === '*' || (!!grant.chat && s.chat === grant.chat)) && !!s.actor &&
        (!grant.appId || grant.appId === s.appId) && (!grant.tenantKey || grant.tenantKey === s.tenantKey))
}

export const evidenceLimits = { count: 4, length: 120, visible: 1800 } as const

export function canCite(grant: Grant, current: Source, prior: Source, now = current.at) {
  return current.channel === 'feishu' && prior.channel === 'feishu' &&
    !!grant.appId && !!grant.tenantKey && !prior.run && !prior.outcome?.runId && !prior.outcome?.agreementId &&
    (!prior.outcome || ['ignored', 'clarify', 'noted'].includes(prior.outcome.status)) &&
    trusted(grant, current) && trusted(grant, prior) && current.id !== prior.id &&
    current.chat === prior.chat && !!current.appId && current.appId === prior.appId &&
    !!current.tenantKey && current.tenantKey === prior.tenantKey &&
    prior.at >= now - 7 * 86400_000 && prior.at <= current.at && prior.received <= current.received
}

// Ignore mutable processing fields such as outcome while detecting changed premises in flight.
export function evidenceFingerprint(s: Source) {
  return createHash('sha256').update(JSON.stringify([
    s.id, s.epoch, s.chat, s.appId, s.tenantKey, s.actor, s.at, s.received, s.revision, s.text,
  ])).digest('hex')
}

export function elapsedMs(r: Run, now: number) {
  const end = Math.min(now, r.end ?? now)
  return Math.max(0, end - r.start - r.pauses.reduce((n, p) => n + Math.max(0, Math.min(p.end ?? end, end) - p.start), 0))
}

export function duration(seconds: number) {
  const n = Math.max(0, Math.floor(seconds))
  const mins = Math.floor(n / 60)
  return (mins ? mins + '分钟' : '') + (n % 60 || !mins ? n % 60 + '秒' : '')
}

export function meetingTime(r: Run, now: number) {
  return r.definition.clock === 'observed' ? r.observedSeconds : Math.floor(elapsedMs(r, now) / 1000)
}

export function describeRun(r: Run, now: number) {
  const seconds = meetingTime(r, now)
  const goal = r.definition.durationSeconds
  const left = goal - seconds
  return r.definition.title + (r.state === 'paused' ? '已暂停' : '') + '，已计时' + duration(seconds) +
    (goal ? (left > 0 ? '，距目标还有' + duration(left) : '，已达到目标') : '')
}
