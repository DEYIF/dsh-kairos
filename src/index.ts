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
import { createInboxKind, inboxKind, INBOX_KIND } from './inbox-kind.ts'
import { ESP32_HEALTH, ESP32_KIND, createEsp32Kind, esp32Kind, readEsp32Health, senseOnEsp32, type Esp32Config } from './esp32-kind.ts'
import { createEsp32Voice } from './esp32-voice.ts'
import { watchInbox, type AdmittedInboxMessage, type InboxMessage } from './inbox.ts'
import { hasStoredFeishuPrivateRoute } from './memory-v2/feishu-private-route.ts'
import { parseFeishuMemberRequest } from './memory-v2/feishu-recall.ts'
import { memoryKind, MEMORY_KIND } from './kind.ts'
import { registerDeviceApi, type DeviceApiHost } from './device-api.ts'
import { createDuetVoice, DUET_KIND, registerDuetTools } from './duet.ts'
import { registerPanelApi, type PanelApiHost } from './panel.ts'
import { ObservationStore } from './observations.ts'
import { createPerception } from './perception.ts'
import { PerceptionSessionStore } from './perception-sessions.ts'
import { runSense, type NativeObservationObserver } from './sense-service.ts'
import { hasV2ReminderClaim, hasV2ReminderFactClaim, watchMemory, withdrawFactReminders } from './source.ts'
import { findSourceTime } from './source-time.ts'
import { DEFAULT_TIME_ZONE, isTimeZone } from './time.ts'
import { registerFactTools } from './tools.ts'
import type { SenseRunner } from './tools.ts'
import { UnitStore } from './units.ts'
import { watchUnits } from './unit-watch.ts'
import { listLegacyEventDeletions, migrateMemoryInvariants } from './memory.ts'
import { allowsStoredLegacyDelivery, hasStoredLegacyReminderOwnership, legacyWorkContinuity, startMemoryHost } from './memory-v2/host.ts'
import { hasStoredInboxReminderOwnership } from './memory-v2/inbox-reminder-ownership.ts'
import type { NativeSignal } from './memory-v2/native.ts'
import { allowsCurrentLegacyReminder, legacyReminderFactId } from './memory-v2/legacy-notices.ts'
import { createScheduledVision } from './memory-v2/scheduled-vision.ts'
import type { MemberPanelConnection } from './memory-v2/member-panel.ts'
import { createSemanticExtractor } from './memory-v2/extractor.ts'
import { watchWorkers } from './workers.ts'
import type { RuntimeLike, SourceContextLike } from './contracts.ts'
import type { Principal } from './audience.ts'

export const name = 'dsh-kairos'
export const inject = ['orchestrator', 'agents', 'webServer', 'connection']

/** Settings exposed by DSH's plugin config editor. An empty path means the OS per-user data directory. */
export const Config = z.object({
  dataDir: z.string().trim().default('').describe('Kairos 数据目录；留空使用系统用户数据目录'),
  configDir: z.string().trim().default('').describe('Kairos 配置目录；留空使用系统用户配置目录'),
  deviceEnabled: z.boolean().default(true).describe('启用 ESP32 进出站、感知和网关健康检查'),
  memoryV2Mode: z.enum(['legacy', 'shadow', 'active']).default('legacy').describe('SQLite 记忆与主动服务模式'),
  memoryV2ModelUrl: z.string().trim().default('').describe('语义提取模型地址'),
  memoryV2ModelName: z.string().trim().default('').describe('语义提取模型名'),
  memoryV2ModelResponseFormat: z.enum(['json_object', 'json_schema']).default('json_object').describe('语义提取端点的输出格式'),
  memoryV2ModelTimeoutMs: z.number().int().min(1000).max(120_000).default(15_000).describe('语义提取请求超时毫秒数'),
  memoryV2GroundObservations: z.boolean().default(false).describe('按已生效意图的条件核对当前观察'),
  memoryV2CompactStanding: z.boolean().default(false).describe('为已确认成员提取带原话引文的长期约定'),
  memoryV2CalendarFeedsFile: z.string().trim().default('').describe('已授权的本地 iCalendar 来源配置文件绝对路径'),
  memoryV2FeishuBridgeUrl: z.string().trim().default('').describe('V2 飞书桥 /send 地址'),
  memoryV2Esp32BridgeUrl: z.string().trim().default('').describe('V2 ESP32 网关 /say 地址'),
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
})

export type KairosConfig = z.infer<typeof Config>

