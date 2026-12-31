import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { RuntimeLike, ToolContext } from './contracts.ts'
import { JsonState, prepareConfigDir, prepareDataDir, resolveConfigDir, resolveDataDir, scopedContext } from './data.ts'
import { registerDeviceApi, type DeviceApiHost } from './device-api.ts'
import { DuplexRuntime } from './duplex-runtime.ts'
import { ESP32_HEALTH, ESP32_KIND, esp32Kind, readEsp32Health, type Esp32Config } from './esp32-kind.ts'
import { secureHomeAgent, type HomeController } from './home-chat.ts'
import { inboxKind, INBOX_KIND } from './inbox-kind.ts'
import { watchInbox } from './inbox.ts'
import { watchWorkers } from './workers.ts'

export const name = 'dsh-kairos'
export const inject = ['orchestrator', 'agents', 'webServer', ...(process.env.KAIROS_DUPLEX_ROOT ? ['sessionController'] : [])]

export const Config = z.object({
  dataDir: z.string().trim().default('').describe('Kairos 运行数据目录'),
  configDir: z.string().trim().default('').describe('Kairos 提示词和工作台目录'),
  feishuUserId: z.string().trim().default('').describe('设备主人的飞书 open_id，仅用于私聊交付'),
})

export type KairosConfig = z.infer<typeof Config>

interface PluginContext extends ToolContext {
  orchestrator: RuntimeLike
  sessionController?: HomeController
  effect(work: () => (() => void) | void, label?: string): void
  webServer: DeviceApiHost
}

export function apply(ctx: PluginContext, config: KairosConfig = Config.parse({})): void {
  // DSH may load plugins while configuring a profile. Only the duplex profile owns devices and state.
  const duplexRoot = process.env.KAIROS_DUPLEX_ROOT?.trim()
  if (!duplexRoot) return
  const options = Config.parse(config)
  const dataDir = resolveDataDir(options.dataDir)
  const configDir = resolveConfigDir(options.configDir)
  prepareDataDir(dataDir)
  prepareConfigDir(configDir)
  const host = ctx.orchestrator
  const state = new JsonState(join(dataDir, 'state.json'))
  const inboxBase = host.context({ kind: INBOX_KIND, health: inboxKind.health })
  const esp32Base = host.context({ kind: ESP32_KIND, health: esp32Kind.health })
  const inbox = scopedContext(inboxBase, dataDir, state, configDir)
  const esp32 = scopedContext(esp32Base, dataDir, state, configDir)

  ctx.on('agent/created', ({ agent }) => secureHomeAgent(agent))
  const duplex = new DuplexRuntime({
    homeController: process.env.KAIROS_HOME_ROOT ? ctx.sessionController : undefined,
    host, root: duplexRoot, owner: options.feishuUserId || undefined, token: process.env.KAIROS_DEVICE_GATEWAY_TOKEN ?? '',
    homePort: Number(process.env.KAIROS_HOME_PORT ?? 3195),
    port: Number(process.env.KAIROS_DUPLEX_UI_PORT ?? 3194), html: join(configDir, 'duplex.html'),
    personaPath: join(configDir, 'KAIROS_PERSONA.md'), memoDir: process.env.KAIROS_MEMO_RSI_DIR,
    notify: message => (message.channel.source === INBOX_KIND ? inbox : esp32).notify(message),
    receive: trigger => esp32Base.receive(trigger),
    lookup: () => esp32Base,
    toolContext: ctx, visionModel: process.env.KAIROS_HARNESS_VISION_MODEL,
  })
  ctx.effect(() => host.sources.register(duplex.delivery.wrap(inboxKind)), 'dsh-kairos: Feishu inbox')
  ctx.effect(() => host.sources.register(duplex.delivery.wrap(esp32Kind)), 'dsh-kairos: ESP32 channel')
  ctx.effect(() => duplex.start(ctx), 'dsh-kairos: duplex session controller')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/kairos/api/overview',
    handler(req, res) {
      res.setHeader('cache-control', 'no-store')
      res.setHeader('content-type', 'application/json; charset=utf-8')
      if (req.method !== 'GET' || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '') ||
        (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) ||
        (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
        res.statusCode = 403
        res.end('{}')
        return
      }
      const g = duplex.control.grant
      res.end(JSON.stringify({
        port: duplex.opts.port, home: !!duplex.household, homePort: duplex.opts.homePort,
        connected: !!duplex.health.connected,
        voice: !!duplex.health.omniReady, active: g.active, router: duplex.router.ready,
        runs: duplex.control.open().length, services: duplex.control.waiting().length,
        memories: duplex.memory.list(g).length,
      }))
    },
  }), 'dsh-kairos: summary for the local DSH sidebar')
  ctx.effect(() => registerDeviceApi(ctx.webServer, host, {
    gatewayToken: process.env.KAIROS_DEVICE_GATEWAY_TOKEN,
    utterance: input => duplex.utterance(input),
    run: input => duplex.run(input),
    harness: input => duplex.harness(input),
    lookup: (input, signal) => duplex.lookupVoice(input, signal),
    permit: (id, device) => duplex.delivery.permit(id, device),
    deviceStarted: (id, device, at) => duplex.delivery.deviceStarted(id, device, at),
    bargeIn: input => {
      if (input.playbackId) duplex.delivery.receipt(input.playbackId, 'interrupted')
    },
  }), 'dsh-kairos: ESP32 device events')

  ctx.effect(() => {
    const controller = new AbortController()
    void watchInbox({ ctx: inbox, signal: controller.signal, onRunInput: message => duplex.inbox(message) })
    void watchWorkers({ ctx: esp32, host, signal: controller.signal })
    return () => controller.abort()
  }, 'dsh-kairos: inbox and Worker watchdog')

  ctx.effect(() => {
    const controller = new AbortController()
    const monitor = async () => {
      await esp32.ready
      while (!controller.signal.aborted) {
        const bridgeUrl = esp32.config<Esp32Config>(ESP32_KIND)?.bridgeUrl
        try {
          const device = await readEsp32Health({ bridgeUrl, signal: controller.signal })
          if (controller.signal.aborted) return
          esp32.report(ESP32_HEALTH, device.connected
            ? { state: 'ready', detail: `ESP32 在线，主动感知与交互${device.autonomous ? '已开启' : '待机'}` }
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
}
