import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DeviceApiHost } from '../device-api.ts'
import type { PerceptionProvider } from '../perception.ts'
import { isTimeZone, timeOriginSchema } from '../time.ts'
import type { SemanticExtractor } from './extractor.ts'
import { importLegacyMemory } from './legacy.ts'
import {
  connectorActivityEndSchema, connectorActivityStartSchema, nativeActivityGroupSchema,
  nativeActivitySchema, nativeBindingSchema, nativeRoomUtteranceSchema, type NativeIngress,
} from './native.ts'
import { projectScopedEvidence } from './projection.ts'
import type { MemoryRuntime } from './runtime.ts'
import { structuredWork, type ScopedWorkTracker } from './work.ts'
import type { SourceContextLike } from '../contracts.ts'
import type { ScopedReportDelivery } from './report-delivery.ts'
import type { LegacyNoticeHandoff } from './legacy-notices.ts'
import type { LegacyWorkIndex } from './legacy-work.ts'
import type { FactStore } from '../facts.ts'
import { noticeChannel, terminalBindingSchema, type TerminalRoutes } from './terminal-routes.ts'
import { sourceCredentialIdSchema, sourceCredentialIssueSchema, typedConnectorFacts, type SourceAccess } from './source-access.ts'
import type { AutomaticWorkReports } from './auto-work.ts'
import { captureScheduleSchema, type CaptureSchedules } from './capture-schedule.ts'
import { correctMemoryEvidence, withdrawMemoryEvidence } from './correction.ts'
import { explainAction } from './explain.ts'
import { classifyRoomAttribution, InvalidRoomWavError, MAX_ROOM_WAV_BYTES, transcribeRoomAudio } from './room-audio.ts'
import { RoomConversation, type RoomConversationTurn } from './room-conversation.ts'
import type { MemberQueryAccess } from './member-query-api.ts'
import { feishuRecallBindingSchema, recallConversation, type FeishuMemoryRecall } from './feishu-recall.ts'
import { parseRoomNoticeMute, parseSpokenMemoryRecall, spokenKairosRequest } from './recall-text.ts'
import type { RoomRecallInput } from './room-recall.ts'