interface PluginContext {
  connection?: MemberPanelConnection
  effect(work: () => (() => void) | void, label?: string): void
  on(event: 'agent/created', listener: (payload: { agent: { id: string; ctx: { tools: { register(definition: Record<string, unknown>): () => void } } } }) => void): (() => void) | void
  agents: { get(id: string): { id: string; ctx: { tools: { register(definition: Record<string, unknown>): () => void } } } | undefined }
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
  let getLegacyFact: FactStore['get'] = () => undefined
  let hasLegacyClaim = (_outboundId: string) => false

  // Register first: a SourceContext captures its health entries when it is built. Building the contexts before these
  // effects run would bind them to an empty map, leaving every panel health entry at "starting" forever.
  ctx.effect(() => host.sources.register(memoryKind), 'dsh-kairos: memory Source')
  const configuredInboxKind = createInboxKind(message =>
    allowsStoredLegacyDelivery(dataDir, message, getLegacyFact, hasLegacyClaim(message.id)), {
    sendUrl: process.env.KAIROS_LEGACY_INBOX_BRIDGE_URL,
    sendToken: process.env.KAIROS_LEGACY_INBOX_BRIDGE_TOKEN,
    requireBridge: process.env.KAIROS_LEGACY_INBOX_REQUIRE_BRIDGE === '1',
  })
  ctx.effect(() => host.sources.register(configuredInboxKind), 'dsh-kairos: message inbox Source')
  ctx.effect(() => host.sources.register(agendaKind), 'dsh-kairos: memory agenda Source')
  if (options.deviceEnabled) ctx.effect(() => host.sources.register(createEsp32Kind(message =>
    !hasLegacyClaim(message.id) && allowsCurrentLegacyReminder(message.id, getLegacyFact))), 'dsh-kairos: ESP32 output Channel')

  // DSH's deployment stateDir belongs to the host and cannot be changed by a plugin setting. Kairos therefore keeps
  // its own state and runtime files under dataDir, while the old source state is copied once for compatibility.
  const memoryBase: SourceContextLike = host.context({ kind: MEMORY_KIND, health: memoryKind.health })
  const inboxBase: SourceContextLike = host.context({ kind: INBOX_KIND, health: inboxKind.health })
  const agendaBase: SourceContextLike = host.context({ kind: AGENDA_KIND, health: agendaKind.health })
  const esp32Base = options.deviceEnabled ? host.context({ kind: ESP32_KIND, health: esp32Kind.health }) : undefined
  const state = new JsonState(join(dataDir, 'state.json'))
  migrateLegacyFiles(memoryBase.deployment.stateDir, dataDir, configDir)
  migrateLegacyState([memoryBase.state, inboxBase.state, agendaBase.state, ...(esp32Base ? [esp32Base.state] : [])], state)
  hasLegacyClaim = outboundId => {
    const factId = legacyReminderFactId(outboundId)
    return hasV2ReminderClaim(state, outboundId) || Boolean(factId && hasV2ReminderFactClaim(state, factId))
  }
  const hasManagedReminder = (factId: string) => hasV2ReminderFactClaim(state, factId) || hasStoredLegacyReminderOwnership(dataDir, factId)
  const source = scopedContext(memoryBase, dataDir, state, configDir)
  const inbox = scopedContext(inboxBase, dataDir, state, configDir)
  const agenda = scopedContext(agendaBase, dataDir, state, configDir)
  const esp32 = esp32Base && scopedContext(esp32Base, dataDir, state, configDir)

