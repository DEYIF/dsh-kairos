import { promptText } from './prompt-text.ts'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Grant } from './agreements.ts'

// The native DSH Session Controller owns both the inbox and the durable log.
// Keep this surface narrow so the mobile service never needs a DSH credential.
interface HomeAgent {
  id: string
  status: 'idle' | 'running'
  inbox: { nextTurn: readonly unknown[]; nextStep: readonly unknown[] }
  ctx: {
    tools: {
      restrict(filter: { allow: string[] }): () => void
      guard(check: () => string): () => void
    }
    systemPrompt: {
      suppressRuntimeContext?(): () => void
      section(section: { name: string; order: number; complete: true; interpolate: false; text: string }): () => void
    }
  }
}
interface ChatEvent {
  type: string
  time: number
  surfaceOp?: unknown
  data: unknown
}
export interface HomeController {
  create(request: { sessionId: string }): Promise<{ sessionId: string }>
  resolveAgent(id: string): Promise<{ agent: HomeAgent } | { error: unknown }>
  prompt(request: {
    sessionId: string; requestId: string; mode: 'queue'; content: { type: 'text'; text: string }[]
  }, signal: AbortSignal): Promise<{ accepted: true }>
  follow(request: {
    address: { kind: 'session'; sessionId: string }; maxMessages: number
  }, signal: AbortSignal): AsyncIterable<
    { type: 'snapshot'; header: { id: string }; records: readonly { type: 'event'; event: ChatEvent }[] }
    | { type: 'event' | 'assistant-stream' }
  >
}

export const chatInput = z.object({
  epoch: z.number().int().positive(),
  text: z.string().trim().min(1).max(4000),
  context: z.string().max(12000).optional(),
}).strict()


interface HomeMessage {
  role: 'user' | 'assistant'
  text: string
  at: number
  proposal?: string
}

const rpcPrefix = 'kairos-home-'
const installed = new WeakSet<HomeAgent>()
const opening = new WeakMap<HomeController, Map<string, Promise<HomeAgent>>>()
const record = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {}

function textOf(message: unknown) {
  const parts = record(message).content
  return Array.isArray(parts) ? parts.filter(p => p?.type === 'text' && typeof p.text === 'string')
    .map(p => p.text as string).join('').trim() : ''
}

function question(message: unknown) {
  const source = record(record(message).source)
  if (source.kind !== 'user' || typeof source.rpcId !== 'string' || !source.rpcId.startsWith(rpcPrefix)) return
  try {
    const input = JSON.parse(textOf(message))
    if (typeof input?.text === 'string' && input.text.trim()) return input.text as string
  } catch { /* Never render an undecodable envelope, which may contain private context. */ }
}

function answer(text: string, at: number): HomeMessage {
  const message: HomeMessage = { role: 'assistant', text, at }
  try {
    const reply = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/gi, ''))
    if (typeof reply?.text === 'string' && reply.text.trim()) message.text = reply.text.trim()
    const proposal = typeof reply?.proposal === 'string' ? reply.proposal.trim() : ''
    if (proposal && proposal.length <= 500) {
      message.proposal = proposal
      message.text = '我拟了一条约定，确认后才会生效。'
    }
  } catch { /* A plain text reply remains readable and never enables any operation. */ }
  return message
}

function project(records: readonly { event: ChatEvent }[]) {
  const messages: HomeMessage[] = []
  let homeTurn = false
  let reply: HomeMessage | undefined
  for (const { event } of records) {
    const { type, data, time, surfaceOp } = event
    if (surfaceOp && surfaceOp !== 'append') continue
    if (type === 'turn/start') {
      homeTurn = false
      reply = undefined
    } else if (type === 'user/message' && record(record(data).source).kind === 'user') {
      const text = question(data)
      homeTurn = !!text
      if (text) messages.push({ role: 'user', text, at: time })
    } else if (homeTurn && type === 'assistant/message' && !record(data).interrupted) {
      const text = textOf(record(data).message)
      if (text) reply = answer(text, time)
    } else if (homeTurn && type === 'turn/end') {
      const completed = record(record(data).reason).kind === 'completed'
      messages.push(completed && reply ? reply : {
        role: 'assistant', text: '这次没有收到完整回复，请再试一次。', at: time,
      })
      homeTurn = false
      reply = undefined
    }
  }
  return messages
}

