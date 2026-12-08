import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { z } from 'zod'
import type { ConversationMemory } from './conversation-memory.ts'
import type { KeyValueState } from './data.ts'
import type { EventDeleteApiHost } from './event-delete-api.ts'
import { isLocalPanelRequest } from './panel-access.ts'

export const personEnrollmentPath = '/kairos/api/person-enrollment'

export type PersonBindingModality = 'voice' | 'face'
export interface PersonFeatures { model: string; vectors: number[][] }
export interface PersonBindingMatch { personId: string; bindingId: string; modality: PersonBindingModality }
export interface PersonEnrollmentCapture { sample: string | Buffer; release(): Promise<void> }
interface EnrollmentRequest { id: string; personId: string; name: string; modality: PersonBindingModality }
type Status = 'awaiting_confirmation' | 'processing' | 'completed' | 'failed' | 'cancelled'
type Enrollment = EnrollmentRequest & { status: Status }
interface Dependencies {
  state: KeyValueState
  memory: ConversationMemory
  authorizedConversation(): string | undefined
  capture(request: EnrollmentRequest, signal: AbortSignal): Promise<PersonEnrollmentCapture>
  extract(modality: PersonBindingModality, sample: string | Buffer, signal: AbortSignal): Promise<PersonFeatures>
  supports?(modality: PersonBindingModality): boolean
  threshold?(modality: PersonBindingModality): number
  onUnbind?(conversation: string, binding: PersonBindingMatch): void
}
interface Binding {
  personId: string
  id: string
  model: string
  vector: number[]
  recordedAt: string
}

function prefix(conversation: string, modality: PersonBindingModality) {
  return 'kairos-memory:person-binding:' + JSON.stringify([conversation, modality]) + ':'
}

function unit(vector: number[]): number[] | undefined {
  if (vector.length < 2 || vector.length > 2048 || !vector.every(Number.isFinite)) return undefined
  const norm = Math.hypot(...vector)
  return Number.isFinite(norm) && norm > 0 ? vector.map(value => value / norm) : undefined
}