  const facts = new FactStore(state)
  getLegacyFact = id => facts.get(id)
  const events = new EventStore(state)
  const units = new UnitStore(state)
  migrateMemoryInvariants(events, units, facts)
  const availability = new AvailabilityStore(state)
  const reports = new ReportStore(state)
  const storedLegacyWork = legacyWorkContinuity(dataDir, source, reports)
  const workspaceDir = options.workspaceDir.trim() || process.env.KAIROS_WORKSPACE_DIR?.trim() || ''
  const observations = new ObservationStore(state)
  const perception = createPerception({
    vlmUrl: options.vlmUrl,
    vlmModel: options.vlmModel,
    asrUrl: options.asrUrl,
    asrModel: options.asrModel,
  })
  const memoryV2Mode = options.memoryV2Mode
  let memoryHost: ReturnType<typeof startMemoryHost> | undefined
  if (memoryV2Mode !== 'legacy') ctx.effect(() => {
    const extractor = options.memoryV2ModelUrl && options.memoryV2ModelName
      ? createSemanticExtractor({ endpoint: options.memoryV2ModelUrl, model: options.memoryV2ModelName,
        apiKey: process.env.KAIROS_MEMORY_V2_MODEL_API_KEY, responseFormat: options.memoryV2ModelResponseFormat,
        timeoutMs: options.memoryV2ModelTimeoutMs, groundObservations: options.memoryV2GroundObservations,
        compactStanding: options.memoryV2CompactStanding }) : undefined
    const configuredEsp32 = options.memoryV2Esp32BridgeUrl && options.deviceEnabled ? {
      url: options.memoryV2Esp32BridgeUrl, token: process.env.KAIROS_MEMORY_V2_ESP32_TOKEN,
    } : undefined
    memoryHost = startMemoryHost(host, ctx.webServer, {
      dataDir, mode: memoryV2Mode, controlToken: process.env.KAIROS_MEMORY_V2_CONTROL_TOKEN,
      extractor, legacy: { events, facts, observations, deletions: () => listLegacyEventDeletions(state) },
      calendarFeedsFile: options.memoryV2CalendarFeedsFile || process.env.KAIROS_MEMORY_V2_CALENDAR_FEEDS_FILE,
      workSource: source,
      reports, facts,
      connection: ctx.connection,
      feishu: options.memoryV2FeishuBridgeUrl ? {
        url: options.memoryV2FeishuBridgeUrl, token: process.env.KAIROS_MEMORY_V2_FEISHU_TOKEN,
      } : undefined,
      esp32: configuredEsp32,
      roomAudio: perception,
      captureVision: configuredEsp32 && perception && (perception.describeImage || perception.describeImages)
        ? createScheduledVision(perception, configuredEsp32) : undefined,
    })
    return () => {
      memoryHost?.dispose()
      memoryHost = undefined
    }
  }, 'dsh-kairos: memory v2')
  const onObservation: NativeObservationObserver = observation => {
    memoryHost?.ingest({
      ...observation,
      endpointId: observation.deviceId,
    })
  }
  const timeContext = {
    timeZone: options.timeZone,
    findOrigin: (origin: Parameters<typeof findSourceTime>[2]) => findSourceTime(state, observations, origin),
  }
  const sessions = new PerceptionSessionStore(state)
  const esp32Voice = createEsp32Voice({
    host, observations, dataDir, state, timeZone: options.timeZone,
    onObservation,
    ...(perception === undefined ? {} : { perception }),
    notify: message => esp32?.notify(message),
  })
  const esp32Config = (): Esp32Config | undefined => esp32?.config<Esp32Config>(ESP32_KIND)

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
    onObservation,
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
    const recover = async () => {
      await source.ready
      while (!controller.signal.aborted) {
        await duetVoice.recoverPending(controller.signal)
        await delay(5_000, undefined, { signal: controller.signal })
      }
    }
    void recover().catch(error => {
      if (!controller.signal.aborted) console.error('Kairos could not recover pending Duet voice turns', error)
    })
    return () => controller.abort()
  }, 'dsh-kairos: recover duet voice turns')

  if (esp32) ctx.effect(() => {
    const controller = new AbortController()
    const monitor = async () => {
      await esp32.ready
      while (!controller.signal.aborted) {
        const bridgeUrl = esp32Config()?.bridgeUrl
        try {
          const device = await readEsp32Health(bridgeUrl === undefined ? {} : { bridgeUrl })
          if (controller.signal.aborted) return
          esp32.report(ESP32_HEALTH, device.connected
            ? { state: 'ready', detail: `${device.deviceId ?? 'ESP32'} 在线，主动感知与交互${device.autonomous ? '已开启' : '待机'}` }
            : { state: 'starting', detail: '设备网关在线，等待 ESP32 连接' })
        } catch (error) {
          if (!controller.signal.aborted) esp32.report(ESP32_HEALTH, { state: 'error', detail: String(error) })
        }
        await delay(5_000, undefined, { signal: controller.signal })
      }
    }
    void monitor().catch((error: unknown) => {
      if (!controller.signal.aborted) esp32.report(ESP32_HEALTH, { state: 'error', detail: String(error) })
    })
    return () => controller.abort()
  }, 'dsh-kairos: ESP32 output health')

  if (esp32) ctx.effect(() => {
    const controller = new AbortController()
    const recover = async () => {
      await esp32.ready
      while (!controller.signal.aborted) {
        await esp32Voice.recoverPending(controller.signal)
        await delay(5_000, undefined, { signal: controller.signal })
      }
    }
    void recover().catch(error => {
      if (!controller.signal.aborted) console.error('Kairos could not recover pending ESP32 voice turns', error)
    })
    return () => controller.abort()
  }, 'dsh-kairos: recover ESP32 voice turns')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchMemory({
      ctx: source, facts, units, host, availability, reports, workspaceDir, dataDir,
      voiceMaxChars: options.voiceMaxChars, principal, signal: controller.signal,
      handoffReminder: attempt => Boolean(memoryHost?.handoffReminder(attempt)) || hasManagedReminder(attempt.fact.id),
      hasManagedReminder,
      handoffWorkResult: message => memoryHost?.prepareLegacyWorkResult(message)
        ?? storedLegacyWork.prepareDelivery(message),
      handoffWorkChannel: ticketId => memoryHost?.legacyWorkChannel(ticketId) ?? storedLegacyWork.deliveryChannel(ticketId),
    })
    return () => controller.abort()
  }, 'dsh-kairos: memory watch')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchUnits({ ctx: source, host, units, events, availability, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: proactive unit watch')

  ctx.effect(() => {
    const controller = new AbortController()
    const privateMemberRequest = (message: Pick<InboxMessage, 'source' | 'text' | 'conversation'>) => {
      if (message.source !== 'feishu') return
      const request = parseFeishuMemberRequest(message.text)
      if (request && (memoryHost?.feishuMemberEnabled || hasStoredFeishuPrivateRoute(dataDir, message.conversation))) return request
    }
    const inboxSignal = (message: AdmittedInboxMessage): NativeSignal => ({
      source: 'inbox', endpointId: message.conversation, externalId: message.id, kind: 'message',
      mode: message.addressed ? 'addressed_to_agent' : 'ambient', text: message.text,
      capturedFrom: message.capturedAt, actorKey: message.sender,
      legacyRequestHistory: message.legacyRequestHistory, inboxOneShotOwner: message.inboxOneShotOwner,
    })
    void watchInbox({
      ctx: inbox, host, events, observations, facts, availability, principal,
      timeZone: options.timeZone, signal: controller.signal,
      isPrivateMemberRequest: message => privateMemberRequest(message) !== undefined,
      routeDirectReminder: (message, alreadySubmitted) => {
        const signal = { ...inboxSignal(message), ...(alreadySubmitted && { legacyRequestHistory: true as const }) }
        return memoryHost?.inboxReminderOwnership(signal)
          ?? (hasStoredInboxReminderOwnership(dataDir, signal) ? 'v2' : 'legacy')
      },
      ...(memoryV2Mode !== 'legacy' ? {
        nativeReminderMode: memoryV2Mode,
        onAdmittedMessage: message => {
          const request = privateMemberRequest(message)
          if (request) {
            if (!memoryHost?.feishuMemberEnabled) return false
            memoryHost.handleFeishuMember(message, request)
            return
          }
          memoryHost?.ingest(inboxSignal(message))
        },
      } : {}),
    })
    return () => controller.abort()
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
      onObservation,
      ...(perception === undefined ? {} : { perception }),
    })
  }

  ctx.effect(() => registerFactTools(ctx, host, facts, events, configDir, units, observations, perception, esp32 ? sense : undefined, {
    availability, reports, workspaceDir, dataDir, principal, timeContext,
    withdrawReminder: fact => {
      if (host.outbox !== undefined) withdrawFactReminders(fact, host.outbox)
    },
    ...(esp32 ? { esp32Reply: esp32Voice.reply } : {}),
  }), 'dsh-kairos: Router fact tools')
  const localPanel = ctx.webServer.host === '127.0.0.1'
  const statusPort = Number(process.env.KAIROS_STATUS_PORT)
  const statusUrl = localPanel && process.platform === 'win32' && Number.isInteger(statusPort) && statusPort > 0 && statusPort <= 65_535
    ? `http://127.0.0.1:${statusPort}/`
    : undefined
  ctx.effect(() => registerPanelApi(ctx.webServer, source, facts, availability, { events, units }, {
    canDeleteEvents: localPanel,
    ...(statusUrl === undefined ? {} : { statusUrl }),
  }), 'dsh-kairos: panel overview API')
  if (localPanel) {
    ctx.effect(() => registerEventDeleteApi(ctx.webServer, {
      events, units, facts, state, source, outbox: host.outbox,
      onDeleted: () => memoryHost?.reconcileLegacyDeletions(),
    }), 'dsh-kairos: panel event deletion API')
  }
  if (esp32) ctx.effect(() => registerDeviceApi(ctx.webServer, host, {
    utterance: esp32Voice.utterance,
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