const path = '/kairos/api/memory-v2'
const id = z.string().min(1).max(200)
const instant = z.number().int().nonnegative()
export const memberQueryCredentialSchema = z.strictObject({
  scopeId: id, principalId: id, purpose: id, validUntil: instant,
})
const scalar = z.union([z.string().max(2000), z.number(), z.boolean()])
const predicate = z.object({ key: id, value: scalar, exclusive: z.boolean().optional() })
const scope = z.object({ id, kind: z.enum(['personal', 'household', 'workspace']), timeZone: z.string().refine(isTimeZone) })
const episode = z.object({
  id, scope_id: id, event_at: instant,
  actor: z.object({
    person_id: id.optional(), roles: z.array(id).max(20).optional(),
    certainty: z.enum(['confirmed', 'ambiguous']).optional(),
  }).optional(),
})
const channelMap = z.record(id, noticeChannel)
const evidence = z.object({
  scopeId: id, id, sourceKey: id, externalId: id, kind: id,
  receivedAt: instant, occurredFrom: instant.optional(), occurredTo: instant.optional(),
  part: id.optional(), timeQuality: id.optional(), payload: z.json().optional(),
  parentIds: z.array(id).max(100).optional(),
  participants: z.array(z.object({
    ref: id, relation: z.enum(['speaker', 'addressee', 'mentioned', 'data_subject']), personId: id.optional(),
  })).max(100).optional(),
})
const commands = z.discriminatedUnion('command', [
  z.object({ command: z.literal('scope'), input: scope }),
  z.object({ command: z.literal('person'), input: z.object({ scopeId: id, id, displayName: id.optional() }) }),
  z.object({ command: z.literal('evidence'), input: evidence }),
  z.strictObject({ command: z.literal('evidence-withdraw'), scopeId: id, evidenceId: id }),
  z.strictObject({ command: z.literal('evidence-correct'), scopeId: id, evidenceId: id, replacement: evidence }),
  z.object({ command: z.literal('grant'), input: z.object({
    scopeId: id, id, grantedByPersonId: id, subjectPersonId: id, granteeRef: id, purpose: id,
    operation: z.enum(['capture', 'remember', 'read', 'deliver']), confirmationEvidenceId: id,
    validFrom: instant, validTo: instant.optional(),
    restrictions: z.json().optional(),
  }) }),
  z.object({ command: z.literal('revoke'), scopeId: id, id }),
  z.strictObject({ command: z.literal('member-query-issue'), input: memberQueryCredentialSchema }),
  z.strictObject({ command: z.literal('member-query-revoke'), id: z.uuid() }),
  z.strictObject({ command: z.literal('member-query-feishu-bind'), input: feishuRecallBindingSchema }),
  z.strictObject({ command: z.literal('member-query-feishu-unbind'), conversation: recallConversation }),
  z.object({ command: z.literal('claim'), purpose: id.optional(), input: z.object({
    scopeId: id, id, revision: z.number().int().positive(), subjectPersonId: id.optional(), perspectivePersonId: id.optional(),
    predicate: id, value: z.json(), origin: z.enum(['observed', 'reported', 'inferred', 'imported']),
    state: z.enum(['asserted', 'corroborated', 'disputed', 'retracted']), recordedAt: instant,
    validFrom: instant.optional(), validTo: instant.optional(),
    evidence: z.array(z.object({ evidenceId: id, stance: z.enum(['supports', 'contradicts']) })).min(1).max(100),
  }) }),
  z.object({ command: z.literal('intent'), input: z.object({
    rule: z.object({
      id, scope_id: id, source: z.enum(['ambient_claim', 'explicit_request']),
      actor: z.object({ person_id: id.optional(), role: id.optional() }).optional(),
      when: z.array(predicate).max(30).optional(),
      exceptions: z.array(z.array(predicate).min(1).max(30)).max(30).optional(),
      due_at: instant.optional(), valid_from: instant.optional(), valid_until: instant.optional(),
      max_evidence_age_ms: z.number().int().positive().optional(),
    }),
    basisEvidenceId: id, recipientId: id, purpose: id, text: z.string().min(1).max(3500),
    channel: id, revision: z.number().int().positive(), state: z.enum(['active', 'paused', 'canceled']),
  }) }),
  z.object({ command: z.literal('observe'), input: evidence, episode,
    facts: z.array(z.object({ key: id, value: scalar, truth: z.boolean().optional() })).max(100) }),
  z.object({ command: z.literal('project'), input: z.object({
    evidence, kind: z.enum(['message', 'asr', 'vlm', 'connector']), mode: z.enum(['ambient', 'addressed_to_agent']),
    subjectPersonIds: z.array(id).min(1).max(40), requesterPersonId: id.optional(), addresseePersonId: id.optional(),
    episode: episode.optional(), timeOrigin: timeOriginSchema.optional(),
  }), policy: z.object({
    scopeId: id, timeZone: z.string().refine(isTimeZone), purpose: id, sourceKeys: z.array(id).min(1).max(40),
    acceptFacts: z.boolean(), addressedReminders: z.object({ channelsByRecipient: channelMap }).optional(),
    ambientReminders: z.object({ channelsBySpeakerAndRecipient: z.record(id, channelMap) }).optional(),
    futureEpisodeWindowMs: z.number().int().positive().optional(),
    rolesByPerson: z.record(id, z.array(id).max(20)).optional(),
  }) }),
  z.object({ command: z.literal('import-legacy'), input: scope }),
  z.object({ command: z.literal('native-bind'), input: nativeBindingSchema }),
  z.object({ command: z.literal('native-activity'), input: nativeActivitySchema }),
  z.object({ command: z.literal('native-activity-group'), input: nativeActivityGroupSchema }),
  z.object({ command: z.literal('native-room-utterance'), input: nativeRoomUtteranceSchema }),
  z.object({ command: z.literal('connector-event'), input: z.object({
    endpointId: id, externalId: id, text: z.string().min(1).max(4000), capturedFrom: z.iso.datetime({ offset: true }),
  }) }),
  z.object({ command: z.literal('actions'), scopeId: id }),
  z.strictObject({ command: z.literal('action-explain'), scopeId: id, id }),
  z.object({ command: z.literal('claims'), scopeId: id }),
  z.object({ command: z.literal('work-request'), input: structuredWork }),
  z.object({ command: z.literal('work-status'), scopeId: id, id, ticketId: id.optional() }),
  z.strictObject({ command: z.literal('legacy-adopt-work'), factId: id, input: z.strictObject({
    scopeId: id, requesterId: id, grantId: id, purpose: id, ticketId: id,
  }) }),
  z.strictObject({ command: z.literal('legacy-work-status'), scopeId: id, ticketId: id }),
  z.strictObject({ command: z.literal('legacy-work-approve-delivery'), scopeId: id, ticketId: id, grantId: id }),
  z.object({ command: z.literal('work-deliver'), scopeId: id, id, grantId: id,
    channel: z.enum(['local-file', 'feishu-private']).optional() }),
  z.strictObject({ command: z.literal('work-subscribe'), scopeId: id, id, grantId: id,
    channel: z.enum(['local-file', 'feishu-private']).optional() }),
  z.strictObject({ command: z.literal('work-unsubscribe'), scopeId: id, id }),
  z.strictObject({ command: z.literal('work-subscription'), scopeId: id, id }),
  z.object({ command: z.literal('terminal-bind'), input: terminalBindingSchema }),
  z.object({ command: z.literal('terminal-disable'), scopeId: id, id }),
  z.strictObject({ command: z.literal('source-credential-issue'), input: sourceCredentialIssueSchema }),
  z.strictObject({ command: z.literal('source-credential-rotate'), id: sourceCredentialIdSchema }),
  z.strictObject({ command: z.literal('source-credential-revoke'), id: sourceCredentialIdSchema }),
  z.strictObject({ command: z.literal('capture-schedule-arm'), input: captureScheduleSchema }),
  z.strictObject({ command: z.literal('capture-schedule-status'), scopeId: id, id }),
  z.strictObject({ command: z.literal('capture-schedule-stop'), scopeId: id, id }),
  z.object({ command: z.literal('legacy-enroll-reminder'), factId: id, input: z.object({
    scopeId: id, recipientId: id, grantId: id, purpose: id,
    channel: z.object({ source: id, thread: id, address: z.record(id, id) }),
  }) }),
  z.object({ command: z.literal('legacy-reminder-status'), scopeId: id, outboundId: id }),
])

