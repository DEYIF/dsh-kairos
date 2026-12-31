import { promptText } from './prompt-text.ts'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { RuntimeLike } from './contracts.ts'
import type { Esp32MemoryFrame } from './esp32-kind.ts'
import type { HarnessVision } from './harness-vision.ts'
import type { RelayMessage } from './contracts.ts'
import type { ToolContext } from './contracts.ts'

export interface ActivityEvent {
  runId: string
  epoch: number
  kind: 'milestone' | 'observation' | 'report'
  packet: unknown
  valid: () => boolean
  signal: AbortSignal
  goal?: { condition: string; label: string }
  frames?: readonly Esp32MemoryFrame[]
}
export type ActivityDecision = { action: 'quiet' | 'wait' | 'unavailable' | 'speak' | 'report'; text?: string }
type Judge = Pick<HarnessVision, 'judge'>
type Agent = NonNullable<ReturnType<ToolContext['agents']['get']>>
type Execution = { agent?: Agent; signal?: AbortSignal; concludeTurn?: () => void }
type ActivityModel = { provider: string; model: string; reasoningEffort?: string }
type NativeAgent = Agent & {
  model?: { current(): ActivityModel | undefined; select(value: ActivityModel): void }
  cancel?(cause: { kind: 'parent' }, options: { keepInbox: boolean }): void
  inbox?: { remove(id: string): boolean }
  ctx: {
    tools: {
      restrict(filter: { allow: string[] }): () => void
      guard(check: (execution: { name: string; agent?: Agent }) => string | undefined): () => void
      register(tool: Record<string, unknown>, options: { when: (execution: { agent: Agent }) => boolean }): () => void
    }
    systemPrompt: {
      suppressRuntimeContext?(): () => void
      section(spec: { name: string; order: number; complete: true; interpolate: false; text: () => string }): () => void
    }
  }
}
type HostContext = ToolContext & {
  sessionController: {
    resolveAgent(sessionId: string): Promise<{ agent: NativeAgent } | { error: { code?: string } }>
    create(request: { sessionId: string }): Promise<{ sessionId: string }>
  }
  on(event: 'agent/inbox/claimed' | 'agent/inbox/discarded',
    listener: (payload: { agent: Agent; message: RelayMessage }) => void): () => void
  on(event: 'agent/disposed', listener: (payload: { agent: Agent }) => void): () => void
}

const verify = z.strictObject({ id: z.string().uuid() })
const decide = verify.extend({
  action: z.enum(['quiet', 'wait', 'speak', 'report']),
  text: z.string().trim().min(1).max(480).optional(),
})
const denied = '没有匹配的活动事件，或本轮授权已失效。'
const quiet = { action: 'quiet' } as const
// A failed observation handoff must not consume the Worker's right to decide
// on new evidence. Only an explicit model decision can mean intentional quiet.
const unavailable = { action: 'unavailable' } as const
const reminders = new Map([
  ['runtime-context', 'snapshot'], ['time-context', 'snapshot'], ['tmux-context', 'snapshot'],
  ['agent-instructions', 'instructions'], ['skill-catalog', 'catalog'], ['model-selection', 'notice'],
])

interface Job {
  id: string
  event: ActivityEvent
  messageId: string
  prompt: string
  judge?: Judge
  agent?: NativeAgent
  claimed?: boolean
  committed?: boolean
  verifying?: boolean
  uncertain?: boolean
  cancel: AbortController
  active: () => boolean
  finish: (result?: ActivityDecision) => void
}

// Keep the deny-by-default guard for the lifetime of the native Agent, even
// across a plugin reload or a manual reopen of an archived activity Session.
type Slot = { job?: Job }
const slots = new WeakMap<Agent, Slot>()

function eligible(job: Job | undefined, name: string) {
  if (!job?.claimed || !job.active() || job.verifying) return false
  if (name === 'kairos_activity') return true
  return name === 'kairos_verify' && !!job.judge
}

