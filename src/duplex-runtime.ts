import { hasSearch, searchWeb, type LookupResult, type VoiceLookup } from './voice-lookup.ts'
import { recallTask, voiceTaskId } from './voice-task.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import { fail, ok, trusted, type Grant, type Result, type Source } from './agreements.ts'
import type { RuntimeLike, OutboundMessage, SourceContextLike, TriggerLike } from './contracts.ts'
import type { ToolContext } from './contracts.ts'
import { HomeDevice } from './home-device.ts'
import { StudyService } from './study/service.ts'
import { requestStudyStyle } from './study/style-agent.ts'
import { protectedRequest, relatedStudy } from './study/intent.ts'
import { GlobalMemory, safeText } from './global-memory.ts'
import { MemoryDistiller } from './memory-distiller.ts'
import { KairosRouter } from './kairos-router.ts'
import { ScenarioEngine } from './scenario-engine.ts'
import { createStudyScenarioPack } from './scenarios/study-pack.ts'
import { createRehearsalScenarioPack } from './scenarios/rehearsal-pack.ts'
import { Household } from './household.ts'
import type { RunCommand } from './device-api.ts'
import { readEsp32Health, resolveEsp32SendUrl, type Esp32Health } from './esp32-kind.ts'
import type { Esp32UtteranceInput } from './esp32-voice.ts'
import type { InboxMessage } from './inbox.ts'
import { resolveInboxSendUrl } from './inbox-kind.ts'
import { HarnessBridge, type HarnessRequest, type HarnessResult } from './harness-bridge.ts'
import { RunCompanion } from './run-companion.ts'
import { RunControl } from './run-control.ts'
import { RunDelivery } from './run-delivery.ts'
import { RunIntent } from './run-intent.ts'
import { HouseholdRouter } from './household-router.ts'
import { HarnessVision } from './harness-vision.ts'
import { RunStore, type StreamEvent } from './run-store.ts'
import { RunVision } from './run-vision.ts'
import { startRunPanel } from './run-panel.ts'
import { openArchive } from '../scripts/home/archive.mjs'

type Health = Esp32Health & { standalone?: boolean; firmware?: string }
interface Options {
  homeController?: import('./home-chat.ts').HomeController
  host: RuntimeLike
  lookup?: () => Pick<SourceContextLike, 'triggers' | 'tickets'>
  notify: (m: OutboundMessage) => void
  receive?: (trigger: TriggerLike) => 'stored' | 'duplicate' | 'filtered' | Promise<'stored' | 'duplicate' | 'filtered'>
  root: string
  html: string
  port: number
  homePort?: number
  token: string
  owner?: string
  personaPath?: string
  toolContext?: ToolContext
  visionModel?: string
  intent?: Pick<RunIntent, 'plan'>
}
const chats = z.array(z.object({ id: z.string().regex(/^oc_[\w-]+$/), label: z.string() }))
const shareInput = z.object({ epoch: z.number().int(), share: z.boolean(), shareTopics: z.boolean() })
const bindingInput = shareInput.extend({
  chat: z.string().default(''), active: z.boolean(), observe: z.boolean(), subject: z.string().trim().max(80).optional(),
})
export class DuplexRuntime {
  readonly control: RunControl
  readonly store: RunStore
  readonly memory: GlobalMemory
  readonly distiller: MemoryDistiller
  readonly delivery: RunDelivery
  readonly planner: Pick<RunIntent, 'plan'>
  readonly router: HouseholdRouter
  readonly scenarios: ScenarioEngine
  readonly kairosRouter: KairosRouter
  readonly vision: RunVision
  readonly companion: RunCompanion
  readonly harnessBridge: HarnessBridge
  readonly household?: Household
  readonly homeDevice: HomeDevice
  readonly study?: StudyService
  private readonly starting = new Set<string>()
  private homeArchive?: ReturnType<typeof openArchive>
  readonly chats: { id: string; label: string }[]
  health: Health = { connected: false, autonomous: false, standalone: false }
  bridge = false
  searchAvailable?: boolean
  lastLookup?: { kind: VoiceLookup['kind']; status: LookupResult['status']; ms: number }
  private readonly shutdown = new AbortController()
  private queue: Promise<void> = Promise.resolve()
  private jobs = new Map<string, Promise<Result>>()
  private viaTool = new Set<string>()
  private planning = new Map<string, AbortController>()
  private viaHarness = new Set<string>()
  private viaLookup = new Set<string>()
  private checking = false
  private changing = false
  private revision = 0
  private modeKnown = false
  private enabled = () => this.active && !this.changing && this.modeKnown && this.health.standalone === false
  private healthAt = 0
  private bridgeAt = 0
  private lastPoll = 0
  private lastDistill = 0
  private active = false
  private readonly anchor = Date.now() - performance.now()
  private now = () => Math.floor(this.anchor + performance.now())

