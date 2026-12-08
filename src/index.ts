import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { JsonState, migrateLegacyFiles, migrateLegacyState, prepareConfigDir, prepareDataDir, resolveConfigDir, resolveDataDir, scopedContext } from './data.ts'
import { FactStore } from './facts.ts'
import { AvailabilityStore } from './availability.ts'
import { ReportStore } from './reports.ts'
import { EventStore } from './events.ts'
import { registerEventDeleteApi, type EventDeleteApiHost } from './event-delete-api.ts'
import { agendaKind, AGENDA_KIND } from './agenda-kind.ts'
import { watchAgenda } from './agenda.ts'
import { inboxKind, INBOX_KIND } from './inbox-kind.ts'
import {
  ESP32_HEALTH, ESP32_KIND, capturePersonEnrollment, discardObservationCapture, esp32Kind, readEsp32Health,
  revokeObservationPlayback, senseOnEsp32, snapshotOnEsp32, type Esp32Config, type Esp32Snapshot,
} from './esp32-kind.ts'
import { createEsp32Voice } from './esp32-voice.ts'
import { watchInbox } from './inbox.ts'
import { memoryKind, MEMORY_KIND } from './kind.ts'
import { registerDeviceApi, type DeviceApiHost } from './device-api.ts'
import { createDuetVoice, DUET_KIND, registerDuetTools } from './duet.ts'
import { registerPanelApi, type PanelApiHost } from './panel.ts'
import { registerIdentityCorrectionApi, registerPeoplePanelApi } from './people-panel-api.ts'
import { createPersonEnrollment, registerPersonEnrollmentApi } from './person-enrollment-api.ts'
import { personFeatureProvider } from './person-feature-provider.ts'
import { registerObservationPanelApi, type ObservationInferenceView } from './observation-panel-api.ts'
import { ObservationStore } from './observations.ts'
import { createPerception } from './perception.ts'
import { PerceptionSessionStore } from './perception-sessions.ts'
import { runSense } from './sense-service.ts'
import { watchMemory, withdrawFactReminders } from './source.ts'
import { findSourceTime } from './source-time.ts'
import { DEFAULT_TIME_ZONE, isTimeZone } from './time.ts'
import { registerFactTools } from './tools.ts'
import type { SenseRunner, ToolContext } from './tools.ts'
import { UnitStore } from './units.ts'
import { watchUnits } from './unit-watch.ts'
import { migrateMemoryInvariants } from './memory.ts'
import { watchWorkers } from './workers.ts'
import type { RuntimeLike, SourceContextLike } from './contracts.ts'
import type { Principal } from './audience.ts'
import { activityReference, ObservationDeviceBusy, ObservationTasks, watchObservationTasks } from './observation-tasks.ts'
import { registerObservationTaskTools } from './observation-task-tools.ts'
import { createObservationShadow, type ObservationShadowContext, type ObservationShadowResult, type ObservationShadowStatus } from './observation-shadow.ts'
import { ConversationMemory } from './conversation-memory.ts'
import { registerConversationMemoryTools } from './conversation-memory-tools.ts'
import { ConversationObservation, registerConversationObservationTools } from './conversation-observation.ts'
import { InboxEffects } from './inbox-effects.ts'
import { trackInboxRouterTurns } from './inbox-router-turn.ts'

export const name = 'dsh-kairos'
export const inject = ['orchestrator', 'agents', 'webServer']

