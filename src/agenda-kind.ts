import { z } from 'zod'
import type { SourceKindLike } from './contracts.ts'

export const AGENDA_KIND = 'kairos-agenda'
export const AGENDA_HEALTH = 'kairos-agenda'

const agendaSchema = z.object({
  intervalSeconds: z.number().int().min(60).max(86_400).default(900)
    .describe('多久审视一次长期记忆；默认 15 分钟'),
  maxFacts: z.number().int().min(1).max(20).default(8)
    .describe('一次最多交给 Router 审视多少条记忆'),
}).strict()

export type AgendaConfig = z.infer<typeof agendaSchema> & Record<string, unknown>

/**
 * A clock-like Source with no incoming Trigger. It periodically asks the Router to review long-lived facts that have no
 * due time. The Router may turn one into a concrete task by recording a `ticket` fact; the memory Source then emits the
 * candidate that can become a Ticket. The agenda itself never creates a Ticket or executes work.
 */
export const agendaKind: SourceKindLike<AgendaConfig> = {
  kind: AGENDA_KIND,
  title: { zh: '记忆议程', en: 'Memory agenda' },
  description: {
    zh: '定期把没有到期时间的长期记忆交给 Router 审视，由 Router 决定是否记录一条可执行任务。议程本身不执行工作、不创建 Ticket。',
    en: 'Periodically hands long-lived facts without a due time to the Router for review. The Router decides whether to record an actionable task; the agenda itself never executes work or creates a Ticket.',
  },
  schema: agendaSchema,
  fields: [
    {
      key: 'intervalSeconds',
      label: { zh: '审视间隔（秒）', en: 'Review interval (seconds)' },
      hint: {
        zh: '每隔多久检查一次没有到期时间的长期记忆；最小 60 秒。只有新增或更新过的记忆才会再次进入审视。',
        en: 'How often to check long-lived facts without a due time; minimum 60 seconds. Only facts that are new or changed are reviewed again.',
      },
      type: 'number',
      min: 60,
      max: 86_400,
    },
    {
      key: 'maxFacts',
      label: { zh: '每次最多审视', en: 'Facts per review' },
      hint: { zh: '一次交给 Router 的记忆条数上限。', en: 'Maximum number of facts handed to the Router in one review.' },
      type: 'number',
      min: 1,
      max: 20,
    },
  ],
  health: [AGENDA_HEALTH],
}
