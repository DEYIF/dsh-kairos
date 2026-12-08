import { copyFileSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type { FactChannel, FactImportance, FactStore } from './facts.ts'
import { factChannels, primaryChannel } from './facts.ts'
import type { RuntimeLike } from './contracts.ts'
import { INBOX_KIND, INBOX_SEND_URL } from './inbox-kind.ts'
import type { Esp32EventCorrectionTurn } from './esp32-voice.ts'
import { inboxRelaySources, type FeishuMessageSource, type InboxSources, type RelayMessage } from './inbox-source.ts'
import { InboxEffects } from './inbox-effects.ts'
import type { JsonState, KeyValueState } from './data.ts'
import { listenOnEsp32, playOnEsp32, snapshotOnEsp32 } from './esp32-kind.ts'
import type { SenseOutcome } from './sense-service.ts'
import { EventStore, relatedEvents, type EventMemory } from './events.ts'
import type { ObservationStore } from './observations.ts'
import type { PerceptionProvider } from './perception.ts'
import { guardDelivery } from './safety.ts'
import { applyToolPrompts } from './tool-prompts.ts'
import { esp32Channel, resolveChannelPlan } from './delivery.ts'
import { DUET_KIND } from './duet.ts'
import type { ChannelTarget } from './delivery.ts'
import { cancelUnit, rebuildUnit } from './unit-service.ts'
import type { UnitServiceInput } from './unit-service.ts'
import type { UnitServiceSnapshot, UnitStore } from './units.ts'
import { unitAllowsDelivery } from './units.ts'
import type { AvailabilityStore } from './availability.ts'
import { searchWorkspace, readWorkspaceText } from './workspace.ts'
import type { ReportStore } from './reports.ts'
import { MemoryGateway, resolveEventTime } from './memory.ts'
import type { DeliveryAudience, Principal } from './audience.ts'
import { DEFAULT_TIME_ZONE, localDate, resolveTime, timeIntentSchema } from './time.ts'
import type { TimeContext } from './time.ts'
import type { Fact } from './facts.ts'
import { handleVoiceEventCorrection, voiceEventCorrectionSchema } from './voice-event-correction.ts'

export interface ToolExtras {
  inboxState?: Pick<KeyValueState, 'get' | 'set'> & Partial<Pick<JsonState, 'transaction'>>
  inboxEffects?: InboxEffects
  availability?: AvailabilityStore
  reports?: ReportStore
  workspaceDir?: string
  dataDir?: string
  principal?: Principal
  timeContext?: TimeContext
  withdrawReminder?: (fact: Fact) => void
  esp32Reply?: (observationId: string, text: string) => { ok: boolean; error?: string }
  esp32Correction?: (message: RelayMessage) => Esp32EventCorrectionTurn | undefined
}

interface FactTool {
  name: string
  description: string
  schema: z.ZodType
  execute(args: unknown, signal: AbortSignal | undefined, inbox?: InboxSources, correction?: Esp32EventCorrectionTurn): Promise<unknown>
}

const messageOriginSchema = z.object({ kind: z.literal('message'), id: z.string().min(1) })

function meetingSource(
  inbox: InboxSources | undefined,
  origin?: z.infer<typeof messageOriginSchema>,
): FeishuMessageSource | undefined {
  if (inbox === undefined || inbox?.length === 0) return undefined
  const source = origin === undefined
    ? (inbox?.length === 1 ? inbox[0] : undefined)
    : inbox?.find(message => origin.id === `feishu:${message.messageId}`)
  if (source === undefined) throw new Error('缺少本轮可核验的飞书来源消息')
  return source
}

function canAccessEvent(event: EventMemory, inbox?: InboxSources): boolean {
  return inbox === undefined || (inbox !== null && event.source?.chatId === inbox[0]?.chatId)
}

function canAccessFact(fact: Fact, events: EventStore | undefined, inbox?: InboxSources): boolean {
  if (inbox === undefined) return true
  if (inbox === null) return false
  const chatId = inbox[0]?.chatId
  if (fact.eventId === undefined) return fact.source?.chatId === chatId
  const event = events?.get(fact.eventId)
  return event !== undefined && event.source?.chatId === chatId
    && (fact.source === undefined || fact.source.chatId === chatId)
}

function decisionIsCurrent(fact: Fact, version: number | undefined, units: UnitStore | undefined): boolean {
  const unit = fact.unitId === undefined ? undefined : units?.get(fact.unitId)
  const now = Date.now()
  return (version ?? 0) === (fact.deliveryVersion ?? 0)
    && unitAllowsDelivery(unit)
    && (fact.status === 'due' || fact.status === 'waiting')
    && fact.dueAt !== undefined && Date.parse(fact.dueAt) <= now
    && (fact.availableAt === undefined || Date.parse(fact.availableAt) <= now)
}

const channelSchema = z.object({
  source: z.string().min(1),
  thread: z.string().min(1),
  address: z.record(z.string(), z.string()),
})

const targetSchema = z.enum(['feishu', 'esp32'])
const importanceSchema = z.enum(['low', 'normal', 'high', 'critical'])
const interruptionPolicySchema = z.enum(['direct', 'sense', 'plan'])
const audienceSchema = z.enum(['owner_private', 'origin_thread', 'owner_approved_group'])
const observationIdsSchema = z.array(z.string().min(1)).max(3)

const recordSchema = z.object({
  kind: z.enum(['need', 'schedule', 'preference', 'note']).default('note')
    .describe('need=未满足的需求；schedule=有时间的日程；preference=长期偏好；note=其他事实'),
  subject: z.string().min(1).max(200).describe('一句话概括，例如“周五 14:00 评审会”或“家里饮用水不足”'),
  text: z.string().min(1).max(4000).describe('完整事实，含时间、地点、条件、相关人；不要写推测'),
  speech: z.string().trim().min(1).max(120).optional().describe('只给语音渠道的一句短摘要（40–80 个中文字）；省略时用 subject。完整内容仍放 text，供飞书等文字渠道使用'),
  delivery: z.enum(['ticket', 'notify']).default('ticket')
    .describe('ticket=到期进入 Policy/Eval，可能创建 Ticket 做交付物；notify=纯提醒，到期由记忆 Source 直接发通知，不经过 Policy，也不创建 Ticket。纯提醒（如“提醒我打印合同”）用 notify；需要产出材料的工作用 ticket'),
  dueAt: z.string().optional().describe('ISO-8601 时间；省略表示只存入长期记忆，不会主动提醒。需要到点提醒时再给时间，不要只写在 text 里'),
  eventId: z.string().min(1).optional().describe('关联的事件 ID；从已有事件产生的提醒/任务必须带上它，便于事件更新时联动修改'),
  channel: channelSchema.optional().describe('来源会话；从飞书/微信消息提取事实时，原样传入消息行里的 channel，提醒和结果会回到该会话。省略则写本地文件 Outbox'),
  channels: z.array(channelSchema).max(5).optional().describe('一条事实的多个投递目的地；纯提醒会逐个发送，旧 channel 仍作为主渠道'),
  targets: z.array(targetSchema).max(2).optional().describe('Router 的渠道意图：feishu 消息、esp32 语音；只决定渠道，不决定是否执行'),
  importance: importanceSchema.optional().describe('事情重要性：high/critical 的纯提醒默认可加语音，normal/low 默认只发消息；用户显式指定时优先'),
  interruptionPolicy: interruptionPolicySchema.optional().describe('direct=到期直接发送（默认）；sense=到期先让 Router 调 kairos_device_sense 观察环境，再用 kairos_fact_deliver 选择文字/语音。用于“到点看情况再提醒”的会议场景'),
  audience: audienceSchema.optional().describe('交付边界：owner_private=私聊 owner；origin_thread=回原会话；owner_approved_group=明确允许的群。交付件默认 owner_private；没有私聊绑定时拒绝发送'),
  observationIds: observationIdsSchema.optional().describe('支持这条事实的 Observation ID；只能引用 kairos_observation_list 中真实存在的观察'),
  evidence: z.string().max(4000).optional().describe('触发这条事实的用户原话或消息引用，便于审计'),
})

const listSchema = z.object({
  status: z.enum(['stored', 'waiting', 'due', 'done', 'cancelled']).optional().describe('只看某个状态'),
  limit: z.number().int().min(1).max(100).default(50),
})

const cancelSchema = z.object({
  id: z.string().min(1).describe('kairos_fact_list 返回的事实 ID'),
  deliveryVersion: z.number().int().min(0).optional().describe('源于到期计划提示时，使用提示中的投递版本'),
})

const deviceSaySchema = z.object({
  text: z.string().trim().min(1).max(600).describe('要用 ESP32 朗读的文字'),
  display: z.string().max(160).optional().describe('兼容旧设备的屏幕短文本'),
  device: z.string().max(200).optional().describe('设备 ID，省略用网关默认值'),
  replyTo: z.string().min(1).max(80).optional().describe('回复刚由 ESP32 发起的语音时，填该次语音的 Observation ID'),
}).strict()

const deviceObserveSchema = z.object({
  reason: z.string().max(200).optional().describe('为什么现在要观察；只用于审计，不写记忆'),
}).strict()

const deviceListenSchema = z.object({
  reason: z.string().max(200).optional().describe('为什么现在要听；只用于审计，不写记忆'),
}).strict()

const deviceSenseSchema = z.object({
  reason: z.string().max(200).optional().describe('为什么现在要 Sense；只用于审计，不写记忆'),
  device: z.string().min(1).max(80).optional().describe('目标设备 ID，省略用网关默认值'),
}).strict()

export type SenseRunner = (trigger: 'user' | 'router' | 'schedule', device?: string) => Promise<SenseOutcome>

const updateSchema = z.object({
  id: z.string().min(1).describe('要修改的事实 ID'),
  subject: z.string().min(1).max(200).optional().describe('新的标题'),
  text: z.string().min(1).max(4000).optional().describe('新的完整内容'),
  speech: z.string().trim().min(1).max(120).optional().describe('新的语音短摘要；只影响 ESP32 语音，不影响文字渠道'),
  dueAt: z.string().optional().describe('新的 ISO-8601 到期时间；不要用它清空时间'),
  status: z.enum(['stored', 'waiting', 'due', 'done', 'cancelled']).optional().describe('显式改状态；一般不用手改 done'),
  delivery: z.enum(['ticket', 'notify']).optional().describe('ticket=可能形成工作；notify=纯提醒'),
  eventId: z.string().min(1).optional().describe('关联的事件 ID'),
  observationIds: observationIdsSchema.optional().describe('替换该事实引用的 Observation ID'),
  channels: z.array(channelSchema).max(5).optional().describe('替换该事实的全部投递目的地；纯提醒会逐个发送'),
  targets: z.array(targetSchema).max(2).optional().describe('按 Router 意图重算投递渠道：feishu / esp32'),
  importance: importanceSchema.optional().describe('重新判断重要性；影响纯提醒是否默认加语音'),
  interruptionPolicy: interruptionPolicySchema.optional().describe('direct=到期直接发送；sense=先感知再选渠道；plan=先查工作区/报告决定提醒、建单或跳过'),
  audience: audienceSchema.optional().describe('交付边界；交付件默认 owner_private，缺私聊绑定则拒绝发送'),
  evidence: z.string().max(4000).optional().describe('修改依据：新消息、用户原话或事件 id'),
}).describe('至少提供 id 和一个要改的字段')

const factDeliverSchema = z.object({
  factId: z.string().min(1).describe('已到期、interruptionPolicy=sense 的 Fact ID'),
  deliveryVersion: z.number().int().min(0).optional().describe('感知或计划决策提示中的投递版本'),
  mode: z.enum(['text', 'voice', 'both']).describe('text=只发文字渠道；voice=只发 ESP32 语音；both=两者都发'),
  audience: audienceSchema.optional().describe('文字结果的交付边界；交付件默认 owner_private，普通提醒默认 origin_thread'),
  reportId: z.string().optional().describe('要随文字消息发送的报告 ID；voice 模式不会发送文件'),
  observationIds: observationIdsSchema.optional().describe('做出判断所依据的 Observation ID；没有可靠观察时省略'),
  reason: z.string().max(1200).optional().describe('为什么选择这个渠道；例如“摄像头遮挡、音频安静，按 demo 回退语音”'),
}).strict()

const eventFactSchema = z.object({
  text: z.string().min(1).max(2000).describe('事件内的一条事实'),
  kind: z.enum(['schedule', 'topic', 'need', 'preference', 'note']).default('note'),
  status: z.enum(['active', 'resolved']).default('active'),
  observationIds: observationIdsSchema.optional().describe('支持这条事件事实的 Observation ID'),
})

const eventCueSchema = z.object({
  type: z.enum(['time', 'event']).describe('time=到某个时间再想起；event=出现某个情况时再想起'),
  at: z.string().optional().describe('time cue 的 ISO-8601 时间'),
  when: z.string().optional().describe('event cue 的自然语言条件'),
  reason: z.string().optional().describe('为什么这时要想起它'),
})

const eventLinkSchema = z.object({
  toEventId: z.string().min(1).describe('已有事件的 id；边只能指向过去的事件'),
  relation: z.enum(['updates', 'resolves', 'followup', 'mentions']),
  evidence: z.string().max(2000).optional().describe('新消息中支持这条关系的明确证据'),
})

const eventUpsertSchema = z.object({
  eventKey: z.string().min(1).max(200).describe('稳定键，例如 meeting:2026-11-26T15:00+08:00；同一事件必须复用'),
  title: z.string().min(1).max(300).describe('事件标题，例如“与设计团队评审 Proactive Agent 方案”'),
  time: z.string().optional().describe('事件发生的 ISO-8601 时刻，含 Z 或 UTC 偏移；与 timeIntent 二选一'),
  timeIntent: timeIntentSchema.optional(),
  participants: z.array(z.string()).optional().describe('参与人/相关人'),
  context: z.string().max(4000).optional().describe('背景、主题、承诺和当前状态'),
  facts: z.array(eventFactSchema).optional().describe('事件内的事实；不必拆成独立 Fact'),
  cues: z.array(eventCueSchema).optional().describe('未来在什么时间/什么情况下应该再想起这个事件'),
  links: z.array(eventLinkSchema).optional().describe('与已有事件的关系，必须有证据'),
  status: z.enum(['active', 'resolved', 'expired']).optional(),
})
const eventUpsertToolSchema = eventUpsertSchema.extend({
  origin: messageOriginSchema.optional().describe('触发操作的本轮原始飞书消息 origin'),
})

const eventListSchema = z.object({
  origin: messageOriginSchema.optional().describe('触发查询的本轮原始飞书消息 origin'),
  query: z.string().optional().describe('按语义/关键词查找相关事件；省略则按更新时间列出'),
  onDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('按用户时区查询事件发生的本地日期 YYYY-MM-DD'),
  status: z.enum(['active', 'resolved', 'expired']).optional(),
  limit: z.number().int().min(1).max(50).default(8),
})

const factLinkSchema = z.object({
  factId: z.string().min(1).describe('已有 Fact ID'),
  eventId: z.string().min(1).describe('要关联的 Event ID'),
  serviceKey: z.string().min(1).max(120).optional()
    .describe('可选，Unit 内稳定键；省略则沿用 Fact 原 serviceKey 或 linked-<factId前8位>'),
}).strict()

const unitServiceSchema = z.object({
  serviceKey: z.string().min(1).max(120).describe('单元内稳定键，例如 reminder/outline/materials；重审时用它匹配旧服务'),
  kind: z.enum(['need', 'schedule', 'preference', 'note']).default('note'),
  subject: z.string().min(1).max(200).describe('子服务一句话目标'),
  text: z.string().min(1).max(4000).describe('子服务完整内容，含时间、交付物要求或提醒话术'),
  speech: z.string().min(1).max(120).optional().describe('语音短摘要；用户要求逐字播报时与 speechMode=verbatim 同用'),
  speechMode: z.enum(['auto', 'verbatim']).optional().describe('auto 按事件时间生成中性文案；verbatim 逐字朗读用户指定的 speech'),
  delivery: z.enum(['ticket', 'notify']).default('ticket').describe('notify=纯提醒；ticket=需要产出交付物的工作'),
  dueAt: z.string().optional().describe('原定服务的 ISO-8601 时刻，含 Z 或 UTC 偏移；与 dueIntent 二选一'),
  dueIntent: timeIntentSchema.optional(),
  timing: z.enum(['flexible', 'hard']).optional().describe('flexible 忙碌时延至空闲并留 10 分钟；只有用户明确要求准点打断时用 hard'),
  channels: z.array(channelSchema).max(5).optional().describe('显式指定投递渠道；优先级最高'),
  targets: z.array(targetSchema).max(2).optional().describe('渠道意图：feishu / esp32'),
  importance: importanceSchema.optional(),
  interruptionPolicy: interruptionPolicySchema.optional().describe('direct=到期直接发送；sense=到期先让 Router Sense 环境再选文字/语音。会议、考试等硬 due 提醒默认 sense。'),
  audience: audienceSchema.optional().describe('子服务的交付边界；交付件默认 owner_private，普通提醒默认 origin_thread'),
  observationIds: observationIdsSchema.optional().describe('支持该服务的 Observation ID'),
})

const memoryApplySchema = z.object({
  event: eventUpsertSchema,
  origin: messageOriginSchema.optional().describe('触发操作的本轮原始飞书消息 origin'),
  serviceUpdate: z.enum(['reschedule', 'cancel-reminders']).optional().describe('只改期用 reschedule 并传新时间，只取消提醒用 cancel-reminders。这两种操作都保留材料工作，services 留空。'),
  services: z.array(unitServiceSchema).max(20).default([])
    .describe('该 Event 的完整子服务列表；可以为空，表示这件事情暂时没有要执行的动作'),
  importance: importanceSchema.optional().describe('整个单元的重要性，子服务可覆盖'),
  fallbackChannel: channelSchema.optional().describe('子服务未显式指定渠道时的默认来源会话'),
})

const unitRebuildSchema = z.object({
  eventId: z.string().min(1).describe('需要重审的事件 ID'),
  services: z.array(unitServiceSchema).max(20).describe('该单元完整的新子服务列表；空列表移除全部未完成服务'),
  importance: importanceSchema.optional().describe('整个单元的重要性，子服务可覆盖'),
  fallbackChannel: channelSchema.optional().describe('没有显式 channels 的子服务的默认会话；通常传当前飞书消息的 channel'),
}).describe('用一个完整服务列表重建主动单元；先校验全部服务，失败时单元保持 stale')

const observationListSchema = z.object({
  modality: z.enum(['image', 'audio']).optional().describe('只看图像或音频观察'),
  limit: z.number().int().min(1).max(50).default(10),
})

const observationGetSchema = z.object({
  id: z.string().min(1).describe('Observation ID'),
})

const unitCancelSchema = z.object({
  unitId: z.string().min(1).optional().describe('主动单元 ID；与 eventId 二选一'),
  eventId: z.string().min(1).optional().describe('按事件取消整个单元及其未完成子服务'),
}).describe('取消一个主动单元；用户说“这个会不开了/不用再提醒了”时调用')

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

export function tools(
  store: FactStore,
  events?: EventStore,
  units?: UnitStore,
  observations?: ObservationStore,
  perception?: PerceptionProvider,
  sense?: SenseRunner,
  extras: ToolExtras = {},
): FactTool[] {
  const inboxEffects = extras.inboxEffects ?? (extras.inboxState === undefined ? undefined : new InboxEffects(extras.inboxState))
  const facts: FactTool[] = [
    {
      name: 'kairos_fact_record',
      description: '记录一条长期事实（需求/日程/偏好），到期后由记忆 Source 处理。`delivery` 选择 `ticket`（默认，经 Policy/Eval 变成可能的工作）或 `notify`（纯提醒，直接发通知，不创建 Ticket）。有 eventId 时关联到事件。用 `channels` 明确指定投递渠道，或用 `targets` 表达飞书/语音意图；多个 `channels` 会逐个投递，高重要性纯提醒按策略加语音。只在用户明确要求记住或提醒，或你已从对话中确认事实时调用；不要记录寒暄、临时状态或你自己的推测。转账/支付、删除或移除成员会被代码级安全闸降级为纯提醒。',
      schema: recordSchema,
      async execute(raw) {
        const input = raw as z.infer<typeof recordSchema>
        const channel = input.channel ?? channelFromEvidence(input.evidence)
        const guard = guardDelivery(input.delivery, `${input.subject}\n${input.text}`)
        const plan = resolveChannelPlan({
          fallback: channel,
          importance: input.importance ?? 'normal',
          ...(input.targets === undefined ? {} : { targets: input.targets }),
          ...(input.channels === undefined ? {} : { explicitChannels: input.channels }),
          allowVoice: guard.delivery === 'notify',
        })
        const { targets: _targets, ...rest } = input
        const dueDetails = input.dueAt === undefined ? undefined : resolveTime(input.dueAt, extras.timeContext)
        const fact = store.record({
          ...rest,
          ...(dueDetails === undefined ? {} : { dueAt: dueDetails.at, dueDetails }),
          delivery: guard.delivery,
          ...(plan.channels.length === 0 ? {} : { channels: plan.channels, channel: plan.channels[0] }),
          channelSource: plan.source,
          channelReason: plan.reason,
          ...(guard.blocked ? { text: `${input.text}\n\n[安全策略] “${guard.reason}”操作不会自动执行，仅作为提醒。` } : {}),
        })
        return { ok: true, fact, ...(guard.blocked ? { blocked: guard.reason } : {}) }
      },
    },
    {
      name: 'kairos_fact_list',
      description: '列出已记录的记忆事实，按创建时间倒序。用于回答“你记得什么”、检查待办、或确认是否已经记录过。',
      schema: listSchema,
      async execute(raw, _signal, inbox) {
        const input = raw as z.infer<typeof listSchema>
        const facts = store.list().filter(fact => canAccessFact(fact, events, inbox)
          && (input.status === undefined || fact.status === input.status)).slice(0, input.limit)
        return { ok: true, facts }
      },
    },
    {
      name: 'kairos_fact_cancel',
      description: '取消一条记忆事实，使它不再产生主动候选。用户说“不用提醒了/那件事取消了”时调用。',
      schema: cancelSchema,
      async execute(raw, _signal, inbox) {
        const input = raw as z.infer<typeof cancelSchema>
        const previous = store.get(input.id)
        if (previous === undefined || !canAccessFact(previous, events, inbox)) return { ok: false, error: `没有找到事实 ${input.id}` }
        if (input.deliveryVersion !== undefined && (previous.deliveryVersion ?? 0) !== input.deliveryVersion) {
          return { ok: false, error: '服务已重新排程，请使用最新的计划决策' }
        }
        extras.withdrawReminder?.(previous)
        const fact = store.cancel(input.id)
        return fact === undefined ? { ok: false, error: `没有找到事实 ${input.id}` } : { ok: true, fact }
      },
    },
    {
      name: 'kairos_fact_deliver',
      description: '为一条已到期、interruptionPolicy=sense 的提醒做最终投递决策。通常先调用 kairos_device_sense，再按观察结果选择 text（会议/有人说话）、voice（摄像头遮挡、unknown 或独处安静）或 both。它只记录决策并更新渠道，下一次 memory watch 才发送；不要伪造观察，也不要用它直接回复用户。',
      schema: factDeliverSchema,
      async execute(raw, _signal, inbox) {
        const input = raw as z.infer<typeof factDeliverSchema>
        const fact = store.get(input.factId)
        if (fact === undefined || !canAccessFact(fact, events, inbox)) return { ok: false, error: `没有找到事实 ${input.factId}` }
        if (!decisionIsCurrent(fact, input.deliveryVersion, units)) {
          return { ok: false, error: '提醒当前无法投递，请核对到期时间、状态和投递版本' }
        }
        const existing = factChannels(fact)
        const textChannel = existing.find(channel => channel.source !== 'kairos-esp32' && channel.source !== DUET_KIND)
        const voiceChannel = existing.find(channel => channel.source === 'kairos-esp32') ?? esp32Channel()
        const channels = input.mode === 'voice'
          ? [voiceChannel]
          : input.mode === 'text'
            ? textChannel === undefined ? [] : [textChannel]
            : textChannel === undefined ? [] : [textChannel, voiceChannel]
        if (channels.length === 0) {
          return { ok: false, error: '这条事实没有可用的文字渠道；请先补 channel，或选择 voice' }
        }
        const report = input.reportId === undefined ? undefined : extras.reports?.get(input.reportId)
        if (input.reportId !== undefined && report === undefined) return { ok: false, error: `没有找到报告 ${input.reportId}` }
        const version = report === undefined ? undefined : extras.reports?.latestPath(report)
        if (report !== undefined && version === undefined) return { ok: false, error: '报告没有可用版本' }
        let attachmentPath: string | undefined
        if (report !== undefined && version !== undefined && input.mode !== 'voice') {
          attachmentPath = version.path
          if (extras.dataDir !== undefined) {
            const targetDir = join(extras.dataDir, 'work', 'reports')
            mkdirSync(targetDir, { recursive: true })
            const target = join(targetDir, `${report.id}-${basename(version.path)}`)
            copyFileSync(version.path, target)
            attachmentPath = target
          }
        }
        const updated = store.update(fact.id, {
          channels,
          channel: channels[0],
          ...(input.audience === undefined ? {} : { audience: input.audience }),
          interruptionPolicy: 'direct',
          ...(input.observationIds === undefined ? {} : { observationIds: input.observationIds }),
          ...(report === undefined || attachmentPath === undefined
            ? {}
            : { reportId: report.id, attachments: [attachmentPath] }),
          ...(input.reason === undefined ? {} : { evidence: `${fact.evidence ?? ''}\n[投递决策] ${input.reason}`.trim() }),
        })
        return {
          ok: true,
          fact: updated,
          mode: input.mode,
          channels,
          message: '投递决策已记录；memory Source 将在下一次轮询按选定渠道发送。',
        }
      },
    },
    {
      name: 'kairos_fact_update',
      description: '修改已有事实的标题、内容、时间、状态或关联事件。后续消息补充/更正同一件事时用它，不要重复新建事实。用户说“时间改了/不用了/这件事属于那个会”时调用。',
      schema: updateSchema,
      async execute(raw) {
        const input = raw as z.infer<typeof updateSchema>
        const previous = store.get(input.id)
        if (!previous) return { ok: false, error: `没有找到事实 ${input.id}` }
        const guard = guardDelivery(
          input.delivery ?? previous.delivery ?? 'ticket',
          `${input.subject ?? previous.subject}\n${input.text ?? previous.text}`,
        )
        const { id, targets: _targets, ...patch } = input
        const recalculateChannels = input.channels !== undefined || input.targets !== undefined || input.importance !== undefined
        const plan = recalculateChannels
          ? resolveChannelPlan({
            fallback: primaryChannel(previous),
            importance: input.importance ?? previous.importance ?? 'normal',
            ...(input.targets === undefined ? {} : { targets: input.targets }),
            ...(input.channels === undefined ? {} : { explicitChannels: input.channels }),
            allowVoice: guard.delivery === 'notify',
          })
          : undefined
        const fact = store.update(id, {
          ...patch,
          ...(plan === undefined
            ? {}
            : {
              channels: plan.channels,
              ...(plan.channels[0] === undefined ? {} : { channel: plan.channels[0] }),
              channelSource: plan.source,
              channelReason: plan.reason,
            }),
          ...(guard.blocked ? { delivery: 'notify' } : {}),
        })
        return { ok: true, fact, ...(guard.blocked ? { blocked: guard.reason } : {}) }
      },
    },
  ]
  const extraTools: FactTool[] = []
  if (extras.availability !== undefined) {
    const availability = extras.availability
    extraTools.push(
      {
        name: 'kairos_availability_set',
        description: '登记用户全局忙碌区间（不挂 Event/Unit）。用户说“14:00-16:00 开会/勿扰”时调用。',
        schema: z.object({
          title: z.string().trim().min(1).max(120),
          startAt: z.union([z.string().min(1), timeIntentSchema]),
          endAt: z.union([z.string().min(1), timeIntentSchema]),
        }),
        async execute(raw) {
          const input = raw as { title: string; startAt: Parameters<typeof resolveTime>[0]; endAt: Parameters<typeof resolveTime>[0] }
          try {
            const startDetails = resolveTime(input.startAt, extras.timeContext)
            const endDetails = resolveTime(input.endAt, extras.timeContext)
            return { ok: true, availability: availability.record({
              title: input.title, startAt: startDetails.at, endAt: endDetails.at, startDetails, endDetails,
            }) }
          } catch (error) {
            return { ok: false, error: String(error) }
          }
        },
      },
      {
        name: 'kairos_availability_list',
        description: '列出当前和未来的全局忙碌区间。',
        schema: z.object({}),
        async execute() { return { ok: true, availability: availability.list() } },
      },
      {
        name: 'kairos_availability_next',
        description: '确定性计算某个时刻之后的下一个可用时间；忙碌中会自动加 10 分钟缓冲。',
        schema: z.object({
          from: z.union([z.string().min(1), timeIntentSchema]).optional(),
          bufferMinutes: z.number().int().min(0).max(120).default(10),
        }),
        async execute(raw) {
          const input = raw as { from?: Parameters<typeof resolveTime>[0]; bufferMinutes: number }
          try {
            const from = input.from === undefined ? undefined : resolveTime(input.from, extras.timeContext)
            return { ok: true, nextAvailableAt: availability.nextAvailableAt(from?.at, input.bufferMinutes * 60_000) }
          } catch (error) {
            return { ok: false, error: String(error) }
          }
        },
      },
      {
        name: 'kairos_availability_cancel',
        description: '取消一条全局忙碌区间。',
        schema: z.object({ id: z.string().min(1) }),
        async execute(raw) {
          const input = raw as { id: string }
          const item = availability.cancel(input.id)
          return item === undefined ? { ok: false, error: '没有找到该忙碌区间' } : { ok: true, availability: item }
        },
      },
    )
  }
  if (extras.workspaceDir !== undefined && extras.workspaceDir.trim() !== '') {
    const root = extras.workspaceDir
    extraTools.push(
      {
        name: 'kairos_workspace_search',
        description: '在只读工作区中按关键词搜索文本文件，返回相对路径和片段；不会读取工作区外文件。',
        schema: z.object({ query: z.string().trim().max(200), limit: z.number().int().min(1).max(50).default(10) }),
        async execute(raw) {
          const input = raw as { query: string; limit: number }
          try { return { ok: true, hits: searchWorkspace(root, input.query, input.limit) } } catch (error) { return { ok: false, error: String(error) } }
        },
      },
      {
        name: 'kairos_workspace_read',
        description: '读取工作区内一个文本文件；只允许普通文本文件，不能越过工作区根目录。',
        schema: z.object({ path: z.string().min(1) }),
        async execute(raw) {
          const input = raw as { path: string }
          try { return { ok: true, ...readWorkspaceText(root, input.path) } } catch (error) { return { ok: false, error: String(error) } }
        },
      },
    )
  }
  if (extras.reports !== undefined) {
    const reports = extras.reports
    extraTools.push(
      {
        name: 'kairos_report_record',
        description: '登记一份报告的版本（同一 reportId 追加版本）。报告正文是文件，不是消息文本。',
        schema: z.object({
          id: z.string().optional(),
          title: z.string().min(1).max(200),
          path: z.string().min(1),
          summary: z.string().min(1).max(4000),
          eventId: z.string().optional(),
          thread: z.string().optional(),
        }),
        async execute(raw) {
          const input = raw as { id?: string; title: string; path: string; summary: string; eventId?: string; thread?: string }
          return { ok: true, report: reports.record(input) }
        },
      },
      {
        name: 'kairos_report_list',
        description: '列出报告及版本。用户说“刚才那份报告再短一点”时先查这个，拿到 reportId 和最新版本。',
        schema: z.object({}),
        async execute() { return { ok: true, reports: reports.list() } },
      },
      {
        name: 'kairos_work_request',
        description: '把一个已到期的提醒转成 Worker 任务（Ticket），用于生成/修改报告。必须先有 due fact；可选 reportId 表示这是新版本。',
        schema: z.object({
          factId: z.string().min(1),
          deliveryVersion: z.number().int().min(0).optional().describe('到期计划提示中的投递版本'),
          subject: z.string().min(1).max(200),
          text: z.string().min(1).max(4000),
          reportId: z.string().optional(),
          audience: audienceSchema.optional(),
        }),
        async execute(raw: unknown, _signal: AbortSignal | undefined, inbox?: InboxSources) {
          const input = raw as { factId: string; subject: string; text: string; reportId?: string; audience?: DeliveryAudience; deliveryVersion?: number }
          const previous = store.get(input.factId)
          if (previous === undefined || !canAccessFact(previous, events, inbox)) return { ok: false, error: '没有找到到期事实' }
          if (!decisionIsCurrent(previous, input.deliveryVersion, units)) {
            return { ok: false, error: '服务当前无法执行，请核对到期时间、状态和投递版本' }
          }
          if (events !== undefined && previous.eventId === undefined) {
            return { ok: false, error: '该事实没有 Event 根；请先用 kairos_memory_apply 或 kairos_fact_link_event 把它归入 Event/Unit，再创建报告任务' }
          }
          const inherited = factChannels(previous)
          const fact = store.record({
            kind: 'need',
            subject: input.subject,
            text: input.text,
            delivery: 'ticket',
            dueAt: new Date().toISOString(),
            ...(inherited.length === 0 ? {} : { channels: inherited, channel: inherited[0] }),
            ...(previous.eventId === undefined ? {} : { eventId: previous.eventId }),
            ...(previous.unitId === undefined ? {} : { unitId: previous.unitId }),
            reportId: input.reportId ?? previous.reportId ?? previous.id,
            audience: input.audience ?? previous.audience ?? 'owner_private',
            ...(previous.observationIds === undefined ? {} : { observationIds: previous.observationIds }),
          })
          if (events !== undefined && units !== undefined && previous.eventId !== undefined) {
            try {
              const gateway = new MemoryGateway(events, units, store, extras.timeContext, extras.withdrawReminder)
              gateway.linkFact(fact.id, previous.eventId, `work-${fact.id.slice(0, 8)}`)
            } catch (error) {
              store.update(fact.id, { status: 'cancelled' })
              return { ok: false, error: `报告任务无法归入 Event/Unit：${String(error)}` }
            }
          }
          store.update(previous.id, { status: 'done' })
          const linked = store.get(fact.id) ?? fact
          return { ok: true, fact: linked, message: '已创建报告任务；Worker 完成后结果会回到当前会话。' }
        },
      },
    )
  }
  const memory = events !== undefined && units !== undefined
    ? new MemoryGateway(events, units, store, extras.timeContext, extras.withdrawReminder)
    : undefined
  // Bare fact writes are not a Router capability. They remain internal migration primitives only; new memory must be
  // written through an Event and its Unit so every schedulable Fact has an aggregate root.
  const durableFacts = facts.filter(tool => tool.name !== 'kairos_fact_record' && tool.name !== 'kairos_fact_update')
  if (events === undefined) return [...durableFacts, ...extraTools]
  const scopedEvent = (
    event: z.infer<typeof eventUpsertSchema>,
    inbox: InboxSources | undefined,
    origin: z.infer<typeof messageOriginSchema> | undefined,
  ) => {
    const source = meetingSource(inbox, origin)
    if (inbox !== undefined && event.links?.some(link => {
      const target = events.get(link.toEventId)
      return target === undefined || !canAccessEvent(target, inbox)
    })) throw new Error('事件关系只能指向本会话内已确认的事件')
    return { ...event, ...(source === undefined ? {} : { source }) }
  }
  return [
    ...durableFacts,
    ...(inboxEffects === undefined ? [] : [
      {
        name: 'kairos_inbox_effects',
        description: '查询当前飞书消息的旧业务和观察进度。明确没有相应需求时可将仍未完成的一侧标为跳过。',
        schema: z.object({ origin: messageOriginSchema, skipBusiness: z.boolean().optional(), skipObservation: z.boolean().optional() }),
        async execute(raw: unknown, _signal: AbortSignal | undefined, inbox?: InboxSources) {
          const input = raw as { origin: z.infer<typeof messageOriginSchema>; skipBusiness?: boolean; skipObservation?: boolean }
          try {
            const source = meetingSource(inbox, input.origin)
            if (source === undefined) return { ok: false, error: '需要当前飞书消息来源' }
            if (input.skipBusiness) inboxEffects.skip(source, 'business')
            if (input.skipObservation && inboxEffects.get(source)?.observationEnabled) inboxEffects.skip(source, 'observation')
            return { ok: true, effects: inboxEffects.get(source) }
          } catch (error) {
            return { ok: false, error: String(error) }
          }
        },
      },
    ]),
    ...(memory === undefined ? [] : [
      ...(extras.esp32Correction === undefined ? [] : [{
        name: 'kairos_voice_event_correction',
        description: '在已经确认由 ESP32 发起的前台话轮中，查询或改期同一授权飞书群内的已有事件，并保留原事件及关联服务。',
        schema: voiceEventCorrectionSchema,
        async execute(raw: unknown, _signal: AbortSignal | undefined, _inbox?: InboxSources, correction?: Esp32EventCorrectionTurn) {
          return handleVoiceEventCorrection(raw as z.infer<typeof voiceEventCorrectionSchema>, correction, events, input => {
            const apply = () => memory.apply(input)
            return extras.inboxState?.transaction?.(apply) ?? apply()
          }, extras.timeContext ?? {})
        },
      }]),
      {
        name: 'kairos_memory_apply',
        description: '创建或更新 Event 和 ProactiveUnit。只改期或只取消提醒时使用 serviceUpdate 并留空 services，原材料继续执行。其余更新提交完整 services，未提交的未完成服务会被取消。Event 是记忆根，不使用裸 Fact 工具。',
        schema: memoryApplySchema,
        async execute(raw: unknown, _signal: AbortSignal | undefined, inbox?: InboxSources) {
          const input = raw as z.infer<typeof memoryApplySchema>
          try {
            const event = scopedEvent(input.event, inbox, input.origin)
            const apply = () => memory.apply({
              event,
              services: input.services,
              ...(input.serviceUpdate === undefined ? {} : { serviceUpdate: input.serviceUpdate }),
              ...(input.importance === undefined ? {} : { importance: input.importance }),
              fallbackChannel: input.fallbackChannel,
            })
            if (inboxEffects === undefined || event.source === undefined) return { ok: true, ...apply() }
            const receipt = inboxEffects.applyBusiness(event.source, event.eventKey, () => {
              const result = apply()
              return {
                eventId: result.event.id, unitId: result.unit.id,
                factIds: result.facts.map(fact => fact.id), cancelledIds: result.cancelled.map(fact => fact.id),
              }
            })
            return { ok: true, receipt, event: events.get(receipt.eventId), unit: units?.get(receipt.unitId),
              facts: receipt.factIds.flatMap(id => store.get(id) ?? []),
              cancelled: receipt.cancelledIds.flatMap(id => store.get(id) ?? []) }
          } catch (error) {
            return { ok: false, error: String(error), unitStaysPaused: true }
          }
        },
      },
    ]),
    {
      name: 'kairos_event_upsert',
      description: '创建或合并一个事件记忆。事件是节点，facts/cues/links 都挂在事件内；同一 eventKey 只建一个。后续消息补充已有事件时优先更新它，不要重复记录。更新会递增 event revision，并把该事件已有的主动单元标为 stale；同轮应调用 kairos_unit_rebuild 或 kairos_unit_cancel，不要只改一个子 Fact。',
      schema: eventUpsertToolSchema,
      async execute(raw, _signal, inbox) {
        const { origin, ...input } = raw as z.infer<typeof eventUpsertToolSchema>
        try {
          const event = scopedEvent(input, inbox, origin)
          if (memory !== undefined) {
            const result = memory.upsertEvent(event)
            return {
              ok: true,
              event: result.event,
              unit: result.unit,
              ...(result.createdUnit ? { createdUnit: true } : { unitStaysPaused: true }),
            }
          }
          return { ok: true, event: events.upsert(resolveEventTime(event, extras.timeContext ?? {})) }
        } catch (error) {
          return { ok: false, error: String(error) }
        }
      },
    },
    {
      name: 'kairos_event_list',
      description: '查找已有事件记忆。有 query 时按关键词/参与人/时间做本地相关检索并展开一跳链接；没有 query 时按更新时间列出。用于回答“那件事是什么/后来怎样了”。',
      schema: eventListSchema,
      async execute(raw, _signal, inbox) {
        const input = raw as z.infer<typeof eventListSchema>
        try {
          if (inbox === null || input.origin !== undefined) meetingSource(inbox, input.origin)
        } catch (error) {
          return { ok: false, error: String(error) }
        }
        const timeZone = extras.timeContext?.timeZone ?? DEFAULT_TIME_ZONE
        const candidates = events.list().filter(event =>
          canAccessEvent(event, inbox)
          && (input.status === undefined || event.status === input.status)
          && (input.onDate === undefined || (event.time !== undefined && localDate(event.time, timeZone) === input.onDate)))
        const found = input.query === undefined || input.query.trim() === ''
          ? candidates
          : relatedEvents(events, [{ text: input.query, timeZone }], input.limit, candidates)
        return { ok: true, events: found.slice(0, input.limit) }
      },
    },
    ...(units === undefined ? [] : [
      {
        name: 'kairos_fact_link_event',
        description: '把一个已经存在的 Fact 关联到 Event，并把它加入该 Event 的主动单元（没有单元则创建）。用于新消息明确指向前几天已经产生的调研/准备工作，避免重复建 Ticket；证据不明确时先问用户，不要自动合并。',
        schema: factLinkSchema,
        async execute(raw: unknown, _signal: AbortSignal | undefined, inbox?: InboxSources) {
          const input = raw as z.infer<typeof factLinkSchema>
          const fact = store.get(input.factId)
          if (fact === undefined || !canAccessFact(fact, events, inbox)) return { ok: false, error: `没有找到事实 ${input.factId}` }
          if (fact.status === 'cancelled') return { ok: false, error: '已取消的事实不能关联' }
          const event = events.get(input.eventId)
          if (event === undefined || !canAccessEvent(event, inbox)) return { ok: false, error: `没有找到事件 ${input.eventId}` }
          if (fact.eventId !== undefined && fact.eventId !== event.id) {
            return { ok: false, error: `事实已关联到另一个事件 ${fact.eventId}，不能静默改挂` }
          }
          let unit = units.byEvent(event.id)
          if (unit !== undefined && (unit.status === 'stale' || unit.status === 'cancelled')) {
            return { ok: false, error: `事件单元当前为 ${unit.status}，请先 rebuild/cancel，再关联事实` }
          }
          if (fact.unitId !== undefined && unit?.id !== fact.unitId) {
            return { ok: false, error: `事实已属于另一个主动单元 ${fact.unitId}` }
          }
          const serviceKey = input.serviceKey?.trim()
            || fact.serviceKey
            || `linked-${fact.id.slice(0, 8)}`
          const existingService = unit?.services.find(service => service.serviceKey === serviceKey)
          if (existingService !== undefined && existingService.factId !== fact.id) {
            return { ok: false, error: `单元内 ${serviceKey} 已由事实 ${existingService.factId} 占用` }
          }
          const sameFact = unit?.services.find(service => service.factId === fact.id)
          if (sameFact !== undefined && sameFact.serviceKey !== serviceKey) {
            return { ok: false, error: `事实已在单元内使用 serviceKey=${sameFact.serviceKey}` }
          }
          if (unit === undefined) unit = units.ensure(event, fact.importance ?? 'normal')
          const generation = unit.revision + 1
          const updated = store.update(fact.id, {
            eventId: event.id,
            unitId: unit.id,
            serviceKey,
            generation,
          })
          if (updated === undefined) return { ok: false, error: '关联事实失败' }
          const snapshot: UnitServiceSnapshot = {
            serviceKey,
            kind: updated.kind,
            factId: updated.id,
            status: updated.status,
            generation,
            interruptionPolicy: updated.interruptionPolicy ?? 'direct',
            ...(updated.speech === undefined ? {} : { speech: updated.speech }),
            ...(updated.channels === undefined || updated.channels.length === 0 ? {} : { channels: updated.channels }),
            ...(updated.observationIds === undefined ? {} : { observationIds: updated.observationIds }),
          }
          const services = [
            ...unit.services.filter(service => service.serviceKey !== serviceKey),
            snapshot,
          ]
          const active = units.activate(unit.id, {
            eventRevision: event.revision,
            title: event.title,
            importance: unit.importance,
            services,
          })
          return active === undefined
            ? { ok: false, error: '更新主动单元失败' }
            : { ok: true, event, unit: active, fact: updated }
        },
      },
      {
        name: 'kairos_unit_rebuild',
        description: '用一份完整的子服务列表重建某个事件的主动服务单元。事件更新后，原先的子服务已暂停（stale）；优先用它一次性提交提醒、交付物等全部服务，未提交的未完成服务会被取消。不要只改单个 Fact。',
        schema: unitRebuildSchema,
        async execute(raw: unknown, _signal: AbortSignal | undefined, inbox?: InboxSources) {
          const input = raw as z.infer<typeof unitRebuildSchema>
          const event = events.get(input.eventId)
          if (event === undefined || !canAccessEvent(event, inbox)) return { ok: false, error: `没有找到事件 ${input.eventId}` }
          try {
            const result = rebuildUnit(store, units, {
              event,
              services: input.services,
              timeContext: extras.timeContext,
              withdrawReminder: extras.withdrawReminder,
              ...(input.importance === undefined ? {} : { importance: input.importance }),
              fallbackChannel: input.fallbackChannel,
            })
            return { ok: true, unit: result.unit, facts: result.facts, cancelled: result.cancelled }
          } catch (error) {
            return { ok: false, error: String(error), unitStaysPaused: true }
          }
        },
      },
      {
        name: 'kairos_unit_cancel',
        description: '取消一个主动服务单元及其所有未完成子服务，用于“这个会不开了/不用再提醒了”。已完成的历史交付物保留。',
        schema: unitCancelSchema,
        async execute(raw: unknown, _signal: AbortSignal | undefined, inbox?: InboxSources) {
          const input = raw as z.infer<typeof unitCancelSchema>
          const unit = input.unitId !== undefined
            ? units.get(input.unitId)
            : input.eventId !== undefined ? units.byEvent(input.eventId) : undefined
          if (unit === undefined) return { ok: false, error: '没有找到主动单元' }
          if (inbox !== undefined) {
            const event = events.get(unit.eventId)
            if (event === undefined || !canAccessEvent(event, inbox)) return { ok: false, error: '没有找到主动单元' }
          }
          const result = cancelUnit(store, units, unit.id, new Date(), extras.withdrawReminder)
          return result === undefined ? { ok: false, error: '主动单元不存在' } : { ok: true, unit: result.unit, cancelled: result.cancelled }
        },
      },
    ]),
    {
      name: 'kairos_device_say',
      description: '让 ESP32 音箱朗读一段话。回复刚从 ESP32 发起的语音时必须填 replyTo，取该次语音的 Observation ID。用户明确要求主动在设备播报时可指定 device。只输出语音，不写记忆，不改变事实或 Ticket。',
      schema: deviceSaySchema,
      async execute(raw) {
        const input = raw as z.infer<typeof deviceSaySchema>
        if (input.replyTo !== undefined) {
          const queued = extras.esp32Reply?.(input.replyTo, input.text)
          if (queued === undefined) return { ok: false, error: 'ESP32 语音回复通道未注册' }
          return queued.ok ? { ok: true, status: 'queued', message: '已提交到本次 ESP32 话轮' } : queued
        }
        const result = await playOnEsp32({
          id: `kairos-device:${Date.now()}`,
          text: input.text,
          ...(input.display === undefined ? {} : { display: input.display }),
          ...(input.device === undefined ? {} : { device: input.device }),
        })
        return { ok: result.status === 'played', ...result }
      },
    },
    {
      name: 'kairos_device_sense',
      description: '采集一次有边界的主动感知窗口：约 5 秒内 5 帧图像 + 1 段音频，保存原始文件并生成结构化 Observation（图像理解 + 语音转写）；不会直接写 Event/Fact。用户按下 ESP32 SENSE、明确说“感知一下”，或 Router 判断需要一次多模态观察时调用。黑图/空音频会记录为 no_content，但不会编造内容。',
      schema: deviceSenseSchema,
      async execute(raw) {
        const input = raw as z.infer<typeof deviceSenseSchema>
        if (sense === undefined) {
          return { ok: false, error: 'Sense 采集器未注册' }
        }
        try {
          const outcome = await sense('router', input.device)
          return {
            ok: outcome.status === 'ok' || outcome.status === 'partial' || outcome.status === 'no_content',
            ...(input.reason === undefined ? {} : { reason: input.reason }),
            session: outcome.session,
            observations: outcome.observations,
            status: outcome.status,
            message: outcome.message,
          }
        } catch (error) {
          return {
            ok: false,
            error: String(error),
            message: 'Sense 采集失败；没有生成观察，也不要编造看到或听到的内容。',
          }
        }
      },
    },
    {
      name: 'kairos_device_observe',
      description: '按需从 ESP32 摄像头抓取一张快照，保存为本地 JPEG；如果配置了视觉 provider，会把图像转成一句客观观察并写入 Observation。返回 observationId、summary、路径和大小。只在用户明确要求“看看/观察/拍照”时调用；不要把观察当成已经确认的事实，写 Event/Fact 时必须引用 observationId。',
      schema: deviceObserveSchema,
      async execute(raw) {
        const input = raw as z.infer<typeof deviceObserveSchema>
        const result = await snapshotOnEsp32()
        if (result === 'gone') {
          return { ok: false, error: 'ESP32 bridge 找不到摄像头，或设备未开启 snapshot 服务' }
        }
        const base = {
          ok: true,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          path: result.path,
          bytes: result.bytes,
          contentType: result.contentType,
          ...(result.likelyBlank === undefined ? {} : { likelyBlank: result.likelyBlank }),
          ...(result.hint === undefined ? {} : { hint: result.hint }),
        }
        if (result.likelyBlank === true) {
          return {
            ...base,
            perception: 'skipped-blank',
            message: '快照已保存，但画面很小、很可能是黑图；请检查镜头盖/保护膜、排线和环境光。',
          }
        }
        if (observations === undefined || perception?.describeImage === undefined) {
          return {
            ...base,
            perception: 'unconfigured',
            message: '快照已保存；尚未配置视觉 provider，因此没有生成语义观察，也没有写记忆。',
          }
        }
        try {
          const analysis = await perception.describeImage({ path: result.path, contentType: result.contentType })
          const observation = observations.record({
            modality: 'image',
            ...(input.reason === undefined ? {} : { trigger: input.reason }),
            summary: analysis.summary,
            ...(analysis.tags === undefined ? {} : { tags: analysis.tags }),
            ...(analysis.confidence === undefined ? {} : { confidence: analysis.confidence }),
            ...(analysis.model === undefined ? {} : { model: analysis.model }),
            artifactPath: result.path,
            artifactBytes: result.bytes,
            contentType: result.contentType,
          })
          return {
            ...base,
            perception: 'ok',
            observationId: observation.id,
            summary: observation.summary,
            ...(observation.tags === undefined ? {} : { tags: observation.tags }),
            ...(observation.confidence === undefined ? {} : { confidence: observation.confidence }),
            message: '已生成结构化观察；只有真实看到的 summary 可以写进 Event/Fact，并带上 observationId。',
          }
        } catch (error) {
          return {
            ...base,
            perception: 'error',
            error: String(error),
            message: '快照已保存，但视觉理解失败；不要编造观察内容，也不要把它写成事实。',
          }
        }
      },
    },
    {
      name: 'kairos_device_listen',
      description: '按需让 ESP32 麦克风录一小段语音（约 8 秒），保存为本地 WAV；如果配置了音频转写 provider，会生成 transcript 并写入 Observation。返回 observationId、summary、路径和时长。只在用户明确要求“听一下/录音/语音输入”时调用；不要把未转写或没听清的内容写进记忆。',
      schema: deviceListenSchema,
      async execute(raw) {
        const input = raw as z.infer<typeof deviceListenSchema>
        const result = await listenOnEsp32()
        if (result === 'gone') {
          return { ok: false, error: 'ESP32 bridge 找不到麦克风，或设备未开启 voice assistant' }
        }
        const base = {
          ok: true,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          path: result.path,
          bytes: result.bytes,
          audioBytes: result.audioBytes,
          durationMs: result.durationMs,
          sampleRate: result.sampleRate,
        }
        if (observations === undefined || perception?.transcribeAudio === undefined) {
          return {
            ...base,
            perception: 'unconfigured',
            message: '语音片段已保存；尚未配置音频转写 provider，因此没有生成语义观察，也没有写记忆。',
          }
        }
        try {
          const analysis = await perception.transcribeAudio({ path: result.path, contentType: 'audio/wav' })
          const summary = analysis.transcript.length <= 240
            ? analysis.transcript
            : `${analysis.transcript.slice(0, 240)}…`
          const observation = observations.record({
            modality: 'audio',
            ...(input.reason === undefined ? {} : { trigger: input.reason }),
            summary,
            transcript: analysis.transcript,
            ...(analysis.language === undefined ? {} : { tags: [analysis.language] }),
            ...(analysis.confidence === undefined ? {} : { confidence: analysis.confidence }),
            ...(analysis.model === undefined ? {} : { model: analysis.model }),
            artifactPath: result.path,
            artifactBytes: result.bytes,
            contentType: 'audio/wav',
          })
          return {
            ...base,
            perception: 'ok',
            observationId: observation.id,
            summary: observation.summary,
            transcript: observation.transcript,
            message: '已生成语音观察；只有 transcript 中真实出现的内容可以写进 Event/Fact，并带上 observationId。',
          }
        } catch (error) {
          return {
            ...base,
            perception: 'error',
            error: String(error),
            message: '语音片段已保存，但转写失败；不要编造听到的内容，也不要把它写成事实。',
          }
        }
      },
    },
    ...(observations === undefined ? [] : [
      {
        name: 'kairos_observation_list',
        description: '列出最近的结构化 Observation（图像 summary / 音频 transcript），用于确认设备看到/听到了什么。Observation 只是证据，不是已确认事实；写 Event/Fact 时把它的 id 放进 observationIds。',
        schema: observationListSchema,
        async execute(raw: unknown) {
          const input = raw as z.infer<typeof observationListSchema>
          const items = observations.list(input.limit)
            .filter(observation => input.modality === undefined || observation.modality === input.modality)
          return { ok: true, observations: items }
        },
      },
      {
        name: 'kairos_observation_get',
        description: '按 id 读取一条结构化 Observation，包含 summary/transcript、artifact 路径、时间和模型。用于核对记忆引用的原始观察；不要用它编造未记录的内容。',
        schema: observationGetSchema,
        async execute(raw: unknown) {
          const input = raw as z.infer<typeof observationGetSchema>
          const observation = observations.get(input.id)
          return observation === undefined
            ? { ok: false, error: `没有找到观察 ${input.id}` }
            : { ok: true, observation }
        },
      },
    ]),
    ...extraTools,
  ]
}

interface AgentLike {
  id: string
  session?: { id: string }
  ctx: { tools: { register(definition: Record<string, unknown>): () => void } }
}

export interface ToolContext {
  on(event: 'agent/created', listener: (payload: { agent: AgentLike }) => void): (() => void) | void
  on(event: 'agent/status', listener: (payload: { agent: AgentLike; status: string }) => void): (() => void) | void
  on(event: 'session/event', listener: (session: { id: string }, event: {
    type: string
    data?: RelayMessage
  }) => void): (() => void) | void
  agents: { get(id: string): AgentLike | undefined }
}

/** DSH validates the returned value before rendering. Absent optional properties must be omitted. */
function omitUndefinedProperties(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitUndefinedProperties)
  if (value === null || typeof value !== 'object') return value
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .map(([key, child]) => [key, omitUndefinedProperties(child)]),
  )
}

