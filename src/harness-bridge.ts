import { promptText } from './prompt-text.ts'
import { voiceTaskId, type VoiceTask } from './voice-task.ts'
import { createHash } from 'node:crypto'
import type { HarnessTelemetryEvent, RuntimeLike, SourceContextLike, TriggerLike } from './contracts.ts'
import { ESP32_KIND, resolveEsp32SendUrl } from './esp32-kind.ts'
import type { RunControl } from './run-control.ts'

export type TriggerReceiver = (
  trigger: TriggerLike,
) => 'stored' | 'duplicate' | 'filtered' | Promise<'stored' | 'duplicate' | 'filtered'>

export interface HarnessRequest {
  task: string
  deviceId: string
  turnId: string
  requestId: string
  at: string
}

export interface HarnessResult {
  ok: boolean
  status: 'completed' | 'running' | 'failed'
  answer?: string
  summary?: string
  error?: string
}

interface ActiveTask {
  requestId: string
  deviceId: string
  routerMessageId?: string
  routerTurn?: 'voice' | 'other'
  ticketId?: string
  sawWorker: boolean
  alreadySpokenByOutbox: boolean
  latestText: string
  resolve: (result: { text: string; alreadySpoken: boolean }) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

// DSH core/replies uses key('ack', trigger.id) for its dispatch acknowledgement.
// Its receipt does not establish that the final result has been heard.
function acknowledgementId(requestId: string) {
  return createHash('sha256').update(JSON.stringify(['ack', 'kairos-harness:' + requestId])).digest('hex').slice(0, 32)
}

type Lookup = () => Pick<SourceContextLike, 'tickets' | 'triggers'>

const runningResult: HarnessResult = { ok: true, status: 'running', summary: '任务已受理，尚无最终结果。完成后会另行播报。' }

function spokenConclusion(text: string): string {
  // Clean only on settlement. Even a URL-only report has to release the task.
  const answer = text
    .replace(/(?:https?:\/\/|www\.)[^\s<>“”【】（）。，！？；、)]+/gi, '')
    .replace(/[（(]\s*[）)]|\[\^?\d+\](?=[，。！？；\s]|$)/gu, '')
    .replace(/\s+([，。！？；：])/gu, '$1')
    .trim()
    .replace(/^(?:(?:(?:查询|任务|调研|检索|处理)(?:已经|已)?完成(?:了)?|(?:结论|结果)(?:已经|已)提交)(?:[，,。！!：:]\s*|$))+/u, '')
    .replace(/(?:^|(?<=[。！？]))\s*(?:来源|参考链接|参考资料|依据|链接)\s*[：:][，,、；;\s]*(?:。|$)/gu, '')
    .trim()
  // /say accepts at most 600 UTF-16 units. End on a complete sentence and
  // be explicit about omissions if a worker disregards the brevity prompt.
  if (answer.length <= 600) return answer
  const notice = '内容比较长，我先说一部分。'
  const part = answer.slice(0, 600 - notice.length)
  const end = Math.max(part.lastIndexOf('。'), part.lastIndexOf('？'), part.lastIndexOf('！'), part.lastIndexOf('. '))
  return end >= 0 ? notice + part.slice(0, end + 1) : '这次的结果太长了，你想先听哪一部分？'
}

