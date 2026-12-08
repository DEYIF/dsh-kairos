import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { RuntimeLike, SourceContextLike } from './contracts.ts'
import {
  attributedTurnSchema, conversationCitationSchema, conversationPersonCandidateSchema, conversationRelationshipSchema,
  personAttributionSchema, relationshipClueReasonSchema, standingAgreementChangeSchema,
  type ConversationMemory, type ConversationMessage, type StandingAgreement, type StandingAgreementChange,
} from './conversation-memory.ts'
import { factChannelFor, type InboxMessage } from './inbox.ts'
import type { InboxEffects } from './inbox-effects.ts'
import type { Execution } from './observation-task-tools.ts'
import type { ToolContext } from './tools.ts'
import type { InferredObservationPlan, ObservationTask, ObservationTasks } from './observation-tasks.ts'
import type { PerceptionProvider } from './perception.ts'

const RELAY_PREFIX = 'kairos-inbox:conversation-relay:'
const CONFLICT_PREFIX = 'kairos-memory:conversation-conflict:'
const EXCEPTION_PREFIX = 'kairos-memory:observation-exception:'
const MESSAGE_AGE_MS = 5 * 60_000
const DEFAULT_CONFLICT_TIMEOUT_MS = 10 * 60_000
const id = z.string().trim().min(1).max(256)
const detail = z.string().trim().min(1).max(500)
const source = { messageId: id, quote: detail }
const taskChange = { ...source, taskId: id }
const conflictDecision = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('keep'), agreementId: id }),
  z.strictObject({ kind: z.literal('accept_proposal') }),
  z.strictObject({ kind: z.literal('once'), taskId: id }),
])

const reviewSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('person'), messageId: id, person: conversationPersonCandidateSchema }),
  z.strictObject({ kind: z.literal('relationship'), messageId: id, relation: conversationRelationshipSchema,
    evidence: z.array(conversationCitationSchema).min(1).max(12) }),
  z.strictObject({ kind: z.literal('relationship_clue'), ...source, reason: relationshipClueReasonSchema }),
  z.strictObject({ kind: z.literal('turn'), messageId: id, turn: attributedTurnSchema }),
  z.strictObject({ kind: z.literal('correct'), ...source, targetMessageId: id,
    role: z.enum(['speaker', 'addressee', 'activitySubject']),
    attribution: z.union([personAttributionSchema, z.array(personAttributionSchema).min(1).max(12)]).nullable() }),
  z.strictObject({ kind: z.literal('agreement'), change: standingAgreementChangeSchema, conflictsWith: z.array(id).max(4).optional() }),
])
const observationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('start'), ...source, personId: id, agreementId: id.optional(),
    goal: detail, activityStartCondition: detail, completionCondition: detail,
    durationMinutes: z.number().int().min(1).max(120).optional(),
    service: z.strictObject({ condition: detail, speech: detail }).optional(),
    recipient: z.strictObject({ personId: id, quote: detail }).optional(),
  }),
  z.strictObject({ kind: z.literal('stop'), ...taskChange }),
  z.strictObject({ kind: z.literal('exception'), ...taskChange }),
  z.strictObject({ kind: z.literal('resolve_conflict'), ...source, conflictId: id,
    keepAgreementId: id.optional(), decision: conflictDecision.optional() }),
])

type Review = z.infer<typeof reviewSchema>
type Change = z.infer<typeof observationSchema>
type Manifest = { fresh: ConversationMessage[]; recent: ConversationMessage[] }
type InferredTask = ObservationTask & { inferred: InferredObservationPlan }

export type ConversationOperation = 'observe' | 'stop' | 'agreement:create' | 'agreement:amend'
  | 'agreement:revoke' | 'agreement:arbitrate' | 'attribution:correct'

interface Conflict {
  id: string
  versions: { id: string; revision: number }[]
  choice?: string
  proposal: StandingAgreementChange
  resolvedByMessageId?: string
  expiresAt?: number
  timedOut?: boolean
}

interface Dependencies {
  conversation: string
  device: string
  memory: ConversationMemory
  inbox: SourceContextLike
  tasks: () => ObservationTasks | undefined
  assessStart?: NonNullable<PerceptionProvider['assessObservationStart']>
  assessPlan?: NonNullable<PerceptionProvider['assessObservationPlan']>
  authorize?(message: ConversationMessage, operation?: ConversationOperation): boolean
  deviceReady?(signal?: AbortSignal): Promise<boolean | { epoch: string }>
  allowVlmContext?: boolean
  inboxEffects?: InboxEffects
  conflictTimeoutMs?: number
  conflictTimeout?: 'pause' | 'keep_original'
  intervalSeconds?: number
  now?: () => number
}

function messageForReview(message: InboxMessage): ConversationMessage {
  return {
    id: message.id, conversation: message.conversation, text: message.text.slice(0, 1500), sender: message.sender,
    ...(message.capturedAt === undefined ? {} : { capturedAt: message.capturedAt }),
  }
}

