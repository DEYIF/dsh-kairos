import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { KeyValueState } from './data.ts'
import type { Observation, ObservationStore } from './observations.ts'
import type { OutboundMessage, RuntimeLike } from './contracts.ts'
import { emitNativeObservation, type NativeObservationObserver } from './sense-service.ts'
import { observationSourceTime, sourceTimeInstruction, sourceTimestamp } from './source-time.ts'

/**
 * The duplex voice front end (`dsh-duet` + the `kairos-duet-adapter` bridge) hands every spoken sentence to Kairos.
 *
 * Kairos treats a transcript as evidence first, then as a request: it writes one Observation so later Events and Facts
 * can cite it, and only then wakes the Router through `Sessions.prompt`, exactly like the chat inbox does. The Router
 * decides what memory to write and what to say back, and its reply travels out through the duet Channel.
 */
export const DUET_KIND = 'duet'
export const DUET_THREAD = 'duet:local'

const SEEN_PREFIX = 'kairos-voice:seen:'
const MAX_TEXT = 8_000
const capturedRequest = /^utt-cap-([1-9]\d{12})-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

interface SeenUtterance {
  observationId: string
  queued: boolean
}

/** One reply the Router wants spoken through the duplex Channel. */
export interface DuetUtteranceInput {
  text: string
  /** Stable id for retries; the adapter forwards `duet.agent.request.request_id`. */
  requestId?: string
  at?: string
}

export type DuetUtteranceStatus = 'accepted' | 'duplicate' | 'ignored'

export interface DuetUtteranceResult {
  status: DuetUtteranceStatus
  requestId: string
  observationId?: string
}

export interface DuetVoice {
  /** Synchronous confirmation for the duplex host: evidence is durable before `received: true` is returned. */
  accept(input: DuetUtteranceInput): DuetUtteranceResult
  /** Transcript in: record evidence, then hand the sentence to the Router. */
  utterance(input: DuetUtteranceInput): Promise<DuetUtteranceResult>
  recoverPending(signal: AbortSignal): Promise<void>
  /** Reply out: queue one sentence on the duet Channel so the browser speaks it. */
  say(text: string): { ok: boolean; error?: string }
}

export interface DuetVoiceDeps {
  host: RuntimeLike
  observations: ObservationStore
  dataDir: string
  state: KeyValueState & { transaction?<T>(work: () => T): T }
  timeZone?: string
  /** Delivers an OutboundMessage through the duet Channel; omitted when no Kairos Source can reach it. */
  notify?(message: OutboundMessage): void
  now?(): Date
  onObservation?: NativeObservationObserver
}

function safeId(value: string, fallback: string): string {
  const cleaned = value.trim().replace(/[^A-Za-z0-9._:-]/g, '-')
  return cleaned.length === 0 ? fallback : cleaned.slice(0, 120)
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-')
}

/**
 * The Router sees this text, not the raw transcript: it must know that (a) a human spoke, (b) the evidence id to cite,
 * and (c) that replies are spoken, not typed.
 */
function routerPrompt(observation: Observation, timeZone?: string): string {
  const observationId = observation.id
  const origin = { kind: 'observation', id: observationId, capturedAt: observationSourceTime(observation) ?? null }
  return [
    '【语音前台转述】用户对着麦克风说了一句话，以下 text 是自动转写，可能有个别错字。',
    sourceTimeInstruction(timeZone),
    JSON.stringify({ text: observation.transcript ?? observation.summary, observationId, origin }),
    '',
    `这句话已经登记为 Observation（id=${observationId}）。请按 Kairos 的规则处理：`,
    '1. 能长期复用的内容（需求、日程、偏好、笔记）用 kairos_memory_apply 写入 Event 和 services；在 observationIds 里带上这个 id。不要使用裸 Fact 工具。',
    '2. 需要产出材料或到点交付的事，也通过 kairos_memory_apply 的 service 设置 delivery="ticket"；只需提醒的用 delivery="notify"。',
    '3. 写记忆时把 service 的 channels 设为 [{"source":"duet","thread":"duet:local","address":{}}]，这样到点提醒和完工结果会自动从这个语音通道播出来。',
    '4. 要对用户说话时调用 kairos_duet_say，一到两句口语即可，不要朗读整段文字；不需要回应就不说。',
    '5. 转写不确定时先问一句，不要猜；不要声称已经完成还没做的事。',
  ].join('\n')
}