export function extractAssistantText(message: unknown): string {
  const rec = asRecord(message)
  if (!rec) return ''
  let raw = ''
  const content = rec.content
  if (typeof content === 'string') {
    raw = content
  } else if (Array.isArray(content)) {
    raw = content
      .map(part => {
        const p = asRecord(part)
        return p?.type === 'text' && typeof p.text === 'string' ? p.text : ''
      })
      .filter(Boolean)
      .join('\n')
  } else if (typeof rec.text === 'string') {
    raw = rec.text
  }
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]\n]*)\]\(https?:\/\/[^)\s]+\)/gi, '$1')
    .replace(/^\s*(?:#+\s*|>\s+|[-+]\s+)/gm, '')
    .replace(/[*`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export class HarnessBridge {
  private readonly syncWaitMs: number
  private readonly maxWaitMs: number
  private readonly receiveTrigger?: TriggerReceiver
  private readonly lookup?: Lookup
  private readonly beforeDispatch?: () => Promise<void>
  private queue: Promise<void> = Promise.resolve()
  private active?: ActiveTask
  private unsubscribe?: () => void
  private closed = false

  constructor(
    private readonly host: RuntimeLike,
    private readonly control: RunControl,
    private readonly now: () => number = Date.now,
    opts: { syncWaitMs?: number; maxWaitMs?: number; receiveTrigger?: TriggerReceiver; lookup?: Lookup; beforeDispatch?: () => Promise<void> } = {},
  ) {
    this.syncWaitMs = opts.syncWaitMs ?? 0
    this.maxWaitMs = opts.maxWaitMs ?? 600_000
    this.receiveTrigger = opts.receiveTrigger
    this.lookup = opts.lookup
    this.beforeDispatch = opts.beforeDispatch
  }

  start(): () => void {
    this.unsubscribe?.()
    this.unsubscribe = this.host.telemetry?.subscribe(event => this.onTelemetry(event))
    return () => this.close()
  }

  close() {
    this.closed = true
    this.unsubscribe?.()
    this.unsubscribe = undefined
    if (this.active) {
      clearTimeout(this.active.timer)
      this.active.reject(new Error('bridge closed'))
      this.active = undefined
    }
  }

  private settle(task: ActiveTask, text: string) {
    if (this.active !== task) return
    clearTimeout(task.timer)
    this.active = undefined
    task.resolve({ text: spokenConclusion(text || task.latestText), alreadySpoken: task.alreadySpokenByOutbox })
  }

  // The engine bus is shared by all sources. A ticket ID, the order of
  // events, or a role alone cannot authorize playback on a physical device.
  private ownTicket(task: ActiveTask, ticketId: string) {
    if (!this.lookup || (task.ticketId && task.ticketId !== ticketId)) return
    try {
      const { tickets, triggers } = this.lookup()
      const ticket = asRecord(tickets.get(ticketId))
      const origin = asRecord(ticket?.origin)
      const id = 'kairos-harness:' + task.requestId
      if (!ticket || ticket.id !== ticketId || origin?.triggerId !== id ||
        !Array.isArray(origin.triggerIds) || origin.triggerIds.length !== 1 || origin.triggerIds[0] !== id) return
      const trigger = asRecord(triggers.get(id))
      const meta = asRecord(trigger?.meta)
      if (trigger?.id !== id || trigger.source !== ESP32_KIND || meta?.kind !== 'voice_harness' ||
        meta.requestId !== task.requestId || meta.deviceId !== task.deviceId) return
      // Reject mixed-channel tickets, including later attached Home requests.
      if (!Array.isArray(ticket.channels) || !ticket.channels.length || ticket.channels.some(c =>
        c?.source !== ESP32_KIND || c.thread !== 'esp32:' + task.deviceId)) return
      if (!Array.isArray(ticket.inputs) || ticket.inputs.some(i => i?.triggerId && i.triggerId !== id)) return
      return ticket
    } catch {
      // A restarting or unavailable source must never make shared telemetry public.
      return
    }
  }

  private onTelemetry(event: HarnessTelemetryEvent) {
    const task = this.active
    if (!task) return

    if (event.type === 'outbox.settled') {
      if (event.source !== ESP32_KIND || event.status !== 'sent' || event.messageId.startsWith('run-') ||
        event.thread !== 'esp32:' + task.deviceId || event.messageId === acknowledgementId(task.requestId)) return
      if (this.lookup && (!event.ticketId || !this.ownTicket(task, event.ticketId))) return
      if (!task.ticketId || !event.ticketId || event.ticketId === task.ticketId) task.alreadySpokenByOutbox = true
      return
    }

    if (event.type === 'engine.event') {
      const ev = asRecord(event.event)
      const type = typeof ev?.type === 'string' ? ev.type : ''
      const data = asRecord(ev?.data) ?? ev
      const ticket = asRecord(data?.ticket)
      const ticketId = (typeof data?.ticketId === 'string' ? data.ticketId : undefined)
        ?? (typeof ticket?.id === 'string' ? ticket.id : undefined)
      if (!ticketId || (task.ticketId && task.ticketId !== ticketId)) return
      const saved = this.ownTicket(task, ticketId)
      if (this.lookup && !saved) return
      if (!task.ticketId && (saved || /ticket/i.test(type))) {
        task.ticketId = ticketId
        task.sawWorker = true
        task.latestText = ''
      }
      // DomainEvent.data contains identifiers. The report is persisted on
      // the last Assignment before ticket.ended, even if turn/end never fires.
      if (saved) {
        if (type === 'ticket.ended') {
          const last = Array.isArray(saved.assignments) ? asRecord(saved.assignments.at(-1)) : undefined
          const summary = asRecord(last?.report)?.summary
          this.settle(task, typeof summary === 'string' ? extractAssistantText({ text: summary }) : '')
        }
        return
      }
      // Compatibility with older embedder telemetry without a store.
      const report = asRecord(data?.report)
      const summary = typeof report?.summary === 'string' ? report.summary.trim()
        : typeof data?.summary === 'string' ? data.summary.trim() : ''
      if (summary) task.latestText = extractAssistantText({ text: summary })
      const state = typeof report?.state === 'string' ? report.state
        : typeof ticket?.state === 'string' ? ticket.state : ''
      if ((['done', 'completed', 'resolved', 'waiting'].includes(state) || /done|completed|reported/i.test(type)) &&
        task.latestText) {
        this.settle(task, task.latestText)
      }
      return
    }

    if (event.type !== 'session.turn') return
    if (Object.hasOwn(event.calibrationVersions, 'kairos-home')) {
      if (event.sessionId === this.host.masterId) task.routerTurn = 'other'
      return
    }
    const inner = asRecord(event.event)
    if (!inner || typeof inner.type !== 'string') return
    const data = asRecord(inner.data)

    if (event.role === 'worker') {
      const id = event.sessionId.match(this.lookup ? /^worker-(.+)$/ : /^worker[-:](.+)$/)?.[1]
      if (!id || (this.lookup ? !this.ownTicket(task, id) : id !== task.ticketId)) return
      task.ticketId = id
      task.sawWorker = true
      if (inner.type === 'assistant/message') {
        const text = extractAssistantText(data?.message ?? data)
        if (text) task.latestText = text
        return
      }
      if (inner.type === 'turn/end' && task.latestText) {
        this.settle(task, task.latestText)
      }
      return
    }

    if (event.sessionId !== this.host.masterId || task.sawWorker) return
    if (this.lookup) {
      // Only a direct, queued fallback can return Router text. A shared
      // Router's candidate/steering turn is never a voice answer.
      if (inner.type === 'turn/start') task.routerTurn = undefined
      if (inner.type === 'user/message') {
        const source = asRecord(data?.source)
        task.routerTurn = !task.routerTurn && task.routerMessageId && data?.id === task.routerMessageId &&
          source?.kind === 'dsh-superagent' && source.form === 'relay' ? 'voice' : 'other'
        task.latestText = ''
      }
      if (task.routerTurn !== 'voice') return
    }
    if (inner.type === 'assistant/message') {
      const text = extractAssistantText(data?.message ?? data)
      if (text) task.latestText = text
      return
    }
    if (inner.type === 'turn/end') {
      this.settle(task, task.latestText)
    }
  }

  private enqueuePrompt(input: HarnessRequest, stillBound: () => boolean): {
    accepted: Promise<void>
    completed: Promise<{ text: string; alreadySpoken: boolean }>
  } {
    const accepted = Promise.withResolvers<void>()
    const completed = Promise.withResolvers<{ text: string; alreadySpoken: boolean }>()
    const next = this.queue.then(async () => {
      if (this.closed) {
        const err = new Error('bridge closed')
        accepted.reject(err)
        completed.reject(err)
        return
      }
      if (!this.receiveTrigger && (!this.host.sessions?.prompt || !this.host.masterId)) {
        const err = new Error('DSH session unavailable')
        accepted.reject(err)
        completed.reject(err)
        return
      }
      // A private Router turn may still hold a tool guard after cancellation.
      // Wait outside that turn instead of steering an unrelated task into it.
      try {
        if (this.beforeDispatch) await this.beforeDispatch()
        if (this.closed || !stillBound()) throw new Error('voice grant expired')
      } catch (error) {
        accepted.reject(error)
        completed.reject(error)
        return
      }
      const turnDone = Promise.withResolvers<{ text: string; alreadySpoken: boolean }>()
      const timer = setTimeout(() => {
        if (this.active?.requestId === input.requestId) {
          this.active = undefined
          turnDone.reject(new Error('harness timeout'))
        }
      }, this.maxWaitMs)
      timer.unref?.()
      this.active = {
        requestId: input.requestId,
        deviceId: input.deviceId,
        sawWorker: false,
        alreadySpokenByOutbox: false,
        latestText: '',
        resolve: value => turnDone.resolve(value),
        reject: err => turnDone.reject(err),
        timer,
      }
      const ownerId = this.control.grant.owner?.trim()
      const prompt = promptText('voice-task#delegate', {
        task: input.task, recipient: ownerId ? promptText('voice-task#recipient', { ownerId }) : '',
      })
      try {
        let submitted = false
        if (this.receiveTrigger) {
          const trigger: TriggerLike = {
            id: 'kairos-harness:' + input.requestId,
            source: ESP32_KIND,
            threads: [{ source: ESP32_KIND, id: 'harness:' + input.requestId }],
            actor: { source: ESP32_KIND, id: input.deviceId },
            human: true,
            addressed: 'direct',
            at: input.at || new Date(this.now()).toISOString(),
            text: prompt,
            channel: {
              source: ESP32_KIND,
              thread: 'esp32:' + input.deviceId,
              address: {
                bridgeUrl: resolveEsp32SendUrl(),
                device: input.deviceId,
                requireAutonomous: 'true',
              },
            },
            meta: { kind: 'voice_harness', deviceId: input.deviceId, turnId: input.turnId, requestId: input.requestId },
          }
          const receiveResult = await this.receiveTrigger(trigger)
          if (receiveResult === 'stored' || receiveResult === 'duplicate') {
            submitted = true
          } else {
            this.control.store.log(this.control.grant.epoch, this.now(), 'harness_trigger_filtered', input.requestId, '触发器未通过策略，回退会话提交')
          }
        }
        if (!submitted) {
          if (!this.host.sessions?.prompt || !this.host.masterId) {
            throw new Error('DSH session unavailable')
          }
          const request = 'kairos-harness:' + input.requestId
          if (this.lookup && this.active) this.active.routerMessageId = this.host.sessions.promptedId?.(request)
          await this.host.sessions.prompt(this.host.masterId, request, prompt, 'queue')
        }
        accepted.resolve()
        const outcome = await turnDone.promise
        completed.resolve(outcome)
      } catch (err) {
        clearTimeout(timer)
        if (this.active?.requestId === input.requestId) this.active = undefined
        const error = err instanceof Error ? err : new Error(String(err))
        accepted.reject(error)
        completed.reject(error)
      }
    })
    this.queue = next.catch(() => {})
    return { accepted: accepted.promise, completed: completed.promise }
  }

  async delegate(input: HarnessRequest): Promise<HarnessResult> {
    if (this.closed) return { ok: false, status: 'failed', error: '主系统已停止。' }
    const g = this.control.grant
    const stillBound = () => {
      const current = this.control.grant
      return current.active && current.epoch === g.epoch && current.since === g.since && current.device === input.deviceId
    }
    this.control.store.log(g.epoch, this.now(), 'harness_task', input.requestId, input.task.slice(0, 80))

    const at = Date.parse(input.at)
    const task: VoiceTask = {
      id: voiceTaskId(g.epoch, input.deviceId, input.requestId), epoch: g.epoch, device: input.deviceId,
      at: at >= g.since && at <= this.now() ? at : this.now(), turnId: input.turnId, query: input.task,
      kind: 'ticket', status: 'running',
    }
    this.control.store.save('voice_task', task)
    const finish = (answer?: string, actionId?: string, playback?: string) => {
      if (this.closed || !stillBound()) return
      const latest = this.control.store.get('voice_task', task.id)
      if (!latest) return
      this.control.store.save('voice_task', { ...latest, answer, actionId, playback,
        completedAt: this.now(), status: answer ? 'completed' : 'failed' })
    }
    const { accepted, completed } = this.enqueuePrompt(input, stillBound)
    completed.catch(() => {})
    // The gateway's tool call has a 15 s deadline. A queued request should
    // release the microphone promptly even if the previous Worker is busy.
    let timer: NodeJS.Timeout | undefined
    let queued = false
    try {
      queued = await Promise.race([
        accepted.then(() => false),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(true), 2000)
          timer.unref?.()
        }),
      ])
    } catch {
      finish()
      if (!this.closed) this.control.store.log(g.epoch, this.now(), 'harness_done', input.requestId, '提交失败')
      return { ok: false, status: 'failed', error: '主系统当前无法接收任务，请检查 DSH 状态。' }
    } finally {
      clearTimeout(timer)
    }

    const scheduleBackgroundAnnouncement = () => {
      void completed.then(({ text, alreadySpoken }) => {
        if (this.closed || !stillBound()) return
        const now = this.now()
        let actionId: string | undefined
        if (!alreadySpoken) {
          const spoken = text || '这次我还没拿到明确的结果。'
          actionId = this.control.queue({ purpose: 'response', content: spoken, validUntil: now + 90_000 }, 'harness:' + input.requestId)
        }
        finish(text, actionId, alreadySpoken ? 'sent' : undefined)
        this.control.store.log(this.control.grant.epoch, now, 'harness_done', input.requestId, alreadySpoken ? '已由主系统直接播报' : '后台完成并已入队播报')
      }).catch(() => {
        if (this.closed || !stillBound()) return
        finish()
        if (queued) this.control.queue({ purpose: 'response', content: '刚才排队的任务没能完成，请稍后再试。' }, 'harness:' + input.requestId)
        this.control.store.log(g.epoch, this.now(), 'harness_done', input.requestId, '后台执行未完成')
      })
    }

    if (queued || this.syncWaitMs <= 0) {
      scheduleBackgroundAnnouncement()
      return queued ? { ...runningResult, summary: '任务正在后台排队，完成后会另行播报。' } : { ...runningResult }
    }

    let syncTimer: ReturnType<typeof setTimeout> | undefined
    const timeoutMarker = Symbol('sync-timeout')
    const race = await Promise.race([
      completed.then(
        outcome => ({ kind: 'done' as const, outcome }),
        err => ({ kind: 'error' as const, err }),
      ),
      new Promise<typeof timeoutMarker>(resolve => {
        syncTimer = setTimeout(() => resolve(timeoutMarker), this.syncWaitMs)
        syncTimer.unref?.()
      }),
    ])
    if (syncTimer) clearTimeout(syncTimer)

    if (race === timeoutMarker) {
      scheduleBackgroundAnnouncement()
      return { ...runningResult }
    }

    if (race.kind === 'error' || !race.outcome.text || !stillBound()) {
      finish()
      if (!this.closed) this.control.store.log(this.control.grant.epoch, this.now(), 'harness_done', input.requestId, '执行失败')
      return { ok: false, status: 'failed', error: '主系统暂时未能完成这项请求。' }
    }

    finish(race.outcome.text)
    this.control.store.log(this.control.grant.epoch, this.now(), 'harness_done', input.requestId, '已同步返回结果')
    return { ok: true, status: 'completed', answer: race.outcome.text }
  }
}