async function execute(agent: Agent, job: Job | undefined, name: string, raw: unknown, execution: Execution) {
  const refused = { ok: false, error: denied }
  if (!job?.committed || !eligible(job, name) || execution.agent !== agent || execution.signal?.aborted) return refused
  const { event } = job
  if (name === 'kairos_verify') {
    const input = verify.safeParse(raw)
    if (!input.success || input.data.id !== job.id || !job.judge || !event.goal || !event.frames?.length) return refused
    const judge = job.judge
    job.judge = undefined
    job.verifying = true
    job.uncertain = true
    const signal = AbortSignal.any([job.cancel.signal, event.signal, ...(execution.signal ? [execution.signal] : [])])
    // DSH logs image-bearing messages and tool outputs. Keep the frames in
    // memory at the stateless model boundary and return only a bounded reading.
    try {
      const readings = await judge.judge([{ id: 'current', condition: event.goal.condition }], event.frames.slice(-2), signal)
      const reading = readings.find(item => item.id === 'current')
      if (signal.aborted || !job.active()) return refused
      if (reading) {
        job.uncertain = reading.value !== 'yes'
        return { ok: true, value: reading.value, reason: reading.reason.slice(0, 240) }
      }
    } catch {
      if (signal.aborted || !job.active()) return refused
    } finally { job.verifying = false }
    return { ok: true, value: 'unknown' }
  }

  const input = decide.safeParse(raw)
  if (!input.success || input.data.id !== job.id) return refused
  const { action, text } = input.data
  if (action === 'wait' && event.kind !== 'observation') return refused
  if (action === 'quiet' || action === 'wait') {
    if (text !== undefined) return refused
  } else if (!text || (action === 'report') !== (event.kind === 'report')) return refused
  if (action === 'speak' && text && (job.uncertain || text.length > 140 || /[<>\r\n]/.test(text))) return refused
  job.finish(text ? { action, text } : { action })
  execution.concludeTurn?.()
  return { ok: true }
}

function secure(agent: NativeAgent) {
  const existing = slots.get(agent)
  if (existing) return existing
  const slot: Slot = {}
  const { tools, systemPrompt } = agent.ctx
  tools.restrict({ allow: [] })
  tools.guard(({ name, agent: caller }) => {
    if (caller !== agent || !slot.job?.committed || !eligible(slot.job, name)) return denied
  })
  systemPrompt.suppressRuntimeContext?.()
  systemPrompt.section({
    name: 'kairos-activity', order: 9999, complete: true, interpolate: false,
    text: () => slot.job?.claimed && slot.job.active() ? slot.job.prompt : promptText('activity-tools#inactive'),
  })
  for (const [name, schema, description] of [
    ['kairos_activity', decide, promptText('activity-tools#decide')],
    ['kairos_verify', verify, promptText('activity-tools#verify')],
  ] as const) {
    tools.register({
      name, description, parameters: z.toJSONSchema(schema, { io: 'input' }),
      output: { schema: { type: 'object', additionalProperties: true },
        render: (_args: unknown, result: unknown) => [{ type: 'text', text: JSON.stringify(result) }] },
      execute: (args: unknown, execution: Execution) => execute(agent, slot.job, name, args, execution),
    }, { when: ({ agent: caller }) => caller === agent && eligible(slot.job, name) })
  }
  slots.set(agent, slot)
  return slot
}

function observe(job: Job, message: RelayMessage, committed: boolean) {
  const source = message.source
  if (source?.form && reminders.get(source.kind) === source.form) return
  if (message.id !== job.messageId || source?.kind !== 'dsh-superagent' || source.form !== 'relay' ||
    !job.active() || (committed && !job.claimed)) return job.finish()
  if (committed) job.committed = true
  else job.claimed = true
}

/** One bounded native Session per run and grant. No ticket, shell permissions,
 * user RPC, delivery target, or access to the main Router's tool set. */
export class ActivityWorker {
  private ctx?: HostContext
  private readonly jobs = new Map<string, Job>()

  constructor(private readonly host: RuntimeLike, private readonly instructions: string, private readonly vision?: Judge) {}

