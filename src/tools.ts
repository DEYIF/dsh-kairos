import { z } from 'zod'
import type { FactChannel, FactStore } from './facts.ts'
import type { RuntimeLike } from './contracts.ts'
import { INBOX_KIND, INBOX_SEND_URL } from './inbox-kind.ts'

interface FactTool {
  name: string
  description: string
  schema: z.ZodType
  execute(args: unknown, signal: AbortSignal | undefined): Promise<unknown>
}

const channelSchema = z.object({
  source: z.string().min(1),
  thread: z.string().min(1),
  address: z.record(z.string(), z.string()),
})

const recordSchema = z.object({
  kind: z.enum(['need', 'schedule', 'preference', 'note']).default('note')
    .describe('need=未满足的需求；schedule=有时间的日程；preference=长期偏好；note=其他事实'),
  subject: z.string().min(1).max(200).describe('一句话概括，例如“周五 14:00 评审会”或“家里饮用水不足”'),
  text: z.string().min(1).max(4000).describe('完整事实，含时间、地点、条件、相关人；不要写推测'),
  delivery: z.enum(['ticket', 'notify']).default('ticket')
    .describe('ticket=到期进入 Policy/Eval，可能创建 Ticket 做交付物；notify=纯提醒，到期由记忆 Source 直接发通知，不经过 Policy，也不创建 Ticket。纯提醒（如“提醒我打印合同”）用 notify；需要产出材料的工作用 ticket'),
  dueAt: z.string().optional().describe('ISO-8601 时间；省略表示只存入长期记忆，不会主动提醒。需要到点提醒时再给时间，不要只写在 text 里'),
  channel: channelSchema.optional().describe('来源会话；从飞书/微信消息提取事实时，原样传入消息行里的 channel，提醒和结果会回到该会话。省略则写本地文件 Outbox'),
  evidence: z.string().max(4000).optional().describe('触发这条事实的用户原话或消息引用，便于审计'),
})

const listSchema = z.object({
  status: z.enum(['stored', 'waiting', 'due', 'done', 'cancelled']).optional().describe('只看某个状态'),
  limit: z.number().int().min(1).max(100).default(50),
})

const cancelSchema = z.object({
  id: z.string().min(1).describe('kairos_fact_list 返回的事实 ID'),
})

/**
 * The model sometimes omits the optional channel even when the prompt carries it. The evidence convention names the
 * Feishu chat, so recover it here rather than silently falling back to the local file Outbox.
 */
export function channelFromEvidence(evidence: string | undefined): FactChannel | undefined {
  const chatId = evidence?.match(/\boc_[A-Za-z0-9]+\b/)?.[0]
  if (chatId === undefined) return undefined
  return {
    source: INBOX_KIND,
    thread: chatId,
    address: { chatId, bridgeUrl: INBOX_SEND_URL },
  }
}

function tools(store: FactStore): FactTool[] {
  return [
    {
      name: 'kairos_fact_record',
      description: '记录一条长期事实（需求/日程/偏好），到期后由记忆 Source 处理。`delivery` 选择 `ticket`（默认，经 Policy/Eval 变成可能的工作）或 `notify`（纯提醒，直接发通知，不创建 Ticket）。只在用户明确要求记住或提醒，或你已从对话中确认事实时调用；不要记录寒暄、临时状态或你自己的推测。',
      schema: recordSchema,
      async execute(raw) {
        const input = raw as z.infer<typeof recordSchema>
        const channel = input.channel ?? channelFromEvidence(input.evidence)
        const fact = store.record({ ...input, ...(channel === undefined ? {} : { channel }) })
        return { ok: true, fact }
      },
    },
    {
      name: 'kairos_fact_list',
      description: '列出已记录的记忆事实，按创建时间倒序。用于回答“你记得什么”、检查待办、或确认是否已经记录过。',
      schema: listSchema,
      async execute(raw) {
        const input = raw as z.infer<typeof listSchema>
        const facts = store.list().filter(fact => input.status === undefined || fact.status === input.status).slice(0, input.limit)
        return { ok: true, facts }
      },
    },
    {
      name: 'kairos_fact_cancel',
      description: '取消一条记忆事实，使它不再产生主动候选。用户说“不用提醒了/那件事取消了”时调用。',
      schema: cancelSchema,
      async execute(raw) {
        const input = raw as z.infer<typeof cancelSchema>
        const fact = store.cancel(input.id)
        return fact === undefined ? { ok: false, error: `没有找到事实 ${input.id}` } : { ok: true, fact }
      },
    },
  ]
}

interface AgentLike {
  id: string
  ctx: { tools: { register(definition: Record<string, unknown>): () => void } }
}

interface ToolContext {
  on(event: 'agent/created', listener: (payload: { agent: AgentLike }) => void): (() => void) | void
  agents: { get(id: string): AgentLike | undefined }
}

/**
 * Registers the Router-only fact tools on the master agent. Scoped registrations stay visible through `restrict`, so the
 * upstream Router's tool allow-list does not need to change.
 */
export function registerFactTools(ctx: ToolContext, host: RuntimeLike, store: FactStore): () => void {
  const disposers: (() => void)[] = []
  const seen = new Set<string>()
  const install = (agent: AgentLike | undefined): void => {
    if (!agent || agent.id !== host.masterId || seen.has(agent.id)) return
    seen.add(agent.id)
    for (const spec of tools(store)) {
      disposers.push(agent.ctx.tools.register({
        name: spec.name,
        description: spec.description,
        parameters: z.toJSONSchema(spec.schema),
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        execute: (args: unknown, execution: { signal?: AbortSignal }) => spec.execute(spec.schema.parse(args), execution?.signal),
      }))
    }
  }
  const off = ctx.on('agent/created', ({ agent }) => install(agent))
  try {
    install(ctx.agents.get(host.masterId))
  } catch {
    // The master agent may not exist yet; `agent/created` will install the tools when it does.
  }
  return () => {
    if (typeof off === 'function') off()
    for (const dispose of disposers) dispose()
  }
}
