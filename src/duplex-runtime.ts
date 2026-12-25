import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import { fail, ok, trusted, type Grant, type Result, type Source } from './agreements.ts'
import type { RuntimeLike, OutboundMessage, TriggerLike } from './contracts.ts'
import type { RunCommand } from './device-api.ts'
import { readEsp32Health, resolveEsp32SendUrl, type Esp32Health } from './esp32-kind.ts'
import type { Esp32UtteranceInput } from './esp32-voice.ts'
import type { InboxMessage } from './inbox.ts'
import { resolveInboxSendUrl } from './inbox-kind.ts'
import { HarnessBridge, type HarnessRequest, type HarnessResult } from './harness-bridge.ts'
import { RunCompanion } from './run-companion.ts'
import { RunControl } from './run-control.ts'
import { RunDelivery } from './run-delivery.ts'
import { RunPlanner, type AgentConfig } from './run-planner.ts'
import { RunStore } from './run-store.ts'
import { RunVision } from './run-vision.ts'
import { startRunPanel } from './run-panel.ts'

type Health = Esp32Health & { standalone?: boolean; firmware?: string }
interface Options {
  host: RuntimeLike
  notify: (m: OutboundMessage) => void
  receive?: (trigger: TriggerLike) => 'stored' | 'duplicate' | 'filtered' | Promise<'stored' | 'duplicate' | 'filtered'>
  root: string
  html: string
  port: number
  token: string
  owner?: string
  personaPath?: string
  config: AgentConfig
}
const chats = z.array(z.object({ id: z.string().regex(/^oc_[\w-]+$/), label: z.string() }))
const shareInput = z.object({ epoch: z.number().int(), share: z.boolean(), shareTopics: z.boolean() })
const bindingInput = shareInput.extend({
  chat: z.string().default(''), active: z.boolean(), observe: z.boolean(), subject: z.string().trim().max(80).optional(),
})
export class DuplexRuntime {
  readonly control: RunControl
  readonly store: RunStore
  readonly delivery: RunDelivery
  readonly planner: RunPlanner
  readonly vision: RunVision
  readonly companion: RunCompanion
  readonly harnessBridge: HarnessBridge
  readonly chats: { id: string; label: string }[]
  health: Health = { connected: false, autonomous: false, standalone: false }
  bridge = false
  private readonly shutdown = new AbortController()
  private queue: Promise<void> = Promise.resolve()
  private jobs = new Map<string, Promise<Result>>()
  private viaTool = new Set<string>()
  private viaHarness = new Set<string>()
  private checking = false
  private changing = false
  private revision = 0
  private modeKnown = false
  private enabled = () => this.active && !this.changing && this.modeKnown && this.health.standalone === false
  private healthAt = 0
  private bridgeAt = 0
  private lastPoll = 0
  private active = false
  private readonly anchor = Date.now() - performance.now()
  private now = () => Math.floor(this.anchor + performance.now())