function digest(value: string): Buffer { return createHash('sha256').update(value).digest() }

export async function boundedJson(request: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let total = 0
  let text = ''
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    total += chunk.byteLength
    if (total > maxBytes) throw new Error('Body is too large')
    text += decoder.decode(chunk, { stream: true })
  }
  return JSON.parse(text + decoder.decode()) as unknown
}

export interface MemoryControlOptions {
  extractor?: SemanticExtractor
  legacy?: Parameters<typeof importLegacyMemory>[2]
  native?: NativeIngress
  work?: { tracker: ScopedWorkTracker; source: SourceContextLike; delivery?: ScopedReportDelivery }
  legacyNotices?: { tracker: LegacyNoticeHandoff; facts: Pick<FactStore, 'get'> }
  legacyWork?: { index: LegacyWorkIndex; facts: Pick<FactStore, 'get'> }
  routes?: TerminalRoutes
  memberQueryAccess?: MemberQueryAccess
  feishuRecall?: FeishuMemoryRecall
  sourceAccess?: SourceAccess
  automaticWork?: AutomaticWorkReports
  captureSchedules?: CaptureSchedules
  withdrawOutbox?: (id: string) => void
  reconcileLegacyDeletions?: () => void
}

function execute(runtime: MemoryRuntime, input: z.infer<typeof commands>, options: MemoryControlOptions): unknown {
  switch (input.command) {
    case 'scope': return runtime.store.putScope(input.input)
    case 'person': return runtime.store.putPerson(input.input)
    case 'evidence': return runtime.store.appendEvidence(input.input)
    case 'evidence-withdraw':
    case 'evidence-correct': {
      const result = input.command === 'evidence-withdraw'
        ? withdrawMemoryEvidence(runtime, input.scopeId, input.evidenceId)
        : correctMemoryEvidence(runtime, input.scopeId, input.evidenceId, input.replacement)
      for (const id of result.actionIds) {
        try { options.withdrawOutbox?.(id) } catch { console.error('Kairos could not reconcile a withdrawn DSH notice') }
      }
      return result
    }
    case 'grant': return runtime.store.putGrant(input.input)
    case 'revoke': {
      const now = Date.now()
      const grant = runtime.store.revokeGrant(input.scopeId, input.id, now)
      options.legacyNotices?.tracker.reconcile(now)
      return grant
    }
    case 'member-query-issue': {
      if (!options.memberQueryAccess) throw new Error('Member query credentials are unavailable')
      return options.memberQueryAccess.issue(input.input)
    }
    case 'member-query-revoke': return { revoked: options.memberQueryAccess?.revoke(input.id) ?? false }
    case 'member-query-feishu-bind': {
      if (!options.feishuRecall) throw new Error('Feishu memory recall is unavailable')
      return options.feishuRecall.bind(input.input)
    }
    case 'member-query-feishu-unbind': return { unbound: options.feishuRecall?.unbind(input.conversation) ?? false }
    case 'claim': return runtime.store.putClaim(input.input, input.purpose ? { purpose: input.purpose } : undefined)
    case 'intent': runtime.putIntent(input.input); return { id: input.input.rule.id }
    case 'observe': return runtime.recordObservation(input.input, input.episode, input.facts, Date.now())
    case 'project': {
      if (!options.extractor) throw new Error('Semantic extractor is not configured on this host')
      return projectScopedEvidence(runtime, options.extractor, { ...input.input, now: Date.now() }, {
        ...input.policy, clock: Date.now,
      })
    }
    case 'import-legacy': {
      if (!options.legacy) throw new Error('Legacy sources are unavailable')
      options.reconcileLegacyDeletions?.()
      return importLegacyMemory(runtime.store, input.input, options.legacy)
    }
    case 'native-bind': {
      if (!options.native) throw new Error('Native semantic extraction is unavailable')
      options.native.bind(input.input)
      return { bound: true }
    }
    case 'native-activity': {
      if (!options.native) throw new Error('Native semantic extraction is unavailable')
      options.native.setActivity(input.input)
      return { attached: true }
    }
    case 'native-activity-group': {
      if (!options.native) throw new Error('Native semantic extraction is unavailable')
      options.native.setActivityGroup(input.input)
      return { attached: true }
    }
    case 'native-room-utterance': {
      if (!options.native) throw new Error('Native semantic extraction is unavailable')
      return { queued: options.native.enqueueRoomUtterance(input.input) }
    }
    case 'connector-event': {
      if (!options.native) throw new Error('Native semantic extraction is unavailable')
      const queued = options.native.enqueue({ ...input.input, source: 'connector', mode: 'ambient', kind: 'connector' })
      return { queued }
    }
    case 'actions': return runtime.listActions(input.scopeId)
    case 'action-explain': return explainAction(runtime, input.scopeId, input.id)
    case 'claims': return runtime.store.listClaims(input.scopeId)
    case 'work-request': {
      const work = options.work
      if (!work) throw new Error('DSH work is unavailable')
      const record = work.tracker.request(input.input)
      return runtime.mode === 'active' && work.source.configured()
        ? work.tracker.submit(input.input.scopeId, record.id, work.source)
        : record
    }
    case 'work-status': {
      const work = options.work
      if (!work) throw new Error('DSH work is unavailable')
      return work.delivery?.refresh(input.scopeId, input.id, input.ticketId)
        ?? work.tracker.refresh(input.scopeId, input.id, work.source, input.ticketId)
    }
    case 'legacy-adopt-work': {
      const work = options.legacyWork
      if (!work) throw new Error('Legacy DSH work is unavailable')
      const fact = work.facts.get(input.factId)
      if (!fact) throw new Error('Legacy work fact is unavailable')
      return work.index.adopt(fact, input.input)
    }
    case 'legacy-work-status': return options.legacyWork?.index.get(input.scopeId, input.ticketId)
    case 'legacy-work-approve-delivery': {
      if (runtime.mode !== 'active' || !options.legacyWork) throw new Error('Scoped legacy report delivery is unavailable')
      return options.legacyWork.index.approveDelivery(input.scopeId, input.ticketId, input.grantId)
    }
    case 'work-deliver': {
      if (runtime.mode !== 'active' || !options.work?.delivery) throw new Error('Work report delivery is unavailable')
      const intent = options.work.delivery.queue(runtime, input.scopeId, input.id, input.grantId, Date.now(), input.channel)
      return { intentId: intent.rule.id }
    }
    case 'work-subscribe': {
      if (!options.automaticWork) throw new Error('Automatic report delivery is unavailable')
      const { scopeId, id: workId, grantId, channel } = input
      return options.automaticWork.subscribe({ scopeId, workId, grantId, channel })
    }
    case 'work-unsubscribe': return options.automaticWork?.unsubscribe(input.scopeId, input.id)
    case 'work-subscription': return options.automaticWork?.get(input.scopeId, input.id)
    case 'terminal-bind': {
      if (!options.routes) throw new Error('Terminal configuration is unavailable')
      const terminal = input.input
      if (terminal.channel === 'esp32' && terminal.audienceEndpointId) {
        const audience = options.native?.audienceBinding(terminal.audienceEndpointId)
        if (!audience || audience.scopeId !== terminal.scopeId || audience.recipientId !== terminal.recipientId
          || audience.deviceId !== terminal.destination) throw new Error('Room audience source does not match the terminal')
      }
      return options.routes.bind(input.input)
    }
    case 'terminal-disable': return { disabled: options.routes?.disable(input.scopeId, input.id) ?? false }
    case 'source-credential-issue': {
      if (!options.sourceAccess) throw new Error('External source ingress is unavailable')
      return options.sourceAccess.issue(input.input)
    }
    case 'source-credential-rotate': {
      const credential = options.sourceAccess?.rotate(input.id)
      if (!credential) throw new Error('Source credential is unavailable')
      return credential
    }
    case 'source-credential-revoke': return { revoked: options.sourceAccess?.revoke(input.id) ?? false }
    case 'capture-schedule-arm': {
      if (!options.captureSchedules) throw new Error('Scheduled vision requires a configured ESP32 bridge and vision model')
      return { id: options.captureSchedules.arm(input.input) }
    }
    case 'capture-schedule-status': return options.captureSchedules?.status(input.scopeId, input.id)
    case 'capture-schedule-stop': return { stopped: options.captureSchedules?.stop(input.scopeId, input.id) ?? false }
    case 'legacy-enroll-reminder': {
      const notices = options.legacyNotices
      if (!notices) throw new Error('Legacy reminder handoff is unavailable')
      const fact = notices.facts.get(input.factId)
      if (!fact) throw new Error('Legacy reminder does not exist')
      return { outboundId: notices.tracker.enroll(fact, input.input) }
    }
    case 'legacy-reminder-status': {
      return options.legacyNotices?.tracker.get(input.scopeId, input.outboundId)
    }
  }
}