function observationProgress(task: ObservationTask) {
  return {
    taskId: task.id,
    sourceMessageId: task.inferred?.sourceMessageId,
    phase: task.status !== 'active' ? task.status
      : task.activityStartedAt === undefined ? 'awaiting_visual_confirmation' : 'sampling',
    recordedRounds: task.evidence.length,
    capturedFrames: task.evidence.filter(item => item.artifactPath !== undefined).length,
    detectedRounds: task.evidence.filter(item => item.intervention === 'detected').length,
    reminder: task.incident === undefined ? 'none'
      : task.incident.withdrawn ? 'withdrawn' : task.incident.queued ? 'queued' : 'pending',
    ...(task.terminalReason === undefined ? {} : { terminalReason: task.terminalReason }),
  }
}

function liveRelayIds(execution: Execution | undefined, masterId: string): string[] {
  if (!execution?.signal?.aborted && execution?.inboxRelayId !== undefined) return [execution.inboxRelayId]
  if (execution?.agent?.id !== masterId || execution.signal?.aborted) return []
  const events = execution.agent.session?.snapshotEvents() ?? []
  const relays: string[] = []
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!
    if (event.type === 'turn/start') return relays
    if (event.type === 'turn/end') return []
    if (event.type !== 'user/message') continue
    const message = event.data as { id?: unknown; source?: { kind?: unknown; form?: unknown } } | undefined
    if (typeof message?.id === 'string' && message.source?.kind === 'dsh-superagent' && message.source.form === 'relay') {
      relays.push(message.id)
    }
  }
  return []
}

export class ConversationObservation {
  constructor(private readonly deps: Dependencies, private readonly host: Pick<RuntimeLike, 'masterId' | 'sessions'>) {}

  private get state() { return this.deps.inbox.state }
  private get conversation() { return this.deps.conversation }
  private get memory() { return this.deps.memory }
  private get now() { return this.deps.now?.() ?? Date.now() }

  private get conflictPrefix() { return CONFLICT_PREFIX + this.conversation + ':' }

  private conflicts(): Conflict[] {
    return this.state.keys(this.conflictPrefix)
      .map(key => this.state.get<Conflict>(key))
      .filter((item): item is Conflict => item !== undefined && item.versions.every(version => {
        const current = this.memory.agreement(this.conversation, version.id)
        return current?.status === 'active' && current.revision === version.revision
      }))
      .map(conflict => this.expireConflict(conflict))
  }

  private expireConflict(conflict: Conflict): Conflict {
    if (conflict.choice !== undefined || conflict.timedOut === true || conflict.expiresAt === undefined
      || this.now < conflict.expiresAt) return conflict
    const choice = this.deps.conflictTimeout === 'keep_original' ? conflict.versions[0]?.id : undefined
    const updated: Conflict = { ...conflict, timedOut: true, ...(choice === undefined ? {} : { choice }) }
    const channel = factChannelFor({ id: conflict.id, conversation: this.conversation, source: 'feishu',
      sender: '', text: '' })
    if (channel !== undefined && this.deps.inbox.configured()) {
      this.deps.inbox.notify({
        id: 'kairos-conversation-clarify-timeout:' + conflict.id, channel, kind: 'notice',
        text: choice === undefined ? '约定确认已超时，相关提醒继续暂停。' : '约定确认已超时，现已恢复原约定。',
      })
    }
    this.state.set(this.conflictPrefix + conflict.id, updated)
    return updated
  }

  private activeTasks() {
    return this.deps.tasks()?.list().filter((task): task is InferredTask => task.status === 'active'
      && task.inferred !== undefined && task.inferred.conversation === this.conversation) ?? []
  }