// Keep the same private conversation across page loads and process restarts.
// Rebinding the device starts an isolated log, even when the device name is reused.
function conversation(grant: Grant, epoch: number) {
  if (!grant.active || grant.epoch !== epoch) throw new Error('家庭授权已变更')
  const key = JSON.stringify([grant.device, grant.owner, grant.epoch])
  return rpcPrefix + createHash('sha256').update(key).digest('hex').slice(0, 32)
}

// DSH 0.2.2 may mint a *different* id when create() is called on a nonblank
// session. Resolve existing logs first and only create on a definite miss.
async function resolve(controller: HomeController, sessionId: string) {
  let result = await controller.resolveAgent(sessionId)
  if ('error' in result && record(result.error).code === 'session/not-found') {
    const created = await controller.create({ sessionId })
    if (created.sessionId !== sessionId) throw new Error('家庭对话不可用')
    result = await controller.resolveAgent(sessionId)
  }
  if (!('agent' in result) || result.agent.id !== sessionId) throw new Error('家庭对话不可用')
  return result.agent
}

function open(controller: HomeController, sessionId: string) {
  const pending = opening.get(controller) ?? new Map<string, Promise<HomeAgent>>()
  opening.set(controller, pending)
  const existing = pending.get(sessionId)
  if (existing) return existing
  const job = resolve(controller, sessionId).finally(() => pending.delete(sessionId))
  pending.set(sessionId, job)
  return job
}

export function secureHomeAgent(candidate: { id: string }) {
  if (!/^kairos-home-[0-9a-f]{32}$/.test(candidate.id)) return
  const agent = candidate as HomeAgent
  if (installed.has(agent)) return
  // DSH restrict masks inherited tools only. The guard also denies any scoped
  // tools installed by other plugins. Both protections live with this Agent.
  agent.ctx.tools.restrict({ allow: [] })
  agent.ctx.tools.guard(() => '家庭私聊不能执行操作')
  agent.ctx.systemPrompt.suppressRuntimeContext?.()
  agent.ctx.systemPrompt.section({ name: 'kairos-home', order: 9999, complete: true, interpolate: false, text: promptText('home-legacy') })
  installed.add(agent)
}

export async function homeChat(controller: HomeController, grant: () => Grant, epoch: number, input?: z.infer<typeof chatInput>) {
  const sessionId = conversation(grant(), epoch)
  const check = () => {
    if (conversation(grant(), epoch) !== sessionId) throw new Error('家庭授权已变更')
  }
  const agent = await open(controller, sessionId)
  check()
  secureHomeAgent(agent)
  const signal = AbortSignal.timeout(10_000)
  if (input) {
    const text = JSON.stringify({ text: input.text, context: input.context })
    const receipt = await controller.prompt({
      sessionId, requestId: rpcPrefix + randomUUID(), mode: 'queue', content: [{ type: 'text', text }],
    }, signal)
    check()
    if (!receipt.accepted) throw new Error('家庭对话提交失败')
    return { ok: true, accepted: true }
  }
  // Returning from the first snapshot closes follow immediately. Polling never
  // leaves a subscriber behind and never reads other DSH sessions or telemetry.
  const address = { kind: 'session' as const, sessionId }
  for await (const frame of controller.follow({ address, maxMessages: 500 }, signal)) {
    if (frame.type !== 'snapshot' || frame.header.id !== sessionId) break
    check()
    const messages = project(frame.records)
    const busy = agent.status === 'running' || !!(agent.inbox.nextTurn.length || agent.inbox.nextStep.length)
    return { messages, busy }
  }
  throw new Error('家庭对话暂时不可用')
}
