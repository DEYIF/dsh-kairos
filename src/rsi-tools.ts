import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { JsonState } from './data.ts'
import { recordInitiativeFeedback } from './initiative.ts'
import type { MemoRsiClient, ObserveInput, PlaybookSnapshot } from './memo-rsi-client.ts'
import type { SourceLedgerEntry } from './proactive-bridge.ts'
import { actionPrefix, type ServiceAction } from './service-delivery.ts'
import type { FactTool } from './tools.ts'

export interface RsiToolsDeps {
  client: MemoRsiClient
  state?: JsonState
  onPlaybookUpdated?(snapshot: PlaybookSnapshot): void
  onSourceRevoked?(sourceId: string): void
  defaultActor?: string
}

const feedbackSchema = z.object({
  text: z.string().trim().min(1).max(2000).describe('用户的明确偏好、纠偏或习惯规则原文'),
  linkedTraceId: z.string().trim().min(1).max(128).optional().describe('可选：关联的主动介入 traceId（如 tr_...）'),
  sourceId: z.string().trim().min(1).max(300).optional().describe('明确评价的原始消息或语音记录 ID'),
  initiativeFeedback: z.enum(['positive', 'negative']).optional()
    .describe('仅当收件人明确赞成或反对本次主动介入时填写，同时引用 sourceId 及完整原文。直接回复以外还需要 linkedTraceId。中性回复或单纯内容纠错不填。'),
  modality: z.enum(['feishu', 'voice', 'vision', 'audio_cue']).optional().describe('反馈来源模态'),
  actor: z.string().trim().min(1).max(120).optional().describe('反馈人标识；缺省为 owner'),
}).strict()

function linkedAction(state: JsonState, input: z.infer<typeof feedbackSchema>, actor: string) {
  if (!input.sourceId || actor === '未知说话者') return
  const source = state.get<SourceLedgerEntry>('kairos-memo:source:' + input.sourceId)
  if (!source || source.revoked || source.sourceId !== input.sourceId || source.actor !== actor ||
    !['voice', 'feishu'].includes(source.modality) || source.text.trim() !== input.text ||
    (input.modality && source.modality !== input.modality)) return
  const replyTo = state.get<ObserveInput[]>('kairos-service:history')?.find(o => o.observationId === input.sourceId)?.replyTo
  if (!replyTo && !input.linkedTraceId) return
  const actions = state.keys(actionPrefix).map(key => state.get<ServiceAction>(key)!)
    .filter(a => a.actor === actor && a.traceId && (!input.linkedTraceId || a.traceId === input.linkedTraceId) &&
      (!replyTo || a.messageIds?.includes(replyTo)) && a.deliveredAt &&
      !a.cancelled && !a.interrupted && Date.parse(a.deliveredAt) <= Date.parse(source.occurredAt))
  return actions.length === 1 && !actions[0]?.feedback ? actions[0] : undefined
}

const rollbackSchema = z.object({
  targetVersion: z.number().int().min(0).describe('要回滚到的历史 Playbook 版本号'),
  reason: z.string().trim().min(1).max(500).describe('回滚原因'),
}).strict()

const revokeSchema = z.object({
  sourceId: z.string().trim().min(1).max(256).describe('要立即撤回/遗忘的来源记录 ID（如 feishu:om_...）'),
  reason: z.string().trim().min(1).max(500).describe('撤回或纠正原因'),
}).strict()