/** Records the transcript as an Observation and wakes the Router. Never throws for client errors. */
export function createDuetVoice(deps: DuetVoiceDeps): DuetVoice {
  const now = deps.now ?? (() => new Date())
  const voiceDir = join(deps.dataDir, 'voice')
  const pending = new Set<string>()

  async function queue(seenKey: string, requestId: string, observation: Observation): Promise<void> {
    if (pending.has(seenKey)) return
    pending.add(seenKey)
    try {
      emitNativeObservation(deps.onObservation, observation, {
        source: 'duet', deviceId: DUET_KIND, externalId: requestId, mode: 'addressed_to_agent',
      })
      await deps.host.sessions.prompt(deps.host.masterId, requestId, routerPrompt(observation, deps.timeZone), 'queue')
      deps.state.set<SeenUtterance>(seenKey, { observationId: observation.id, queued: true })
    } catch {
      // Retry the same Router request ID so acknowledgement loss cannot duplicate the prompt.
    } finally {
      pending.delete(seenKey)
    }
  }

  /**
   * The duplex host expects a synchronous confirmation for `duet.agent.request`, so everything that must be true before
   * we answer runs here: the artifact, the Observation, and the dedupe key. A retry after queue failure reuses the same evidence.
   */
  function accept(input: DuetUtteranceInput): DuetUtteranceResult {
    const text = typeof input.text === 'string' ? input.text.trim().slice(0, MAX_TEXT) : ''
    const requestId = safeId(input.requestId ?? `duet-${now().getTime()}`, `duet-${now().getTime()}`)
    if (text.length === 0) return { status: 'ignored', requestId }

    const seenKey = `${SEEN_PREFIX}${requestId}`
    const seen = deps.state.get<string | SeenUtterance>(seenKey)
    if (typeof seen === 'string') return { status: 'duplicate', requestId, observationId: seen }
    if (seen?.queued || (seen !== undefined && pending.has(seenKey))) {
      return { status: 'duplicate', requestId, observationId: seen.observationId }
    }

    if (seen) {
      const observation = deps.observations.get(seen.observationId)
      if (observation?.device !== DUET_KIND || observation.trigger !== 'voice') {
        // An acknowledged request cannot recreate removed evidence.
        return { status: 'duplicate', requestId, observationId: seen.observationId }
      }
      void queue(seenKey, requestId, observation)
      return { status: 'accepted', requestId, observationId: seen.observationId }
    }

    try {
      const gatewayTime = capturedRequest.exec(requestId)?.[1]
      const capturedAt = sourceTimestamp(input.at) ?? (gatewayTime === undefined ? undefined : new Date(Number(gatewayTime)).toISOString())
      const recordedAt = now()
      const artifactPath = join(voiceDir, `${stamp(recordedAt)}-${requestId}.txt`)
      mkdirSync(voiceDir, { recursive: true })
      writeFileSync(artifactPath, `${text}\n`, 'utf8')
      const record = () => {
        const observation = deps.observations.record({
          modality: 'audio',
          capturedAt,
          device: 'duet',
          trigger: 'voice',
          sessionId: `duet-${(capturedAt ?? recordedAt.toISOString()).slice(0, 10)}`,
          summary: text,
          transcript: text,
          artifactPath,
          artifactBytes: Buffer.byteLength(text, 'utf8'),
          contentType: 'text/plain; charset=utf-8',
          tags: ['duet', 'voice'],
        }, recordedAt)
        deps.state.set<SeenUtterance>(seenKey, { observationId: observation.id, queued: false })
        return observation
      }
      const observation = deps.state.transaction ? deps.state.transaction(record) : record()
      void queue(seenKey, requestId, observation)
      return { status: 'accepted', requestId, observationId: observation.id }
    } catch {
      return { status: 'ignored', requestId }
    }
  }

  return {
    accept,

    /** Synchronous from the host's point of view: evidence is durable before `received: true` leaves the process. */
    async utterance(input) {
      return accept(input)
    },

    async recoverPending(signal) {
      for (const key of deps.state.keys(SEEN_PREFIX)) {
        if (signal.aborted) return
        if (pending.has(key)) continue
        const seen = deps.state.get<string | SeenUtterance>(key)
        if (typeof seen !== 'object' || seen?.queued !== false) continue
        const observation = deps.observations.get(seen.observationId)
        if (observation?.device !== DUET_KIND || observation.trigger !== 'voice') continue
        await queue(key, key.slice(SEEN_PREFIX.length), observation)
      }
    },

    say(text) {
      const trimmed = typeof text === 'string' ? text.trim() : ''
      if (trimmed.length === 0) return { ok: false, error: '文本为空' }
      if (deps.notify === undefined) return { ok: false, error: 'duet 播报通道未就绪' }
      try {
        deps.notify({
          id: `kairos-voice-say:${now().toISOString()}:${Math.floor(now().getTime() % 1000)}`,
          channel: { source: DUET_KIND, thread: DUET_THREAD, address: {} },
          text: trimmed.slice(0, 600),
          kind: 'reply',
        })
      } catch (error) {
        return { ok: false, error: String(error) }
      }
      return { ok: true }
    },
  }
}

const duetSaySchema = z.object({
  text: z.string().min(1).max(600).describe('要朗读给用户的一句话，口语、简短；不要朗读整段材料'),
}).strict()

interface AgentLike {
  id: string
  ctx: { tools: { register(definition: Record<string, unknown>): () => void } }
}

interface ToolContext {
  on(event: 'agent/created', listener: (payload: { agent: AgentLike }) => void): (() => void) | void
  agents: { get(id: string): AgentLike | undefined }
}

/** Registers `kairos_duet_say` on the Router agent, so the Router can answer through the voice front end. */
export function registerDuetTools(ctx: ToolContext, host: RuntimeLike, voice: DuetVoice): () => void {
  const disposers: (() => void)[] = []
  const seen = new Set<string>()
  const install = (agent: AgentLike | undefined): void => {
    if (!agent || agent.id !== host.masterId || seen.has(agent.id)) return
    seen.add(agent.id)
    disposers.push(agent.ctx.tools.register({
      name: 'kairos_duet_say',
      description: '把一句话用全双工语音前台朗读给用户。用户是通过语音和你说话的，需要回应、确认或播报结果时调用；一到两句口语即可。它只输出声音，不写记忆、不改变事实或 Ticket。',
      parameters: z.toJSONSchema(duetSaySchema) as Record<string, unknown>,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: (args: unknown) => {
        const input = duetSaySchema.parse(args)
        const result = voice.say(input.text)
        return result.ok ? { ok: true, message: '已经交给语音前台朗读' } : { ok: false, error: result.error }
      },
    }))
  }
  const off = ctx.on('agent/created', ({ agent }) => install(agent))
  try {
    install(ctx.agents.get(host.masterId))
  } catch {
    // The master agent may not exist yet; `agent/created` installs the tool when it does.
  }
  return () => {
    if (typeof off === 'function') off()
    for (const dispose of disposers) dispose()
  }
}
