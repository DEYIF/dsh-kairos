import { randomUUID } from 'node:crypto'
import { definitionSchema, duration, type Agreement, type Grant, type Source } from './agreements.ts'
import type { DuplexRuntime } from './duplex-runtime.ts'
import { homeAgreements } from './home-agreements.ts'
import { homeChat } from './home-chat.ts'
import { MemorySearch } from './global-memory.ts'
import { householdRows, memoryMatcher } from './household-memory.ts'
import { HouseholdGraph, taskLinks } from './household-graph.ts'
import { promptText } from './prompt-text.ts'
import { HouseholdRouter, type HouseholdDecision, type HouseholdRequest } from './household-router.ts'
import { HouseholdWorker } from './household-worker.ts'
import type { HomeEntry } from './run-store.ts'
import type { ToolContext } from './contracts.ts'
import type { openArchive } from '../scripts/home/archive.mjs'

const hour = 3_600_000
const clean = (text: string) => text.replace(/\b(?:ou|oc|om|on|cli)_[\w-]+/gi, '[已隐藏]').trim()

type Input = { text: string; context?: string }
type Entry = Pick<HomeEntry, 'text' | 'role' | 'at'> & Partial<HomeEntry>
type ReviewTrigger = 'interrupted_task' | 'activity_report' | 'parent_discussion' | 'periodic'