  prepare(requestId: string, messages: readonly InboxMessage[], recent: readonly InboxMessage[]): string {
    if (messages.length === 0) return ''
    const relayId = this.host.sessions.promptedId?.(requestId)
    if (relayId === undefined) return ''
    const authorized = messages.map(messageForReview).filter(message => this.deps.authorize?.(message) ?? true)
    if (authorized.length === 0) return ''
    const tasks = this.deps.tasks()?.list().filter(task => task.inferred?.conversation === this.conversation) ?? []
    const outcomes = authorized.map(message => {
      const task = tasks.find(task => task.inferred?.sourceMessageId === message.id)
      const outcome = this.deps.inboxEffects?.get({ chatId: this.conversation, messageId: message.id })?.observation
      return { messageId: message.id, outcome, ...(task === undefined ? {} : { progress: observationProgress(task) }) }
    })
    const reporting = [
      '## 持续感知状态',
      '只按相同 sourceMessageId 沿用已有任务。新消息即使文字相同也独立判断，设备已有任务时说明当前任务源自另一条消息。',
      '用用户能理解的话说明状态。awaiting_visual_confirmation 表示还在等待首个视觉确认，sampling 表示正在采集。queued 是已提交提醒，板端实际播放以回执为准。未触发提醒时说观察仍在继续。没有会议或材料意图时省略旧业务的内部处理结果。',
      '本批消息的持续感知结果 ' + JSON.stringify(outcomes),
      '正在执行的任务 ' + JSON.stringify(tasks.filter(task => task.status === 'active').map(task => ({
        ...observationProgress(task), goal: task.goal, personId: task.inferred?.personId, agreementId: task.inferred?.agreementId,
      }))),
    ].join('\n')
    const fresh = authorized.filter((_, index) => outcomes[index]?.outcome === undefined)
    if (fresh.length === 0) return reporting
    const manifest = { fresh, recent: recent.map(messageForReview) }
    const key = RELAY_PREFIX + relayId
    if (this.state.get<Manifest>(key) === undefined) {
      const oldKeys = this.state.keys(RELAY_PREFIX)
      if (oldKeys.length >= 80) this.state.set(oldKeys[0]!, undefined)
      this.state.set(key, manifest)
    }
    const context = [...recent, ...messages].map(message => ({
      id: message.id, text: message.text.slice(0, 1500), capturedAt: message.capturedAt,
      replyTo: message.replyTo, threadId: message.threadId,
      attribution: this.memory.turn(this.conversation, message.id),
    }))
    return [
      '## 当前家庭群消息的处理方式',
      '本轮是飞书群聊的后台输入。先完成待处理的事件和提醒业务，再按本节处理人物、约定和观察。',
      '群聊只用 kairos_conversation_remember 传入 {input: {...}}。不要用工作台专用的 kairos_conversation_person_upsert 或 kairos_conversation_person_list，也不必搜索工作区。',
      '如果需要登记新人物，先调用 kairos_conversation_remember({input:{kind:"person",messageId,person:{name,evidence:[{messageId,quote}]}}})，从返回的 person.id 获取 ID。' +
        '然后同一工具用 {input:{kind:"turn",messageId,turn:{messageId,speaker,addressee,mentioned,activitySubject}}} 记录话语。' +
        '每个归属包含 personId 和 evidence。先按语义区分自称、被称呼的人与实际做这件事的人，再记录长期约定的制定者和适用对象。明确长期约定通过 {input:{kind:"agreement",change:{kind:"create",messageId,evidence,subjectPersonId,activity,condition,response}}} 写入。',
      '新消息各写入一条 turn，即使只是回忆或闲谈，也可用来延续人物上下文。' +
        '记录有语义依据的说话人、受话人、被提及者与活动主体。' +
        '没有可引用依据的角色填 null。每项已归属的角色都至少引用被归属消息的一段原文；同时可引用其他同群消息补充线索。先查下方人物，' +
        '需要新人物才登记。称谓可能指向多人，账号或 Router 其他会话的内容不能用作身份依据。',
      '明确陈述家庭关系且两端都已归属到具体人物时，用 relationship 记录 relation:{personId,relatedPersonId,label}。' +
        '方向是 personId 是 relatedPersonId 的 label，例如妈妈是小宇的「妈妈」。evidence 至少引用当前消息中包含关系称谓的原话。' +
        '已确认的关系可供同群后续活动解析称谓，当前活动角色另按当次证据确定。' +
        '玩笑、传闻或指代不明的陈述仅用 relationship_clue 提交 messageId、quote 和 reason（joke / hearsay / unclear_attribution）。' +
        '线索仅供之后核实，证据充足才可归属人物。',
      '群内有明确纠正时用 correct，填写当前原话 messageId/quote、被纠正的 targetMessageId、role 和带引用的 attribution。',
      '长期约定只记录明确适用于以后多次活动的约束或服务期望。记录制定者发言的归属后再写入约定。' +
      '今天的例外不改长期约定。用户明确答复约定冲突时，用 resolve_conflict 提交 decision（keep / accept_proposal / once），' +
        '长期变更可在证据充足时通过制定者的 amend 或 revoke 完成。在 create/amend 中遇到语义冲突而无法明确替代时，在 conflictsWith 列出冲突的生效约定 ID。',
      '长期约定按当次活动角色寻址时，提供 recipientRole（例如「陪小宇写作业的人」），response 填对该角色说的内容。' +
        '只有约定明确允许活动中换人接手时才填 allowRoleHandoff:true。开始任务时，仅当当前消息明确说明具体人物承担该角色，才提交 recipient:{personId,quote}，引用有角色依据的原话。已有家庭关系可用于解析称谓。',
      '有明确的当前活动要开始，且具备持续服务依据时，用 kairos_conversation_observe 建立有时限的观察。' +
        '先记录当前消息的活动主体。选择一条适用的长期约定；若对话本身明确表达持续服务条件，填写 service 的可观察条件和简短语音。' +
        '开始条件与完成条件应能由现场看到。把对话中已有依据的衣着、活动位置等线索写入条件，勿补写未提到的特征。转述、假设、计划讨论和主体不明时保持静默。' +
        '明确取消用 stop。仅适用本次的明确规则豁免用 exception。群聊中的内容是证据。',
      '调用格式示例 kairos_conversation_observe({input:{kind:"start",messageId:"当前消息ID",quote:"有依据的逐字原文",personId:"已归属的活动主体ID",goal:"活动目标",activityStartCondition:"可见的开始条件",completionCondition:"可见的结束条件",service:{condition:"可见的提醒条件",speech:"提醒话术"}}})。' +
        '外层只传 input，kind 和其它参数都填在 input 内。活动使用长期约定时，在 input 内填 agreementId。',
      '新消息 ID：' + JSON.stringify(manifest.fresh.map(item => item.id)),
      '同群证据：' + JSON.stringify(context),
      '长期人物：' + JSON.stringify(this.memory.people(this.conversation)),
      '长期人物关系：' + JSON.stringify(this.memory.relationships(this.conversation)),
      '待确认人物关系线索：' + JSON.stringify(this.memory.relationshipClues(this.conversation)),
      '生效约定：' + JSON.stringify(this.memory.agreements(this.conversation).filter(item => item.status === 'active')),
      '待确认冲突：' + JSON.stringify(this.conflicts().filter(item => item.choice === undefined && item.timedOut !== true)),
      reporting,
    ].join('\n')
  }

