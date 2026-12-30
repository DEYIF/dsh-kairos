import { DuplexRuntime } from './duplex-runtime.ts'
import { secureHomeAgent, type HomeController } from './home-chat.ts'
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
import { inboxKind, INBOX_KIND } from './inbox-kind.ts'
import { ESP32_HEALTH, ESP32_KIND, captureFrameOnEsp32, esp32Kind, readEsp32Health, senseOnEsp32, type Esp32Config } from './esp32-kind.ts'
import { createEsp32Voice } from './esp32-voice.ts'
import { watchInbox } from './inbox.ts'
import { memoryKind, MEMORY_KIND } from './kind.ts'
import { registerDeviceApi, type DeviceApiHost } from './device-api.ts'
import { createDuetVoice, DUET_KIND, registerDuetTools } from './duet.ts'
import { registerPanelApi, type PanelApiHost } from './panel.ts'
import { MemoRsiClient } from './memo-rsi-client.ts'
import { ProactiveBridge } from './proactive-bridge.ts'
import { EmergentServices } from './emergent-services.ts'
import { withReceipts } from './service-delivery.ts'
import { AmbientObserver } from './ambient-observer.ts'
import { rsiTools } from './rsi-tools.ts'
import { agentTools } from './agent-tools.ts'
import { registerRsiPanelApi } from './rsi-panel-api.ts'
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

export const name = 'dsh-kairos'
export const inject = ['orchestrator', 'agents', 'webServer', ...(process.env.KAIROS_DUPLEX_ROOT ? ['sessionController'] : [])]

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
  memoRsiUrl: z.string().trim().default('http://127.0.0.1:8795').describe('MemoProAgent + RSI Python sidecar 服务地址；留空则禁用主动记忆检索与自演进'),
  ambientEnabled: z.boolean().default(false).describe('启用无任务的 7x24 常驻多模态环境感知（需配合 ESP32 在线）'),
  emergentEnabled: z.boolean().default(true).describe('从上下文自动生成服务，首次命中即执行'),
  ambientIntervalSeconds: z.number().int().min(1).max(300).default(1).describe('常驻环境感知采样间隔秒数'),
  ambientAudioCueEnabled: z.boolean().default(false).describe('启用本地声学提示音分类入口'),
})

export type KairosConfig = z.infer<typeof Config>

interface PluginContext extends ToolContext {
  sessionController?: HomeController
  effect(work: () => (() => void) | void, label?: string): void
  provide?(name: string, value: unknown): (() => void) | void
  webServer: PanelApiHost & DeviceApiHost & EventDeleteApiHost
}

