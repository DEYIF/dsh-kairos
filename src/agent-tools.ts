import { z } from 'zod'
import { defaultToolDescription } from './tool-prompts.ts'
import type { EmergentServices } from './emergent-services.ts'
import type { FactTool } from './tools.ts'

const id = z.string().trim().min(1).max(300)
const label = z.string().trim().min(1).max(180)
const sourceId = id.describe('本轮最新消息的 origin.id 或现场语音的 observationId')
const evidenceIds = z.array(id).max(15).optional().describe('引用的同会话消息 origin.id，可共享或按目标分别提供')
const watch = z.object({
  quote: z.string().trim().min(1).max(500).describe('从来源中逐字摘录要求或约定的原话。只有场景介绍、没有要求时不登记'),
  goal: label.describe('稳定的服务名称'),
  condition: z.string().trim().min(1).max(1500).describe('供视觉模型核验的一项可见事实，计时计数交给时钟'),
  content: z.string().trim().min(1).max(1000).describe('触发后要说的话或整理材料的要求'),
  actor: label.optional().describe('被提醒的个人或现场角色'),
  action: z.enum(['voice', 'message', 'report']).optional().describe('默认现场语音。私信和报告只能由绑定账号安排'),
  recurring: z.boolean().optional().describe('条件解除后能否再次触发，默认可以'),
  mode: z.enum(['once', 'continuous', 'cumulative', 'count']).optional().describe('默认 once 即命中一次。连续时长、累计时长、次数分别选择相应计量方式'),
  threshold: z.number().int().positive().optional().describe('时长秒数或次数'),
  maxGapSeconds: z.number().int().positive().optional(),
  windowSeconds: z.number().int().nonnegative().optional(),
  evidenceIds,
  replace: id.optional().describe('修订同一观察时传其 serviceId'),
}).strict()
const create = z.object({ sourceId, evidenceIds, watches: z.array(watch).min(1).max(12) }).strict()
const offer = z.object({ sourceId, title: label, channel: z.enum(['message', 'report']),
  quote: z.string().trim().min(1).max(500).describe('本次困扰的原话'),
  text: z.string().trim().min(1).max(500), related: label.optional().describe('如有关联的观察，给出 serviceId') }).strict()
const feedback = z.object({ sourceId, serviceId: id, reaction: z.enum(['negative', 'positive']) }).strict()
export type Watch = z.infer<typeof watch>

export function agentTools(services: EmergentServices): FactTool[] {
  return [
    {
      name: 'kairos_watch',
      description: defaultToolDescription('kairos_watch'),
      schema: create,
      execute: (args, signal, inbox) => {
        const input = create.parse(args)
        const watches = input.watches.map(w => ({ ...w, evidenceIds: w.evidenceIds ?? input.evidenceIds }))
        return services.installWatches(input.sourceId, watches, inbox, signal)
      },
    },
    {
      name: 'kairos_offer',
      description: defaultToolDescription('kairos_offer'),
      schema: offer,
      execute: (args, signal, inbox) => {
        const { sourceId, ...draft } = offer.parse(args)
        return services.suggest(sourceId, draft, inbox, signal)
      },
    },
    {
      name: 'kairos_service_feedback',
      description: defaultToolDescription('kairos_service_feedback'),
      schema: feedback,
      async execute(args, _signal, inbox) {
        const input = feedback.parse(args)
        return services.react(input.sourceId, input.serviceId, input.reaction, inbox)
      },
    },
  ]
}