/** Settings exposed by DSH's plugin config editor. An empty path means the OS per-user data directory. */
export const Config = z.object({
  dataDir: z.string().trim().default('').describe('Kairos 数据目录；留空使用系统用户数据目录'),
  configDir: z.string().trim().default('').describe('Kairos 配置目录；留空使用系统用户配置目录'),
  voiceMaxChars: z.number().int().min(20).max(120).default(60).describe('ESP32 语音摘要的最大中文字符数'),
  workspaceDir: z.string().trim().default('').describe('只读工作区根目录；留空则不启用工作区检索'),
  vlmUrl: z.string().trim().default('').describe('视觉模型地址（OpenAI-compatible chat completions，或 /v1 基址）'),
  vlmModel: z.string().trim().default('').describe('视觉模型名；留空则不启用图像理解'),
  asrUrl: z.string().trim().default('').describe('音频转写地址（OpenAI-compatible transcriptions，或 Qwen chat-completions 的 /v1 基址）'),
  asrModel: z.string().trim().default('').describe('音频转写模型名；qwen3-asr-* 自动走 chat/completions；留空则不启用语音转写'),
  timeZone: z.string().refine(isTimeZone, '需要有效的 IANA 时区').default(DEFAULT_TIME_ZONE).describe('用户 IANA 时区，例如 Asia/Hong_Kong'),
  principalName: z.string().trim().default('').describe('Owner display name for this Kairos installation'),
  feishuUserId: z.string().trim().default('').describe('Owner Feishu open_id (ou_...) for private delivery'),
  feishuChatId: z.string().trim().default('').describe('Owner private Feishu chat_id (oc_...) if it already exists'),
  observationGroupId: z.string().trim().regex(/^(?:oc_[a-zA-Z0-9_-]+)?$/).default('')
    .describe('获准建立人物记忆与自动观察的飞书群 ID，留空则关闭'),
  observationDeviceId: z.string().trim().default('').describe('上述群获准自动观察的 ESP32 deviceId，留空则仅记忆'),
  observationEnabledAt: z.string().default('').describe('观察绑定生效时刻，ISO-8601'),
  observationAuthorizedSenders: z.array(z.string().min(1)).default([]).describe('获准使用持续感知的飞书发送账号'),
  observationAgreementMakers: z.array(z.string().min(1)).default([]).describe('获准制定和变更约定的飞书发送账号'),
  observationArbitrators: z.array(z.string().min(1)).default([]).describe('获准裁决跨制定者约定冲突的飞书发送账号'),
  observationAttributionEditors: z.array(z.string().min(1)).default([]).describe('获准纠正人物归属证据的飞书发送账号'),
  observationConflictTimeoutMinutes: z.number().int().min(1).max(1440).default(30),
  observationConflictTimeout: z.enum(['pause', 'keep_original']).default('pause'),
  observationAllowVlmImages: z.boolean().default(false).describe('明确允许向所配置的 VLM 提交现场帧'),
  observationShadowModel: z.strictObject({
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
    reasoningEffort: z.string().trim().min(1).optional(),
  }).optional().describe('任务影子推理的 DSH 模型。仅在明确允许 VLM 画面时生效'),
  observationInferenceAuthority: z.enum(['legacy', 'dsh-session']).default('legacy')
    .describe('持续感知每轮生效的推理路径。选择 DSH Session 时，缺少有效工具结果的轮次保持未知。'),
  observationAllowVlmContext: z.boolean().default(false).describe('允许向 VLM 提交当前消息之外的同群语境'),
  observationAllowDeviceVoiceStop: z.boolean().default(false).describe('允许使用已绑定 ESP32 的受信话轮停止观察'),
  personFeaturePython: z.string().trim().default('').describe('本地人物特征 Python 可执行文件'),
  personFeatureModels: z.string().trim().default('').describe('本地人物特征模型目录'),
  observationAllowDeviceEventCorrection: z.boolean().default(false)
    .describe('显式授权已绑定的家庭 ESP32 在持续感知期间查询或改期本群事件。启用前请确认设备及其使用范围。'),
  observationEvidenceAgeSeconds: z.number().int().min(1).max(120).default(20).describe('观察提醒所用帧的最大有效秒数'),
  observationIntervalSeconds: z.number().int().min(5).max(300).default(30).describe('持续感知采样间隔'),
})

export type KairosConfig = z.infer<typeof Config>

interface PluginContext extends ToolContext {
  effect(work: () => (() => void) | void, label?: string): void
  inject?(names: string[], initialize: (context: PluginContext & ObservationShadowContext) => void): unknown
  provide?(name: string, value: unknown): (() => void) | void
  webServer: PanelApiHost & DeviceApiHost & EventDeleteApiHost
}

/**
 * Mounts the memory Source, the chat inbox, and the Router tools. No upstream file is modified: both Sources register
 * through the public Source registry, the inbox wakes the master through `Sessions.prompt`, and the tools register on the
 * master agent's own scope.
 */