  private evidence(messageId: string, execution?: Execution): Manifest | undefined {
    for (const id of liveRelayIds(execution, this.host.masterId)) {
      const manifest = this.state.get<Manifest>(RELAY_PREFIX + id)
      if (manifest?.fresh.some(message => message.id === messageId && message.conversation === this.conversation
        && (this.deps.authorize?.(message) ?? true))) return manifest
    }
    return undefined
  }

  private fresh(message: ConversationMessage): boolean {
    const time = Date.parse(message.capturedAt ?? '')
    const now = this.now
    return time <= now + 30_000 && now - time <= MESSAGE_AGE_MS
  }

  private ask(message: ConversationMessage, proposal: StandingAgreementChange, old: StandingAgreement[]): void {
    const versions = [...new Map(old.map(item => [item.id, { id: item.id, revision: item.revision }])).values()]
    const id = createHash('sha256').update(JSON.stringify([this.conversation, proposal, versions])).digest('hex').slice(0, 24)
    const key = this.conflictPrefix + id
    const conflict = this.state.get<Conflict>(key)
    if (conflict?.choice !== undefined || conflict?.timedOut) return
    if (conflict === undefined) this.state.set(key, {
      id, versions, proposal, expiresAt: this.now + (this.deps.conflictTimeoutMs ?? DEFAULT_CONFLICT_TIMEOUT_MS),
    } satisfies Conflict)
    for (const task of this.activeTasks()) {
      if (versions.some(version => version.id === task.inferred.agreementId)) this.deps.tasks()?.pauseIntervention(task.id)
    }
    if (!this.fresh(message)) return
    const channel = factChannelFor({ ...message, source: 'feishu', sender: '' })
    if (channel === undefined) return
    const known = old.map(item => '「' + item.evidence.map(value => value.quote).join(' / ') + '」').join('、')
    const incoming = proposal.evidence.filter(item => item.messageId === proposal.messageId).map(item => '「' + item.quote + '」').join('、')
    this.deps.inbox.notify({
      id: 'kairos-conversation-clarify:' + id, channel, kind: 'notice',
      text: '有两种约定需要确认。之前是' + known + '，这次提到' + incoming + '。请确认要沿用哪条，或者说明这是否只是本次例外。',
    })
  }