/**
 * Mounts the memory Source, the chat inbox, the ESP32 channel, and the Router tools.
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

  const state = new JsonState(join(dataDir, 'state.json'))
  const duplexRoot = process.env.KAIROS_DUPLEX_ROOT
  // A persisted private inbox may also be resumed through the local DSH UI.
  if (duplexRoot) ctx.on('agent/created', ({ agent }) => secureHomeAgent(agent))
  const duplex = duplexRoot ? new DuplexRuntime({
    homeController: process.env.KAIROS_HOME_ROOT ? ctx.sessionController : undefined,
    host, root: duplexRoot, owner: options.feishuUserId || undefined, token: process.env.KAIROS_DEVICE_GATEWAY_TOKEN ?? '',
    port: Number(process.env.KAIROS_DUPLEX_UI_PORT ?? 3194), html: join(configDir, 'duplex.html'),
    personaPath: join(configDir, 'KAIROS_PERSONA.md'),
    notify: message => (message.channel.source === INBOX_KIND ? inbox : esp32).notify(message),
    receive: trigger => esp32Base.receive(trigger),
    lookup: () => esp32Base,
    toolContext: ctx, visionModel: process.env.KAIROS_HARNESS_VISION_MODEL,
  }) : undefined
  let services: EmergentServices
  const receipt = (id: string, status: string, ids?: string[]) => { services?.receipt(id, status, ids) }
  ctx.effect(() => host.sources.register(memoryKind), 'dsh-kairos: memory Source')
  ctx.effect(() => host.sources.register(duplex?.delivery.wrap(inboxKind) ?? withReceipts(inboxKind, state, receipt)), 'dsh-kairos: message inbox Source')
  ctx.effect(() => host.sources.register(duplex?.delivery.wrap(esp32Kind) ?? withReceipts(esp32Kind, state, receipt)), 'dsh-kairos: ESP32 output Channel')

  const memoryBase: SourceContextLike = host.context({ kind: MEMORY_KIND, health: memoryKind.health })
  const inboxBase: SourceContextLike = host.context({ kind: INBOX_KIND, health: inboxKind.health })
  const esp32Base: SourceContextLike = host.context({ kind: ESP32_KIND, health: esp32Kind.health })
  try {
    migrateLegacyFiles(memoryBase.deployment.stateDir, dataDir, configDir)
  } catch {
    // dsh-superagent may momentarily be in waiting-for-setup before configuration is saved.
  }
  migrateLegacyState([memoryBase.state, inboxBase.state, esp32Base.state], state)
  const source = scopedContext(memoryBase, dataDir, state, configDir)
  const inbox = scopedContext(inboxBase, dataDir, state, configDir)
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
    configDir,
  })
  const esp32Config = (): Esp32Config | undefined => esp32.config<Esp32Config>(ESP32_KIND)
  if (duplex) ctx.effect(() => duplex.start(ctx), 'dsh-kairos: duplex session controller')
  const memoRsiClient = new MemoRsiClient(duplex ? '' : options.memoRsiUrl)
  services = new EmergentServices({ host, state, events, units, facts, principal, client: memoRsiClient,
    enabled: options.emergentEnabled })
  const bridge = new ProactiveBridge({
    ...(options.emergentEnabled ? { services } : {}),
    host,
    client: memoRsiClient,
    state,
    events,
    facts,
    availability,
    principal,
    timeZone: options.timeZone,
    configDir,
    getDeviceContext: async signal => {
      const bridgeUrl = esp32Config()?.bridgeUrl
      return readEsp32Health(bridgeUrl === undefined ? { signal } : { bridgeUrl, signal })
    },
  })
  if (memoRsiClient.enabled || options.emergentEnabled) {
    ctx.effect(() => bridge.install(), 'dsh-kairos: Memo-RSI proactive bridge & calibration')
  }
  const esp32Voice = createEsp32Voice({
    host, observations, dataDir, state, timeZone: options.timeZone,
    ...(perception === undefined ? {} : { perception }),
    onUtterance: (memoRsiClient.enabled || options.emergentEnabled) ? obs => bridge.routeUtterance(obs) : undefined,
    serviceContext: () => services.context(),
    notify: message => esp32.notify(message),
  })
  const bridgeOptions = () => {
    const bridgeUrl = esp32Config()?.bridgeUrl
    const token = process.env.KAIROS_DEVICE_GATEWAY_TOKEN
    return {
      ...(bridgeUrl === undefined ? {} : { bridgeUrl }),
      ...(token === undefined ? {} : { token }),
    }
  }

  let duetSink: SourceContextLike | undefined
  const duetChannel = (): SourceContextLike | undefined => {
    if (duetSink !== undefined) return duetSink
    try {
      duetSink = host.context({ kind: DUET_KIND, health: [] })
    } catch {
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
    void watchInbox({
      ctx: inbox, host, events, observations, facts, availability, principal, timeZone: options.timeZone, signal: controller.signal,
      ...(duplex ? { onRunInput: (message: import('./inbox.ts').InboxMessage) => duplex.inbox(message) }
        : memoRsiClient.enabled || options.emergentEnabled ? {
        onInboundBatch: async batch => { await bridge.ingestInboxBatch(batch, controller.signal) },
        serviceContext: batch => services.context(batch[0]?.conversation),
      } : {}),
    })
    return () => controller.abort()
  }, 'dsh-kairos: inbox watch')

  if (!duplex && options.ambientEnabled && (memoRsiClient.enabled || options.emergentEnabled)) {
    ctx.effect(() => {
      const controller = new AbortController()
      const observer = new AmbientObserver({
        bridge,
        observations,
        ...(perception === undefined ? {} : { perception }),
        readHealth: signal => readEsp32Health({ ...bridgeOptions(), signal }),
        captureFrame: (device, signal) => captureFrameOnEsp32({ ...bridgeOptions(), ...(device === undefined ? {} : { device }), signal, requireAutonomous: true }),
        dataDir,
        intervalMs: options.ambientIntervalSeconds * 1_000,
        cooldownMs: 5_000,
        signal: controller.signal,
      })
      void source.ready.then(() => observer.run()).catch(() => undefined)
      return () => controller.abort()
    }, 'dsh-kairos: 7x24 ambient observer')
  }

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

  const extraRsiTools = memoRsiClient.enabled ? rsiTools({
    client: memoRsiClient,
    state,
    defaultActor: options.feishuUserId || options.principalName || 'owner',
    onPlaybookUpdated: snap => bridge.updatePlaybook(snap),
    onSourceRevoked: sourceId => bridge.markSourceRevoked(sourceId),
  }) : []

  ctx.effect(() => registerFactTools(ctx, host, facts, events, configDir, units, observations, perception, sense, {
    availability, reports, workspaceDir, dataDir, principal, timeContext, inboxState: state,
    extraTools: [...extraRsiTools, ...(options.emergentEnabled && !duplex ? agentTools(services) : [])],
    withdrawReminder: fact => {
      if (host.outbox !== undefined) withdrawFactReminders(fact, host.outbox)
    },
    esp32Reply: esp32Voice.reply,
  }), 'dsh-kairos: Router fact tools')

  const localPanel = ctx.webServer.host === '127.0.0.1'
  const statusPort = Number(process.env.KAIROS_STATUS_PORT ?? 3084)
  const statusUrl = localPanel && process.platform === 'win32' && Number.isInteger(statusPort) && statusPort > 0 && statusPort <= 65_535
    ? `http://127.0.0.1:${statusPort}/`
    : undefined
  ctx.effect(() => registerPanelApi(ctx.webServer, source, facts, availability, { events, units }, {
    canDeleteEvents: localPanel,
    canViewRsi: localPanel && memoRsiClient.enabled,
    ...(statusUrl === undefined ? {} : { statusUrl }),
  }), 'dsh-kairos: panel overview API')
  if (localPanel) {
    ctx.effect(() => registerEventDeleteApi(ctx.webServer, { events, units, facts, state, source, outbox: host.outbox }), 'dsh-kairos: panel event deletion API')
    if (memoRsiClient.enabled) {
      ctx.effect(() => registerRsiPanelApi(
        ctx.webServer,
        memoRsiClient,
        snap => bridge.updatePlaybook(snap),
        sourceId => bridge.markSourceRevoked(sourceId),
        services,
      ), 'dsh-kairos: RSI panel API')
    }
  }
  ctx.effect(() => registerDeviceApi(ctx.webServer, host, {
    utterance: duplex ? input => duplex.utterance(input) : esp32Voice.utterance,
    ...(duplex ? { run: input => duplex.run(input), harness: input => duplex.harness(input),
      lookup: (input, signal) => duplex.lookupVoice(input, signal), permit: (id, device) => duplex.delivery.permit(id, device),
      deviceStarted: (id, device, at) => duplex.delivery.deviceStarted(id, device, at) } : {}),
    playback: options.emergentEnabled ? { state, facts, units, services } : undefined,
    bargeIn: duplex ? input => {
      if (input.playbackId) duplex.delivery.receipt(input.playbackId, 'interrupted')
    } : input => bridge.recordBargeIn(input),
    ...(process.env.KAIROS_DEVICE_GATEWAY_TOKEN === undefined ? {} : { gatewayToken: process.env.KAIROS_DEVICE_GATEWAY_TOKEN }),
  }), 'dsh-kairos: ESP32 device event API')
}