  constructor(readonly opts: Options) {
    try { this.chats = chats.parse(JSON.parse(readFileSync(join(opts.root, 'chats.json'), 'utf8').replace(/^\uFEFF/, ''))) }
    catch { this.chats = [] }
    this.store = new RunStore(join(opts.root, 'runs.sqlite'))
    this.control = new RunControl(this.store, this.now)
    this.memory = new GlobalMemory(this.store, this.now)
    this.distiller = new MemoryDistiller(this.store, this.memory, this.now)
    const g = this.store.get('grant')
    if (!g || g.owner !== opts.owner || (g.chat && g.chat !== '*' && !this.chats.some(c => c.id === g.chat)))
      this.control.setGrant({ device: process.env.KAIROS_PRIMARY_DEVICE || 'lckfb-szpi', owner: opts.owner,
        chat: '*', active: true, observe: true, share: true, shareTopics: true })
    const home = process.env.KAIROS_HOME_ROOT && !relative(process.env.KAIROS_HOME_ROOT, opts.root)
    let householdPolicy: string | undefined
    if (home && opts.homeController) {
      try { householdPolicy = readFileSync(join(dirname(opts.html), 'KAIROS_HOUSEHOLD.md'), 'utf8').trim() }
      catch { /* Older installations retain the private chat path. */ }
    }
    if (householdPolicy && opts.homeController && opts.host.calibration && opts.host.sessions?.promptedId) {
      this.household = new Household(this, householdPolicy, () => this.homeArchive ??= openArchive(opts.root), this.enabled)
    }
    this.router = this.household?.router ?? new HouseholdRouter(opts.host, householdPolicy ?? '')
    this.planner = opts.intent ?? new RunIntent(this.router, householdPolicy)
    this.homeDevice = new HomeDevice(this.control,
      () => this.active && this.modeKnown && !this.changing && this.now() - this.healthAt < 3000 ? this.health : undefined,
      () => this.homeArchive ??= openArchive(opts.root), opts.token, this.shutdown.signal)
    this.delivery = new RunDelivery(this.control, opts.host, opts.notify, this.enabled, () => this.homeDevice.session())
    const observer = new HarnessVision(opts.toolContext, opts.visionModel)
    if (home && opts.homeController) this.study = new StudyService(this.control, {
      health: () => this.active && this.modeKnown && !this.changing && this.now() - this.healthAt < 3000 ? this.health : undefined,
      withdraw: id => opts.host.outbox?.withdraw(id),
      archive: () => this.homeArchive ??= openArchive(opts.root), device: this.homeDevice,
      interpret: opts.toolContext ? observer.studyInterpret.bind(observer) : undefined,
      editStyle: (packet, valid) => requestStudyStyle(this.router, packet, this.shutdown.signal, valid),
      timeToLive: process.env.KAIROS_HOME_DAYS === '1' ? 86400000 : undefined,
    })
    this.companion = new RunCompanion(this.control, { decide: event => this.kairosRouter.decideActivity(event) }, opts.personaPath, home ? opts.root : undefined,
      () => this.enabled() ? this.health : undefined)
    this.scenarios = new ScenarioEngine()
    this.scenarios.register(createStudyScenarioPack({ enabled: false }))
    this.scenarios.register(createRehearsalScenarioPack({ enabled: false }))
    this.vision = new RunVision(this.control, observer, opts.token, undefined, home ? (deviceId, frames, runs) => {
      this.homeArchive ??= openArchive(opts.root)
      for (const { bytes, capturedAt } of frames) {
        this.homeArchive.image({ deviceId, bytes, capturedAt, runs, kind: 'observation' })
      }
    } : undefined, (event, signal) => {
      this.recordEvent({
        id: 'vision:' + event.runId + ':' + event.trackId + ':' + event.confirmedAt,
        at: event.confirmedAt, source: 'vision', actor: this.control.grant.device,
        text: event.label + '：' + event.reason,
      })
      void this.companion.observation(event, AbortSignal.any([signal, this.shutdown.signal])).catch(() => {})
    }, [...(this.study ? [this.study] : []), this.scenarios])
    this.harnessBridge = new HarnessBridge(opts.host, this.control, this.now, {
      receiveTrigger: opts.receive, lookup: opts.lookup,
      beforeDispatch: async () => {
        await this.router.whenUnrestricted(AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(100_000)]))
        if (!this.enabled()) throw new Error('主系统已暂停')
      },
    })
    this.kairosRouter = new KairosRouter({
      control: this.control,
      router: this.router,
      planner: this.planner,
      harnessBridge: this.harnessBridge,
      scenarios: this.scenarios,
      recordEvent: event => this.recordEvent(event),
      now: this.now,
    })
    this.scenarios.onEvent = (event, pack) => this.kairosRouter.handleScenarioEvent(event, pack)
    this.store.expire(this.now() - 7 * 86400_000)
  }

  syncGrants() {
    const g = this.control.grant
    const allowed = this.enabled() && g.active
    writeFileSync(join(this.opts.root, 'allowed-users'), allowed && g.share ? '*' : '', 'utf8')
    writeFileSync(join(this.opts.root, 'selected-chat'), allowed && g.chat ? g.chat : '', 'utf8')
  }

  configure(input: unknown) {
    const next = bindingInput.parse(input)
    const prior = this.control.grant
    if (prior.epoch !== next.epoch || (next.chat && next.chat !== '*' && !this.chats.some(c => c.id === next.chat))) throw new Error('群或绑定已变化，请刷新')
    if (next.active && next.share && !next.chat) throw new Error('私信需先选择群')
    this.vision.reset()
    for (const a of this.store.pending(prior.epoch)) this.opts.host.outbox?.withdraw(a.id)
    const g: Omit<Grant, 'epoch' | 'since'> = {
      owner: this.opts.owner, device: prior.device, chat: next.active && next.chat || undefined, subject: next.subject,
      active: next.active, observe: next.active && next.observe,
      share: next.active && next.share, shareTopics: next.active && next.share && next.shareTopics,
    }
    this.control.setGrant(g)
    this.syncGrants()
  }

  share(input: unknown) {
    const next = shareInput.parse(input)
    const g = this.control.grant
    if (next.epoch !== g.epoch || !g.active || next.share && !g.chat) throw new Error('需要有效的绑定')
    const narrow = !next.share || !next.shareTopics && g.shareTopics
    this.store.atomic(() => {
      g.share = next.share
      g.shareTopics = next.share && next.shareTopics
      this.store.save('grant', g)
      if (narrow) {
        for (const r of [...this.control.open(), ...this.store.ending(g.epoch)]) {
          if (!next.share) r.share = false
          this.store.save('run', r)
        }
        for (const a of this.store.pending(g.epoch)) if (a.channel === 'private') {
          this.control.cancel(a, 'withdrawn')
          this.opts.host.outbox?.withdraw(a.id)
        }
      }
      this.store.log(g.epoch, this.now(), 'share', g.device, next.share ? '已授权私发本人' : '已停止分享')
    })
    this.syncGrants()
  }

  private acceptHealth(h: Health) {
    const first = !this.modeKnown
    const prior = this.health.standalone
    this.health = h
    this.healthAt = this.now()
    this.modeKnown = typeof h.standalone === 'boolean'
    if (!this.modeKnown || first || prior !== h.standalone) {
      this.vision.reset()
      this.syncGrants()
      if (h.standalone && this.control.grant.active) {
        for (const id of this.control.stopAutomation()) this.opts.host.outbox?.withdraw(id)
      } else if (!first && h.standalone === false) {
        // Old inbox files from a previous joint session cannot be promoted on re-entry.
        const g = this.control.grant
        this.store.save('grant', { ...g, since: this.now() })
      }
    }
  }

  async switchMode(standalone: boolean) {
    if (this.changing) throw new Error('正在切换模式')
    if (!standalone && !this.control.grant.active) throw new Error('请先保存本次授权')
    if (this.health.foregroundBusy) throw new Error('等当前播报结束后再切换')
    this.changing = true
    this.revision++
    this.syncGrants()
    this.vision.reset()
    try {
      const response = await fetch(new URL('/duplex/mode', resolveEsp32SendUrl()), {
        method: 'POST', signal: AbortSignal.timeout(3500), redirect: 'error',
        headers: { 'x-kairos-token': this.opts.token, 'content-type': 'application/json' },
        body: JSON.stringify({ standalone }),
      })
      if (!response.ok) throw new Error('设备网关未确认切换')
      const h: Health = await readEsp32Health({ token: this.opts.token })
      if (!this.active) return
      if (standalone !== h.standalone) throw new Error('模式确认失败')
      this.acceptHealth(h)
      this.store.log(this.control.grant.epoch, this.now(), 'mode', '', standalone ? '仅对话' : '联合模式')
    } catch (e) {
      this.modeKnown = false
      throw e
    } finally {
      this.changing = false
      if (this.active) this.syncGrants()
    }
  }

  private async fetchHealth() {
    if (this.checking || this.changing) return
    this.checking = true
    const revision = this.revision
    let h: Health
    try {
      h = await readEsp32Health({ token: this.opts.token, signal: this.shutdown.signal })
    } catch { h = { connected: false, autonomous: false } }
    finally { this.checking = false }
    if (!this.active || this.revision !== revision) return
    this.acceptHealth(h)
    if (this.now() - this.bridgeAt > 4000) {
      this.bridgeAt = this.now()
      void fetch(new URL('/health', resolveInboxSendUrl()), { signal: AbortSignal.timeout(1500) })
        .then(async r => { this.bridge = r.ok && Boolean((await r.json() as { event?: boolean }).event) })
        .catch(() => { this.bridge = false })
    }
  }

  private submit(input: Source, viaTool = false): Promise<Result> {
    if (viaTool) this.viaTool.add(input.id)
    const existing = this.jobs.get(input.id)
    if (existing) return existing
    const task = this.queue.then(async () => {
      if (!this.active) return fail('failed', '服务已停止')
      // ASR often arrives just before Omni's tool for the very same turn.
      if (input.channel === 'voice' && !this.viaTool.has(input.id)) await delay(250)
      if (!this.active) return fail('failed', '服务已停止')
      const s = this.store.get('origin', input.id)
      const grant = this.control.grant
      const sameDeviceTurn = () => input.channel !== 'voice' || (!!input.observationEpoch &&
        input.observationEpoch === this.health.observationEpoch && this.health.connected && this.health.autonomous && !this.health.observationIsolated)
      if (!s || !trusted(grant, s) || !this.enabled()) return fail('denied', '当前未获授权。')
      if (this.viaHarness.has(input.id)) {
        const outcome = ok('delegated', '')
        s.outcome = outcome
        this.store.save('origin', s)
        return outcome
      }
      if (s.outcome) return s.outcome
      if (s.channel === 'feishu' && !s.studyChecked && this.study && await this.study.group(s))
        return this.active && this.store.get('origin', s.id)?.outcome || ok('ignored','')
      if (!sameDeviceTurn()) {
        s.outcome = fail('denied', '设备已暂停或本轮失效。')
        this.store.save('origin', s)
        return s.outcome
      }
      let result: Result
      try {
        const version = () => JSON.stringify([this.control.grant,
          this.control.waiting().map(a => [a.id, a.revision]), this.control.open().map(r => [r.id, r.last, r.state])])
        const initial = version()
        const valid = () => this.enabled() && sameDeviceTurn() && !this.viaHarness.has(s.id) && !this.store.get('origin', s.id)?.outcome &&
          initial === version()
        const controller = new AbortController()
        this.planning.set(input.id, controller)
        const plan = await this.kairosRouter.planIntent(s, { grant, ...this.control.candidates(s),
          recent: this.store.plannerContext(grant, s), valid },
          AbortSignal.any([controller.signal, this.shutdown.signal, AbortSignal.timeout(35_000)]))
        if (!this.active) return fail('failed', '服务已停止')
        if (this.viaHarness.has(input.id)) {
          const outcome = ok('delegated', '')
          s.outcome = outcome
          this.store.save('origin', s)
          return outcome
        }
        if (!this.enabled()) return fail('denied', '当前仅对话')
        const settled = this.store.get('origin', s.id)?.outcome
        if (settled) return settled
        if (!valid() && trusted(this.control.grant, s)) throw new Error('活动状态已变化')
        const tool = this.viaTool.has(input.id)
        result = this.control.apply(s, plan, !tool)
      } catch {
        if (!this.active) return fail('failed','服务已停止')
        const latest = this.store.get('origin', s.id)
        if (!latest) return fail('denied', '来源已过期')
        if (latest.outcome) return latest.outcome
        if (this.viaHarness.has(input.id)) {
          latest.outcome = ok('delegated', '')
          this.store.save('origin', latest)
          return latest.outcome
        }
        if (!sameDeviceTurn()) {
          latest.outcome = fail('denied', '设备已暂停或本轮失效。')
          this.store.save('origin', latest)
          return latest.outcome
        }
        latest.attempts = (latest.attempts ?? 0) + 1
        this.store.save('origin', latest)
        this.store.log(s.epoch, this.now(), 'plan_error', s.id, 'Router 未完成或现场已变化')
        result = fail('failed', '暂时未能确认这项操作。')
      }
      return result
    }).finally(() => {
      this.planning.delete(input.id)
      this.jobs.delete(input.id)
      this.viaTool.delete(input.id)
    })
    this.jobs.set(input.id, task)
    this.queue = task.then(() => {}, () => {})
    return task
  }

  recordEvent(event: Omit<StreamEvent, 'epoch'>) {
    const g = this.control.grant
    if (!g.active) return
    const text = safeText(event.text).slice(0, 1000)
    if (!text) return
    const reply = event.reply ? safeText(event.reply).slice(0, 1000) : undefined
    this.store.recordEvent({ ...event, epoch: g.epoch, text, ...(reply ? { reply } : {}) })
  }

  async inbox(m: InboxMessage) {
    if (m.source !== 'feishu') return false
    if (m.chatType !== undefined && m.chatType !== 'group') return true
    const grant = this.control.grant
    if (!grant.active || !grant.chat || (grant.chat !== '*' && m.conversation !== grant.chat) || !this.enabled()) return true
    const at = Date.parse(m.at ?? m.capturedAt ?? '')
    const id = 'feishu:' + m.id + ':' + (m.revision ?? '1')
    if (this.store.get('origin', id) || !Number.isFinite(at) || at < grant.since || at > this.now() + 1000) return true
    if (!grant.appId && m.appId) {
      grant.appId = m.appId
      grant.tenantKey = m.tenantKey
      this.store.save('grant', grant)
    }
    const source: Source = {
      id, epoch: grant.epoch, at, received: this.now(), actor: m.sender, channel: 'feishu', chat: m.conversation,
      groupNickname: m.groupNickname, nicknameSource: m.groupNicknameSource, text: m.text,
      appId: m.appId, tenantKey: m.tenantKey, revision: m.revision, replyTo: m.replyTo,
    }
    if (!trusted(grant, source)) source.outcome = fail('context','仅用于理解同群上下文')
    this.store.atomic(() => {
      this.store.save('origin', source)
      // Only an admitted group event can supply the paired app's original text.
      // The study path intentionally removes it from the general planner's copy.
      if (!source.outcome && m.chatType === 'group' && process.env.KAIROS_HOME_ROOT &&
        !relative(process.env.KAIROS_HOME_ROOT, this.opts.root))
        this.store.save('group_text', { id, epoch: grant.epoch, at, text: m.text })
    })
    if (!source.outcome) {
      this.recordEvent({
        id: source.id, at: source.at, source: 'feishu',
        actor: source.groupNickname || source.actor, text: source.text,
      })
      if (this.study) {
        source.frontPending = true
        this.store.save('origin', source)
        if (await this.study.group(source)) return true
        if (!this.active || !trusted(this.control.grant, source)) return true
        delete source.frontPending
        source.studyChecked = true
        this.store.save('origin', source)
      }
      if (this.active) void this.submit(source).catch(() => {})
    }
    return true
  }

  private async voice(input: Esp32UtteranceInput | RunCommand, tool: boolean) {
    if (!('text' in input)) return fail('denied','本模式需要实时语音转录。')
    const g = this.control.grant
    if (!g.active || g.device !== input.deviceId) return fail('denied', '尚未授权该设备。')
    if (this.healthAt + 1200 < this.now() || this.health.observationEpoch !== input.observationEpoch) await this.fetchHealth()
    const h = this.health
    if (!this.enabled() || g.epoch !== this.control.grant.epoch || !h.connected || !h.autonomous ||
      (h.deviceId && h.deviceId !== g.device) || !input.observationEpoch || input.observationEpoch !== h.observationEpoch || h.observationIsolated)
      return fail('denied','设备已暂停或本轮失效。')
    const at = Date.parse(input.at ?? '')
    const id = 'voice:' + input.deviceId + ':' + input.requestId
    const s: Source = this.store.get('origin', id) ?? { id, at, channel: 'voice', epoch: g.epoch,
      actor: input.deviceId, received: this.now(), text: input.text, observationEpoch: input.observationEpoch }
    if (!Number.isFinite(s.at) || s.observationEpoch !== input.observationEpoch || !trusted(g, s) || s.text !== input.text || s.at > this.now() + 1000 || this.now() - s.at > 180_000)
      return fail('denied', '无效来源。')
    if ('frontStatus' in input && input.frontStatus) {
      s.playback = input.frontStatus
      if (s.playback === 'played') s.answer = input.frontReply
    }
    const student = this.study?.student(s, 'operation' in input ? { visual: input.visual, intent: input.intent } : {},
      'operation' in input ? input.operation : undefined)
    if (student) return student
    if ('operation' in input && input.operation === 'study') return fail('denied', '当前未启用伴学。')
    // The live gateway posts ASR before it knows which tool Omni will choose.
    // Persist that turn immediately, but never let the retry sweep classify it
    // while the foreground still owns it. Older ASR-only senders work as before.
    if (this.viaHarness.has(id)) s.outcome = ok('delegated', '')
    else if (this.viaLookup.has(id)) s.outcome ??= ok('answered', '')
    if (!tool && 'frontHandled' in input && input.frontHandled && input.frontPending && !s.playback && !s.outcome)
      s.frontPending = true
    else delete s.frontPending
    this.store.save('origin', s)
    this.recordEvent({ id: s.id, at: s.at, source: 'voice', actor: s.actor, text: s.text, reply: s.answer })
    if (s.frontPending) return ok('accepted', '')
    if (s.outcome) {
      if (tool) {
        // ASR may win the race. The live foreground tool now owns the acknowledgment.
        for (const a of this.store.pending(g.epoch)) if (a.sourceId === id && a.purpose === 'response') {
          this.control.cancel(a, 'foreground_ack')
          this.opts.host.outbox?.withdraw(a.id)
        }
      }
      return s.outcome
    }
    // Status is a read even if the opening operation is still pending or no
    // unique activity exists. Never reinterpret a follow-up as a fresh start.
    if (tool && 'operation' in input && input.operation === 'status') {
      if (!this.control.open().length && [...this.starting].some(key => {
        const start = this.store.get('origin', key)
        return start?.epoch === g.epoch && start.observationEpoch === input.observationEpoch && !start.outcome
      })) {
        s.outcome = fail('pending', '启动请求已受理，仍在核对，尚未确认开始。')
        this.store.save('origin', s)
      }
      const result = s.outcome ?? this.control.apply(s, { kind: 'control', operation: 'status', target: input.target,
        startNow: false, apply: 'current' }, false)
      this.planning.get(id)?.abort()
      return result
    }
    // A validated, foreground command already names the operation. Only the
    // Router may choose between activities or alter a standing agreement.
    if (tool && 'operation' in input && input.operation !== 'study' && ['pause', 'resume', 'continue', 'finish'].includes(input.operation)) {
      const open = this.control.open()
      const run = open.length === 1 ? open[0] : undefined
      if (run && run.start <= s.at && (!input.target || input.target === run.id || input.target === run.definition.title)) {
        const result = this.control.apply(s, { kind: 'control', operation: input.operation, target: run.id,
          startNow: false, apply: 'current' }, false)
        this.planning.get(id)?.abort()
        return result
      }
    }
    const job = this.submit(s, tool)
    if (tool && 'operation' in input && input.operation === 'start') {
      this.starting.add(id)
      const done = () => this.starting.delete(id)
      void job.then(done, done)
    }
    if (tool) {
      // The gateway gives control_run 3.3 s. Slow decisions acknowledge
      // receipt only, then use the existing single Outbox response.
      const result = await Promise.race([job, delay(2300, undefined, { ref: false })])
      if (result) return result
      this.viaTool.delete(id)
      return fail('pending', '正在核对约定，请稍候。尚未确认执行结果。')
    }
    void job.catch(() => {})
    return { ok: true, status: 'accepted', summary: '' }
  }

  run(input: RunCommand) { return this.voice(input, true) }
  async lookupVoice(input: VoiceLookup, signal: AbortSignal): Promise<LookupResult> {
    const denied: LookupResult = { ok: false, status: 'denied' }
    const g = this.control.grant
    const at = Date.parse(input.at)
    if (!g.active || g.device !== input.deviceId || !Number.isFinite(at) || at < g.since ||
        at > this.now() + 1000 || this.now() - at > 180_000 || !input.observationEpoch) return denied
    const valid = () => {
      if (!this.enabled() || signal.aborted) return false
      const live = this.control.grant, h = this.health
      return live.active && live.epoch === g.epoch && live.device === g.device && live.since === g.since &&
        h.connected && h.autonomous && !h.observationIsolated && (!h.deviceId || h.deviceId === g.device) &&
        input.observationEpoch === h.observationEpoch
    }
    if (this.healthAt + 1200 < this.now() || this.health.observationEpoch !== input.observationEpoch) await this.fetchHealth()
    if (!valid()) return denied
    const id = 'voice:' + input.deviceId + ':' + input.turnId
    const source = this.store.get('origin', id)
    if (source && (source.epoch !== g.epoch || source.observationEpoch !== input.observationEpoch)) return denied
    // Claim this turn before any I/O. Omni may still explicitly delegate if
    // search finds conflicting sources, but ASR must not start an activity.
    this.viaLookup.add(id)
    if (this.viaLookup.size > 100) this.viaLookup.delete(this.viaLookup.values().next().value!)
    if (source && !source.outcome) {
      delete source.frontPending
      source.outcome = ok('answered', '')
      this.store.save('origin', source)
      this.planning.get(id)?.abort()
    }
    const started = this.now()
    const measured = (r: LookupResult) => {
      this.lastLookup = { kind: input.kind, status: r.status, ms: this.now() - started }
      return r
    }
    if (input.kind === 'recall') return measured(recallTask(this.store, g, this.now(), input.query, input.turnId))
    const timeout = AbortSignal.any([signal, this.shutdown.signal, AbortSignal.timeout(12_000)])
    const result = await searchWeb(this.opts.toolContext, this.opts.host.masterId, input.query, timeout)
    if (!valid() || timeout.aborted) return { ok: false, status: 'failed' }
    if (result.ok) this.searchAvailable = true
    if (result.ok && result.answer) this.store.save('voice_task', {
      id: voiceTaskId(g.epoch, g.device, input.requestId), epoch: g.epoch, device: g.device, turnId: input.turnId,
      at: Math.min(at, this.now()), kind: 'search', status: 'completed', query: input.query,
      completedAt: this.now(), answer: result.answer,
    })
    return measured(result)
  }

  async harness(input: HarnessRequest): Promise<HarnessResult> {
    const g = this.control.grant
    if (this.study?.live() || this.study?.current() && (relatedStudy(input.task) || protectedRequest(input.task)))
      return { ok: false, status: 'failed', error: '伴学里的操作由配对家长管理，现场可以直接提问。' }
    if (!g.active || g.device !== input.deviceId || !this.enabled()) {
      return { ok: false, status: 'failed', error: '主系统当前未就绪。' }
    }
    const sourceId = 'voice:' + input.deviceId + ':' + input.turnId
    this.viaHarness.add(sourceId)
    const source = this.store.get('origin', sourceId)
    if (source && source.epoch === g.epoch) {
      delete source.frontPending
      source.outcome = ok('delegated', '')
      this.store.save('origin', source)
    }
    this.planning.get(sourceId)?.abort()
    if (this.viaHarness.size > 100) {
      const oldest = this.viaHarness.values().next().value
      if (oldest) this.viaHarness.delete(oldest)
    }
    for (const a of this.store.pending(g.epoch)) {
      if (a.sourceId === sourceId && a.purpose === 'response') {
        this.control.cancel(a, 'harness_delegated')
        this.opts.host.outbox?.withdraw(a.id)
      }
    }
    return this.kairosRouter.delegateVoiceTask(input)
  }
  async utterance(input: Esp32UtteranceInput) {
    const result = await this.voice(input, false)
    return { status: result.ok ? 'accepted' : result.status, releaseTurn: !input.frontPending }
  }

  private tick() {
    if (!this.active) return
    const now = this.now()
    if (now - this.healthAt > 650) void this.fetchHealth().catch(() => {})
    const h = this.health
    const g = this.control.grant
    this.study?.tick()
    if (!g.active || !this.enabled()) return
    for (const run of this.control.clock()) void this.companion.report(run, this.shutdown.signal).catch(() => {})
    void this.vision.tick(h).catch(() => {})
    void this.companion.tick(h, this.shutdown.signal).catch(() => {})
    this.delivery.tick(h.connected && h.autonomous && !h.foregroundBusy && !h.observationIsolated)
    if (now - this.lastDistill >= 15_000) {
      this.lastDistill = now
      void this.distiller.flush(g, this.shutdown.signal).catch(() => {})
    }
    if (now - this.lastPoll < 5500) return
    this.lastPoll = now
    if (!h.foregroundBusy && !h.observationIsolated) this.household?.tick()
    for (const s of this.store.list('origin', g.epoch, 30)) {
      if (!s.outcome && !s.frontPending && !this.jobs.has(s.id) && (s.attempts ?? 0) < 3 && now - s.at < 120000 && trusted(g,s)) {
        void this.submit(s).catch(() => {})
      }
    }
  }

  start(ctx?: ToolContext) {
    const stopHousehold = ctx && (this.household?.install(ctx) ?? this.router.install(ctx))
    this.active = true
    this.syncGrants()
    const panel = startRunPanel(this)
    if (this.opts.toolContext) void hasSearch(this.opts.toolContext, this.opts.host.masterId)
      .then(ready => { this.searchAvailable ??= ready })
    const stopHarness = this.harnessBridge.start()
    const off = this.opts.host.telemetry?.subscribe(event => {
      if (event.type === 'outbox.settled') this.delivery.receipt(event.messageId, event.status)
    })
    const timer = setInterval(() => {
      try { this.tick() } catch (err) {
        this.store.log(this.control.grant.epoch, this.now(), 'runtime_error', '', err instanceof Error ? err.name : '任务调度错误')
      }
    }, 250)
    this.tick()
    return () => {
      clearInterval(timer)
      off?.()
      stopHarness()
      this.active = false
      stopHousehold?.()
      this.syncGrants()
      this.shutdown.abort()
      panel.close()
      this.vision.reset()
      this.delivery.closed = true
      this.study?.close()
      this.homeArchive?.close()
      this.store.close()
    }
  }
}
