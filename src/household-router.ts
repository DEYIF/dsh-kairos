import { z } from 'zod'
import { definitionSchema, goalSchema } from './agreements.ts'
import type { RuntimeLike } from './contracts.ts'
import type { RelayMessage } from './contracts.ts'
import { intentDecision } from './run-plan.ts'
import { promptText } from './prompt-text.ts'
import { styleDecision } from './study/style-agent.ts'
import type { ToolContext } from './contracts.ts'

// Keep the model's patch sparse: a revision must not fill in unspecified defaults.
// The Home executor resolves provenance, delivery, and the authoritative definition.
const d = definitionSchema.shape
const patch = z.strictObject({
  title: d.title, subject: d.subject, startWhen: d.startWhen, finishWhen: d.finishWhen.removeDefault(),
  durationSeconds: d.durationSeconds.removeDefault(), clock: d.clock.removeDefault(), activity: d.activity,
  goals: z.array(goalSchema.extend({
    notify: z.boolean().default(false).describe(promptText('household-tools#notify')),
  })).max(8),
  assistance: d.assistance.removeDefault(), recurring: d.recurring.removeDefault(),
}).partial()
const decision = z.strictObject({
  id: z.string().uuid(),
  action: z.enum(['reply', 'announce', 'create', 'revise', 'quiet', 'suggest', 'search', 'expand', 'delegate', 'preference']),
  text: z.string().trim().min(1).max(4000).optional(),
  target: z.string().regex(/^A[1-9]\d*$/).optional(),
  definition: patch.optional(),
  references: z.array(z.string().regex(/^[PS][1-9]\d*$/)).max(8).optional(),
  queries: z.array(z.string().trim().min(1).max(80)).min(1).max(4).optional(),
  relatedTo: z.string().regex(/^[PSAM][1-9]\d*$/).optional(),
})
export type HouseholdDecision = z.infer<typeof decision>
export interface HouseholdRequest {
  id: string
  packet: () => unknown
  valid: () => boolean
  handle: (input: HouseholdDecision) => unknown
  finish: (reason: 'done' | 'timeout' | 'failed' | 'mixed') => void
}

interface ProposalRequest extends Omit<HouseholdRequest, 'handle'> {
  tool?: 'kairos_run' | 'kairos_study_style'
  instructions: string
  signal: AbortSignal
  handle: (proposal: unknown) => void
}
type Request = HouseholdRequest | ProposalRequest
function toolFor(request: Request) {
  return 'instructions' in request ? request.tool ?? 'kairos_run' : 'kairos_home'
}

function packetInstructions(request: Request) {
  if (!('instructions' in request)) return promptText('household-tools#packet')
  return promptText(request.tool === 'kairos_study_style' ? 'household-tools#style-call' : 'household-tools#intent')
}

type Agent = NonNullable<ReturnType<ToolContext['agents']['get']>>
type Execution = { agent?: Agent; signal?: AbortSignal; concludeTurn?: () => void }
type Tools = Agent['ctx']['tools'] & {
  guard: (check: (execution: { name: string; agent?: Agent }) => string | undefined) => () => void
  register: (definition: Record<string, unknown>, options: { when: (context: { agent: Agent }) => boolean }) => () => void
}
type InboxEvents = {
  on(event: 'agent/inbox/claimed' | 'agent/inbox/discarded',
    listener: (payload: { agent: Agent; message: RelayMessage }) => void): () => void
  on(event: 'agent/disposed', listener: (payload: { agent: Agent }) => void): () => void
}
interface Pending {
  request: Request
  unsubscribe?: () => void
  messageId: string
  timer: NodeJS.Timeout
  expires: number
  admission: PromiseWithResolvers<void>
  searches: number
  claimed: boolean
  committed: boolean
  done: boolean
}

