import type { HarnessTelemetryEvent, RuntimeLike, TriggerLike } from './contracts.ts'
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
    .replace(/[*#`>_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 800)
}

export class HarnessBridge {
  private readonly syncWaitMs: number
  private readonly maxWaitMs: number
  private readonly receiveTrigger?: TriggerReceiver
  private queue: Promise<void> = Promise.resolve()
  private active?: ActiveTask
  private unsubscribe?: () => void
  private closed = false

  constructor(
    private readonly host: RuntimeLike,
    private readonly control: RunControl,
    private readonly now: () => number = Date.now,
    opts: { syncWaitMs?: number; maxWaitMs?: number; receiveTrigger?: TriggerReceiver } = {},
  ) {
    this.syncWaitMs = opts.syncWaitMs ?? 0
    this.maxWaitMs = opts.maxWaitMs ?? 600_000
    this.receiveTrigger = opts.receiveTrigger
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
    task.resolve({ text: text || task.latestText, alreadySpoken: task.alreadySpokenByOutbox })
  }

  private onTelemetry(event: HarnessTelemetryEvent) {
    const task = this.active
    if (!task) return

    if (event.type === 'outbox.settled') {
      if (event.source === ESP32_KIND && event.status === 'sent' &&
        !event.messageId.startsWith('run-') &&
        (!task.ticketId || !event.ticketId || event.ticketId === task.ticketId)) {
        task.alreadySpokenByOutbox = true
      }
      return
    }

    if (event.type === 'engine.event') {
      const ev = asRecord(event.event)
      const type = typeof ev?.type === 'string' ? ev.type : ''
      const ticket = asRecord(ev?.ticket)
      const ticketId = (typeof ev?.ticketId === 'string' ? ev.ticketId : undefined)
        ?? (typeof ticket?.id === 'string' ? ticket.id : undefined)
      if (ticketId && !task.ticketId && /ticket/i.test(type)) {
        task.ticketId = ticketId
        task.sawWorker = true
      }
      const report = asRecord(ev?.report)
      const summary = typeof report?.summary === 'string' ? report.summary.trim()
        : typeof ev?.summary === 'string' ? ev.summary.trim() : ''
      if (summary) task.latestText = extractAssistantText({ text: summary })
      const state = typeof report?.state === 'string' ? report.state
        : typeof ticket?.state === 'string' ? ticket.state : ''
      if (ticketId && (!task.ticketId || ticketId === task.ticketId) &&
        (['done', 'completed', 'resolved', 'waiting'].includes(state) || /done|completed|reported/i.test(type)) &&
        task.latestText) {
        this.settle(task, task.latestText)
      }
      return
    }

    if (event.type !== 'session.turn') return
    const inner = asRecord(event.event)
    if (!inner || typeof inner.type !== 'string') return
    const data = asRecord(inner.data)

    if (event.role === 'worker') {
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

    if (event.sessionId !== this.host.masterId) return
    if (inner.type === 'assistant/message') {
      const text = extractAssistantText(data?.message ?? data)
      if (text) task.latestText = text
      return
    }
    if (inner.type === 'turn/end') {
      if (task.sawWorker) return
      this.settle(task, task.latestText)
    }
  }

  private enqueuePrompt(input: HarnessRequest): {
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
        sawWorker: false,
        alreadySpokenByOutbox: false,
        latestText: '',
        resolve: value => turnDone.resolve(value),
        reject: err => turnDone.reject(err),
        timer,
      }
      const ownerId = this.control.grant.owner?.trim()
      const promptLines = [
        '【来自 Kairos 实时语音前台的委托任务】',
        `用户诉求：${input.task}`,
        '如果这是研究调研、文件整理、代码/方案分析或多步骤执行任务，请使用 orchestrator_route 受理并派发给 Worker 执行。',
        ...(ownerId
          ? [`默认飞书私发接收人（当前设备绑定主人）：open_id=${ownerId}。如果用户要求发到飞书且未明确指定其他个人或群聊，必须私发给该 open_id，禁止发给其他历史联系人。`]
          : []),
        '完成后请输出 1 到 3 句简洁、自然、适合语音播报的中文核心结论（不要使用 Markdown 格式，不要编造未核实信息）。',
      ]
      const prompt = promptLines.join('\n')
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
          await this.host.sessions.prompt(this.host.masterId, 'kairos-harness:' + input.requestId, prompt, 'queue')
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
    this.control.store.log(g.epoch, this.now(), 'harness_task', input.requestId, input.task.slice(0, 80))

    const { accepted, completed } = this.enqueuePrompt(input)
    completed.catch(() => {})
    try {
      await accepted
    } catch {
      this.control.store.log(this.control.grant.epoch, this.now(), 'harness_done', input.requestId, '提交失败')
      return { ok: false, status: 'failed', error: '主系统当前无法接收任务，请检查 DSH 状态。' }
    }

    const scheduleBackgroundAnnouncement = () => {
      void completed.then(({ text, alreadySpoken }) => {
        if (this.closed) return
        const now = this.now()
        if (!alreadySpoken) {
          const spoken = text ? `刚才交代的任务完成了：${text.slice(0, 260)}` : '刚才交代给主系统的任务已经完成了。'
          this.control.queue({ purpose: 'response', content: spoken, validUntil: now + 90_000 }, 'harness:' + input.requestId)
        }
        this.control.store.log(this.control.grant.epoch, now, 'harness_done', input.requestId, alreadySpoken ? '已由主系统直接播报' : '后台完成并已入队播报')
      }).catch(() => {
        if (this.closed) return
        this.control.store.log(this.control.grant.epoch, this.now(), 'harness_done', input.requestId, '后台执行未完成')
      })
    }

    if (this.syncWaitMs <= 0) {
      scheduleBackgroundAnnouncement()
      return {
        ok: true,
        status: 'running',
        summary: '已经交给主系统开始处理，完成后会立刻播报告诉你。',
      }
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
      return {
        ok: true,
        status: 'running',
        summary: '已经交给主系统开始处理，完成后会立刻播报告诉你。',
      }
    }

    if (race.kind === 'error' || !race.outcome.text) {
      this.control.store.log(this.control.grant.epoch, this.now(), 'harness_done', input.requestId, '执行失败')
      return { ok: false, status: 'failed', error: '主系统暂时未能完成这项请求。' }
    }

    this.control.store.log(this.control.grant.epoch, this.now(), 'harness_done', input.requestId, '已同步返回结果')
    return { ok: true, status: 'completed', answer: race.outcome.text }
  }
}
