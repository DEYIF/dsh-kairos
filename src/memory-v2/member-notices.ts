import { createHash } from 'node:crypto'
import type { MemoryQueryContext } from './query.ts'
import type { MemoryRuntime, NoticeIntent } from './runtime.ts'
import type { Evidence, Grant } from './types.ts'

export type MemberNoticeCommand = { kind: 'list' } | { kind: 'pause'; code: string } | { kind: 'resume'; code: string }

const noNotices = '目前没有可管理的提醒。'
const noticeUnavailable = '未找到可管理的提醒。'
const maxListItems = 12

export function parseMemberNoticeCommand(text: string): MemberNoticeCommand | undefined {
  if (text.length > 64 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return
  const line = text.normalize('NFKC').replace(/\p{Zs}+/gu, ' ').trim()
  if (line === '我的提醒') return { kind: 'list' }
  const match = /^(暂停|暫停|恢复|恢復)提醒 ([a-fA-F0-9]{10})$/u.exec(line)
  if (!match) return
  const code = match[2]!.toLowerCase()
  return match[1] === '暂停' || match[1] === '暫停' ? { kind: 'pause', code } : { kind: 'resume', code }
}

function notices(runtime: MemoryRuntime, context: MemoryQueryContext, now: number) {
  const { scopeId, principalId, purpose } = context
  const byCode = new Map<string, { intent: NoticeIntent; muted: boolean } | undefined>()
  if (!runtime.store.getPerson(scopeId, principalId)) return byCode
  for (const row of runtime.listRecipientNotices(scopeId, principalId, purpose)) {
    const { id, valid_until } = row.intent.rule
    if (valid_until !== undefined && valid_until <= now) continue
    const code = createHash('sha256').update(JSON.stringify([scopeId, principalId, purpose, id])).digest('hex').slice(0, 10)
    // Withhold every record that shares an ambiguous abbreviated code.
    byCode.set(code, byCode.has(code) ? undefined : row)
  }
  return byCode
}

export function renderMemberNotices(runtime: MemoryRuntime, context: MemoryQueryContext, now = Date.now()): string {
  const found = [...notices(runtime, context, now)].filter((pair): pair is [string, NonNullable<typeof pair[1]>] => Boolean(pair[1]))
  if (!found.length) return noNotices
  const { scopeId, principalId, purpose } = context
  const grants = runtime.store.listGrants(scopeId, now).filter(grant =>
    grant.operation === 'read' && grant.purpose === purpose && grant.granteeRef === 'person:' + principalId
    && grant.subjectPersonId === principalId && grant.grantedByPersonId === principalId,
  )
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
  if (found.length > maxListItems) lines.push('另有 ' + (found.length - maxListItems) + ' 条提醒。')
  return lines.join('\n')
}

export function applyMemberNoticeCommand(runtime: MemoryRuntime, context: MemoryQueryContext, command: MemberNoticeCommand,
  now = Date.now(), requestedAt = now): { text: string; withdrawnActionIds: string[] } {
  return runtime.store.transaction(() => {
    if (command.kind === 'list') return { text: renderMemberNotices(runtime, context, now), withdrawnActionIds: [] }
    const code = command.code.toLowerCase()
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