const timeout = 100_000
const completedTurn = z.object({ reason: z.object({ kind: z.literal('completed') }) })
const denied = '本轮没有有效的家庭请求'
// DSH 0.2.2 admits these loop-owned reminders as user/message alongside the
// actual inbox batch. They are neither new requests nor evidence of authority.
const reminders = new Map([
  ['runtime-context', 'snapshot'], ['time-context', 'snapshot'], ['tmux-context', 'snapshot'],
  ['agent-instructions', 'instructions'], ['skill-catalog', 'catalog'], ['model-selection', 'notice'],
])

/** One scoped master turn at a time. Assistant text and Worker telemetry are never decisions. */
export class HouseholdRouter {
  private pending?: Pending
  private waiting?: { wake: () => void; cancel: () => void }
  private readonly publicTurns = new Set<PromiseWithResolvers<void>>()
  private agent?: Agent
  private installed = false
  private other = false
  private guarded = false

  constructor(private readonly host: RuntimeLike, private readonly policy: string) {}

  get active() { return !!this.pending || !!this.waiting }
  get ready() { return this.installed && !!this.agent && !!this.host.calibration && !!this.host.sessions?.promptedId }

  // A cancelled proposal can leave the master under its private tool guard until
  // DSH ends that turn. Do not steer a public ticket into it.
  async whenUnrestricted(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    while (this.pending || this.guarded) {
      const slot = Promise.withResolvers<void>()
      const cancel = () => slot.reject(signal.reason)
      this.publicTurns.add(slot)
      signal.addEventListener('abort', cancel, { once: true })
      try { await slot.promise } finally {
        signal.removeEventListener('abort', cancel)
        this.publicTurns.delete(slot)
      }
      signal.throwIfAborted()
    }
  }

  private wake() {
    if (this.guarded || this.pending) return
    for (const slot of this.publicTurns) slot.resolve()
    this.waiting?.wake()
  }

  private finish(job: Pending, reason: Parameters<HouseholdRequest['finish']>[0]) {
    if (job !== this.pending) return
    this.pending = undefined
    clearTimeout(job.timer)
    job.unsubscribe?.()
    if (job.done) job.admission.resolve()
    else job.admission.reject(new Error(denied))
    // Home performs its side effect in handle(). Plans and drafts remain
    // candidates until the isolated turn has actually completed.
    job.request.finish(job.done && !('instructions' in job.request) ? 'done' : reason)
    this.wake()
  }

  private authorized(job: Pending) {
    if (this.pending !== job || job.done || Date.now() >= job.expires) return false
    try { return job.request.valid() } catch { return false }
  }

  // Reserve one extra proposal when another private turn is in progress.
  // Never enqueue two envelopes in one batch.
  private waitForTurn(request: ProposalRequest): Promise<void> {
    const result = Promise.withResolvers<void>()
    const deadline = Date.now() + 15_000
    const release = () => {
      this.waiting = undefined
      clearInterval(check)
      request.signal.removeEventListener('abort', cancel)
    }
    const cancel = () => {
      if (this.waiting !== slot) return
      release()
      request.finish(Date.now() >= deadline ? 'timeout' : 'failed')
      result.reject(new Error(denied))
    }
    const validate = () => {
      try {
        if (!request.signal.aborted && Date.now() < deadline && request.valid()) return true
      } catch { /* grant or activity is no longer available */ }
      cancel()
      return false
    }
    const slot = { cancel, wake: () => {
      // Let the previous caller commit its changes before rechecking the snapshot.
      setImmediate(() => {
        if (this.waiting !== slot || this.pending || this.guarded || !validate()) return
        release()
        result.resolve(this.submit(request))
      })
    } }
    // Admission is event-driven. The slow watchdog only observes revocation
    // when an occupied master stops producing events.
    const check = setInterval(validate, 1500)
    check.unref?.()
    this.waiting = slot
    request.signal.addEventListener('abort', cancel, { once: true })
    validate()
    return result.promise
  }