  install(context: ToolContext) {
    if (this.ctx) throw new Error('活动 Worker 已安装')
    const ctx = this.ctx = context as HostContext
    const off = [
      ctx.on('agent/created', ({ agent }) => {
        if (/^kairos-activity-[0-9a-f]{32}$/.test(agent.id)) secure(agent as NativeAgent)
      }),
      ctx.on('agent/disposed', ({ agent }) => slots.get(agent)?.job?.finish()),
      ctx.on('agent/status', ({ agent, status }) => {
        const job = slots.get(agent)?.job
        if (status === 'idle' && job?.claimed) job.finish()
      }),
      ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        const job = slots.get(agent)?.job
        if (job) observe(job, message, false)
      }),
      ctx.on('agent/inbox/discarded', ({ agent, message }) => {
        const job = slots.get(agent)?.job
        if (job?.messageId === message.id) job.finish()
      }),
      ctx.on('session/event', (session, event) => {
        const job = this.jobs.get(session.id)
        if (!job || job.agent?.session !== session) return
        if (event.type === 'user/message' && event.data) observe(job, event.data, true)
        if ((event.type === 'turn/end' || event.type === 'turn/start') && job.claimed) job.finish()
      }),
    ]
    return () => {
      if (this.ctx !== ctx) return
      this.ctx = undefined
      for (const job of this.jobs.values()) job.finish()
      for (const dispose of off) dispose?.()
    }
  }

  async decide(event: ActivityEvent): Promise<ActivityDecision> {
    const interrupted = event.kind === 'observation' ? unavailable : quiet
    const ctx = this.ctx
    const { masterId, sessions } = this.host
    if (!ctx?.sessionController || !sessions?.promptedId || !event.runId || !this.instructions.trim()) return interrupted
    const key = JSON.stringify([masterId, event.epoch, event.runId])
    const sessionId = 'kairos-activity-' + createHash('sha256').update(key).digest('hex').slice(0, 32)
    // Reports supersede live decisions. Concurrent observations share a
    // Session in arrival order but keep their individual validity deadlines.
    while (true) {
      if (this.ctx !== ctx || event.signal.aborted) return interrupted
      try { if (!event.valid()) return interrupted } catch { return interrupted }
      const prior = this.jobs.get(sessionId)
      if (!prior) break
      if (prior.event.kind === 'report' || event.kind === 'milestone') return interrupted
      if (event.kind === 'report' || prior.event.kind === 'milestone' || !prior.active()) {
        prior.finish()
        break
      }
      const wait = AbortSignal.any([event.signal, prior.cancel.signal])
      await new Promise<void>(resume => wait.addEventListener('abort', () => resume(), { once: true }))
    }
    const id = randomUUID()
    const requestId = 'kairos-activity:' + id
    const result = Promise.withResolvers<ActivityDecision>()
    const abort = () => job.finish()
    const job: Job = {
      id, event, messageId: sessions.promptedId(requestId), cancel: new AbortController(),
      judge: event.kind === 'observation' && event.goal?.condition && event.frames?.length ? this.vision : undefined,
      prompt: [
        this.instructions,
        promptText('activity-tools#packet'),
        JSON.stringify({ id, kind: event.kind, packet: event.packet }),
      ].join('\n'),
      active: () => {
        if (this.jobs.get(sessionId) !== job || event.signal.aborted ||
          (job.agent && ctx.agents.get(sessionId) !== job.agent)) return false
        try { return event.valid() } catch { return false }
      },
      finish: decision => {
        if (this.jobs.get(sessionId) !== job) return
        this.jobs.delete(sessionId)
        event.signal.removeEventListener('abort', abort)
        const slot = job.agent && slots.get(job.agent)
        if (slot?.job === job) slot.job = undefined
        // A completed recheck that contradicted the trigger or could not
        // establish it is evidence, not a technical failure eligible for speech.
        const inconclusive = job.uncertain && !job.verifying
        result.resolve(decision ?? (inconclusive ? { action: 'wait' } : interrupted))
        job.cancel.abort()
        if (!decision && job.claimed) job.agent?.cancel?.({ kind: 'parent' }, { keepInbox: true })
        if (!job.claimed) job.agent?.inbox?.remove(job.messageId)
      },
    }
    this.jobs.set(sessionId, job)
    event.signal.addEventListener('abort', abort, { once: true })
    void this.send(ctx, sessionId, requestId, job).catch(() => job.finish())
    return result.promise
  }

  private async send(ctx: HostContext, sessionId: string, requestId: string, job: Job) {
    const controller = ctx.sessionController
    const authorize = () => { if (!job.active()) throw new Error(denied) }
    let resolved = await controller.resolveAgent(sessionId)
    let fresh = false
    if ('error' in resolved && resolved.error.code === 'session/not-found') {
      authorize()
      const created = await controller.create({ sessionId })
      if (created.sessionId !== sessionId) throw new Error(denied)
      fresh = true
      resolved = await controller.resolveAgent(sessionId)
    }
    if ('error' in resolved || resolved.agent.id !== sessionId || resolved.agent.session?.id !== sessionId) throw new Error(denied)
    job.agent = resolved.agent
    authorize()
    const slot = secure(job.agent)
    if (slot.job) throw new Error(denied)
    // A live cue has a short evidence window. Set only this new activity's
    // local selection, leaving the user's default and existing sessions intact.
    if (fresh) {
      const model = job.agent.model
      const current = model?.current()
      if (current && ['deepseek-account', 'deepseek-official'].includes(current.provider) && current.reasoningEffort !== 'off')
        model!.select({ ...current, reasoningEffort: 'off' })
    }
    slot.job = job
    const envelope = JSON.stringify({ kind: 'kairos_activity', id: job.id })
    await this.host.sessions.prompt(sessionId, requestId, envelope, 'queue', authorize)
  }
}