export function apply(ctx: PluginContext, config: KairosConfig = Config.parse({})): void {
  const options = Config.parse(config)
  const dataDir = resolveDataDir(options.dataDir)
  const configDir = resolveConfigDir(options.configDir)
  const principal: Principal = {
    ...(options.principalName === '' ? {} : { name: options.principalName }),
    ...(options.feishuUserId === '' ? {} : { feishuUserId: options.feishuUserId }),
    ...(options.feishuChatId === '' ? {} : { feishuChatId: options.feishuChatId }),
  }
  prepareDataDir(dataDir)
  prepareConfigDir(configDir)
  const host = (ctx as unknown as { orchestrator: RuntimeLike }).orchestrator

  // Register first: a SourceContext captures its health entries when it is built. Building the contexts before these
  // effects run would bind them to an empty map, leaving every panel health entry at "starting" forever.
  ctx.effect(() => host.sources.register(memoryKind), 'dsh-kairos: memory Source')
  ctx.effect(() => host.sources.register(inboxKind), 'dsh-kairos: message inbox Source')
  ctx.effect(() => host.sources.register(agendaKind), 'dsh-kairos: memory agenda Source')
  ctx.effect(() => host.sources.register(esp32Kind), 'dsh-kairos: ESP32 output Channel')

  // DSH's deployment stateDir belongs to the host and cannot be changed by a plugin setting. Kairos therefore keeps
  // its own state and runtime files under dataDir, while the old source state is copied once for compatibility.
  const memoryBase: SourceContextLike = host.context({ kind: MEMORY_KIND, health: memoryKind.health })
  const inboxBase: SourceContextLike = host.context({ kind: INBOX_KIND, health: inboxKind.health })
  const agendaBase: SourceContextLike = host.context({ kind: AGENDA_KIND, health: agendaKind.health })
  const esp32Base: SourceContextLike = host.context({ kind: ESP32_KIND, health: esp32Kind.health })
  const state = new JsonState(join(dataDir, 'state.json'))
  const inboxEffects = new InboxEffects(state)
  migrateLegacyFiles(memoryBase.deployment.stateDir, dataDir, configDir)
  migrateLegacyState([memoryBase.state, inboxBase.state, agendaBase.state, esp32Base.state], state)
  const source = scopedContext(memoryBase, dataDir, state, configDir)
  const inbox = scopedContext(inboxBase, dataDir, state, configDir)
  const agenda = scopedContext(agendaBase, dataDir, state, configDir)
  const esp32 = scopedContext(esp32Base, dataDir, state, configDir)

  const facts = new FactStore(state)
  const events = new EventStore(state)
  const units = new UnitStore(state)
  migrateMemoryInvariants(events, units, facts)
  const availability = new AvailabilityStore(state)
  const reports = new ReportStore(state)
  const workspaceDir = options.workspaceDir.trim() || process.env.KAIROS_WORKSPACE_DIR?.trim() || ''
  const observations = new ObservationStore(state)
  const timeContext = {
    timeZone: options.timeZone,
    findOrigin: (origin: Parameters<typeof findSourceTime>[2]) => findSourceTime(state, observations, origin),
  }
  const sessions = new PerceptionSessionStore(state)
  const perception = createPerception({
    vlmUrl: options.vlmUrl,
    vlmModel: options.vlmModel,
    asrUrl: options.asrUrl,
    asrModel: options.asrModel,
  })
  let inferredTasks: ObservationTasks | undefined
  const esp32Voice = createEsp32Voice({
    host, observations, dataDir, state, timeZone: options.timeZone,
    ...(perception === undefined ? {} : { perception }),
    observationTasks: () => authorizedConversation() === undefined ? undefined : inferredTasks,
    readDeviceHealth: () => readEsp32Health(bridgeOptions()),
    async identifySpeaker(conversation, transcript, audioPath) {
      const named = transcript.match(/^\s*(?:我是|我叫)\s*([^，,。！？!？]+)(?:[，,。！？!？]|$)/u)
      const people = named === null ? [] : conversationMemory.searchPeople(conversation, named[1]!.trim())
      const voice = audioPath === undefined ? [] : await personEnrollment.match(conversation, 'voice', audioPath, AbortSignal.timeout(5000))
        .catch(() => [])
      return [
        ...voice.map(match => ({ ...match, modality: 'voice' as const })),
        ...(people.length === 1 ? [{ personId: people[0]!.id, modality: 'text' as const, quote: named![0] }] : []),
      ]
    },
    authorizeEventCorrection: task => options.observationAllowDeviceEventCorrection && task.device === options.observationDeviceId
      && task.startedAt >= enabledAt && task.inferred?.conversation === authorizedConversation(),
    notify: message => esp32.notify(message),
    stopObservation: (device, capturedAt) => options.observationAllowDeviceVoiceStop && device === options.observationDeviceId
      ? inferredTasks?.stopFromVoice(device, capturedAt) : undefined,
  })
  const esp32Config = (): Esp32Config | undefined => esp32.config<Esp32Config>(ESP32_KIND)

  const enabledAt = Date.parse(options.observationEnabledAt)
  const authorizedConversation = () => options.observationDeviceId !== '' && options.observationAllowVlmImages
    && Number.isFinite(enabledAt) && options.observationAuthorizedSenders.length > 0 ? options.observationGroupId || undefined : undefined
  const bridgeOptions = () => {
    const bridgeUrl = esp32Config()?.bridgeUrl
    const token = process.env.KAIROS_DEVICE_GATEWAY_TOKEN
    return {
      ...(bridgeUrl === undefined ? {} : { bridgeUrl }),
      ...(token === undefined ? {} : { token }),
    }
  }
  const conversationMemory = new ConversationMemory(state)
  const extractFeatures = options.personFeaturePython !== '' && options.personFeatureModels !== ''
    ? personFeatureProvider(options.personFeaturePython, options.personFeatureModels) : undefined
  const personEnrollment = createPersonEnrollment({
    state, memory: conversationMemory, authorizedConversation,
    onUnbind: (conversation, match) => inferredTasks?.invalidateBinding(conversation, match),
    supports: () => extractFeatures !== undefined,
    async capture(request, signal) {
      const sample = await capturePersonEnrollment({
        deviceId: options.observationDeviceId, modality: request.modality, displayName: request.name,
      }, bridgeOptions(), signal)
      return { sample, release: async () => { sample.fill(0) } }
    },
    async extract(modality, sample, signal) {
      if (extractFeatures === undefined) throw new Error('本机人物特征模型未配置')
      return extractFeatures(modality, sample, signal)
    },
  })
  const conversationObservation = authorizedConversation() === undefined ? undefined : new ConversationObservation({
    conversation: options.observationGroupId, device: options.observationDeviceId, memory: conversationMemory, inbox,
    tasks: () => inferredTasks,
    inboxEffects,
    allowVlmContext: options.observationAllowVlmContext,
    intervalSeconds: options.observationIntervalSeconds,
    conflictTimeoutMs: options.observationConflictTimeoutMinutes * 60_000,
    conflictTimeout: options.observationConflictTimeout,
    authorize(message, operation) {
      const sender = message.sender ?? ''
      if (authorizedConversation() !== message.conversation || Date.parse(message.capturedAt ?? '') < enabledAt
        || !Number.isFinite(Date.parse(message.capturedAt ?? '')) || !options.observationAuthorizedSenders.includes(sender)) return false
      if (operation === 'agreement:arbitrate') return options.observationArbitrators.includes(sender)
      if (operation?.startsWith('agreement:')) return options.observationAgreementMakers.includes(sender)
      if (operation === 'attribution:correct') return options.observationAttributionEditors.includes(sender)
      return true
    },
    async deviceReady(signal) {
      const health = await readEsp32Health({ ...bridgeOptions(), signal })
      if (!health.connected || !health.autonomous || health.observationIsolated || health.deviceId !== options.observationDeviceId
        || health.observationProtocol !== 1 || !health.observationEpoch) return false
      return { epoch: health.observationEpoch }
    },
    ...(perception?.assessObservationStart === undefined ? {} : { assessStart: perception.assessObservationStart }),
    ...(perception?.assessObservationPlan === undefined ? {} : { assessPlan: perception.assessObservationPlan }),
  }, host)
  if (conversationObservation !== undefined) {
    ctx.effect(() => registerConversationMemoryTools(ctx, host, conversationMemory, authorizedConversation), 'dsh-kairos: people tools')
    ctx.effect(() => registerConversationObservationTools(ctx, host.masterId, conversationObservation), 'dsh-kairos: conversation observation tools')
  }

  const shadowModel = options.observationAllowVlmImages ? options.observationShadowModel : undefined
  const dshAuthority = options.observationInferenceAuthority === 'dsh-session'
  const shadowResults = (taskId: string) => state.get<ObservationShadowResult[]>('kairos-memory:observation-shadow:' + taskId)
  const taskInference = (task: { id: string; evidence: readonly { artifactPath?: string }[] }): ObservationInferenceView | undefined => {
    if (shadowModel === undefined) return undefined
    const saved = state.get<ObservationShadowStatus>('kairos-memory:observation-shadow-status:' + task.id)
    const lastResult = shadowResults(task.id)?.at(-1)
    return {
      ...(dshAuthority ? { authority: 'dsh-session' as const } : {}),
      ...(dshAuthority
        ? (lastResult === undefined || saved?.actualModel === undefined ? {} : { decisionModel: saved.actualModel })
        : (task.evidence.some(item => item.artifactPath !== undefined) ? { decisionModel: options.vlmModel.trim() } : {})),
      shadow: { ...(saved ?? { state: 'configured' }), configuredModel: shadowModel.model },
      ...(lastResult === undefined ? {} : { lastResult: {
        roundId: lastResult.roundId, capturedAt: lastResult.capturedAt, summary: lastResult.summary,
      } }),
    }
  }
  if (perception?.observeTask !== undefined || dshAuthority) {
    const observeTask = perception?.observeTask
    const ownerId = () => principal.feishuUserId
    let shadow: ReturnType<typeof createObservationShadow> | undefined
    if (shadowModel !== undefined) {
      const activate = (context: PluginContext & ObservationShadowContext) => context.effect(() => {
        const observer = createObservationShadow(context, {
          provider: shadowModel.provider, model: shadowModel.model,
          ...(shadowModel.reasoningEffort === undefined ? {} : { reasoningEffort: shadowModel.reasoningEffort }),
        }, result => state.transaction(() => {
          const recent = shadowResults(result.taskId) ?? []
          if (recent.some(item => item.roundId === result.roundId)) return
          state.set('kairos-memory:observation-shadow:' + result.taskId, [...recent, result].slice(-12))
        }), status => state.set('kairos-memory:observation-shadow-status:' + status.taskId, status), { cwd: dataDir })
        shadow = observer
        return () => {
          if (shadow === observer) shadow = undefined
          observer.dispose()
        }
      }, 'dsh-kairos: observation shadow')
      if (ctx.inject !== undefined) {
        ctx.inject(['sessionController', 'attachments', 'llm'], activate)
      } else {
        const context = ctx as PluginContext & Partial<ObservationShadowContext>
        if (context.sessionController !== undefined && context.attachments !== undefined && context.llm !== undefined) {
          activate(context as PluginContext & ObservationShadowContext)
        }
      }
    }
    const discard = async (frame: Esp32Snapshot) => {
      if (frame.sessionId !== undefined) await discardObservationCapture(frame.sessionId, bridgeOptions()).catch(() => undefined)
    }
    const observationTasks = new ObservationTasks({
      get: key => state.get(key),
      keys: prefix => state.keys(prefix),
      set: (key, value) => state.transaction(() => state.set(key, value)),
    }, {
      bindingActive: personEnrollment.bindingActive,
      playbackReceipt: id => host.outbox?.status?.(id) === 'sent' ? 'played' : undefined,
      async resolveInferred(task, signal) {
        const plan = conversationObservation?.resolvePlan(task)
        if (plan === undefined || task.startedAt < enabledAt) return undefined
        const health = await readEsp32Health({ ...bridgeOptions(), signal })
        if (health.observationProtocol !== 1 || health.observationIsolated || task.inferred.observationEpoch !== health.observationEpoch) return undefined
        if (!health.connected) throw new Error('设备离线，本轮没有可用观察')
        if (health.foregroundBusy) throw new ObservationDeviceBusy()
        return !health.autonomous || health.deviceId !== task.device ? undefined : conversationObservation?.resolvePlan(task)
      },
      dispatchIntervention(task, intervention) {
        const bridgeUrl = esp32Config()?.bridgeUrl
        esp32.notify({
          id: intervention.id, kind: 'notice', text: intervention.speech.slice(0, options.voiceMaxChars),
          channel: {
            source: ESP32_KIND, thread: task.device,
            address: {
              device: task.device, requireAutonomous: 'true',
              expiresAt: new Date(Math.min(task.deadlineAt, Date.parse(intervention.observedAt) + options.observationEvidenceAgeSeconds * 1000)).toISOString(),
              ...(bridgeUrl === undefined ? {} : { bridgeUrl }),
            },
          },
        })
      },
      withdrawIntervention(id) {
        host.outbox?.withdraw(id)
        void revokeObservationPlayback(id, bridgeOptions()).catch(() => {
          esp32.report(ESP32_HEALTH, { state: 'error', detail: '观察提醒已撤回，设备尚未确认' })
        })
      },
      discardCapture(sessionId) {
        void discardObservationCapture(sessionId, bridgeOptions()).catch(() => undefined)
      },
      recordedObservation(task, evidence) {
        if (dshAuthority || shadow === undefined || evidence.artifactPath === undefined) return
        void shadow.observe({
          taskId: task.id, evidenceId: evidence.id, device: task.device, frame: evidence.artifactPath,
          capturedAt: evidence.observedAt, goal: task.goal, condition: task.completionCondition,
          priorEvidence: task.evidence.slice(-9, -1).filter(item => item.artifactPath !== undefined)
            .map(({ id, observedAt }) => ({ id, observedAt })),
        }, () => {
          const current = inferredTasks?.get(task.id)
          return current?.status === 'active' && current.evidence.some(item => item.id === evidence.id)
            && current.deadlineAt > Date.now()
        }).catch(() => console.warn('Kairos observation shadow: round unavailable'))
      },
      closedObservation(id) {
        shadow?.cancel(id)
      },
      async observe({ task, recent, signal, recordFrame }) {
        const frame = await snapshotOnEsp32({
          ...bridgeOptions(), device: task.device, signal, requireAutonomous: task.inferred !== undefined,
        })
        if (frame === 'gone') {
          return { summary: '本轮没有可用画面', verdict: 'unknown', evidenceIds: [] }
        }
        let retain = false
        try {
          if (frame.likelyBlank || frame.capturedAt === undefined) {
            return { summary: '本轮没有可用画面或采集时间', verdict: 'unknown', evidenceIds: [] }
          }
          if (task.inferred !== undefined) {
            const health = await readEsp32Health({ ...bridgeOptions(), signal })
            inferredTasks?.reconcileDevice(task.device, health)
            signal.throwIfAborted()
            if (!health.connected || health.deviceId !== task.device) throw new Error('设备离线，本轮没有可用观察')
            if (health.foregroundBusy) throw new ObservationDeviceBusy()
          }
          retain = recordFrame({ path: frame.path, capturedAt: frame.capturedAt, sessionId: frame.sessionId })
          const previous = recent.at(-1)
          const previousFrame = previous?.artifactPath === undefined ? undefined : {
            id: previous.id, path: previous.artifactPath, contentType: 'image/jpeg', capturedAt: previous.observedAt,
          }
          const reference = activityReference(task)
          const activityReferenceFrame = reference?.artifactPath === undefined ? undefined : {
            id: reference.id, path: reference.artifactPath, contentType: 'image/jpeg', capturedAt: reference.observedAt,
          }
          const presence = task.inferred === undefined ? Promise.resolve(undefined)
            : personEnrollment.match(task.inferred.conversation, 'face', frame.path, signal).catch(() => [])
          const captured = Date.parse(frame.capturedAt)
          const handoffSpeech = task.inferred?.allowRoleHandoff === true && task.activityStartedAt !== undefined
            ? (task.speechEvidence ?? []).filter(speech => {
              const ended = Date.parse(speech.endedAt)
              return speech.observationId !== task.inferred?.roleAssignment?.speakerObservationId
                && ended <= captured && captured - ended <= 20_000
            }).slice(-3).map(({ observationId, transcript, endedAt }) => {
              const speaker = inferredTasks?.speaker(task, observationId)
              const person = speaker?.status === 'identified' && task.inferred !== undefined
                ? conversationMemory.person(task.inferred.conversation, speaker.personId) : undefined
              return { observationId, transcript, endedAt, ...(person === undefined ? {} : { speakerName: person.name }) }
            }) : []
          const legacyInput = {
            path: frame.path, contentType: frame.contentType, capturedAt: frame.capturedAt, goal: task.goal,
            completionCondition: task.completionCondition, recent, signal,
            ...(task.inferred === undefined ? {} : {
              inferred: task.inferred, activityStarted: task.activityStartedAt !== undefined,
            }),
            ...(previousFrame === undefined ? {} : { previousFrame }),
            ...(activityReferenceFrame === undefined ? {} : { activityReferenceFrame }),
            ...(handoffSpeech.length === 0 ? {} : { handoffSpeech }),
          }
          const currentEvidenceId = task.id + '-' + (task.evidence.length + 1)
          const decision = dshAuthority ? await shadow?.decide({
            taskId: task.id, roundId: currentEvidenceId + '@' + frame.capturedAt, evidenceId: currentEvidenceId,
            device: task.device, frame: frame.path, capturedAt: frame.capturedAt, goal: task.goal, condition: task.completionCondition,
            priorEvidence: recent,
            ...(task.inferred === undefined ? {} : {
              activity: { personDescription: task.inferred.personDescription,
                startCondition: task.inferred.activityStartCondition, started: task.activityStartedAt !== undefined,
                interventionCondition: task.inferred.intervention?.condition },
            }),
            handoffSpeech,
          }, AbortSignal.any([signal, AbortSignal.timeout(12_000)])) : undefined
          const result = dshAuthority
            ? (decision?.verdict === undefined ? undefined : {
              summary: decision.summary, verdict: decision.verdict, evidenceIds: decision.evidenceIds,
              activity: decision.activity, intervention: decision.intervention, handoff: decision.handoff,
            })
            : await observeTask?.(legacyInput)
          signal.throwIfAborted()
          retain = true
          const presentPeople = await presence
          signal.throwIfAborted()
          return { ...(result ?? { summary: '本轮没有已接受的观察结果', verdict: 'unknown' as const, evidenceIds: [] }),
            observedAt: frame.capturedAt, artifactPath: frame.path, sessionId: frame.sessionId,
            ...(presentPeople === undefined ? {} : { presentPeople }) }
        } finally {
          if (!retain) await discard(frame)
        }
      },
      async publishResult(task) {
        if (task.ownerId !== ownerId()) return false
        const completed = task.status === 'completed'
        const unknownCount = task.evidence.filter(item => item.verdict === 'unknown').length
        await host.sessions.prompt(host.masterId, 'kairos-observation-workbench-result:' + task.id, [
          'Kairos 后台观察任务已关闭。请直接在工作台用一句话通知用户以下结果，保持结论和轮数准确。无需调用工具。',
          completed ? '观察已完成，已确认目标。' : '观察已到期，未能确认目标。',
          '共观察 ' + task.evidence.length + ' 轮，其中 ' + unknownCount + ' 轮无法判断。',
          '任务编号：' + task.id,
        ].join('\n'), 'queue')
      },
      deliver(task) {
        if (task.ownerId === undefined || task.ownerId !== ownerId()) return 'unavailable'
        const evidence = task.evidence.filter(item => task.completionEvidenceIds?.includes(item.id))
        const outcome = task.status === 'completed' ? '已确认达到完成条件' : '观察到期，完成条件未确认'
        const lines = [
          outcome,
          task.goal,
          ...evidence.map(item => item.observedAt + ' ' + item.summary),
          '查询任务：' + task.id,
        ]
        source.notify({
          id: 'kairos-observation-task:' + task.id,
          channel: {
            source: INBOX_KIND,
            thread: 'feishu:user:' + task.ownerId,
            address: { userId: task.ownerId },
          },
          text: lines.join('\n'),
          kind: 'notice',
        })
        return 'queued'
      },
    })
    inferredTasks = observationTasks
    observationTasks.reconcileBinding(authorizedConversation(), enabledAt)
    ctx.effect(() => {
      const controller = new AbortController()
      const onError = () => console.warn('Kairos observation task: failed to advance state or queue a notice')
      void source.ready.then(() => watchObservationTasks(observationTasks, controller.signal, onError)).catch(onError)
      return () => controller.abort()
    }, 'dsh-kairos: observation tasks')
    ctx.effect(() => registerObservationTaskTools(ctx, host, observationTasks, async () => {
      const health = await readEsp32Health(bridgeOptions())
      if (!health.connected || !health.deviceId) throw new Error('ESP32 摄像头设备当前未连接')
      return health.deviceId
    }, ownerId, task => {
      if (task.inferred !== undefined
        && (task.inferred.conversation !== authorizedConversation() || task.startedAt < enabledAt)) return undefined
      if (task.inferred === undefined && task.ownerId !== ownerId()) return undefined
      return shadowResults(task.id)
    }), 'dsh-kairos: observation task tools')
  }


  // The duplex voice front end: every transcript becomes evidence first, then a Router wake-up. Replies ride the same
  // `duet` Channel the adapter registers, so speech keeps one idempotent Outbox with the text channels.
  let duetSink: SourceContextLike | undefined
  const duetChannel = (): SourceContextLike | undefined => {
    if (duetSink !== undefined) return duetSink
    try {
      duetSink = host.context({ kind: DUET_KIND, health: [] })
    } catch {
      // The adapter has not registered its SourceKind yet; the next reply retries.
      return undefined
    }
    return duetSink
  }
  const duetVoice = createDuetVoice({
    host,
    observations,
    dataDir,
    state,
    timeZone: options.timeZone,
    notify: message => duetChannel()?.notify(message),
  })
  ctx.effect(() => {
    const dispose = ctx.provide?.('kairosVoice', {
      accept: duetVoice.accept,
      utterance: duetVoice.utterance,
      say: duetVoice.say,
    })
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  }, 'dsh-kairos: duet voice front end')
  ctx.effect(() => registerDuetTools(ctx, host, duetVoice), 'dsh-kairos: duet voice tools')

  ctx.effect(() => {
    const controller = new AbortController()
    const monitor = async () => {
      await esp32.ready
      while (!controller.signal.aborted) {
        const bridgeUrl = esp32Config()?.bridgeUrl
        try {
          const device = await readEsp32Health(bridgeUrl === undefined ? {} : { bridgeUrl })
          if (controller.signal.aborted) return
          if (device.deviceId !== undefined) inferredTasks?.reconcileDevice(device.deviceId, device)
          esp32.report(ESP32_HEALTH, device.connected
            ? { state: 'ready', detail: `${device.deviceId ?? 'ESP32'} 在线，主动感知与交互${device.autonomous ? '已开启' : '待机'}` }
            : { state: 'starting', detail: '设备网关在线，等待 ESP32 连接' })
        } catch (error) {
          if (!controller.signal.aborted) esp32.report(ESP32_HEALTH, { state: 'error', detail: String(error) })
        }
        await delay(authorizedConversation() === undefined ? 5_000 : 1_000, undefined, { signal: controller.signal })
      }
    }
    void monitor().catch((error: unknown) => {
      if (!controller.signal.aborted) esp32.report(ESP32_HEALTH, { state: 'error', detail: String(error) })
    })
    return () => controller.abort()
  }, 'dsh-kairos: ESP32 output health')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchMemory({ ctx: source, facts, units, host, availability, reports, workspaceDir, dataDir, voiceMaxChars: options.voiceMaxChars, principal, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: memory watch')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchUnits({ ctx: source, host, units, events, availability, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: proactive unit watch')

  ctx.effect(() => {
    const controller = new AbortController()
    const routerTurn = trackInboxRouterTurns(ctx, host.masterId, state)
    void watchInbox({
      ctx: inbox, host, events, observations, facts, availability, principal, timeZone: options.timeZone, signal: controller.signal, effects: inboxEffects, routerTurn,
      ...(conversationObservation === undefined ? {} : { conversation: {
        id: options.observationGroupId,
        prepare: (requestId, messages, recent) => conversationObservation.prepare(requestId, messages, recent),
      } }),
    })
    return () => {
      controller.abort()
      routerTurn.dispose()
    }
  }, 'dsh-kairos: inbox watch')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchAgenda({ ctx: agenda, host, facts, events, availability, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: memory agenda watch')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchWorkers({ ctx: source, host, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: Worker timebox')

  const sense: SenseRunner = async (trigger, requestedDevice) => {
    const config = esp32Config()
    const device = requestedDevice ?? config?.device
    const id = `sense-${randomUUID()}`
    const startedAt = new Date().toISOString()
    const raw = await senseOnEsp32({
      id,
      ...(config?.bridgeUrl === undefined ? {} : { bridgeUrl: config.bridgeUrl }),
      ...(device === undefined ? {} : { device }),
    }).then(result => {
      if (result === 'gone') throw new Error('ESP32 网关未提供 Sense 服务')
      return result
    }).catch((error: unknown) => ({
      sessionId: id,
      dir: '',
      startedAt,
      endedAt: new Date().toISOString(),
      status: 'failed' as const,
      frames: [],
      audio: null,
      ...(device === undefined ? {} : { device }),
      error: String(error),
    }))
    return runSense(trigger, raw, {
      observations,
      sessions,
      ...(perception === undefined ? {} : { perception }),
    })
  }

  ctx.effect(() => registerFactTools(ctx, host, facts, events, configDir, units, observations, perception, sense, {
    availability, reports, workspaceDir, dataDir, principal, timeContext, inboxState: state, inboxEffects,
    withdrawReminder: fact => {
      if (host.outbox !== undefined) withdrawFactReminders(fact, host.outbox)
    },
    esp32Reply: esp32Voice.reply,
    esp32Correction: esp32Voice.correctionTurn,
  }), 'dsh-kairos: Router fact tools')
  const localPanel = ctx.webServer.host === '127.0.0.1'
  const statusPort = Number(process.env.KAIROS_STATUS_PORT ?? 3084)
  const statusUrl = localPanel && process.platform === 'win32' && Number.isInteger(statusPort) && statusPort > 0 && statusPort <= 65_535
    ? `http://127.0.0.1:${statusPort}/`
    : undefined
  ctx.effect(() => registerPanelApi(ctx.webServer, source, facts, availability, { events, units }, {
    canDeleteEvents: localPanel,
    canViewObservationTask: localPanel,
    canViewPeople: localPanel && authorizedConversation() !== undefined,
    ...(statusUrl === undefined ? {} : { statusUrl }),
  }), 'dsh-kairos: panel overview API')
  if (localPanel) {
    ctx.effect(() => registerEventDeleteApi(ctx.webServer, { events, units, facts, state, source, outbox: host.outbox }), 'dsh-kairos: panel event deletion API')
    ctx.effect(() => {
      const dispose = registerPersonEnrollmentApi(ctx.webServer, personEnrollment)
      return () => { personEnrollment.dispose(); dispose() }
    }, 'dsh-kairos: panel person enrollment API')
    ctx.effect(() => registerPeoplePanelApi(ctx.webServer, conversationMemory, authorizedConversation, () => inferredTasks, personEnrollment), 'dsh-kairos: panel people API')
    ctx.effect(() => registerIdentityCorrectionApi(ctx.webServer, conversationMemory, authorizedConversation, () => inferredTasks),
      'dsh-kairos: panel identity correction API')
  }
  if (localPanel) {
    ctx.effect(() => registerObservationPanelApi(ctx.webServer, inferredTasks, taskInference), 'dsh-kairos: observation panel API')
  }
  ctx.effect(() => registerDeviceApi(ctx.webServer, host, {
    utterance: esp32Voice.utterance,
    async authorizeObservation(id, device) {
      try {
        return await inferredTasks?.authorizeIntervention(id, device, options.observationEvidenceAgeSeconds * 1000) ?? false
      } catch {
        return false
      }
    },
    ...(process.env.KAIROS_DEVICE_GATEWAY_TOKEN === undefined ? {} : { gatewayToken: process.env.KAIROS_DEVICE_GATEWAY_TOKEN }),
    sense: async () => {
      const outcome = await sense('user')
      return {
        sessionId: outcome.session.id,
        status: outcome.status,
        observations: outcome.observations.map(observation => ({
          id: observation.id,
          modality: observation.modality,
          summary: observation.summary,
          ...(observation.transcript === undefined ? {} : { transcript: observation.transcript }),
        })),
        message: outcome.message,
      }
    },
  }), 'dsh-kairos: ESP32 device event API')
}