const ingressEvent = z.strictObject({
  source: z.enum(['connector', 'room-dialogue']),
  externalId: id,
  text: z.string().trim().min(1).max(4000),
  capturedFrom: z.iso.datetime({ offset: true }),
  capturedTo: z.iso.datetime({ offset: true }).optional(),
}).refine(input => {
  const from = Date.parse(input.capturedFrom)
  return Number.isSafeInteger(from) && from >= 0 && (input.capturedTo === undefined
    || Date.parse(input.capturedTo) >= from)
}, 'Invalid source capture interval')

export function registerMemoryIngress(web: DeviceApiHost, native: NativeIngress, access: SourceAccess): () => void {
  return web.register({
    kind: 'exact',
    path: '/kairos/api/memory-v2/ingress',
    async handler(request, response) {
      const token = request.headers['x-kairos-source-token']
      if (typeof token !== 'string' || !(access.authorize(token, 'connector') || access.authorize(token, 'room-dialogue'))) {
        return send(response, { error: 'Unauthorized' }, 401)
      }
      if (request.method !== 'POST') return send(response, { error: 'Unsupported method' }, 405)
      let event: z.infer<typeof ingressEvent>
      try {
        event = ingressEvent.parse(await boundedJson(request))
      } catch {
        return send(response, { error: 'Invalid source event' }, 400)
      }
      const { source, ...payload } = event
      let queued: boolean | undefined
      try {
        queued = source === 'connector'
          ? access.withCredential(token, source, route => native.enqueue({
            ...payload, source, endpointId: route.endpointId, mode: 'ambient', kind: 'connector',
          }))
          : access.withCredential(token, source, route => !route.audio && route.addresseeKey ? native.enqueueRoomUtterance({
            ...payload, endpointId: route.endpointId, speakerKey: route.speakerKey, addresseeKey: route.addresseeKey,
          }) : false)
      } catch {
        return send(response, { error: 'Source queue unavailable' }, 503)
      }
      if (queued === undefined) return send(response, { error: 'Unauthorized' }, 401)
      return send(response, { queued }, 202)
    },
  })
}