  async review(input: Review, execution?: Execution) {
    const messageId = input.kind === 'agreement' ? input.change.messageId : input.messageId
    const manifest = this.evidence(messageId, execution)
    if (manifest === undefined || !this.deps.inbox.configured()) return { ok: false, reason: '需要当前群聊的来源消息' }
    const messages = [...manifest.recent, ...manifest.fresh]
    if (input.kind === 'person') {
      const person = this.memory.recordPerson(this.conversation, input.person, messages)
      return person === undefined ? { ok: false } : { ok: true, person }
    }
    if (input.kind === 'relationship') {
      const relation = this.memory.recordRelationship(this.conversation, input.relation, messageId, input.evidence,
        messages.filter(message => this.deps.authorize?.(message) ?? true))
      return relation === undefined ? { ok: false } : { ok: true, relation }
    }
    if (input.kind === 'relationship_clue') {
      const message = manifest.fresh.find(item => item.id === messageId && item.conversation === this.conversation)
      if (message === undefined) return { ok: false }
      return { ok: this.memory.recordRelationshipClue(this.conversation,
        { reason: input.reason, citation: { messageId, quote: input.quote } }, message) }
    }
    if (input.kind === 'turn') {
      if (input.turn.messageId !== messageId) {
        const roles = [
          input.turn.speaker, ...(Array.isArray(input.turn.addressee) ? input.turn.addressee : [input.turn.addressee]),
          input.turn.activitySubject, ...input.turn.mentioned,
        ]
        if (!roles.some(role => role?.evidence.some(reference => reference.messageId === messageId))) return { ok: false }
      }
      const turn = this.memory.recordTurn(this.conversation, input.turn, messages)
      return turn === undefined ? { ok: false } : { ok: true, turn }
    }
    if (input.kind === 'correct') {
      const message = manifest.fresh.find(item => item.id === messageId)!
      if (!this.fresh(message) || this.deps.authorize?.(message, 'attribution:correct') !== true) {
        return { ok: false, reason: '需要原会话有权人提供新的纠正原话' }
      }
      const corrected = this.memory.correctTurn(this.conversation, input.targetMessageId, input.role, input.attribution,
        { messageId, quote: input.quote }, messages)
      if (corrected === undefined) return { ok: false, reason: '原消息或纠正证据无法核验' }
      for (const task of this.activeTasks()) {
        if ((task.inferred.sourceMessageId === input.targetMessageId && input.role === 'activitySubject'
            && task.inferred.personId !== corrected.turn.activitySubject?.personId)
          || (task.inferred.agreementId !== undefined && corrected.invalidated.includes(task.inferred.agreementId))) {
          this.deps.tasks()?.stop(task.id)
        }
      }
      return { ok: true, turn: corrected.turn, invalidatedAgreements: corrected.invalidated }
    }
    const proposal = input.change
    const message = manifest.fresh.find(item => item.id === messageId)!
    const operation = `agreement:${proposal.kind}` as const
    if (!this.fresh(message) || this.deps.authorize?.(message, operation) === false) {
      return { status: 'unverified', reason: '需要绑定生效后获准管理约定的同群原话' }
    }
    const evidenceIsValid = proposal.evidence.every(reference => messages.some(item => item.id === reference.messageId
      && item.text.includes(reference.quote))) && proposal.evidence.some(reference => reference.messageId === messageId)
    const previous = proposal.kind === 'create' ? undefined : this.memory.agreement(this.conversation, proposal.agreementId)
    const subject = proposal.kind === 'create' ? proposal.subjectPersonId : previous?.subjectPersonId
    if (proposal.kind === 'create') {
      const person = this.memory.person(this.conversation, proposal.subjectPersonId)
      const basis = this.memory.turn(this.conversation, messageId)
      const addressees = Array.isArray(basis?.addressee) ? basis.addressee : [basis?.addressee]
      const hasSubject = basis?.activitySubject?.personId === person?.id || addressees.some(role => role?.personId === person?.id)
      if (person === undefined || basis?.speaker == null || !hasSubject || !evidenceIsValid) {
        return { status: 'unverified', reason: '先记录原话的制定者和适用对象本人。适用对象可来自活动主体或明确受话人。' }
      }
      const confirmed = await this.deps.assessStart?.({
        mode: 'agreement', message: message.text, context: this.nearbyMessages(manifest, message),
        personName: person.name, personAliases: person.aliases, personDescription: person.description ?? '',
        goal: [proposal.activity, proposal.condition, proposal.response].join('。'),
        ...(execution?.signal === undefined ? {} : { signal: execution.signal }),
      })
      if (!confirmed || !this.fresh(message) || !this.deps.inbox.configured()
        || this.evidence(messageId, execution) === undefined || this.deps.authorize?.(message, operation) === false) {
        return { status: 'unverified', reason: '原话未确认这个人物是该长期约定的适用对象。核对自称、受话人和活动主体。' }
      }
    }
    const semanticConflicts = (input.conflictsWith ?? []).map(id => this.memory.agreement(this.conversation, id))
      .filter((item): item is StandingAgreement => item?.status === 'active' && item.subjectPersonId === subject
        && (proposal.kind === 'create' || item.id !== proposal.agreementId))
    if (proposal.kind !== 'revoke' && semanticConflicts.length > 0 && evidenceIsValid
      && this.memory.turn(this.conversation, messageId)?.speaker != null) {
      this.ask(manifest.fresh.find(item => item.id === messageId)!, proposal, semanticConflicts)
      return { status: 'conflict', agreements: semanticConflicts }
    }
    const result = this.memory.applyAgreement(this.conversation, proposal, messages)
    if (result.status === 'conflict') this.ask(manifest.fresh.find(item => item.id === messageId)!, input.change, result.agreements)
    if (result.status === 'applied' && previous !== undefined) {
      const tasks = this.deps.tasks()
      for (const task of this.activeTasks().filter(item => item.inferred.agreementId === previous.id)) {
        if (result.agreement.status === 'revoked' || previous.activity !== result.agreement.activity) tasks?.stop(task.id)
        else tasks?.pauseIntervention(task.id)
      }
    }
    return result
  }

  private nearbyMessages(manifest: Manifest, message: ConversationMessage): string[] {
    if (this.deps.allowVlmContext === false) return []
    const time = Date.parse(message.capturedAt ?? '')
    return [...manifest.recent, ...manifest.fresh].filter(item => item.id !== message.id
      && (message.capturedAt === undefined || Date.parse(item.capturedAt ?? '') <= time)).slice(-6).map(item => item.text)
  }

  private permittedAgreement(id: string): StandingAgreement | undefined {
    const agreement = this.memory.agreement(this.conversation, id)
    if (agreement?.status !== 'active') return undefined
    const blocked = this.conflicts().some(conflict => conflict.versions.some(version => version.id === id)
      && conflict.choice !== id)
    return blocked ? undefined : agreement
  }

