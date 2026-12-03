import { createHash } from 'node:crypto'
import { explainAction } from './explain.ts'
import type { MemoryQueryContext } from './query.ts'
import type { MemoryRuntime, NoticeIntent } from './runtime.ts'
import type { Evidence, Grant } from './types.ts'

export type MemberNoticeCommand = { kind: 'list' } | { kind: 'pause' | 'resume' | 'explain'; code: string }

const noNotices = '目前没有可管理的提醒。'
const noticeUnavailable = '未找到可管理的提醒。'
const noDeliveredNotice = '未找到这条提醒的已送达记录。'
const privateNoticeReason = '这条提醒已送达。当前权限无法查看触发依据。'
const maxListItems = 12

export function parseMemberNoticeCommand(text: string): MemberNoticeCommand | undefined {
  if (text.length > 64 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return
  const line = text.normalize('NFKC').replace(/\p{Zs}+/gu, ' ').trim()
  if (line === '我的提醒') return { kind: 'list' }
  const reason = /^提醒原因 ([a-fA-F0-9]{10})$/u.exec(line)
  if (reason) return { kind: 'explain', code: reason[1]!.toLowerCase() }
  const match = /^(暂停|暫停|恢复|恢復)提醒 ([a-fA-F0-9]{10})$/u.exec(line)
  if (!match) return
  const code = match[2]!.toLowerCase()
  return match[1] === '暂停' || match[1] === '暫停' ? { kind: 'pause', code } : { kind: 'resume', code }
}

function noticeCode({ scopeId, principalId, purpose }: MemoryQueryContext, intentId: string): string {
  return createHash('sha256').update(JSON.stringify([scopeId, principalId, purpose, intentId])).digest('hex').slice(0, 10)
}

function notices(runtime: MemoryRuntime, context: MemoryQueryContext, now: number) {
  const { scopeId, principalId, purpose } = context
  const byCode = new Map<string, { intent: NoticeIntent; muted: boolean } | undefined>()
  if (!runtime.store.getPerson(scopeId, principalId)) return byCode
  for (const row of runtime.listRecipientNotices(scopeId, principalId, purpose)) {
    const { id, valid_until } = row.intent.rule
    if (valid_until !== undefined && valid_until <= now) continue
    const code = noticeCode(context, id)
    // Withhold every record that shares an ambiguous abbreviated code.
    byCode.set(code, byCode.has(code) ? undefined : row)
  }
  return byCode
}

export function renderMemberNotices(runtime: MemoryRuntime, context: MemoryQueryContext, now = Date.now()): string {
  const found = [...notices(runtime, context, now)].filter((pair): pair is [string, NonNullable<typeof pair[1]>] => Boolean(pair[1]))
  const { scopeId, principalId, purpose } = context
  const mutedForPurpose = runtime.recipientPurposeMuted(scopeId, principalId, purpose)
  const mutedStatus = '此用途的主动提醒已暂停。'
  if (!found.length) return mutedForPurpose ? mutedStatus : noNotices
  const grants = selfReadGrants(runtime, context, now)
  const timeZone = runtime.store.db.prepare('SELECT time_zone FROM memory_scope WHERE id=?').get(scopeId)?.time_zone
  const format = new Intl.DateTimeFormat('zh-CN', {
    timeZone: typeof timeZone === 'string' ? timeZone : 'UTC',
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const lines = found.slice(0, maxListItems).map(([code, { intent, muted }]) => {
    const status = muted ? '已暂停接收' : intent.state === 'paused' ? '规则已暂停' : '启用'
    const source = intent.rule.source === 'explicit_request' ? '直接请求' : '对话约定'
    const dueAt = intent.rule.due_at
    const due = dueAt !== undefined && Number.isFinite(new Date(dueAt).getTime()) ? format.format(dueAt) : undefined
    const title = grants.length && canReadOwnBasis(runtime, context, intent.basisEvidenceId, grants)
      ? plainTitle(intent.text) : undefined
    return [code, status, source, due, title].filter(Boolean).join('｜')
  })
  if (mutedForPurpose) lines.unshift(mutedStatus)
  if (found.length > maxListItems) lines.push('另有 ' + (found.length - maxListItems) + ' 条提醒。')
  return lines.join('\n')
}

export function renderMemberNoticeReason(runtime: MemoryRuntime, context: MemoryQueryContext, code: string, now = Date.now()): string {
  const { scopeId, principalId, purpose } = context
  if (!/^[a-f0-9]{10}$/u.test(code) || !runtime.store.getPerson(scopeId, principalId)) return noDeliveredNotice
  const rows = runtime.store.db.prepare(`
    WITH sent AS (
      SELECT action.id,action.scope_id,action.intent_id,json_extract(action.payload,'$.text') AS text,
        row_number() OVER (PARTITION BY action.intent_id ORDER BY action.rowid DESC) AS position
      FROM v2_notice_action AS action JOIN v2_notice_intent AS intent
        ON intent.scope_id=action.scope_id AND intent.id=action.intent_id
      WHERE action.scope_id=? AND action.status='sent' AND json_extract(action.payload,'$.recipientId')=?
        AND json_extract(intent.payload,'$.recipientId')=? AND json_extract(intent.payload,'$.purpose')=?
        AND intent.revision=json_extract(action.payload,'$.revision')
    ) SELECT sent.id,intent.id AS intentId,sent.text FROM v2_notice_intent AS intent
      LEFT JOIN sent ON sent.scope_id=intent.scope_id AND sent.intent_id=intent.id AND sent.position=1
      WHERE intent.scope_id=? AND json_extract(intent.payload,'$.recipientId')=? AND json_extract(intent.payload,'$.purpose')=?
  `).all(scopeId, principalId, principalId, purpose, scopeId, principalId, purpose) as {
    id: string | null; intentId: string; text: string | null
  }[]
  const matching = rows.filter(row => noticeCode(context, row.intentId) === code)
  if (matching.length !== 1) return noDeliveredNotice
  const row = matching[0]!
  if (!row.id) return noDeliveredNotice
  const explanation = explainAction(runtime, scopeId, row.id)
  if (!explanation?.decision) return privateNoticeReason
  const evidence = explanation.evidence.filter(item => item.relations.includes('intent_basis') || item.relations.includes('approval'))
  const reason = explanation.decision.reason
  if (!evidence.some(item => item.relations.includes('intent_basis'))
    || (reason === 'conditions_supported' && !evidence.some(item => item.relations.includes('approval')))) return privateNoticeReason
  const grants = selfReadGrants(runtime, context, now)
  if (!grants.length || evidence.some(item => item.status !== 'available'
    || !canReadOwnBasis(runtime, context, item.id, grants))) return privateNoticeReason
  const description = reason === 'clock_due' ? '到了设定的提醒时间。'
    : reason === 'conditions_supported' ? '当时的观测满足了提醒条件。' : undefined
  if (!description) return privateNoticeReason
  const title = row.text === null ? undefined : plainTitle(row.text)
  return ['提醒 ' + code + ' 已送达。', description, ...(title ? ['提醒内容｜' + title] : [])].join('\n')
}

export function applyMemberNoticeCommand(runtime: MemoryRuntime, context: MemoryQueryContext, command: MemberNoticeCommand,
  now = Date.now(), requestedAt = now): { text: string; withdrawnActionIds: string[] } {
  return runtime.store.transaction(() => {
    if (command.kind === 'list') return { text: renderMemberNotices(runtime, context, now), withdrawnActionIds: [] }
    const code = command.code.toLowerCase()
    if (command.kind === 'explain') return { text: renderMemberNoticeReason(runtime, context, code, now), withdrawnActionIds: [] }
    const target = notices(runtime, context, now).get(code)
    if (!target) return { text: noticeUnavailable, withdrawnActionIds: [] }
    const { scopeId, principalId, purpose } = context
    const pause = command.kind === 'pause'
    const result = runtime.setRecipientNoticeMuted(scopeId, target.intent.rule.id, principalId, purpose, pause, now, requestedAt)
    if (!result) return { text: noticeUnavailable, withdrawnActionIds: [] }
    if (result.stale) return {
      text: '提醒设置未变更。当前接收偏好为' + (result.muted ? '暂停接收。' : '接收。'),
      withdrawnActionIds: [],
    }
    const message = pause ? '已暂停提醒 ' : '已恢复接收提醒 '
    const adminState = !pause && target.intent.state === 'paused' ? '规则仍处于暂停状态。' : ''
    return { text: message + code + '。' + adminState, withdrawnActionIds: result.withdrawnActionIds }
  })
}

function selfReadGrants(runtime: MemoryRuntime, { scopeId, principalId, purpose }: MemoryQueryContext, now: number): Grant[] {
  return runtime.store.listGrants(scopeId, now).filter(grant =>
    grant.operation === 'read' && grant.purpose === purpose && grant.granteeRef === 'person:' + principalId
    && grant.subjectPersonId === principalId && grant.grantedByPersonId === principalId,
  )
}

function canReadOwnBasis(runtime: MemoryRuntime, context: MemoryQueryContext, evidenceId: string, grants: Grant[]): boolean {
  const { scopeId, principalId } = context
  const pending = [evidenceId]
  const visited = new Set<string>()
  while (pending.length) {
    const id = pending.pop()!
    if (visited.has(id)) continue
    if (visited.size >= 128 || runtime.store.isEvidenceWithdrawn(scopeId, id)) return false
    visited.add(id)
    const evidence = runtime.store.getEvidence(scopeId, id, false)
    if (!evidence?.participants?.length || evidence.participants.some(participant => participant.personId !== principalId)
      || !grants.some(grant => basisGrantCovers(grant, evidence))) return false
    pending.push(...(evidence.parentIds ?? []))
  }
  return true
}

function basisGrantCovers(grant: Grant, evidence: Evidence): boolean {
  const restrictions = grant.restrictions
  return restrictions != null && typeof restrictions === 'object' && !Array.isArray(restrictions)
    && Object.keys(restrictions).every(key => key === 'sourceKeys' || key === 'kinds')
    && Array.isArray(restrictions.sourceKeys) && restrictions.sourceKeys.includes(evidence.sourceKey)
    && (restrictions.kinds === undefined || (Array.isArray(restrictions.kinds) && restrictions.kinds.includes(evidence.kind)))
}

function plainTitle(value: string): string {
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/<[^>]*>/gu, '')
    .replace(/\b(?:https?:\/\/|ftp:\/\/|mailto:)\S+/giu, '［链接］')
    .replace(/[<>&@［］[\]\u0060*~]/gu, '').replace(/\s+/gu, ' ').trim()
  return Array.from(text).slice(0, 80).join('')
}