export function createPersonEnrollment(deps: Dependencies) {
  let current: { conversation: string; data: Enrollment; controller: AbortController; active: boolean } | undefined
  const supports = (modality: PersonBindingModality) => deps.supports?.(modality) ?? true
  const binding = (conversation: string, modality: PersonBindingModality, personId: string) =>
    deps.state.get<Binding>(prefix(conversation, modality) + personId)

  async function complete(attempt: NonNullable<typeof current>) {
    const { conversation, controller, data } = attempt
    const { signal } = controller
    try {
      const sample = await deps.capture(data, signal)
      let features: PersonFeatures
      try {
        signal.throwIfAborted()
        data.status = 'processing'
        features = await deps.extract(data.modality, sample.sample, signal)
      } finally {
        await sample.release()
      }
      signal.throwIfAborted()
      if (deps.authorizedConversation() !== conversation || deps.memory.person(conversation, data.personId) === undefined) {
        data.status = 'cancelled'
        return
      }
      const vector = features.vectors.length === 1 ? unit(features.vectors[0]!) : undefined
      if (vector === undefined || !features.model) throw new Error('Expected a usable local identity sample')
      deps.state.set<Binding>(prefix(conversation, data.modality) + data.personId, {
        id: data.id, personId: data.personId, model: features.model, vector, recordedAt: new Date().toISOString(),
      })
      data.status = 'completed'
    } catch {
      data.status = signal.aborted ? 'cancelled' : 'failed'
    } finally {
      attempt.active = false
    }
  }

  return {
    available: () => ({ voice: supports('voice'), face: supports('face') }),
    authorized: () => deps.authorizedConversation() !== undefined,
    status() {
      return current !== undefined && current.conversation === deps.authorizedConversation() ? current.data : null
    },
    start(personId: string, modality: PersonBindingModality) {
      const conversation = deps.authorizedConversation()
      if (conversation === undefined) return { status: 403 }
      if (!supports(modality)) return { status: 503 }
      const person = deps.memory.person(conversation, personId)
      if (person === undefined) return { status: 404 }
      if (current?.active) return { status: 409 }
      const data: Enrollment = { id: randomUUID(), personId, name: person.name, modality, status: 'awaiting_confirmation' }
      current = { conversation, data, controller: new AbortController(), active: true }
      void complete(current)
      return { status: 202, enrollment: data }
    },
    cancel(id: string) {
      if (current === undefined || current.data.id !== id || current.conversation !== deps.authorizedConversation()) return { status: 404 }
      if (current.active) current.controller.abort()
      return { status: 202, enrollment: current.data }
    },
    dispose() { current?.controller.abort() },
    bindingStatus(conversation: string, personId: string) {
      return { voice: binding(conversation, 'voice', personId) !== undefined, face: binding(conversation, 'face', personId) !== undefined }
    },
    bindingActive(conversation: string, match: PersonBindingMatch) {
      return conversation === deps.authorizedConversation()
        && binding(conversation, match.modality, match.personId)?.id === match.bindingId
    },
    unbind(conversation: string, personId: string, modality: PersonBindingModality) {
      if (conversation !== deps.authorizedConversation()) return undefined
      if (current?.active && current.conversation === conversation && current.data.personId === personId
        && current.data.modality === modality) current.controller.abort()
      const previous = binding(conversation, modality, personId)
      if (previous === undefined) return undefined
      deps.state.set(prefix(conversation, modality) + personId, undefined)
      deps.onUnbind?.(conversation, { personId, bindingId: previous.id, modality })
      return previous.id
    },
    unbindAuthorized(personId: string, modality: PersonBindingModality) {
      const conversation = deps.authorizedConversation()
      if (conversation === undefined) return 403
      if (deps.memory.person(conversation, personId) === undefined) return 404
      this.unbind(conversation, personId, modality)
      return 204
    },
    async match(conversation: string, modality: PersonBindingModality, sample: string | Buffer, signal?: AbortSignal): Promise<PersonBindingMatch[]> {
      if (conversation !== deps.authorizedConversation() || !supports(modality) || !deps.state.keys(prefix(conversation, modality)).length) return []
      const features = await deps.extract(modality, sample, signal ?? new AbortController().signal)
      if (conversation !== deps.authorizedConversation() || signal?.aborted) return []
      const candidates = deps.state.keys(prefix(conversation, modality))
        .map(key => deps.state.get<Binding>(key))
        .filter((item): item is Binding => item?.model === features.model)
      const threshold = deps.threshold?.(modality) ?? (modality === 'voice' ? 0.65 : 0.55)
      const results = new Map<string, PersonBindingMatch>()
      for (const vector of features.vectors) {
        const normalized = unit(vector)
        if (normalized === undefined) continue
        const [winner, next] = candidates.filter(item => item.vector.length === normalized.length)
          .map(item => ({ item, score: normalized.reduce((score, value, i) => score + value * item.vector[i]!, 0) }))
          .sort((a, b) => b.score - a.score)
        if (winner === undefined || winner.score < threshold || (next !== undefined && winner.score - next.score < 0.08)) continue
        const { personId, id: bindingId } = winner.item
        results.set(personId, { personId, bindingId, modality })
      }
      return [...results.values()]
    },
  }
}

const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), personId: z.string().min(1).max(256), modality: z.enum(['voice', 'face']) }),
  z.strictObject({ action: z.literal('cancel'), id: z.uuid() }),
  z.strictObject({ action: z.literal('unbind'), personId: z.string().min(1).max(256), modality: z.enum(['voice', 'face']) }),
])

async function readBody(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += data.length
    if (bytes > 2048) return
    chunks.push(data)
  }
  return request.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

export function registerPersonEnrollmentApi(webServer: EventDeleteApiHost, service: ReturnType<typeof createPersonEnrollment>) {
  return webServer.register({
    kind: 'exact', path: personEnrollmentPath,
    async handler(req, res) {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (!service.authorized() || !isLocalPanelRequest(req, webServer, { mutation: req.method === 'POST' })) {
        res.writeHead(403).end()
        return
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ enrollment: service.status(), supported: service.available() }))
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'GET, POST' }).end()
        return
      }
      try {
        const input = await readBody(req)
        if (!input?.success) { res.writeHead(400).end(); return }
        const { data } = input
        if (data.action === 'unbind') {
          res.writeHead(service.unbindAuthorized(data.personId, data.modality)).end()
          return
        }
        const result = data.action === 'start' ? service.start(data.personId, data.modality) : service.cancel(data.id)
        res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ enrollment: result.enrollment }))
      } catch {
        res.writeHead(400).end()
      }
    },
  })
}