const structuredConnectorEvent = z.strictObject({
  externalId: id,
  capturedFrom: z.iso.datetime({ offset: true }),
  capturedTo: z.iso.datetime({ offset: true }).optional(),
  validUntil: z.iso.datetime({ offset: true }).optional(),
  facts: z.union([typedConnectorFacts, z.tuple([])]),
  unknownKeys: z.array(z.string().trim().min(1).max(120)).min(1).max(24).optional(),
}).refine(input => {
  const from = Date.parse(input.capturedFrom)
  const to = input.capturedTo === undefined ? from : Date.parse(input.capturedTo)
  const unknown = new Set(input.unknownKeys)
  return Number.isSafeInteger(from) && from >= 0 && Number.isSafeInteger(to) && to <= Date.now()
    && (input.capturedTo === undefined || to > from)
    && (input.validUntil === undefined || Date.parse(input.validUntil) > to)
    && (input.facts.length > 0 || unknown.size > 0) && unknown.size === (input.unknownKeys?.length ?? 0)
    && input.facts.every(fact => !unknown.has(fact.key))
})

export function registerStructuredConnector(web: DeviceApiHost, native: NativeIngress, access: SourceAccess,
  withdrawOutbox?: (id: string) => void): () => void {
  native.setStructuredCredentialCurrent((endpointId, revision, credentialId) =>
    access.allowsStructuredCredential(endpointId, revision, credentialId))
  return web.register({
    kind: 'exact', path: '/kairos/api/memory-v2/connector-evidence',
    async handler(request, response) {
      const token = request.headers['x-kairos-source-token']
      const route = typeof token === 'string' && access.authorize(token, 'connector')
      if (!route || !route.evidence || typeof token !== 'string') {
        return send(response, { error: 'Unauthorized' }, 401)
      }
      if (request.method === 'GET') {
        const status = native.structuredConnectorReadiness(route.endpointId, access.authorizeObservedActivity(token))
        return send(response, { status, fields: route.evidence })
      }
      if (request.method !== 'POST') return send(response, { error: 'Unsupported method' }, 405)
      let event: z.output<typeof structuredConnectorEvent>
      try { event = structuredConnectorEvent.parse(await boundedJson(request)) }
      catch { return send(response, { error: 'Invalid structured connector evidence' }, 400) }
      try {
        let closedActions: readonly string[] = []
        const status = access.withStructuredCredential(token, (route, credential) => {
          const allowed = route.evidence
          if (!allowed) return
          if (!event.facts.every(fact => allowed.some(field => field.key === fact.key && field.values.includes(fact.value)))
            || event.unknownKeys?.some(key => !allowed.some(field => field.key === key))) {
            return 'unsupported'
          }
          const activity = access.authorizeObservedActivity(token)
          if (activity?.plan.providerActivityWindow) return 'local-provider'
          if (activity && event.unknownKeys?.includes(activity.predicate.key)) return 'unsupported'
          return native.recordStructuredConnector({ ...event, endpointId: route.endpointId }, Date.now(), activity,
            ids => { closedActions = ids }, credential)
        })
        if (!status) return send(response, { error: 'Unauthorized' }, 401)
        if (status === 'local-provider') return send(response, { error: 'Use the enrolled local provider for this activity' }, 403)
        if (status === 'unsupported') return send(response, { error: 'Structured connector value is not enrolled' }, 400)
        for (const id of closedActions) {
          try { withdrawOutbox?.(id) } catch { console.error('Kairos could not reconcile a notice after a connector update') }
        }
        return send(response, { status }, 202)
      } catch { return send(response, { error: 'Structured connector storage unavailable' }, 503) }
    },
  })
}