  async submit(request: Request): Promise<void> {
    const { sessions, masterId } = this.host
    if (!this.installed || !this.agent || this.waiting || !sessions.promptedId ||
      !this.host.calibration || !z.string().uuid().safeParse(request.id).success) {
      request.finish('failed')
      throw new Error(denied)
    }
    if (this.pending || this.guarded) {
      if ('instructions' in request) return this.waitForTurn(request)
      request.finish('failed')
      throw new Error(denied)
    }
    const kind = toolFor(request)
    const key = kind.replace('_', '-') + ':' + request.id
    const job: Pending = {
      request, messageId: sessions.promptedId(key), admission: Promise.withResolvers<void>(),
      expires: Date.now() + timeout, timer: setTimeout(() => this.finish(job, 'timeout'), timeout),
      claimed: false, committed: false, searches: 0, done: false,
    }
    job.timer.unref?.()
    this.pending = job
    if ('signal' in request) {
      const cancel = () => this.finish(job, 'failed')
      request.signal.addEventListener('abort', cancel, { once: true })
      job.unsubscribe = () => request.signal.removeEventListener('abort', cancel)
    }
    const authorize = () => { if (!this.authorized(job)) throw new Error(denied) }
    // Enqueue only the opaque envelope. Household history is scoped by the
    // calibration provider, not copied into every subsequent user message.
    const envelope = JSON.stringify({ kind, id: request.id,
      instruction: promptText('household-tools#envelope', { kind }) })
    try {
      authorize()
      void sessions.prompt(masterId, key, envelope, 'queue', authorize)
        .then(job.admission.resolve, () => this.finish(job, 'failed'))
    } catch { this.finish(job, 'failed') }
    return job.admission.promise
  }

  private end(completed = false) {
    const job = this.pending
    this.other = this.guarded = false
    if (job?.claimed) this.finish(job, completed && job.done && Date.now() < job.expires ? 'done' : 'failed')
    else if (!job) this.wake()
  }

  private message(message: RelayMessage, committed: boolean) {
    const source = message.source
    if (source?.form && reminders.get(source.kind) === source.form) return
    const job = this.pending
    const own = job && message.id === job.messageId && message.source?.kind === 'dsh-superagent' &&
      message.source.form === 'relay'
    if (!own) this.other = true
    if (!job) return
    if (own && committed && job.claimed) job.committed = true
    if (own && !committed) job.claimed = true
    if (job.claimed && this.other) this.finish(job, 'mixed')
  }

  private execute(agent: Agent, name: string, raw: unknown, execution: Execution) {
    const job = this.pending
    if (!job?.committed || !this.guarded || this.other || this.agent !== agent ||
      (execution.agent && execution.agent !== agent) || execution.signal?.aborted ||
      name !== toolFor(job.request) || !this.authorized(job)) return { ok: false, error: denied }
    let search = false
    try {
      const request = job.request
      if ('instructions' in request) {
        const schema = request.tool === 'kairos_study_style' ? styleDecision : intentDecision
        const result = schema.safeParse(raw)
        if (!result.success || result.data.id !== request.id) return { ok: false, error: denied }
        request.handle('patch' in result.data ? result.data.patch : result.data.plan)
      } else {
        const result = decision.safeParse(raw)
        if (!result.success || result.data.id !== request.id) return { ok: false, error: denied }
        const input = result.data
        search = input.action === 'search' || input.action === 'expand'
        if (search && (job.searches >= 2 || (input.action === 'expand' ? !input.relatedTo : !input.text && !input.queries)))
          return { ok: false, error: promptText('household-tools#exhausted') }
        if (search) job.searches++
        request.handle(input)
      }
    } catch {
      this.finish(job, 'failed')
      return { ok: false, error: promptText('household-tools#failed') }
    }
    if (!search) {
      job.done = true
      execution.concludeTurn?.()
    }
    return { ok: true }
  }