  constructor(readonly opts: Options) {
    try { this.chats = chats.parse(JSON.parse(readFileSync(join(opts.root, 'chats.json'), 'utf8').replace(/^\uFEFF/, ''))) }
    catch { this.chats = [] }
    this.store = new RunStore(join(opts.root, 'runs.sqlite'))
    this.control = new RunControl(this.store, this.now)
    const g = this.store.get('grant')
    if (!g || g.owner !== opts.owner || (g.chat && g.chat !== '*' && !this.chats.some(c => c.id === g.chat)))
      this.control.setGrant({ device: process.env.KAIROS_PRIMARY_DEVICE || 'lckfb-szpi', owner: opts.owner,
        chat: '*', active: true, observe: true, share: true, shareTopics: true })
    this.planner = new RunPlanner(opts.config)
    this.delivery = new RunDelivery(this.control, opts.host, opts.notify, this.enabled)
    this.vision = new RunVision(this.control, this.planner, opts.token)
    this.companion = new RunCompanion(this.control, this.planner, opts.personaPath)
    this.harnessBridge = new HarnessBridge(opts.host, this.control, this.now, { receiveTrigger: opts.receive })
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
      const s = this.store.get('origin', input.id)
      const grant = this.control.grant
      if (!s || !trusted(grant, s) || !this.enabled()) return fail('denied', '当前未获授权。')
      if (this.viaHarness.has(input.id)) {
        const outcome = ok('delegated', '')
        s.outcome = outcome
        this.store.save('origin', s)
        return outcome
      }
      if (s.outcome) return s.outcome
      let result: Result
      try {
        const plan = await this.planner.plan(s, { grant, agreements: this.control.waiting(), runs: this.control.open(),
          recent: this.store.list('origin', grant.epoch, 30) }, AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(9000)]))
        if (this.viaHarness.has(input.id)) {
          const outcome = ok('delegated', '')
          s.outcome = outcome
          this.store.save('origin', s)
          return outcome
        }
        if (!this.enabled()) return fail('denied', '当前仅对话')
        // A gateway call and its transcript are two views of ONE command.
        // The controller resolves the actual operation and target from the original words.
        const tool = this.viaTool.has(input.id)
        result = this.control.apply(s, plan, !tool)
      } catch (err) {
        if (!this.active) return fail('failed','服务已停止')
        const latest = this.store.get('origin', s.id)!
        latest.attempts = (latest.attempts ?? 0) + 1
        this.store.save('origin', latest)
        this.store.log(s.epoch, this.now(), 'plan_error', s.id, err instanceof Error && err.message.startsWith('模型 HTTP') ? err.message : '解析未完成')
        result = fail('failed', '暂时未能确认这项操作。')
      }
      return result
    }).finally(() => {
      this.jobs.delete(input.id)
      this.viaTool.delete(input.id)
    })
    this.jobs.set(input.id, task)
    this.queue = task.then(() => {}, () => {})
    return task
  }

  async inbox(m: InboxMessage) {
    if (m.source !== 'feishu') return false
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
    this.store.save('origin', source)
    if (!source.outcome) void this.submit(source).catch(() => {})
    return true
  }

  private async voice(input: Esp32UtteranceInput | RunCommand, tool: boolean) {
    if (!('text' in input)) return fail('denied','本模式需要实时语音转录。')
    const g = this.control.grant
    if (!g.active || g.device !== input.deviceId) return fail('denied', '尚未授权该设备。')
    if (this.healthAt + 1200 < this.now() || this.health.observationEpoch !== input.observationEpoch) await this.fetchHealth()
    const h = this.health
    if (!this.enabled() || !h.connected || !h.autonomous || !input.observationEpoch || input.observationEpoch !== h.observationEpoch || h.observationIsolated)
      return fail('denied','设备已暂停或本轮失效。')
    const at = Date.parse(input.at ?? '')
    const id = 'voice:' + input.deviceId + ':' + input.requestId
    if (!tool && this.viaHarness.has(id)) return ok('delegated', '')
    const s: Source = this.store.get('origin', id) ?? { id, at, channel: 'voice', epoch: g.epoch,
      actor: input.deviceId, received: this.now(), text: input.text }
    if (!Number.isFinite(s.at) || !trusted(g, s) || s.text !== input.text || s.at > this.now() + 1000 || this.now() - s.at > 180_000)
      return fail('denied', '无效来源。')
    if ('frontStatus' in input && input.frontStatus) {
      s.playback = input.frontStatus
      if (s.playback === 'played') s.answer = input.frontReply
    }
    this.store.save('origin', s)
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
    const job = this.submit(s, tool)
    if (tool) return job
    void job.catch(() => {})
    return { ok: true, status: 'accepted', summary: '' }
  }

  run(input: RunCommand) { return this.voice(input, true) }
  async harness(input: HarnessRequest): Promise<HarnessResult> {
    const g = this.control.grant
    if (!g.active || g.device !== input.deviceId || !this.enabled()) {
      return { ok: false, status: 'failed', error: '主系统当前未就绪。' }
    }
    const sourceId = 'voice:' + input.deviceId + ':' + input.turnId
    this.viaHarness.add(sourceId)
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
    return this.harnessBridge.delegate(input)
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
    if (!g.active || !this.enabled()) return
    this.control.clock()
    void this.vision.tick(h).catch(() => {})
    void this.companion.tick(h, this.shutdown.signal).catch(() => {})
    this.delivery.tick(h.connected && h.autonomous && !h.foregroundBusy && !h.observationIsolated)
    if (now - this.lastPoll < 5500) return
    this.lastPoll = now
    for (const s of this.store.list('origin', g.epoch, 30)) {
      if (!s.outcome && !this.jobs.has(s.id) && (s.attempts ?? 0) < 3 && now - s.at < 120000 && trusted(g,s)) {
        void this.submit(s).catch(() => {})
      }
    }
  }

  start() {
    this.active = true
    this.syncGrants()
    const panel = startRunPanel(this)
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
      this.syncGrants()
      this.shutdown.abort()
      panel.close()
      this.vision.reset()
      this.delivery.closed = true
      this.store.close()
    }
  }
}