const roomAudioHeaders = nativeRoomUtteranceSchema.pick({ externalId: true, capturedFrom: true }).extend({
  capturedTo: z.iso.datetime({ offset: true }),
  conversationId: id.optional(),
  previousExternalId: id.optional(),
}).refine(input => input.previousExternalId === undefined || (input.conversationId !== undefined
  && input.externalId !== input.previousExternalId))

export function registerMemoryRoomAudio(web: DeviceApiHost, native: NativeIngress, access: SourceAccess,
  perception: Pick<PerceptionProvider, 'transcribeAudio'>, roomRecall?: (input: RoomRecallInput) => boolean,
  withdrawOutbox?: (id: string) => void): () => void {
  const pending = new Set<string>()
  const pendingConversations = new Set<string>()
  const conversations = new RoomConversation()
  let active = true
  const unregister = web.register({
    kind: 'exact', path: '/kairos/api/memory-v2/room-audio',
    async handler(request, response) {
      if (!active) return send(response, { error: 'Room audio is unavailable' }, 503)
      const token = request.headers['x-kairos-source-token']
      const route = typeof token === 'string' && access.authorize(token, 'room-dialogue')
      if (!route || !route.audio || typeof token !== 'string') return send(response, { error: 'Unauthorized' }, 401)
      if (request.method === 'GET') {
        if (!native.roomAudioCaptureAllowed({ endpointId: route.endpointId, speakerKey: route.speakerKey,
          addresseeKeys: route.audio.addressees.map(target => target.key), addressedRequests: route.audio.addressedRequests })) {
          return send(response, { error: 'Room audio permission required' }, 403)
        }
        return send(response, { endpointId: route.endpointId })
      }
      if (request.method !== 'POST') return send(response, { error: 'Unsupported method' }, 405)
      if (request.headers['content-type']?.toLowerCase() !== 'audio/wav') {
        return send(response, { error: 'Expected audio/wav' }, 415)
      }
      const parsed = roomAudioHeaders.safeParse({
        externalId: request.headers['x-kairos-source-event-id'],
        capturedFrom: request.headers['x-kairos-captured-from'], capturedTo: request.headers['x-kairos-captured-to'],
        conversationId: request.headers['x-kairos-conversation-id'],
        previousExternalId: request.headers['x-kairos-previous-event-id'],
      })
      if (!parsed.success) return send(response, { error: 'Invalid audio event headers' }, 400)
      const { externalId, capturedFrom, capturedTo, conversationId, previousExternalId } = parsed.data
      const startsAt = Date.parse(capturedFrom)
      const endsAt = Date.parse(capturedTo)
      if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || startsAt < 0 || endsAt <= startsAt
        || endsAt > Date.now() || endsAt - startsAt > 30_000) {
        return send(response, { error: 'Invalid audio capture interval' }, 400)
      }
      const admit = (current: typeof route) => native.roomAudioAdmission({ endpointId: current.endpointId, externalId,
        speakerKey: current.speakerKey, addresseeKeys: current.audio?.addressees.map(target => target.key) ?? [],
        addressedRequests: current.audio?.addressedRequests, capturedFrom: startsAt })
      const status = admit(route)
      if (status === 'denied') return send(response, { error: 'Room audio permission required' }, 403)
      if (status === 'duplicate') return send(response, { queued: false }, 202)
      const identity = JSON.stringify([route.endpointId, externalId])
      const pendingKey = conversationId === undefined ? undefined : JSON.stringify([route.endpointId, conversationId])
      if (pending.has(identity) || (pendingKey && pendingConversations.has(pendingKey))) {
        return send(response, { error: 'Audio event is already in progress' }, 409)
      }
      if (pending.size >= 4) return send(response, { error: 'Room audio is busy' }, 503)
      if (Number(request.headers['content-length']) > MAX_ROOM_WAV_BYTES) return send(response, { error: 'Audio too large' }, 413)
      pending.add(identity)
      if (pendingKey) pendingConversations.add(pendingKey)
      try {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
          size += chunk.byteLength
          if (size > MAX_ROOM_WAV_BYTES) return send(response, { error: 'Audio too large' }, 413)
          chunks.push(chunk)
        }
        if (!active) return send(response, { error: 'Room audio is unavailable' }, 503)
        const current = access.authorize(token, 'room-dialogue')
        if (!current?.audio) return send(response, { error: 'Unauthorized' }, 401)
        const statusBeforeAsr = admit(current)
        if (statusBeforeAsr === 'denied') return send(response, { error: 'Room audio permission required' }, 403)
        if (statusBeforeAsr === 'duplicate') return send(response, { queued: false }, 202)
        const transcript = await transcribeRoomAudio(Buffer.concat(chunks, size), perception)
        if (!active) return send(response, { error: 'Room audio is unavailable' }, 503)
        const result = access.withCredential(token, 'room-dialogue', current => {
          if (!current.audio) return 'unauthorized'
          const admission = admit(current)
          if (admission === 'denied') return 'denied'
          if (admission === 'duplicate') return { queued: false }
          const recall = transcript && parseSpokenMemoryRecall(transcript, current.audio.addressAliases)
          const addressed = transcript && spokenKairosRequest(transcript, current.audio.addressAliases)
          const aliases = current.audio.addressees.map(target => ({ personId: target.key, aliases: target.aliases }))
          const attribution = addressed ? { kind: 'ambiguous' as const }
            : classifyRoomAttribution(transcript ?? '', aliases, current.speakerKey)
          const revision = conversationId && native.credentialBinding('room-dialogue', current.endpointId)?.revision
          const now = Date.now()
          const turn: RoomConversationTurn | undefined = revision ? {
            key: JSON.stringify([current.endpointId, revision, conversationId]), speakerKey: current.speakerKey,
            allowedAddresseeKeys: aliases.map(alias => alias.personId), credentialKey: digest(token).toString('hex'),
            externalId, previousExternalId, capturedFrom: startsAt, capturedTo: endsAt, attribution, now,
          } : undefined
          if (recall) {
            const credentialId = roomRecall && access.roomRecallCredential(token)
            const queued = Boolean(credentialId && roomRecall?.({ endpointId: current.endpointId, speakerKey: current.speakerKey,
              externalId, capturedFrom: startsAt, credentialId, query: recall.query }))
            return { queued, turn, evidenceId: undefined }
          }
          if (addressed) {
            const muted = parseRoomNoticeMute(addressed)
            if (muted !== undefined) {
              const withdrawalIds = current.audio.manageReminders && now - startsAt < 90_000
                ? native.applyRoomNoticeMute(current.endpointId, current.speakerKey, externalId, muted, endsAt) : undefined
              return { queued: withdrawalIds !== undefined, turn, evidenceId: undefined, withdrawalIds }
            }
            const queued = Boolean(current.audio.addressedRequests && transcript && native.enqueueRoomAddressedUtterance({
              endpointId: current.endpointId, externalId, capturedFrom, capturedTo, text: transcript, speakerKey: current.speakerKey,
            }, now))
            return { queued, turn, evidenceId: undefined }
          }
          const resolution = turn ? conversations.resolve(turn) : undefined
          const addresseeKey = attribution.kind === 'explicit' ? attribution.addresseeKey : resolution?.addresseeKey
          const queued = Boolean(transcript && addresseeKey && native.enqueueRoomUtterance({
            endpointId: current.endpointId, externalId, capturedFrom, capturedTo, text: transcript,
            speakerKey: current.speakerKey, addresseeKey,
          }, now, { evidenceId: resolution?.evidenceId, vocative: attribution.kind === 'explicit' ? attribution.vocative : undefined }))
          const evidenceId = queued && turn ? native.roomAudioEvidenceId(current.endpointId, externalId) : undefined
          return { queued, turn, evidenceId }
        })
        if (result === undefined || result === 'unauthorized') return send(response, { error: 'Unauthorized' }, 401)
        if (result === 'denied') return send(response, { error: 'Room audio permission required' }, 403)
        if (result.turn) conversations.commit(result.turn, result.evidenceId)
        for (const id of result.withdrawalIds ?? []) {
          try { withdrawOutbox?.(id) } catch { console.error('Kairos could not withdraw a paused member reminder') }
        }
        return send(response, { queued: result.queued }, 202)
      } catch (error) {
        if (error instanceof InvalidRoomWavError) return send(response, { error: 'Invalid WAV clip' }, 400)
        return send(response, { error: 'Room audio could not be processed' }, 503)
      } finally {
        pending.delete(identity)
        if (pendingKey) pendingConversations.delete(pendingKey)
      }
    },
  })
  return () => { active = false; unregister() }
}