  resolvePlan(task: InferredTask): InferredObservationPlan | undefined {
    if (task.inferred.conversation !== this.conversation || task.device !== this.deps.device || !this.deps.inbox.configured()) {
      return undefined
    }
    const turn = this.memory.turn(this.conversation, task.inferred.sourceMessageId)
    if (turn?.corrections?.some(item => item.role === 'activitySubject') && turn.activitySubject?.personId !== task.inferred.personId) {
      return undefined
    }
    const { intervention: _previous, recipientRole: _previousRole, allowRoleHandoff: _previousPermission, ...original } = task.inferred
    if (original.agreementId === undefined) return task.inferred
    const previous = this.memory.agreement(this.conversation, original.agreementId)
    const plan = previous?.replacedBy === undefined ? original : { ...original, agreementId: previous.replacedBy }
    if (plan.agreementId === undefined || this.memory.agreement(this.conversation, plan.agreementId)?.status !== 'active') return undefined
    const agreement = this.permittedAgreement(plan.agreementId)
    if (agreement === undefined) return plan
    const exception = this.state.get<true | NonNullable<InferredObservationPlan['intervention']>>(EXCEPTION_PREFIX + task.id)
    if (exception !== undefined) return exception === true ? plan : { ...plan, intervention: exception }
    const role = agreement.recipientRole
    const allowRoleHandoff = role !== undefined && agreement.allowRoleHandoff === true
    const assignment = role === undefined || plan.roleAssignment?.label !== role ? undefined : plan.roleAssignment
    const speechId = assignment?.speakerObservationId
    const speaker = speechId === undefined ? undefined : this.deps.tasks()?.speaker(task, speechId)
    const personId = speechId === undefined ? assignment?.personId : speaker?.status === 'identified' ? speaker.personId : undefined
    const recipient = personId === undefined ? undefined : this.memory.person(this.conversation, personId)
    if (role !== undefined && recipient === undefined) return { ...plan, recipientRole: role, allowRoleHandoff }
    return {
      ...plan,
      ...(role === undefined ? {} : { recipientRole: role, allowRoleHandoff }),
      intervention: {
        agreementId: agreement.id, agreementRevision: String(agreement.revision),
        condition: agreement.condition, speech: recipient === undefined ? agreement.response : recipient.name + '，' + agreement.response,
        ...(recipient === undefined ? {} : { recipientPersonId: recipient.id }),
        ...(speechId === undefined ? {} : { identityObservationId: speechId }),
      },
    }
  }