// For natural language, the scoped Router must request speech. A memory hit, a standing rule
// or a question about an earlier announcement must not authorize playback.
const immediate = /现在|此刻|马上|立即|立刻|当下|当场|即刻|\bnow\b|immediately/i
const immediateOnly = /^(?:现在|此刻|马上|立即|立刻|当下|当场|即刻|now|immediately)(?:就)?(?:开始|执行|提醒|播报)?[。！!]?$/i
const noSpeech = '本次没有向 ESP32 下发播报。也可以在对话右上角点「设备」直接喊话。'
function asksForSpeech(current: string) {
  const cue = /提醒|喊|叫|告诉|转告|传话|播报|播送|朗读|广播|读出|念|发声|说一|说句|说给|[跟对向].{1,8}说|(?:ESP\s*32|设备|音箱).{0,8}说|\b(?:announce|tell|say|remind|read aloud)\b/i.exec(current)
  if (!cue) return false
  const before = current.slice(0, cue.index)
  const after = current.slice(cue.index + cue[0].length)
  return !/之前|刚才|刚刚|为什么|怎么|是不是|是否|有没有|没能|无需|不必|不要|不想|不用|不能|别|取消|停止|曾经|上次|引用|假如|举例|说过|写过|[「“"]|\b(?:don't|do not|did you)\b/i.test(before) &&
    !/如果|要是|一旦|每次|每天|以后|今后|下次|明天|定时|等到|稍后|过一会|[分钟小时天]后|的时候|就绪时|\b(?:if|whenever|later|tomorrow|every)\b/i.test(before) &&
    !/^(?:功能|记录|过吗|了吗|是否|成功了吗|有什么用|是怎么)/.test(after)
}

// The server also prepares a broad, ranked history for the legacy chat agent.
// The Router retrieves its own memory. Keep just the user's selected reference.
function quotedContext(context?: string) {
  if (!context) return
  try {
    const data = JSON.parse(context)
    return { interaction: data.引用的互动, activity: data.引用的活动,
      report: data.引用的报告, observations: data.引用活动的近期观察 }
  } catch { return }
}

export class Household {
  readonly router: HouseholdRouter
  readonly worker: HouseholdWorker
  private closed = false
  private nextCheck = 0
  private preparing = false

  constructor(private rt: DuplexRuntime, policy: string, private archive: () => ReturnType<typeof openArchive>,
    private enabled: () => boolean) {
    this.router = new HouseholdRouter(rt.opts.host, policy + '\n\n' + promptText('household-review'))
    this.worker = new HouseholdWorker(rt.opts.host, id => {
      const g = rt.control.grant
      const entry = rt.store.get('home', id)
      return !!entry?.worker && entry.role === 'user' && this.enabled() && this.visible(entry, g)
    }, (id, message) => {
      const key = 'outbox:' + id + ':' + message.id
      if (!rt.store.get('home', key)) rt.store.save('home', { id: key, epoch: rt.control.grant.epoch,
        at: rt.control.now(), role: 'assistant', text: clean(message.text).slice(0, 8000) })
    })
  }

  scene(g: Grant, now: number) {
    return householdRows(this.archive(), g, { now }).rows
  }

  install(ctx: ToolContext) {
    const stopWorker = this.worker.install()
    const stopRouter = this.router.install(ctx)
    return () => {
      this.closed = true
      stopRouter()
      stopWorker()
    }
  }

  private visible(entry: HomeEntry, g: Grant, hidden = this.rt.store.unshared(g.epoch)) {
    return g.active && entry.epoch === g.epoch && entry.at >= Math.max(g.since, this.rt.control.now() - 168 * hour) &&
      !entry.runs?.some(id => hidden.has(id) || this.rt.store.get('run', id)?.state === 'revoked')
  }

  private entries(g: Grant, includeStudy = false) {
    const hidden = this.rt.store.unshared(g.epoch)
    const studyId = includeStudy && this.rt.study?.current()?.id
    // Memory-based replies appear only in the paired UI, never in later prompts or reviews.
    let permitted: Set<string> | undefined
    return this.rt.store.list('home', g.epoch, 500).filter(e => {
      if ((e.study && e.study !== studyId) || !this.visible(e, g, hidden)) return false
      if (!e.memoryIds?.length) return true
      if (!includeStudy) return false
      permitted ??= new Set(this.rt.memory.list(g).map(m => m.id))
      return e.memoryIds.every(id => permitted!.has(id))
    })
      .map(e => e.role === 'assistant' && e.announcementId
        ? { ...e, text: this.rt.homeDevice.receipt(g.epoch, e.announcementId) } : e)
  }

  async chat(epoch: number, input?: Input) {
    const { control, opts } = this.rt
    const g = control.grant
    if (!g.active || g.epoch !== epoch || this.closed) throw new Error('授权已变化')
    // Parse the paired user's exact command locally. A model, quoted context or group event cannot create a note.
    const command = input?.text.trim().match(/^(记住|忘记)[：:]\s*(.+)$/s)
    if (command) {
      if (this.router.active || this.preparing) throw new Error('上一轮正在处理')
      const content = command[2]!.trim()
      const at = control.now()
      this.rt.store.atomic(() => {
        let text: string
        if (command[1] === '记住') {
          this.rt.memory.remember(g, content, [], at)
          text = '已存入当前家庭的长期记忆。'
        } else {
          const found = this.rt.memory.list(g).filter(m => m.source === 'note' && m.text === clean(content))
          const removed = found.length === 1 && this.rt.memory.forget(g, found[0]!.id, at)
          text = removed ? '已删除这条长期记忆。' : '未找到唯一匹配的笔记，请在本机记忆页核对。'
        }
        this.rt.store.save('home', { id: randomUUID(), epoch, at, role: 'assistant', text })
      })
      // No echo of the private command in history. Release the App composer immediately.
      return { ok: true, accepted: true, completed: true }
    }
    if (input && await this.rt.study?.home(epoch, input.text)) return { ok: true, accepted: true }
    // Preserve the pre-Router private conversation without ever reading the
    // shared master's log into Home. Only our own delivery receipts are added.
    const old = await homeChat(opts.homeController!, () => control.grant, epoch)
    if (!old.messages || this.closed) throw new Error('旧记录不可用')
    if (input) {
      if (this.router.active || this.preparing) throw new Error('上一轮正在处理')
      await this.request(g, input, old.messages.slice(-8))
      return { ok: true, accepted: true }
    }
    const current = this.entries(g, true).reverse().filter(e => e.role !== 'review')
      .map(({ role, at, text, proactive, serviceId, suggestion, imageId }) =>
        ({ role, at, text, proactive, serviceId, suggestion, ...(g.observe && imageId && { imageId }) }))
    return { busy: this.router.active || this.preparing || old.busy,
      messages: [...old.messages, ...current].sort((a, b) => a.at - b.at).slice(-500) }
  }

  // A cheap watermark first. No model request on boot, unchanged history,
  // continuous camera frames, or the agent's own replies.
  tick() {
    const { control, store } = this.rt
    const now = control.now()
    if (this.closed || now < this.nextCheck || !this.enabled() || this.router.active || this.preparing) return
    this.nextCheck = now + 60_000
    const g = control.grant
    if (!g.active) return
    const id = 'review:' + g.epoch
    const last = store.get('home', id)
    const mark = () => store.save('home', { id, epoch: g.epoch, role: 'review', text: '', at: now })
    if (!last || last.at < g.since) { mark(); return }
    if (now - last.at < 90_000) return
    const recent = this.entries(g)
    const sent = recent.filter(e => e.proactive && now - e.at < 24 * hour)
    if (sent.length >= 2 || sent.some(e => now - e.at < 3 * hour)) return
    const parents = recent.filter(e => e.role === 'user' && e.at > last.at)
    const rows = this.scene(g, now)
    const scene = rows.filter(i => i.at > last.at && ['voice', 'report', 'observation'].includes(i.kind))
    const interrupted = rows.filter(i => i.at > last.at && i.turnId && i.playback === 'interrupted')
    const links = interrupted.length ? taskLinks(store, g, now, rows) : undefined
    const missed = interrupted.find(i => links?.has(i.turnId!))
    const trigger: ReviewTrigger = missed ? 'interrupted_task' : scene.some(i => i.kind === 'report') ? 'activity_report'
      : parents.length >= 2 ? 'parent_discussion' : 'periodic'
    if (trigger === 'periodic' && ((!scene.length && !parents.length) || now - last.at < 30 * 60_000)) return
    const lastEvent = scene.reduce((latest, item) => Math.max(latest, item.at), Math.max(missed?.at ?? 0, parents[0]?.at ?? 0))
    if (now - lastEvent < 90_000) return
    mark()
    void this.request(g, undefined, [], trigger).catch(() => { /* A failed review must not generate a notification. */ })
  }

  private async request(g: Grant, input?: Input, legacy: Entry[] = [], trigger?: ReviewTrigger) {
    this.preparing = true
    const { control, store } = this.rt
    const at = control.now(), id = randomUUID(), epoch = g.epoch
    const review = !input
    const voiceSession = input && this.rt.homeDevice.session()
    const runs = new Set<string>()
    const longTerm = new MemorySearch(this.rt.memory, g)
    const stillValid = () => {
      if (this.closed || !longTerm.valid()) return false
      const current = control.grant
      if (!current.active || current.epoch !== epoch || current.since !== g.since || current.device !== g.device ||
        current.owner !== g.owner || current.appId !== g.appId || current.tenantKey !== g.tenantKey || current.chat !== g.chat ||
        current.observe !== g.observe || current.share !== g.share || current.shareTopics !== g.shareTopics ||
        (review && !this.enabled())) return false
      const hidden = store.unshared(epoch)
      return ![...runs].some(run => hidden.has(run) || store.get('run', run)?.state === 'revoked')
    }
    try {
      const home = await homeAgreements(this.rt, epoch)
      if (!('agreements' in home) || !stillValid()) throw new Error('家庭状态不可用')
      const available = control.waiting()
      const rules = home.agreements.flatMap(item => {
        const a = available.find(a => a.id === item.id && a.revision === item.revision)
        return a ? [a] : []
      })
      const recent = this.entries(g).filter(e => e.role !== 'review')
      const parents = recent.filter(e => e.role === 'user')
      const aliases = new Map(parents.map((p, i) => [p.id, 'P' + (i + 1)]))
      const seen = new Map<string, HomeEntry>()
      const graph = new HouseholdGraph(rules, this.scene(g, at), home.cluesByAgreement, store, g, at)
      const excerpt = (e: Entry) => {
        for (const run of e.runs ?? []) runs.add(run)
        const ref = e.id ? aliases.get(e.id) : undefined
        if (ref) seen.set(ref, parents[Number(ref.slice(1)) - 1]!)
        return { role: e.role, at: e.at, text: clean(e.text).slice(0, 500),
          ref, proactive: e.proactive, suggestion: e.suggestion && clean(e.suggestion) }
      }
      const history = [...legacy.filter(e => e.at >= g.since), ...recent.slice(0, 18).reverse()].slice(-18).map(excerpt)
      // A later user message is a possible response, never implicit consent.
      const feedback = recent.filter(e => e.proactive || e.suggestion).slice(0, 6).map(entry => {
        const next = parents.findLast(e => e.at > entry.at)
        const rule = entry.serviceId && store.get('agreement', entry.serviceId)
        const status = rule && rule.epoch === epoch && rule.creator === g.device
          ? rule.state === 'disabled' ? 'disabled' : rule.updated > entry.at ? 'edited' : 'waiting' : undefined
        for (const run of entry.runs ?? []) runs.add(run)
        return { at: entry.at, text: clean(entry.text).slice(0, 200), suggestion: entry.suggestion && clean(entry.suggestion),
          status, followUp: next && next.at - entry.at <= hour ? clean(next.text).slice(0, 200) : undefined }
      })
      const read = (decision?: HouseholdDecision) => {
        const related = decision?.action === 'expand' ? decision.relatedTo : undefined
        const query = related ? {} : { query: decision?.text, queries: decision?.queries }
        const parent = related ? seen.get(related) : undefined
        const match = related?.startsWith('M') ? (text: string) => longTerm.matches(related, text) : undefined
        const { runs: found, parentIds, ...memory } = graph.read(query, related, parent?.id, match)
        const global = decision ? longTerm.read(query, related, related ? parent?.text ?? graph.context(related) : undefined) : undefined
        if (global) memory.links.push(...global.links)
        for (const id of found) runs.add(id)
        const matcher = memoryMatcher(query)
        const results = !decision ? [] : parents.map(e => ({ e, rank: related
          ? Number(!!parentIds?.has(e.id) || !!match?.(e.text)) : matcher.score(e.text) }))
          .filter(hit => hit.rank).sort((a, b) => b.rank - a.rank).slice(0, 6).map(hit => excerpt(hit.e))
        const past = [...seen].filter(([ref]) => ![...history, ...results].some(e => e.ref === ref))
          .map(([ref, e]) => ({ ref, at: e.at, text: clean(e.text).slice(0, 90) }))
        if (related && match) for (const parent of results) {
          if (parent.ref) memory.links.push({ from: related, to: parent.ref, relation: 'entity', entity: match(parent.text) })
        }
        return { ...memory, parents: [...results, ...past], ...(global && { global }) }
      }
      const packet = {
        mode: review ? 'review' : 'chat', trigger, feedback, current: input?.text, now: new Date(at).toISOString(),
        deviceVoice: input ? this.rt.homeDevice.status() : undefined,
        context: quotedContext(input?.context), observe: g.observe, persona: home.persona || home.defaultPersona, preference: home.preference,
        history, memory: read(), agreements: rules.map((a, index) => ({
          id: 'A' + (index + 1), origin: a.origin ?? { channel: a.channel }, group: a.channel === 'feishu',
          title: a.definition.title, subject: a.definition.subject, startWhen: a.definition.startWhen,
          durationSeconds: a.definition.durationSeconds, goals: a.definition.goals,
        })),
      }
      let searched = false
      let delegate = false
      let settled = false
      const say = (text: string, fields: Partial<Pick<HomeEntry, 'serviceId' | 'suggestion' | 'announcementId'>> = {}) => {
        if (!stillValid()) return
        const value = clean(text)
        if (!value || (review && recent.some(e => e.role === 'assistant' &&
          (fields.suggestion ? fields.suggestion === e.suggestion : e.text === value)))) return
        store.save('home', { id: 'reply:' + id, epoch, role: 'assistant', at: control.now(), text: value,
          proactive: review, runs: [...runs], ...(longTerm.used && { memoryIds: longTerm.ids }), ...fields })
      }
      const handle = (decision: HouseholdDecision) => {
        if (!stillValid() || decision.id !== id || settled) throw new Error('请求已变化')
        const { action, text } = decision
        if (action === 'search' || action === 'expand') {
          searched = true
          packet.memory = read(decision)
          return
        }
        settled = true
        if (review && ['quiet', 'revise', 'delegate', 'preference', 'announce'].includes(action)) return
        const speech = !!input && asksForSpeech(input.text)
        if (action === 'announce') {
          if (!speech || !text || searched || decision.references?.length || decision.definition || decision.target)
            return say(noSpeech)
          store.atomic(() => {
            const result = this.rt.homeDevice.announce(epoch, id, text, voiceSession)
            if (!result.ok) return say(result.reason)
            say(this.rt.homeDevice.receipt(epoch, result.actionId), { announcementId: result.actionId })
          })
          return
        }
        if (action === 'reply' && text) {
          if (speech && /(?:已|刚|成功|正在).{0,20}(?:播报|发声|播放|喊|告诉|提醒|转告|下发|发送)|(?:播报|播放|喊话|提醒|发送).{0,6}(?:完成|成功|好了|过了)/.test(text))
            return say(noSpeech)
          return say(text)
        }
        if (action === 'suggest' && text && text.length <= 500) return say('有一项安排可以考虑。', { suggestion: clean(text) })
        if (action === 'preference' && text && text.length <= 500) {
          void homeAgreements(this.rt, epoch, { action: 'preference', text }).then(() => say('已更新交流偏好。'),
            () => say('这次没能更新交流偏好。'))
          return
        }
        if (action === 'delegate' && input) {
          delegate = true
          return
        }
        if (action !== 'create' && action !== 'revise') {
          if (input) say('我还没弄清楚你的意思，可以再具体说一下吗？')
          return
        }
        if (immediateOnly.test(decision.definition?.startWhen ?? '') || (speech && input && immediate.test(input.text))) {
          if (input) say('没有保存长期服务，也没有发声。可以在对话右上角点「设备」直接喊话。')
          return
        }
        const refs = [...new Set(decision.references)]
        const evidence = refs.flatMap(ref => {
          const parent = seen.get(ref)
          return parent && this.visible(parent, g) ? [parent.id] : []
        })
        const sceneEvidence = refs.flatMap(ref => graph.resolve(ref) ?? [])
        if (review && evidence.length < 2) {
          if (text && text.length <= 500) say('有一项安排可以考虑。', { suggestion: clean(text) })
          return
        }
        const target = action === 'revise' ? rules[Number(decision.target?.slice(1)) - 1] : undefined
        const current = control.waiting()
        const original = input?.text || text || decision.definition?.title
        if (!original || !decision.definition || (action === 'revise' && (!target || target.channel === 'feishu' ||
          !current.some(a => a.id === target.id && a.revision === target.revision)))) {
          if (input) say('没有修改现有服务。请在「主动服务」查看最新预设。')
          return
        }
        const d = this.definition(decision, g, original, target)
        if (!d || (!g.observe && (d.goals.length || d.clock === 'observed'))) {
          if (input) say(!g.observe ? '尚未授权画面观察，未创建或修改服务。' : '还需要知道何时开始、计时多久或要留意什么。')
          return
        }
        if (review) for (const goal of d.goals) goal.notify = false
        const duplicate = !target && current.find(a => a.definition.title.trim() === d.title.trim())
        if (duplicate) {
          if (input) say('已有同名服务，我保留了当前设置。')
          return
        }
        const source: Source = { channel: 'home', id: 'home:' + id, actor: g.device, epoch, at, received: at,
          text: original, homeIntent: review ? 'discovery' : 'request', homeEvidence: evidence, sceneEvidence }
        store.atomic(() => {
          const result = control.apply(source, { kind: action, definition: d, target: target?.id, startNow: false, apply: 'future' }, false)
          if (!result.ok || !result.agreementId || !['installed','updated'].includes(result.status)) {
            if (input) say(result.summary || '服务未发生变化。')
            return
          }
          const details = [d.durationSeconds ? '计时' + duration(d.durationSeconds) : '',
            ...d.goals.map(t => (t.notify ? '提醒' : '记录') + '「' + t.label + '」')].filter(Boolean).join('，')
          say((review ? '根据最近的讨论，我添加了' : target ? '已更新' : '已添加') +
            '「' + d.title + '」。下次' + d.startWhen + '时，' + details + '。', { serviceId: result.agreementId })
        })
      }
      const finish: HouseholdRequest['finish'] = reason => {
        if (this.closed || !input) return
        if (reason !== 'done' && !store.get('home', 'reply:' + id)) {
          say('这次没有收到完整回复，请稍后重试。')
        } else if (reason === 'done' && delegate && stillValid()) {
          const user = store.get('home', id)
          if (!user) return
          store.save('home', { ...user, worker: true })
          void this.worker.submit(id, input.text, at).catch(() => false).then(accepted => {
            if (!accepted) say('这次未能提交后台任务，请稍后重试。')
          })
        }
      }
      if (input) {
        store.save('home', { id, epoch, at, role: 'user', text: input.text })
        this.rt.recordEvent?.({ id: 'app:' + id, at, source: 'app', actor: 'parent', text: input.text })
      }
      await this.router.submit({ id, valid: stillValid, packet: () => packet, handle, finish })
        .catch(() => finish('failed'))
    } finally { this.preparing = false }
  }

  private definition(decision: HouseholdDecision, g: Grant, original: string, prior?: Agreement) {
    const patch = decision.definition!
    const data = definitionSchema.safeParse({
      ...prior?.definition, ...patch, quote: original.slice(0, 500).trim(),
      subject: prior?.definition.subject || g.subject || patch.subject || '现场使用者',
      feedback: prior?.definition.feedback ?? 'local', recurring: prior?.definition.recurring ?? true,
    })
    if (!data.success || !(data.data.durationSeconds || data.data.goals.length)) return
    return data.data
  }
}