  install(ctx: ToolContext): () => void {
    if (this.installed) throw new Error('家庭 Router 已安装')
    this.installed = true
    const { masterId } = this.host
    const inbox = ctx as unknown as InboxEvents
    const scoped: (() => void)[] = []
    const detach = () => {
      this.agent = undefined
      for (const slot of this.publicTurns) slot.reject(new Error(denied))
      this.waiting?.cancel()
      if (this.pending) this.finish(this.pending, 'failed')
      this.end()
      for (const off of scoped.splice(0)) off()
    }
    const attach = (agent?: Agent) => {
      if (!agent || agent.id !== masterId || agent === this.agent) return
      if (this.agent) detach()
      const tools = agent.ctx.tools as Tools
      if (!tools.guard || !this.host.calibration) return
      this.agent = agent
      const definitions = [
        { name: 'kairos_run', schema: intentDecision, description: promptText('household-tools#run') },
        { name: 'kairos_home', schema: decision, description: promptText('household-tools#home') },
        { name: 'kairos_study_style', schema: styleDecision, description: promptText('household-tools#style') },
      ]
      scoped.push(tools.guard(({ name, agent: caller }) => {
        if (definitions.some(tool => tool.name === name)) {
          if (!this.guarded || this.other || !this.pending?.committed || !this.authorized(this.pending) ||
            name !== toolFor(this.pending.request) ||
            (caller && caller !== agent)) return denied
        } else if (this.guarded) return '本轮只允许当前信封指定的工具'
        return undefined
      }))
      for (const { name, description, schema } of definitions) scoped.push(tools.register({
        name, description, parameters: z.toJSONSchema(schema, { io: 'input' }),
        output: { schema: { type: 'object', additionalProperties: true },
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }] },
        execute: async (args: unknown, execution: Execution) => this.execute(agent, name, args, execution),
      }, {
        // The native engine resolves tool visibility after claiming the inbox
        // and before assembling the system prompt. Other turns keep their tools.
        when: ({ agent: caller }) => caller === agent && !this.other &&
          !!this.pending?.claimed && name === toolFor(this.pending.request) && this.authorized(this.pending),
      }))
    }
    const off = [
      ctx.on('agent/created', ({ agent }) => attach(agent)),
      inbox.on('agent/disposed', ({ agent }) => { if (agent === this.agent) detach() }),
      ctx.on('agent/status', ({ agent, status }) => { if (agent === this.agent && status === 'idle') this.end() }),
      // DSH claims the batch before system prompt assembly; user/message commits
      // after admission. Require both the right batch and a committed relay.
      inbox.on('agent/inbox/claimed', ({ agent, message }) => {
        if (agent === this.agent) this.message(message, false)
      }),
      inbox.on('agent/inbox/discarded', ({ agent, message }) => {
        const job = this.pending
        if (agent === this.agent && job?.messageId === message.id) this.finish(job, 'failed')
      }),
      ctx.on('session/event', (session, event) => {
        if (session.id !== masterId || this.agent?.session !== session) return
        if (event.type === 'turn/start') this.end()
        // DSH emits turn/end on cancellation and tool/model errors too. A tool
        // invocation alone is insufficient evidence of a completed decision.
        if (event.type === 'turn/end') this.end(completedTurn.safeParse(event.data).success)
        if (event.type === 'user/message' && event.data) this.message(event.data, true)
      }),
      this.host.calibration?.register(({ role, sessionId }) => {
        const job = this.pending
        if (!job?.claimed || this.other || role !== 'orchestrator' || sessionId !== masterId || !this.authorized(job)) return
        this.guarded = true
        const request = job.request
        // HarnessBridge treats every request on this channel as private.
        return { id: 'kairos-home', roles: ['orchestrator'], version: '1', text: [
          'instructions' in request ? request.instructions : this.policy,
          packetInstructions(request),
          JSON.stringify({ id: request.id, packet: request.packet() }),
        ].join('\n') }
      }),
    ]
    let current: Agent | undefined
    try { current = ctx.agents.get(masterId) } catch { /* agent/created will attach the master */ }
    attach(current)
    return () => {
      if (!this.installed) return
      this.installed = false
      for (const dispose of off) dispose?.()
      detach()
    }
  }
}