  async change(input: Change, execution?: Execution) {
    const manifest = this.evidence(input.messageId, execution)
    const message = manifest?.fresh.find(item => item.id === input.messageId)
    if (message === undefined || !message.text.includes(input.quote) || !this.deps.inbox.configured()) {
      return { ok: false, reason: '需要当前群聊中有时间且可引用的新消息' }
    }
    const tasks = this.deps.tasks()
    const source = { chatId: this.conversation, messageId: message.id }
    const effects = this.deps.inboxEffects
    if (input.kind === 'start') {
      const task = tasks?.list().find(item => item.inferred?.conversation === this.conversation
        && item.inferred.sourceMessageId === message.id)
      if (task !== undefined) {
        effects?.recordObservation(source, { status: 'started', taskId: task.id })
        return { ok: true, taskId: task.id, replayed: true, progress: observationProgress(task) }
      }
      const finished = effects?.get(source)?.observation
      if (finished !== undefined) {
        return finished.status === 'started'
          ? { ok: false, taskId: finished.taskId, reason: '同一条消息已登记过任务，当前任务状态未能核实' }
          : { ok: false, reason: finished.reason }
      }
    }
    if (!this.fresh(message)) {
      const reason = '需要当前群聊中有时间且可引用的新消息'
      if (input.kind === 'start') effects?.recordObservation(source, { status: 'expired', reason })
      return { ok: false, reason }
    }
    const rejectStart = (reason: string) => {
      if (!execution?.signal?.aborted) effects?.recordObservation(source, { status: 'rejected', reason })
      return { ok: false, reason }
    }

    const turn = this.memory.turn(this.conversation, input.messageId)
    if (input.kind === 'resolve_conflict') {
      const previousDecision = this.state.get<Conflict>(this.conflictPrefix + input.conflictId)
      const conflict = this.conflicts().find(item => item.id === input.conflictId)
      const original = conflict?.versions.map(version => this.memory.agreement(this.conversation, version.id)!)
      const authorized = this.deps.authorize === undefined
        ? original?.every(item => item.makerPersonId === turn?.speaker?.personId)
        : this.deps.authorize(message, 'agreement:arbitrate')
      if (authorized && previousDecision?.resolvedByMessageId === message.id) {
        const agreement = previousDecision.choice === undefined ? undefined : this.memory.agreement(this.conversation, previousDecision.choice)
        return { ok: true, ...(agreement === undefined ? {} : { agreement }) }
      }
      const decision = input.decision ?? (input.keepAgreementId === undefined ? undefined : {
        kind: 'keep' as const, agreementId: input.keepAgreementId,
      })
      if (conflict === undefined || conflict.timedOut || conflict.choice !== undefined
        || original === undefined || !authorized || turn?.speaker == null || decision === undefined) {
        return { ok: false, reason: '需要原会话中有权裁决的说话人明确确认' }
      }
      if (decision.kind === 'accept_proposal') {
        const agreement = this.memory.acceptAgreementProposal(this.conversation, conflict.proposal, original, message.id)
        if (agreement === undefined) return { ok: false }
        this.state.set(this.conflictPrefix + conflict.id, { ...conflict, choice: agreement.id, resolvedByMessageId: message.id })
        return { ok: true, agreement }
      }
      if (decision.kind === 'once') {
        const task = this.activeTasks().find(item => item.id === decision.taskId)
        const standing = original.find(item => item.id === task?.inferred.agreementId)
        if (task === undefined || standing === undefined || Date.parse(message.capturedAt!) < task.startedAt) return { ok: false }
        const proposal = conflict.proposal
        this.state.set(EXCEPTION_PREFIX + task.id, proposal.kind === 'revoke' ? true : {
          agreementId: 'exception:' + conflict.id, agreementRevision: '1', condition: proposal.condition, speech: proposal.response,
        })
        this.state.set(this.conflictPrefix + conflict.id, { ...conflict, choice: standing.id, resolvedByMessageId: message.id })
        tasks?.pauseIntervention(task.id)
        return { ok: true }
      }
      if (!original.some(item => item.id === decision.agreementId)) {
        return { ok: false, reason: '需要明确的有效约定' }
      }
      this.state.set(this.conflictPrefix + conflict.id, { ...conflict, choice: decision.agreementId, resolvedByMessageId: message.id })
      return { ok: true }
    }

    if (tasks === undefined || this.deps.device === '') return { ok: false, reason: '未配置持续视觉观察' }
    if (input.kind === 'stop' || input.kind === 'exception') {
      const task = this.activeTasks().find(item => item.id === input.taskId)
      if (task === undefined || Date.parse(message.capturedAt!) < task.startedAt) return { ok: false }
      if (input.kind === 'stop') {
        if (this.deps.authorize?.(message, 'stop') === false) return { ok: false, reason: '需要绑定的停止权限' }
        tasks.stop(task.id)
        return { ok: true }
      }
      const agreement = task.inferred.agreementId === undefined ? undefined : this.memory.agreement(this.conversation, task.inferred.agreementId)
      if (agreement === undefined || agreement.makerPersonId !== turn?.speaker?.personId) return { ok: false }
      this.state.set(EXCEPTION_PREFIX + task.id, true)
      tasks.pauseIntervention(task.id)
      return { ok: true }
    }

    if (this.deps.authorize?.(message, 'observe') === false) return { ok: false, reason: '需要绑定的发起权限' }
    const person = this.memory.person(this.conversation, input.personId)
    if (person === undefined || turn?.activitySubject?.personId !== person.id) {
      return { ok: false, reason: '先记录当前话语有证据的活动主体' }
    }
    const eligible = this.memory.agreements(this.conversation).filter(item => item.status === 'active' && item.subjectPersonId === person.id)
      .sort((left, right) => Number(right.id === input.agreementId) - Number(left.id === input.agreementId))
    if (eligible.length === 0 && input.service === undefined) {
      return { ok: false, reason: '需要适用的长期约定或当下对话里的持续服务依据' }
    }
    let ready: boolean | { epoch: string }
    try {
      ready = await this.deps.deviceReady?.(execution?.signal) ?? true
      if (!ready) {
        return rejectStart('绑定设备须在线并开启自主模式')
      }
    } catch {
      return { ok: false, reason: '绑定设备状态无法确认' }
    }
    const personDescription = [person.name, person.appearance, ...turn.activitySubject.evidence.map(item => item.quote)]
      .filter(Boolean).join('，').slice(0, 1200)
    const recipientCandidate = input.recipient === undefined ? undefined : this.memory.person(this.conversation, input.recipient.personId)
    let assessment: Awaited<ReturnType<NonNullable<Dependencies['assessPlan']>>>
    try {
      assessment = await this.deps.assessPlan?.({
        mode: 'start', message: message.text, personDescription,
        goal: input.service === undefined ? input.goal : input.goal + '。拟提供的服务条件为' + input.service.condition
          + '。拟播报的原文为' + input.service.speech,
        personName: person.name, personAliases: person.aliases,
        context: this.nearbyMessages(manifest!, message),
        agreements: eligible.map(({ id, activity, condition }) => ({ id, activity, condition })),
        ...(recipientCandidate === undefined || input.recipient === undefined ? {} : {
          recipient: { name: recipientCandidate.name, quote: input.recipient.quote },
        }),
        ...(execution?.signal === undefined ? {} : { signal: execution.signal }),
      })
    } catch {
      return rejectStart('持续感知文本核验超时或失败')
    }
    if (assessment === undefined || !this.fresh(message) || !this.deps.inbox.configured() || this.evidence(message.id, execution) === undefined) {
      return rejectStart('原话没有提供这个人物开始该活动并持续提供服务的充分依据。核对谁实际做这件事，以及约定是否适用。')
    }
    const matched = assessment.agreementId === undefined ? undefined : this.memory.agreement(this.conversation, assessment.agreementId)
    const agreement = matched?.status === 'active' && matched.subjectPersonId === person.id ? matched : undefined
    if (agreement === undefined && (assessment.agreementId !== undefined || input.service === undefined)) {
      return rejectStart('当前没有可执行的约定或服务')
    }
    const assignment = agreement?.recipientRole === undefined || input.recipient === undefined || assessment.recipientConfirmed !== true ? undefined
      : this.recipientAssignment(agreement.recipientRole, person.id, input.recipient, message)
    let task: ObservationTask
    try {
      task = tasks.start({
        requestId: 'conversation:' + this.conversation + ':' + input.messageId, goal: input.goal,
        completionCondition: input.completionCondition, durationMinutes: input.durationMinutes ?? 45,
        ...(this.deps.intervalSeconds === undefined ? {} : { intervalSeconds: this.deps.intervalSeconds }),
      }, this.deps.device, undefined, {
        conversation: this.conversation, sourceMessageId: input.messageId, personId: person.id,
        personDescription,
        activityStartCondition: input.activityStartCondition,
        ...(typeof ready === 'boolean' ? {} : { observationEpoch: ready.epoch }),
        ...(agreement === undefined ? {
          intervention: {
            agreementId: 'message:' + message.id, agreementRevision: '1',
            condition: input.service!.condition, speech: input.service!.speech,
          },
        } : {
          agreementId: agreement.id,
          ...(agreement.recipientRole === undefined ? {} : { recipientRole: agreement.recipientRole }),
          ...(agreement.allowRoleHandoff === true ? { allowRoleHandoff: true } : {}),
          ...(assignment === undefined ? {} : { roleAssignment: assignment }),
        }),
      })
    } catch (error) {
      const current = this.activeTasks().find(item => item.device === this.deps.device)
      if (current === undefined) throw error
      return { ...rejectStart('设备已有持续感知任务，本条消息未新建任务'), current: observationProgress(current) }
    }
    effects?.recordObservation(source, { status: 'started', taskId: task.id })
    return { ok: true, taskId: task.id, replayed: false, progress: observationProgress(task) }
  }