const activityEvent = z.discriminatedUnion('operation', [
  connectorActivityStartSchema.extend({ operation: z.literal('start') }),
  connectorActivityEndSchema.extend({ operation: z.literal('end') }),
])

export function registerMemoryActivity(web: DeviceApiHost, native: NativeIngress, access: SourceAccess,
  withdrawOutbox: (id: string) => void): () => void {
  return web.register({
    kind: 'exact', path: '/kairos/api/memory-v2/activity',
    async handler(request, response) {
      const token = request.headers['x-kairos-source-token']
      if (typeof token !== 'string' || !access.authorizeActivity(token)) {
        return send(response, { error: 'Activity source authorization required' }, 401)
      }
      if (request.method !== 'POST') return send(response, { error: 'Unsupported method' }, 405)
      try {
        const event = activityEvent.parse(await boundedJson(request))
        const result = access.withActivityCredential(token, plan => event.operation === 'start'
          ? native.openConnectorActivity(plan, { activityId: event.activityId, startedAt: event.startedAt })
          : native.closeConnectorActivity(plan, { activityId: event.activityId, endedAt: event.endedAt }))
        if (!result) return send(response, { error: 'Activity source authorization required' }, 401)
        for (const id of result.actionIds ?? []) {
          try { withdrawOutbox(id) } catch { console.error('Kairos could not reconcile an ended activity notice') }
        }
        return send(response, { status: result.status, episodeId: result.episodeId }, 202)
      } catch {
        return send(response, { error: 'Invalid or unavailable activity event' }, 400)
      }
    },
  })
}

/** The development profile's administrative API. Connector identities use separate credentials. */
export function send(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

export function registerMemoryControl(web: DeviceApiHost, runtime: MemoryRuntime, token: string, options: MemoryControlOptions): () => void {
  const expected = digest(token)
  return web.register({
    kind: 'exact', path,
    async handler(request, response) {
      const supplied = request.headers['x-kairos-control-token']
      if (typeof supplied !== 'string' || !timingSafeEqual(expected, digest(supplied))) {
        send(response, { error: 'Unauthorized' }, 401)
        return
      }
      if (request.method === 'GET') return send(response, { mode: runtime.mode })
      if (request.method !== 'POST') return send(response, { error: 'Unsupported method' }, 405)
      try {
        const input = commands.parse(await boundedJson(request))
        send(response, { result: (await execute(runtime, input, options)) ?? null })
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid command'
        send(response, { error: message }, 400)
      }
    },
  })
}
