import type { JsonState, KeyValueState } from './data.ts'
import { actionPrefix, type ServiceAction } from './service-delivery.ts'

type Channel = ServiceAction['action']
type Signal = 'positive' | 'negative' | 'interrupted'
export type InitiativeLevel = 'eager' | 'balanced' | 'quiet'

interface Profile {
  actor: string
  channel: Channel
  level: InitiativeLevel
}

// Store preferences separately from authorization and service state. Feedback
// in one channel must never enable another channel or resume a paused task.
const key = 'kairos-initiative:preferences'
interface Preferences { profiles: Profile[]; recent: string[] }

export function initiativeLevel(state: KeyValueState, actor: string, channel: Channel): InitiativeLevel {
  return state.get<Preferences>(key)?.profiles.find(p => p.actor === actor && p.channel === channel)?.level ?? 'eager'
}

function adjust(state: KeyValueState, actor: string, channel: Channel, ids: string[], signal: Signal) {
  if (!actor.trim() || actor === '未知说话者' || actor.length > 180 || ids.some(id => id.length > 320)) return
  const { profiles, recent } = state.get<Preferences>(key) ?? { profiles: [], recent: [] }
  if (ids.some(id => recent.includes(id))) return
  const prev = profiles.find(p => p.actor === actor && p.channel === channel)
  let level = prev?.level ?? 'eager'
  if (signal === 'positive') level = level === 'quiet' ? 'balanced' : 'eager'
  else level = level === 'eager' ? 'balanced' : 'quiet'
  state.set<Preferences>(key, {
    profiles: [...profiles.filter(p => p !== prev), { actor, channel, level }].slice(-128),
    recent: [...recent, ...ids].slice(-512),
  })
  return level
}

export function recordInitiativeFeedback(state: JsonState, action: ServiceAction, signal: Signal, sourceId?: string) {
  const saved = state.get<ServiceAction>(actionPrefix + action.actionId)
  if (!saved || saved.feedback || !saved.actionId || saved.actionId !== action.actionId || !saved.serviceId || !saved.traceId ||
    saved.actor !== action.actor || saved.action !== action.action || saved.traceId !== action.traceId ||
    saved.serviceId !== action.serviceId || saved.runId !== action.runId || saved.cancelled || !saved.outboxIds.length) return
  if (signal === 'interrupted') {
    if (saved.action !== 'voice' || !saved.interrupted || saved.status !== 'interrupted' || saved.deliveredAt) return
  } else if (!saved.deliveredAt || saved.interrupted || saved.status !== (saved.action === 'voice' ? 'played' : 'sent')) return
  const ids = ['action:' + saved.actionId]
  if (sourceId) ids.push('source:' + sourceId)
  return state.transaction(() => {
    const level = adjust(state, saved.actor, saved.action, ids, signal)
    if (level) state.set(actionPrefix + saved.actionId, { ...saved, feedback: signal === 'interrupted' ? 'negative' : signal })
    return level
  })
}

// The caller must bind the authenticated decision to its stored offer.
export function recordOfferFeedback(state: KeyValueState, actor: string, channel: Channel, id: string, positive: boolean) {
  if (!id.trim()) return
  return adjust(state, actor, channel, ['offer:' + id], positive ? 'positive' : 'negative')
}