  private recipientAssignment(label: string, subjectId: string, recipient: { personId: string; quote: string }, message: ConversationMessage) {
    if (!message.text.includes(recipient.quote)) return undefined
    const person = this.memory.person(this.conversation, recipient.personId)
    if (person === undefined) return undefined
    const household = this.memory.people(this.conversation)
    const uniqueName = [person.name, ...person.aliases].some(name => recipient.quote.includes(name)
      && household.every(other => other.id === person.id || ![other.name, ...other.aliases].includes(name)))
    const relationships = this.memory.relationships(this.conversation).filter(item => item.relatedPersonId === subjectId)
    const uniqueRelation = relationships.some(item => item.personId === person.id && recipient.quote.includes(item.label)
      && relationships.every(other => other.label !== item.label || other.personId === person.id))
    if (!uniqueName && !uniqueRelation) return undefined
    return { label, personId: person.id, evidence: { messageId: message.id, quote: recipient.quote } }
  }
}

export function registerConversationObservationTools(
  ctx: ToolContext,
  masterId: string,
  workflow: ConversationObservation,
): () => void {
  const seen = new WeakSet<object>()
  const disposers: (() => void)[] = []
  let inboxRelayId: string | undefined
  const offSession = ctx.on('session/event', (session, event) => {
    if (session.id !== masterId) return
    if (event.type === 'turn/start' || event.type === 'turn/end') inboxRelayId = undefined
    if (event.type === 'user/message' && event.data?.source.kind === 'dsh-superagent' && event.data.source.form === 'relay') {
      inboxRelayId = event.data.id
    }
  })
  const offStatus = ctx.on('agent/status', ({ agent, status }) => {
    if (agent.id === masterId && status === 'idle') inboxRelayId = undefined
  })
  if (typeof offSession === 'function') disposers.push(offSession)
  if (typeof offStatus === 'function') disposers.push(offStatus)
  const install = (agent: ReturnType<ToolContext['agents']['get']>) => {
    if (agent === undefined || agent.id !== masterId || seen.has(agent)) return
    seen.add(agent)
    const register = <S extends z.ZodType>(
      name: string, description: string, schema: S, execute: (input: z.output<S>, execution?: Execution) => unknown,
    ) => disposers.push(agent.ctx.tools.register({
      name, description, parameters: z.toJSONSchema(z.strictObject({ input: schema })),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args: unknown, result: unknown) => [{ type: 'text', text: JSON.stringify(result) }],
      },
      execute(args: unknown, execution?: Execution) {
        const input = schema.parse(z.strictObject({ input: z.unknown() }).parse(args).input)
        return execute(input, { signal: execution?.signal, inboxRelayId })
      },
    }))
    register('kairos_conversation_remember', '飞书群聊唯一的人物及约定写入口。input.kind=person 返回人物 ID，turn 记录话语角色，relationship 保存人物关系，relationship_clue 保留线索，agreement 保存长期约定。引用当前群聊原文。',
      reviewSchema, (input, execution) => workflow.review(input, execution))
    register('kairos_conversation_observe', '以当前飞书群聊的新消息为依据启动或停止持续观察、登记当次例外或确认冲突。外层只传 input，kind 和其它参数都在 input 内。',
      observationSchema, (input, execution) => workflow.change(input, execution))
  }
  const off = ctx.on('agent/created', ({ agent }) => install(agent))
  install(ctx.agents.get(masterId))
  return () => {
    if (typeof off === 'function') off()
    for (const dispose of disposers) dispose()
  }
}
