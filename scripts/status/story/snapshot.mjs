import { createHmac, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

// Keep correlations stable during a take, without publishing source or device identifiers.
const salt = randomBytes(32)
const alias = id => typeof id === 'string' && id
  ? createHmac('sha256', salt).update(id).digest('hex').slice(0, 16) : undefined
const choices = (value, allowed, fallback) => allowed.includes(value) ? value : fallback
const rows = value => Array.isArray(value) ? value : []
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : undefined
const modality = value => choices(value, ['feishu', 'voice', 'vision', 'audio_cue', 'memory'], 'other')

// Excerpts are explicitly opt-in. Even redacted text may disclose names or the topic.
// The default API response and all exports contain no unstructured text at all.
function excerpt(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const text = value.normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/(?:https?|wss?|file):\/\/[^\s，。；、]+|[A-Za-z]:[\\/][^\s，。；、]+|\/(?:home|Users|tmp|etc|var)\/[^\s，。；、]+/gi, '［地址］')
    .replace(/(?:bearer|(?:access[_-]?)?token|api[_ -]?key|password|secret|密码|密钥|验证码|令牌)["'\s:=：为]+[^\s，。；、]+/gi, '［凭据］')
    .replace(/[\w.+-]+@[\w.-]+|(?:o[ucmn]_|sk-|ghp_|tr_)[\w-]+|[a-z0-9_-]{18,}/gi, '［标识］')
    .replace(/\+?\d[\d .()-]{5,}\d[Xx]?/g, '［号码］')
    .replace(/\s+/g, ' ').trim()
  return text.length > 220 ? text.slice(0, 219) + '…' : text
}

function delivery(state, event) {
  if (!event.actionId || !event.serviceId) return undefined
  const action = state['kairos-service:action:' + event.actionId]
  if (!action || action.actionId !== event.actionId || action.serviceId !== event.serviceId || action.traceId !== event.traceId) return undefined
  return {
    channel: choices(action.action, ['voice', 'message', 'report'], 'other'),
    outbox: rows(action.outboxIds).map(alias).filter(Boolean),
    status: choices(action.status, ['scheduled', 'played', 'sent', 'interrupted', 'cancelled', 'withdrawn', 'failed',
      'offline', 'disabled', 'stale', 'channelGone', 'channelIgnored', 'unknown'], 'unknown'),
    cancelled: action.cancelled === true,
    deliveredAt: date(action.deliveredAt),
  }
}

export async function readStoryState(dataDir) {
  return JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'))
}

export function storySnapshot(state, since, excerpts = false) {
  const timeline = rows(state['kairos-service:timeline'])
  const revoked = id => !!state['kairos-service:revoked:' + id]
  const now = Date.now()
  const openOfferCount = Object.entries(state).filter(([key, offer]) =>
    key.startsWith('kairos-service:offer:') && offer?.status === 'open' && offer.sourceId && !revoked(offer.sourceId) &&
    Date.parse(offer.createdAt) >= since && Date.parse(offer.expiresAt) > now).length
  const events = []
  for (const event of timeline) {
    if (!event?.observationId || revoked(event.observationId)) continue
    const at = date(event.at)
    const recordedAt = date(event.recordedAt)
    if (!at || !recordedAt || Date.parse(at) < since || Date.parse(recordedAt) < since) continue
    const references = rows(event.evidence).filter(e => e?.observationId)
    // A reason, title or quote can itself mention a revoked or out-of-take source.
    const restricted = references.some(e => revoked(e.observationId) || (since && !(Date.parse(e.at) >= since)))
    const show = excerpts && !restricted ? excerpt : () => undefined
    events.push({
      id: alias(JSON.stringify([event.traceId, event.observationId, event.serviceId, recordedAt, event.kind, event.actionId])),
      at, recordedAt, observation: alias(event.observationId), service: alias(event.serviceId),
      trace: alias(event.traceId), action: alias(event.actionId), modality: modality(event.modality),
      kind: choices(event.kind, ['observe', 'create', 'revise', 'sample', 'stop', 'skip', 'resume', 'adopt', 'crystallize'], 'other'),
      decision: choices(event.decision, ['schedule', 'wait', 'ignore', 'control'], 'other'),
      modelValue: choices(event.modelValue, ['yes', 'no', 'unknown']),
      frameTimes: rows(event.frameTimes).map(date).filter(Boolean),
      restricted, text: show(event.text), goal: show(event.goal), condition: show(event.condition),
      visualWatch: show(event.visualWatch), reason: show(event.modelReason), harness: show(event.harness),
      evidence: references.filter(e => !revoked(e.observationId)).map(e => ({
        observation: alias(e.observationId), at: date(e.at), modality: modality(e.modality), text: show(e.text),
        kind: choices(e.kind, ['history', 'hot_buffer', 'cold_graph', 'cold_vector', 'memory'], 'history'),
      })),
      delivery: delivery(state, event),
    })
  }
  return { events, excerpts, openOfferCount }
}