export function rsiTools(deps: RsiToolsDeps): FactTool[] {
  return [
    {
      name: 'kairos_feedback_record',
      description: '当用户明确表达对主动服务时机、频率、渠道、内容风格的偏好、抱怨或纠偏（如“以后准备出门再提醒”“别用音箱播，直接私聊飞书”）时调用。立即更新个人策略 Playbook 版本，并实时同步到 MemoProAgent Gate 与后续所有 DSH 会话。',
      schema: feedbackSchema,
      async execute(raw, signal) {
        const input = raw as z.infer<typeof feedbackSchema>
        const actor = input.actor ?? deps.defaultActor ?? 'owner'
        const action = deps.state && input.initiativeFeedback && linkedAction(deps.state, input, actor)
        if (input.initiativeFeedback && !action) return { ok: false, error: '无法唯一核验反馈原文、收件人和已交付动作。' }
        const linkedTraceId = action?.traceId ?? input.linkedTraceId
        if (input.actor && deps.defaultActor && input.actor !== deps.defaultActor && !linkedTraceId) {
          return { ok: false, error: '其他人的服务反馈需要关联具体交付，不能更新全局偏好。' }
        }
        try {
          const result = await deps.client.recordFeedback({
            feedbackId: action ? 'initiative_' + createHash('sha256').update(action.actionId).digest('hex')
              : `fb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
            actor,
            text: input.text,
            ...(linkedTraceId === undefined ? {} : { linkedTraceId }),
            ...(input.modality === undefined ? {} : { modality: input.modality }),
            occurredAt: new Date().toISOString(),
          }, signal)
          if (!result.ok) return { ok: false, error: '未能保存反馈。' }
          const level = action && input.initiativeFeedback && deps.state && !result.duplicate &&
            linkedAction(deps.state, input, actor)?.actionId === action.actionId
            ? recordInitiativeFeedback(deps.state, action, input.initiativeFeedback, input.sourceId) : undefined
          const snapshot = await deps.client.activePlaybook(signal)
          deps.onPlaybookUpdated?.(snapshot)
          return {
            ok: true,
            playbookVersion: result.playbookVersion,
            changedSlots: result.changedSlots,
            diffSummary: result.diffSummary,
            ...(level && { initiative: level }),
          }
        } catch (error) {
          return { ok: false, error: String(error) }
        }
      },
    },
    {
      name: 'kairos_playbook_status',
      description: '查看当前生效的个人主动策略 Playbook 版本号和各阶段规则（gate / agenda / arbitration / action）。',
      schema: z.object({}).strict(),
      async execute(_raw, signal) {
        try {
          const snapshot = await deps.client.activePlaybook(signal)
          deps.onPlaybookUpdated?.(snapshot)
          return {
            ok: true,
            version: snapshot.version,
            parentVersion: snapshot.parentVersion,
            triggerType: snapshot.triggerType,
            changeSummary: snapshot.changeSummary,
            rules: snapshot.rules.filter(rule => rule.status === 'active').map(rule => ({
              id: rule.id,
              slot: rule.slot,
              kind: rule.kind,
              text: rule.text,
              confidence: rule.confidence,
            })),
          }
        } catch (error) {
          return { ok: false, error: String(error) }
        }
      },
    },
    {
      name: 'kairos_playbook_rollback',
      description: '将个人主动策略 Playbook 回滚到指定历史版本（v0, v1, ...），用于撤销不合适的自适应策略。',
      schema: rollbackSchema,
      async execute(raw, signal) {
        const input = raw as z.infer<typeof rollbackSchema>
        try {
          const snapshot = await deps.client.rollbackPlaybook(input.targetVersion, input.reason, signal)
          deps.onPlaybookUpdated?.(snapshot)
          return {
            ok: true,
            playbookVersion: snapshot.version,
            changeSummary: snapshot.changeSummary,
          }
        } catch (error) {
          return { ok: false, error: String(error) }
        }
      },
    },
    {
      name: 'kairos_rsi_reflect',
      description: '触发一次慢回路反思与历史回放回归门禁（基于隐式打断/忽略/采纳轨迹生成候补策略，零回归才晋升版本）。',
      schema: z.object({}).strict(),
      async execute(_raw, signal) {
        try {
          const report = await deps.client.reflect(signal)
          if (report.promoted) {
            const snapshot = await deps.client.activePlaybook(signal)
            deps.onPlaybookUpdated?.(snapshot)
          }
          return { ok: true, ...report }
        } catch (error) {
          return { ok: false, error: String(error) }
        }
      },
    },
    {
      name: 'kairos_source_revoke',
      description: '当用户明确要求遗忘、撤回或作废某条历史消息/记忆来源时调用，立即阻断其参与后续检索与主动介入。',
      schema: revokeSchema,
      async execute(raw, signal) {
        const input = raw as z.infer<typeof revokeSchema>
        try {
          const result = await deps.client.revokeSource(input.sourceId, input.reason, signal)
          deps.onSourceRevoked?.(input.sourceId)
          return result
        } catch (error) {
          return { ok: false, error: String(error) }
        }
      },
    },
  ]
}
