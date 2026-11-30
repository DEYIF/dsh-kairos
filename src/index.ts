import { join } from 'node:path'
import { z } from 'zod'
import { JsonState, migrateLegacyFiles, migrateLegacyState, prepareConfigDir, prepareDataDir, resolveConfigDir, resolveDataDir, scopedContext } from './data.ts'
import { FactStore } from './facts.ts'
import { AvailabilityStore } from './availability.ts'
import { ReportStore } from './reports.ts'
import { EventStore } from './events.ts'
import { agendaKind, AGENDA_KIND } from './agenda-kind.ts'
import { watchAgenda } from './agenda.ts'
import { inboxKind, INBOX_KIND } from './inbox-kind.ts'
import { ESP32_HEALTH, ESP32_KIND, esp32Kind, senseOnEsp32 } from './esp32-kind.ts'
import { watchInbox } from './inbox.ts'
import { memoryKind, MEMORY_KIND } from './kind.ts'
import { registerDeviceApi, type DeviceApiHost } from './device-api.ts'
import { createDuetVoice, DUET_KIND, registerDuetTools } from './duet.ts'
import { registerPanelApi, type PanelApiHost } from './panel.ts'
import { ObservationStore } from './observations.ts'
import { createPerception } from './perception.ts'
import { PerceptionSessionStore } from './perception-sessions.ts'
import { runSense } from './sense-service.ts'
import { watchMemory } from './source.ts'
import { registerFactTools } from './tools.ts'
import type { SenseRunner } from './tools.ts'
import { UnitStore } from './units.ts'
import { watchUnits } from './unit-watch.ts'
import { migrateMemoryInvariants } from './memory.ts'
import { watchWorkers } from './workers.ts'
import type { RuntimeLike, SourceContextLike } from './contracts.ts'
import type { Principal } from './audience.ts'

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
  principalName: z.string().trim().default('').describe('Owner display name for this Kairos installation'),
  feishuUserId: z.string().trim().default('').describe('Owner Feishu open_id (ou_...) for private delivery'),
  feishuChatId: z.string().trim().default('').describe('Owner private Feishu chat_id (oc_...) if it already exists'),
})

export type KairosConfig = z.infer<typeof Config>

interface PluginContext {
  effect(work: () => (() => void) | void, label?: string): void
  on(event: 'agent/created', listener: (payload: { agent: { id: string; ctx: { tools: { register(definition: Record<string, unknown>): () => void } } } }) => void): (() => void) | void
  agents: { get(id: string): { id: string; ctx: { tools: { register(definition: Record<string, unknown>): () => void } } } | undefined }
  provide?(name: string, value: unknown): (() => void) | void
  webServer: PanelApiHost & DeviceApiHost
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
  const sessions = new PerceptionSessionStore(state)
  const perception = createPerception({
    vlmUrl: options.vlmUrl,
    vlmModel: options.vlmModel,
    asrUrl: options.asrUrl,
    asrModel: options.asrModel,
  })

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
    void esp32.ready
      .then(() => {
        if (!controller.signal.aborted) esp32.report(ESP32_HEALTH, { state: 'ready', detail: 'ESP32 输出端点已注册' })
      })
      .catch((error: unknown) => {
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
    void watchInbox({ ctx: inbox, host, events, observations, facts, availability, principal, signal: controller.signal })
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

  const sense: SenseRunner = async trigger => {
    const raw = await senseOnEsp32()
    if (raw === 'gone') throw new Error('ESP32 bridge 找不到设备，或设备未开启 Sense 服务')
    return runSense(trigger, raw, {
      observations,
      sessions,
      ...(perception === undefined ? {} : { perception }),
    })
  }

  ctx.effect(() => registerFactTools(ctx, host, facts, events, configDir, units, observations, perception, sense, { availability, reports, workspaceDir, dataDir, principal }), 'dsh-kairos: Router fact tools')
  ctx.effect(() => registerPanelApi(ctx.webServer, source, facts, availability), 'dsh-kairos: read-only panel API')
  ctx.effect(() => registerDeviceApi(ctx.webServer, host, {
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
