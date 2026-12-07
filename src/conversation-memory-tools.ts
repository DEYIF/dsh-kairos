import { z } from 'zod'
import type { RuntimeLike } from './contracts.ts'
import { conversationPersonInputSchema, type ConversationMemory } from './conversation-memory.ts'
import { directRequest, type Execution, type ToolContext } from './observation-task-tools.ts'

const personListInput = z.strictObject({ label: z.string().trim().min(1).max(120).optional() })

/** The owner can supply semantic person references for the installation's configured group. */
export function registerConversationMemoryTools(
  ctx: ToolContext,
  host: Pick<RuntimeLike, 'masterId'>,
  memory: ConversationMemory,
  authorizedConversation: () => string | undefined,
): () => void {
  const installed = new WeakSet<object>()
  const disposers: (() => void)[] = []
  const install = (agent: ReturnType<ToolContext['agents']['get']>) => {
    if (agent === undefined || agent.id !== host.masterId || installed.has(agent)) return
    installed.add(agent)
    const register = <Schema extends z.ZodType>(
      name: string,
      description: string,
      schema: Schema,
      execute: (input: z.output<Schema>, conversation: string, messageId: string) => unknown,
    ) => {
      disposers.push(agent.ctx.tools.register({
        name, description, parameters: z.toJSONSchema(schema),
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute(input: unknown, execution?: Execution) {
          const messageId = directRequest(execution, host.masterId)
          if (messageId === undefined) return { ok: false, error: '人物资料仅供工作台用户直接管理' }
          const conversation = authorizedConversation()
          if (conversation === undefined) return { ok: false, error: '未配置家庭群' }
          return execute(schema.parse(input), conversation, messageId)
        },
      }))
    }
    register('kairos_conversation_person_list', '仅在工作台用户要求时查询已配置家庭群的人物资料。可按名字或称谓匹配。',
      personListInput, ({ label }, conversation) => ({
        ok: true, people: label === undefined ? memory.people(conversation) : memory.searchPeople(conversation, label),
      }))
    register('kairos_conversation_person_upsert', [
      '仅在工作台用户当前直接要求补录或修正人物时使用，并且只记录用户提供的资料。',
      '填写名字、称谓、家庭关系和人物描述。外貌线索填 appearance。更新已有记录时用查询返回的人物 ID。',
      '复用自然语言称谓和关系，避免填入飞书账号、昵称推断或账号 ID。',
    ].join('\n'), conversationPersonInputSchema, (input, conversation, messageId) => {
      const person = memory.upsertPerson(conversation, input, messageId)
      return person === undefined ? { ok: false, error: '未找到要修改的人物' } : { ok: true, person }
    })
  }
  const off = ctx.on('agent/created', ({ agent }) => install(agent))
  try {
    install(ctx.agents.get(host.masterId))
  } catch {
    // The master can be created after plugin initialization.
  }
  return () => {
    if (typeof off === 'function') off()
    for (const dispose of disposers) dispose()
  }
}