/**
 * Registers the Router-only fact tools on the master agent. Scoped registrations stay visible through `restrict`, so the
 * upstream Router's tool allow-list does not need to change.
 */
export function registerFactTools(
  ctx: ToolContext,
  host: RuntimeLike,
  store: FactStore,
  events?: EventStore,
  configDir?: string,
  units?: UnitStore,
  observations?: ObservationStore,
  perception?: PerceptionProvider,
  sense?: SenseRunner,
  extras: ToolExtras = {},
): () => void {
  const disposers: (() => void)[] = []
  const seen = new WeakSet<AgentLike>()
  let inboxSources: InboxSources | undefined
  let correction: Esp32EventCorrectionTurn | undefined
  if (extras.inboxState !== undefined || extras.esp32Correction !== undefined) {
    const inboxState = extras.inboxState
    const offSession = ctx.on('session/event', (session, event) => {
      if (session.id !== host.masterId) return
      const active = ctx.agents.get(host.masterId)?.session
      if (active !== undefined && active !== session) return
      if (event.type === 'turn/start' || event.type === 'turn/end') {
        inboxSources = undefined
        correction = undefined
      }
      if (event.type !== 'user/message' || event.data?.source === undefined) return
      const sources = inboxState === undefined ? undefined : inboxRelaySources(inboxState, event.data)
      if (sources !== undefined) inboxSources = sources
      const voice = extras.esp32Correction?.(event.data)
      if (voice !== undefined) correction = voice
    })
    const offStatus = ctx.on('agent/status', ({ agent, status }) => {
      if (agent.id === host.masterId && status === 'idle') {
        inboxSources = undefined
        correction = undefined
      }
    })
    if (typeof offSession === 'function') disposers.push(offSession)
    if (typeof offStatus === 'function') disposers.push(offStatus)
  }
  const install = (agent: AgentLike | undefined): void => {
    if (!agent || agent.id !== host.masterId || seen.has(agent)) return
    seen.add(agent)
    for (const spec of tools(store, events, units, observations, perception, sense, extras)) {
      const exposed = applyToolPrompts(configDir, {
        name: spec.name,
        description: spec.description,
        parameters: z.toJSONSchema(spec.schema) as Record<string, unknown>,
      })
      disposers.push(agent.ctx.tools.register({
        name: spec.name,
        description: exposed.description,
        parameters: exposed.parameters,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args: unknown, execution: { signal?: AbortSignal }) {
          const input = spec.schema.parse(args)
          const voice = correction
          if (voice !== undefined && spec.name !== 'kairos_voice_event_correction') {
            const replyTo = typeof input === 'object' && input !== null && 'replyTo' in input ? input.replyTo : undefined
            if (spec.name !== 'kairos_device_say' || replyTo !== voice.observationId) {
              return { ok: false, error: '请按当前设备话轮查询或更正指定事件，再回复本话轮' }
            }
          }
          const result = await spec.execute(input, execution?.signal, inboxSources, inboxSources === undefined ? voice : undefined)
          return omitUndefinedProperties(result)
        },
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
