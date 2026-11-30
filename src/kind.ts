import { z } from 'zod'
import { fileChannel } from './channel.ts'
import type { SourceKindLike } from './contracts.ts'

export const MEMORY_KIND = 'kairos-memory'
export const MEMORY_HEALTH = 'kairos-memory'

const allowed = z.object({ id: z.string().min(1), name: z.string().optional() }).strict()
const policySchema = z.object({ allowed: z.array(allowed).default([]) }).strict()
type Policy = z.infer<typeof policySchema>

/**
 * A Source for facts the Router chose to remember. It has no external account and no human sender: a due fact becomes a
 * senderless Trigger, which the Policy must admit through its `memory` row (`unlistedUnaddressed` = inferred).
 */
export const memoryKind: SourceKindLike<Record<string, unknown>> = {
  kind: MEMORY_KIND,
  title: { zh: '记忆事实', en: 'Memory facts' },
  description: {
    zh: '把 Router 记录的长期事实（需求、日程、偏好）在到期时变成主动候选。事实存在本地 SQLite，不读取外部账号。',
    en: 'Turns long-lived facts recorded by the Router (needs, schedules, preferences) into proactive candidates when due. Facts live in the local SQLite store; no external account is read.',
  },
  schema: z.object({}).strict(),
  fields: [],
  health: [MEMORY_HEALTH],
  scope: () => ({ listened: true, observed: true, row: 'memory' }),
  channel: fileChannel(),
  policy: {
    schema: policySchema as unknown as z.ZodType<Policy & Record<string, unknown>>,
    fields: [
      {
        key: 'allowed',
        label: { zh: '允许的人', en: 'Allowed people' },
        hint: {
          zh: '记忆事实没有外部发送者，这里只用于面板展示；准入由下面的表格决定。',
          en: 'Memory facts have no external sender; this list is for display only. Admission is decided by the table below.',
        },
        type: 'rows',
        columns: [
          { key: 'id', label: { zh: 'ID', en: 'ID' }, type: 'text' },
          { key: 'name', label: { zh: '名称', en: 'Name' }, type: 'text', optional: true },
        ],
      },
    ],
    explicit: { zh: '无（记忆事实由机器产生）', en: 'None (memory facts are machine-produced)' },
    rows: () => [{
      id: 'memory',
      label: { zh: '记忆事实', en: 'Memory facts' },
      note: {
        zh: '由 kairos_memory_apply 通过 Event/Unit 写入。默认值为忽略；要让到期事实成为主动候选，请把「未列出的发送者/未点名」设为推断，并至少启用一条 Policy 规则。',
        en: 'Written through Event/Unit by kairos_memory_apply. Ignored by default; set “unlisted sender, unaddressed” to inferred and enable at least one Policy rule to let due facts become proactive candidates.',
      },
      cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: true },
    }],
  },
}
