import type { z } from 'zod'

/** Structural copies of the upstream Source contracts, so this bundle never imports upstream at runtime. */

export interface Localized { zh: string; en: string }
export type Text = string | Localized

interface FieldBase { key: string; label: Localized; hint?: Localized; advanced?: true }

export type FieldSpec =
  | FieldBase & { type: 'switch' }
  | FieldBase & { type: 'select'; options: { value: string; label: Localized }[] }
  | FieldBase & { type: 'number'; min: number; max: number }
  | FieldBase & { type: 'text'; pattern?: string; readonly?: boolean; choose?: Localized }
  | FieldBase & { type: 'fact'; settings?: 'deployment' }
  | FieldBase & { type: 'rows'; columns: ({ key: string; label: Localized; type: 'text'; pattern?: string; optional?: boolean; choose?: Localized; refresh?: Localized } | { key: string; label: Localized; type: 'select'; options: { value: string; label: Localized }[] })[] }

export interface AdmissionRowView {
  id: string
  label: Localized | string
  note: Localized
  cells: { listedUnaddressed: boolean; unlistedAddressed: boolean; unlistedUnaddressed: boolean }
}

export interface PolicyShape extends Record<string, unknown> {
  allowed: { id: string; name?: string }[]
}

export interface SourcePolicyPart {
  schema: z.ZodType<PolicyShape>
  fields: FieldSpec[]
  explicit: Localized
  unnamed?: { person: Localized; bot: Localized }
  rows?(config: Record<string, unknown>): AdmissionRowView[]
}

export interface ChannelLink { url: string; label: Localized; triggerId?: string }

export interface OutboundAttachment {
  /** Absolute path of a deliverable produced by a Worker; the Channel decides how to send it. */
  path: string
  name: string
}

export interface OutboundMessage {
  id: string
  channel: { source: string; thread: string; address: Record<string, string> }
  text: string
  kind: 'acknowledgement' | 'reply' | 'notice'
  ticketId?: string
  /** Deliverable files accompanying a finished Ticket; not used by the local file Outbox. */
  attachments?: OutboundAttachment[]
}

export interface SourceChannel<C> {
  allowed?(address: Record<string, string>, config: C): boolean
  send(host: { commands: unknown }, message: OutboundMessage, receipt?: (status: string, messageIds?: string[]) => void): Promise<'sent' | 'gone'>
  link(address: Record<string, string>, links: { repository?: string; feishu?: unknown }): ChannelLink
}

export interface ThreadFact { label?: Text; value: Text; problem?: true }

export interface ThreadDescription {
  label?: string
  url?: string
  facts?: Record<string, ThreadFact | null>
}

export interface TriggerLike {
  id: string
  source: string
  threads: { source: string; id: string }[]
  actor: { source: string; id: string }
  human: boolean
  addressed?: 'mention' | 'direct'
  at: string
  text: string
  channel?: { source: string; thread: string; address: Record<string, string> }
  url?: string
  meta: Record<string, unknown>
}

export type ScopeResult = { listened: true; observed: boolean; row?: string } | { listened: false; reason: string }

export interface SourceContextLike {
  deployment: { stateDir: string; configDir?: string }
  ready: Promise<void>
  configured(): boolean
  config<C extends Record<string, unknown>>(kind: string): C | undefined
  receive(trigger: TriggerLike): 'stored' | 'duplicate' | 'filtered' | Promise<'stored' | 'duplicate' | 'filtered'>
  state: {
    get<V>(key: string): V | undefined
    set<V>(key: string, value: V | undefined): void
    keys(prefix: string): string[]
  }
  threads: {
    get(key: string): unknown
    describe(key: string, description: ThreadDescription): void
  }
  tickets: {
    get(id: string): unknown
    /** Open tickets, newest first. */
    open(): unknown[]
  }
  triggers: {
    get(id: string): unknown
    latest(thread: string): unknown
  }
  notify(message: OutboundMessage): void
  report(entry: string, health: { state: 'starting' | 'ready' | 'paused' | 'error'; detail: string }): void
}

export interface SourceKindLike<C extends Record<string, unknown> = Record<string, unknown>> {
  kind: string
  title: Localized
  description: Localized
  facts?(deployment: { stateDir: string } | undefined): Record<string, Localized | string>
  schema: z.ZodType<C>
  fields: FieldSpec[]
  health: string[]
  scope?(input: { meta: Record<string, unknown> }, config: C): ScopeResult
  channel?: SourceChannel<C>
  policy?: SourcePolicyPart
}

export interface SessionsLike {
  promptedId?(requestId: string): string
  prompt(
    sessionId: string,
    requestId: string,
    text: string,
    mode: 'queue' | 'steer' | { inject: string },
    authorize?: () => void,
    accepted?: () => void,
  ): Promise<void>
}

export interface CalibrationSection {
  id: string
  version: string
  roles?: readonly ('orchestrator' | 'worker')[]
  text: string
}

export type CalibrationProvider = (context: {
  sessionId: string
  role: 'orchestrator' | 'worker'
  ticketId?: string
}) => CalibrationSection | undefined

export type HarnessTelemetryEvent =
  | {
    type: 'session.turn'
    sessionId: string
    role: 'orchestrator' | 'worker'
    calibrationVersions: Record<string, string>
    event: unknown
    at: string
  }
  | {
    type: 'outbox.settled'
    messageId: string
    source: string
    thread: string
    status: string
    ticketId?: string
    at: string
  }
  | {
    type: 'engine.event'
    event: unknown
    at: string
  }

export interface RuntimeLike {
  masterId: string
  sessions: SessionsLike
  outbox?: { withdraw(id: string): void; status?(id: string): string | undefined }
  sources: { register<C extends Record<string, unknown>>(kind: SourceKindLike<C>): () => void }
  context(kind: { kind: string; health: readonly string[] }): SourceContextLike
  calibration?: {
    register(provider: CalibrationProvider): () => void
    notifyChanged(version: string, summary: string): void
  }
  telemetry?: {
    subscribe(listener: (event: HarnessTelemetryEvent) => void): () => void
  }
  harnessPrompts?: {
    current(): unknown
    proposePolicyUpdate(patch: {
      reason: string
      baseRevision?: number
      communication?: string
      scope?: string
      delivery?: string
      skills?: Record<string, string>
    }): Promise<{ applied: boolean; revision: number; effect: 'next-request' }>
  }
}

export interface RelayMessage {
  id: string
  source: { kind: string; form?: string }
  content?: readonly { type: string; text?: string }[]
}

interface AgentLike {
  id: string
  session?: { id: string }
  ctx: { tools: { register(definition: Record<string, unknown>): () => void } }
}

export interface ToolContext {
  on(event: 'agent/created', listener: (payload: { agent: AgentLike }) => void): (() => void) | void
  on(event: 'agent/status', listener: (payload: { agent: AgentLike; status: string }) => void): (() => void) | void
  on(event: 'session/event', listener: (session: { id: string }, event: {
    type: string
    data?: RelayMessage
  }) => void): (() => void) | void
  agents: { get(id: string): AgentLike | undefined }
}
