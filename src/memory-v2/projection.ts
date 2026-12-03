import { createHash } from 'node:crypto'
import { Temporal } from '@js-temporal/polyfill'
import { resolveTime } from '../time.ts'
import type { TimeIntent, TimeOrigin } from '../time.ts'
import type { InboxReminderOwner } from './inbox-reminder-ownership.ts'
import type { SemanticExtractionInput, SemanticExtractionResult, SemanticExtractor } from './extractor.ts'
import { canRememberEvidence, type EvidenceAccess, type MemoryRuntime, type NoticeIntent, type ObservationBinding } from './runtime.ts'
import type { SemanticDecision, SemanticEpisode, SemanticEvidence, SemanticPredicate, SemanticValue } from './semantics.ts'
import type { Claim, Evidence, Grant, Person } from './types.ts'
import { roomContinuationWindowMs, roomMaxTurns } from './room-conversation.ts'
import { exactDayPermission, exactHandover, parseDayPermissionStatement, withoutVerifiedVocative, type HandoverCandidate } from './standing-extractor.ts'

type ExtractionEvidence = SemanticExtractionInput['evidence'][number]
type CandidateIntent = SemanticExtractionResult['intents'][number]
type CandidateFact = SemanticExtractionResult['facts'][number]

export interface ScopedEvidenceProjectionInput {
  evidence: Evidence
  kind: ExtractionEvidence['kind']
  /** Supplied by the authenticated adapter using the interaction route. */
  mode: 'addressed_to_agent' | 'ambient'
  /** All people whose data can appear in the excerpt. */
  subjectPersonIds: readonly string[]
  requesterPersonId?: string
  addresseePersonId?: string
  episode?: SemanticEpisode
  timeOrigin?: TimeOrigin
  /** An earlier Router lane may already have scheduled a direct reminder from this exact source message. */
  legacyRequestHistory?: true
  inboxOneShotOwner?: InboxReminderOwner
  now: number
}

export interface ScopedEvidenceProjectionPolicy {
  scopeId: string
  timeZone: string
  purpose: string
  sourceKeys: readonly string[]
  acceptFacts: boolean
  /** Exact predicates that this visual or connector source may recognize. */
  observationPredicates?: readonly { key: string; value: SemanticValue }[]
  observationBinding?: ObservationBinding
  addressedReminders?: { channelsByRecipient: Readonly<Record<string, string>> }
  ambientReminders?: { channelsBySpeakerAndRecipient: Readonly<Record<string, Readonly<Record<string, string>>>> }
  ambientHandovers?: readonly AmbientHandover[]
  handoverSourceBinding?: { endpointId: string; revision: number }
  /** Maximum lifetime of explicit standing ambient agreements, measured from the source timestamp. */
  futureEpisodeWindowMs?: number
  /** Set only by the native room audio adapter, which supplies verified predecessor references. */
  verifyRoomContinuations?: true
  /** Exact native room endpoint revision behind both the original rule and an explicit later address. */
  roomSourceBinding?: { endpointId: string; revision: number }
  bindStandingConditions?: (candidate: CandidateIntent, authorizedRecipient: string, now: number) =>
    { when: SemanticPredicate[]; exceptions: SemanticPredicate[][] } | undefined
  rolesByPerson?: Readonly<Record<string, readonly string[]>>
  /** Clock used to recheck expiry after waiting for the extractor. */
  clock?: () => number
  active?: () => boolean
}

export interface AmbientHandover {
  speakerId: string
  addresseeId: string
  recipientId: string
  aliases: string[]
  channel: string
  validForMs: number
}

export const proposalActivationReasons = [
  'review_required', 'interaction_unverified', 'party_mismatch', 'conditions_missing',
  'standing_window_unavailable', 'standing_window_expired', 'episode_unverified',
  'channel_unavailable', 'delivery_not_authorized', 'time_unresolved', 'time_outside_window', 'condition_binding_unavailable',
  'legacy_request_history', 'inbox_reminder_owned',
] as const

export type ProposalActivationReason = (typeof proposalActivationReasons)[number]

export interface ProjectedIntent {
  id: string
  state: 'proposed' | 'active'
  candidate: CandidateIntent
  reason?: ProposalActivationReason
}

export interface ScopedEvidenceProjectionResult {
  status: 'projected' | 'duplicate' | 'denied' | 'empty'
  claims: Claim[]
  intents: ProjectedIntent[]
  decisions: SemanticDecision[]
  withdrawnActionIds?: string[]
}

interface PredicateContext {
  sourceKey: string
  kind: ExtractionEvidence['kind']
  subjectIds: string[]
  keys: string[]
}

interface Basis {
  evidence: Evidence
  people: Person[]
  speaker?: string
  addressee?: string
}

const excerptLimit = 4000

export function canProjectEvidence(
  runtime: MemoryRuntime,
  input: ScopedEvidenceProjectionInput,
  policy: ScopedEvidenceProjectionPolicy,
): boolean {
  return Boolean(authorize(runtime, input, policy, input.evidence, input.now))
}
const schema = `
  CREATE TABLE IF NOT EXISTS v2_evidence_projection (
    scope_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    basis_key TEXT NOT NULL,
    intents_json TEXT CHECK(json_valid(intents_json)),
    PRIMARY KEY (scope_id, evidence_id, purpose),
    FOREIGN KEY (scope_id, evidence_id) REFERENCES memory_evidence(scope_id, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_projection_predicates (
    scope_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    context_json TEXT NOT NULL CHECK(json_valid(context_json)),
    PRIMARY KEY (scope_id, evidence_id, purpose),
    FOREIGN KEY (scope_id, evidence_id, purpose) REFERENCES v2_evidence_projection(scope_id, evidence_id, purpose)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_room_standing_rule (
    scope_id TEXT NOT NULL, intent_id TEXT NOT NULL, purpose TEXT NOT NULL, evidence_id TEXT NOT NULL,
    endpoint_id TEXT NOT NULL, binding_revision INTEGER NOT NULL, speaker_id TEXT NOT NULL, recipient_id TEXT NOT NULL,
    PRIMARY KEY (scope_id, intent_id),
    FOREIGN KEY (scope_id,evidence_id,purpose) REFERENCES v2_evidence_projection(scope_id,evidence_id,purpose)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS v2_room_standing_parties ON v2_room_standing_rule
    (scope_id,purpose,endpoint_id,binding_revision,speaker_id,recipient_id);
`

/** Schedules a complete source-verified clock request inside the caller's ownership transaction. */
export function putVerifiedInboxReminder(runtime: MemoryRuntime, input: ScopedEvidenceProjectionInput,
  policy: ScopedEvidenceProjectionPolicy, request: { time: TimeIntent; message: string }, route: string): NoticeIntent | undefined {
  const basis = authorize(runtime, input, policy, input.evidence, input.now)
  if (!basis?.speaker || basis.people.length !== 1 || basis.addressee) return
  const origin = { kind: 'message' as const, id: basis.evidence.id }
  const candidate: CandidateIntent = {
    evidenceIds: [basis.evidence.id], actor: { personId: basis.speaker }, recipientPersonId: basis.speaker,
    when: [], exceptions: [], time: request.time, message: request.message,
  }
  const id = projectedIntentId(basis.evidence.id, policy.purpose, candidate)
  const intent = activeNotice(runtime, input, policy, basis, { kind: 'message', subjectIds: [basis.speaker] },
    candidate, origin, undefined, id, input.now, false)
  if (typeof intent === 'string' || intent.rule.due_at === undefined || basis.evidence.occurredFrom === undefined
    || intent.rule.due_at <= basis.evidence.occurredFrom) return
  runtime.store.appendEvidence(input.evidence)
  const pinned = { ...intent, inboxReminderRoute: route }
  runtime.putIntent(pinned)
  return pinned
}

/** Applies a trusted source's excerpt to one scope and checks grants before inference and before committing. */
export async function projectScopedEvidence(
  runtime: MemoryRuntime,
  extractor: SemanticExtractor,
  input: ScopedEvidenceProjectionInput,
  policy: ScopedEvidenceProjectionPolicy,
): Promise<ScopedEvidenceProjectionResult> {
  const { store } = runtime
  if (input.evidence.scopeId !== policy.scopeId || !policy.sourceKeys.includes(input.evidence.sourceKey)
    || (input.episode && input.episode.scope_id !== policy.scopeId)
    || !Number.isSafeInteger(input.now)) return empty('denied')
  store.db.exec(schema)
  const admission = store.transaction(() => {
    if (!authorize(runtime, input, policy, input.evidence, input.now)) return { status: 'denied' } as const
    const { evidence } = store.appendEvidence(input.evidence)
    const basis = authorize(runtime, input, policy, evidence, input.now)
    if (!basis) return { status: 'denied' } as const

    const excerpt = evidenceText(evidence, input.kind)
    if (!excerpt) return { status: 'empty' } as const
    const origin = input.timeOrigin ?? { kind: input.kind === 'message' ? 'message' : 'observation', id: evidence.id }
    const episode = trustedEpisode(input, policy, basis)
    const basisKey = digest(input.mode, input.kind, basis.speaker, basis.addressee, basis.people.map(person => person.id), origin, episode)
    const stored = readProjection(runtime, evidence.id, policy)
    if (stored && stored.basis_key !== basisKey) return { status: 'denied' } as const
    if (stored && stored.intents_json !== null) return { status: 'duplicate' } as const
    store.db.prepare('INSERT INTO v2_evidence_projection VALUES (?, ?, ?, ?, NULL) ON CONFLICT DO NOTHING')
      .run(policy.scopeId, evidence.id, policy.purpose, basisKey)
    return { status: 'ready', basis, excerpt, origin, episode, basisKey } as const
  })
  if (admission.status !== 'ready') return empty(admission.status)

  const { basis, excerpt, origin, episode, basisKey } = admission
  const knownPeople = new Set(basis.people.map(person => person.id))
  const observation = isObservation(input.kind)
  const observationPredicates = observation ? policy.observationPredicates : undefined
  const recognizes = ({ key, value }: { key: string; value: SemanticValue }) => observationPredicates === undefined
    || observationPredicates.some(predicate => predicate.key === key && predicate.value === value)
  const observedPersonId = observation ? episode?.actor?.person_id : undefined
  const predicateHints = observedPersonId && episode
    ? runtime.observationPredicateHints(episode, policy.purpose, input.now, recognizes,
      policy.observationBinding && { ...policy.observationBinding, sourceKey: basis.evidence.sourceKey })
      .map(({ key, value, exclusive }) => ({ key, value, exclusive })) : []
  const noScopedPredicates = observationPredicates !== undefined
    && (!observationPredicates.length || (episode !== undefined && !predicateHints.length))
  const standingContext = standingExceptionContext(runtime, input, policy, basis, input.now)
  const dayStatement = temporaryPermissionContext(runtime, input, policy, basis, input.now, standingContext)
  const handoverRoutes = policy.handoverSourceBinding && input.mode === 'ambient' && input.kind === 'asr'
    ? policy.ambientHandovers?.filter(route => route.speakerId === basis.speaker && route.addresseeId === basis.addressee) : undefined
  const vocative = roomVocative(input, policy, basis)
  const extractionInput: SemanticExtractionInput = {
    scopeId: policy.scopeId,
    timeZone: policy.timeZone,
    interactionMode: input.mode,
    evidence: [{
      id: basis.evidence.id,
      kind: input.kind,
      text: excerpt,
      occurredAt: basis.evidence.occurredFrom,
      timeOrigin: origin,
      speakerPersonId: basis.speaker,
      addresseePersonId: basis.addressee,
      ...(typeof vocative === 'string' && { addresseeVocative: vocative }),
      observedPersonId,
    }],
    people: basis.people.map(person => ({
      id: person.id,
      name: person.displayName,
      roles: [...(ownValue(policy.rolesByPerson, person.id) ?? [])],
    })),
    predicateKeys: priorPredicateKeys(runtime, policy, knownPeople, input.now)
      .filter(key => observationPredicates === undefined || observationPredicates.some(predicate => predicate.key === key)),
    ...(predicateHints.length && { predicateHints }),
    ...(handoverRoutes?.length && { handoverRecipients: handoverRoutes.map(route => ({ personId: route.recipientId, aliases: route.aliases })) }),
    ...(standingContext && { standingException: {
      originalText: standingContext.originalText,
      action: standingContext.candidate.message,
      conditions: standingContext.candidate.when
        .map(predicate => predicate.value).filter((value): value is string => typeof value === 'string'),
    } }),
  }
  const handover = exactHandover(extractionInput)
  const result: SemanticExtractionResult = handover || dayStatement ? { intents: [], facts: [] }
    : noScopedPredicates ? { intents: [], facts: [], observationGrounding: 'no_conditions' } : await extractor(extractionInput)

  return store.transaction(() => {
    const now = Math.max(input.now, policy.clock?.() ?? input.now)
    if (!Number.isSafeInteger(now) || !authorize(runtime, input, policy, basis.evidence, now)) return empty('denied')
    const stored = readProjection(runtime, basis.evidence.id, policy)
    if (stored?.basis_key !== basisKey) return empty('denied')
    if (stored.intents_json !== null) return empty('duplicate')

    const claims: Claim[] = []
    const accepted = new Map<string, CandidateFact>()
    if (policy.acceptFacts) {
      for (const fact of result.facts) {
        if (!recognizes(fact) || !citesBasis(fact, basis) || (fact.personId !== null && !knownPeople.has(fact.personId))) continue
        const id = 'claim:' + digest(policy.purpose, basis.evidence.id, fact.personId, fact.key, fact.value, fact.truth, fact.origin)
        if (fact.refutationOnly === true) {
          if (input.kind === 'connector' && result.observationGrounding === 'judged' && fact.truth === false
            && fact.origin === 'observed' && episode && fact.personId === episode.actor?.person_id) {
            accepted.set('refutation:' + id, fact)
          }
          continue
        }
        if (accepted.has(id)) continue
        accepted.set(id, fact)
        const origin = fact.origin === 'observed' && !isObservation(input.kind) ? 'reported' : fact.origin
        claims.push(store.putClaim({
          id,
          scopeId: policy.scopeId,
          revision: 1,
          subjectPersonId: fact.personId ?? undefined,
          perspectivePersonId: origin === 'reported' ? basis.speaker : undefined,
          predicate: fact.key,
          value: fact.value,
          origin,
          state: 'asserted',
          recordedAt: now,
          validFrom: basis.evidence.occurredFrom,
          validTo: isObservation(input.kind) ? basis.evidence.occurredTo : undefined,
          evidence: [{ evidenceId: basis.evidence.id, stance: fact.truth ? 'supports' : 'contradicts' }],
        }, { purpose: policy.purpose }))
      }
    }

    const basisAccess: EvidenceAccess = { kind: input.kind, subjectIds: [...knownPeople] }
    const withdrawnActionIds = result.standingException && standingContext
      ? applyStandingException(runtime, input, policy, basis, standingContext.intent, result.standingException, now)
      : []
    if (dayStatement) {
      withdrawnActionIds.push(...applyTemporaryStandingPermission(runtime, input, policy, basis, basisAccess, dayStatement, now))
    }
    const intents = new Map<string, ProjectedIntent>()
    const handoverRoute = handover && handoverRoutes?.find(route => route.recipientId === handover.recipientPersonId)
    if (handover && handoverRoute) {
      const projected = projectHandover(runtime, policy, basis, handover, handoverRoute, now)
      if (projected) intents.set(projected.id, projected)
    }
    for (const candidate of input.inboxOneShotOwner === 'v2' ? [] : result.intents) {
      if (!citesBasis(candidate, basis) || !validCandidatePeople(candidate, knownPeople, policy)) continue
      const id = projectedIntentId(basis.evidence.id, policy.purpose, candidate)
      if (intents.has(id)) continue
      const needsReview = result.standingReviewRequired !== undefined && (candidate.appliesTo === 'future_episodes'
        || (result.standingReviewRequired === 'conditional' && candidate.when.length > 0))
      const activation = needsReview ? 'review_required' : activeNotice(runtime, input, policy, basis, basisAccess,
        candidate, origin, episode, id, now, result.compiledStanding === true)
      if (typeof activation === 'string') {
        intents.set(id, { id, state: 'proposed', candidate, reason: activation })
      } else {
        runtime.putIntent(activation)
        rememberRoomStandingRule(runtime, input, policy, basis, candidate, activation)
        intents.set(id, { id, state: 'active', candidate })
      }
    }

    const facts: SemanticEvidence['facts'] = episode && isObservation(input.kind) && result.observationGrounding !== 'no_conditions'
      ? [...accepted.values()].filter(fact =>
        fact.origin === 'observed' && fact.personId !== null && fact.personId === episode.actor?.person_id,
      ).map(({ key, value, truth, refutationOnly }) => ({ key, value, truth, ...(refutationOnly && { refutationOnly }) }))
      : []
    let decisions: SemanticDecision[] = []
    if (episode && (facts.length || result.observationGrounding !== undefined)) {
      decisions = runtime.recordObservation(basis.evidence, episode, facts, now, {
        access: basisAccess, purpose: policy.purpose,
        ...(observation && policy.observationBinding && { observationBinding: policy.observationBinding }),
      })
    } else if (episode && [...intents.values()].some(intent => intent.state === 'active' && intent.candidate.when.length)) {
      decisions = runtime.evaluateEpisode(episode, now)
    }
    const committed: ScopedEvidenceProjectionResult = { status: 'projected', claims, intents: [...intents.values()], decisions,
      ...(withdrawnActionIds.length && { withdrawnActionIds }) }
    store.db.prepare(`UPDATE v2_evidence_projection SET intents_json = ?
      WHERE scope_id = ? AND evidence_id = ? AND purpose = ?`)
      .run(JSON.stringify(committed.intents), policy.scopeId, basis.evidence.id, policy.purpose)
    const context: PredicateContext = {
      sourceKey: basis.evidence.sourceKey,
      kind: input.kind,
      subjectIds: [...knownPeople],
      keys: [...new Set([
        ...claims.map(claim => claim.predicate),
        ...committed.intents.filter(intent => intent.state === 'active')
          .flatMap(({ candidate }) => [...candidate.when, ...candidate.exceptions.flat()]).map(predicate => predicate.key),
      ])],
    }
    if (context.keys.length) {
      store.db.prepare('INSERT INTO v2_projection_predicates VALUES (?, ?, ?, ?)')
        .run(policy.scopeId, basis.evidence.id, policy.purpose, JSON.stringify(context))
    }
    return committed
  })
}

function empty(status: ScopedEvidenceProjectionResult['status']): ScopedEvidenceProjectionResult {
  return { status, claims: [], intents: [], decisions: [] }
}

function digest(...items: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(items)).digest('hex')
}

export function projectedIntentId(evidenceId: string, purpose: string, candidate: CandidateIntent): string {
  return 'intent:' + digest(evidenceId, purpose, candidate)
}

function readProjection(runtime: MemoryRuntime, evidenceId: string, policy: ScopedEvidenceProjectionPolicy) {
  return runtime.store.db.prepare(`SELECT basis_key, intents_json FROM v2_evidence_projection
    WHERE scope_id = ? AND evidence_id = ? AND purpose = ?`)
    .get(policy.scopeId, evidenceId, policy.purpose) as { basis_key: string; intents_json: string | null } | undefined
}

function priorPredicateKeys(
  runtime: MemoryRuntime,
  policy: ScopedEvidenceProjectionPolicy,
  subjects: ReadonlySet<string>,
  now: number,
): string[] {
  const active = runtime.store.listGrants(policy.scopeId, now)
  const rows = runtime.store.db.prepare(`SELECT context_json FROM v2_projection_predicates
    WHERE scope_id = ? AND purpose = ? ORDER BY rowid DESC LIMIT 60`)
    .all(policy.scopeId, policy.purpose) as Array<{ context_json: string }>
  const keys = new Set<string>()
  for (const row of rows) {
    const context = JSON.parse(row.context_json) as PredicateContext
    if (!policy.sourceKeys.includes(context.sourceKey) || !context.subjectIds.some(id => subjects.has(id))) continue
    if (!context.subjectIds.every(id => active.some(grant =>
      canRememberEvidence(grant, id, policy.purpose, context.sourceKey, context.kind),
    ))) continue
    for (const key of context.keys) keys.add(key)
  }
  return [...keys].slice(0, 60)
}

function participant(evidence: Evidence, relation: 'speaker' | 'addressee', declared?: string): string | false | undefined {
  const ids = new Set(evidence.participants?.filter(item => item.relation === relation).map(item => item.personId).filter(Boolean) ?? [])
  if (declared && ids.size > 0 && (ids.size !== 1 || !ids.has(declared))) return false
  return declared ?? (ids.size === 1 ? [...ids][0] : undefined)
}

function authorize(
  runtime: MemoryRuntime,
  input: ScopedEvidenceProjectionInput,
  policy: ScopedEvidenceProjectionPolicy,
  evidence: Evidence,
  now: number,
): Basis | undefined {
  if (runtime.store.isEvidenceWithdrawn(evidence.scopeId, evidence.id)
    || evidence.parentIds?.some(id => runtime.store.isEvidenceWithdrawn(evidence.scopeId, id))) return
  if (policy.active?.() === false || evidence.scopeId !== policy.scopeId || !policy.sourceKeys.includes(evidence.sourceKey)
    || new Set(input.subjectPersonIds).size !== input.subjectPersonIds.length
    || !input.subjectPersonIds.length || input.subjectPersonIds.length > 40) return

  const subjectIds = new Set(input.subjectPersonIds)
  const speaker = participant(evidence, 'speaker', input.requesterPersonId)
  const addressee = participant(evidence, 'addressee', input.addresseePersonId)
  if (speaker === false || addressee === false || (speaker && !subjectIds.has(speaker)) || (addressee && !subjectIds.has(addressee))) return
  if (evidence.participants?.some(part => part.personId
    ? !subjectIds.has(part.personId)
    : part.relation === 'speaker' || part.relation === 'data_subject')) return
  if (input.episode?.actor?.person_id && !subjectIds.has(input.episode.actor.person_id)) return

  const active = runtime.store.listGrants(policy.scopeId, now)
  const people: Person[] = []
  for (const id of [...subjectIds].sort()) {
    const person = runtime.store.getPerson(policy.scopeId, id)
    if (!person || !active.some(grant => canRememberEvidence(grant, id, policy.purpose, evidence.sourceKey, input.kind))) return
    people.push(person)
  }
  return { evidence, people, speaker, addressee }
}

function ownValue<T>(map: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return map && Object.hasOwn(map, key) ? map[key] : undefined
}

function restrictions(grant: Grant) {
  const value = grant.restrictions
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function matchesDelivery(grant: Grant, recipient: string, channel: string, purpose: string, sourceKey: string,
  ambient: boolean, routeId?: string): boolean {
  if (grant.subjectPersonId !== recipient || grant.granteeRef !== 'kairos' || grant.purpose !== purpose
    || grant.operation !== 'deliver' || grant.revokedAt !== undefined) return false
  const limits = restrictions(grant)
  if (!limits || !Array.isArray(limits.channels) || !limits.channels.includes(channel)) return false
  if (Object.keys(limits).some(key => !['channels', 'sourceKeys', 'routeIds'].includes(key))) return false
  if (channel !== 'local-file' && (!routeId || !Array.isArray(limits.routeIds) || !limits.routeIds.includes(routeId))) return false
  return limits.sourceKeys === undefined ? !ambient : Array.isArray(limits.sourceKeys) && limits.sourceKeys.includes(sourceKey)
}

function evidenceText(evidence: Evidence, kind: ExtractionEvidence['kind']): string {
  const payload = evidence.payload
  const key = kind === 'asr' ? 'transcript' : kind === 'vlm' ? 'summary' : 'text'
  const content = typeof payload === 'string' ? payload
    : payload && typeof payload === 'object' && !Array.isArray(payload) ? payload[key] : undefined
  return typeof content === 'string' ? content.trim().slice(0, excerptLimit) : ''
}

function trustedEpisode(input: ScopedEvidenceProjectionInput, policy: ScopedEvidenceProjectionPolicy, basis: Basis): SemanticEpisode | undefined {
  const { episode } = input
  const person = episode?.actor?.person_id
  if (!episode || episode.event_at !== basis.evidence.occurredFrom || !person || episode.actor?.certainty !== 'confirmed') return
  return { ...episode, actor: { person_id: person, certainty: 'confirmed', roles: ownValue(policy.rolesByPerson, person) } }
}

function isObservation(kind: ExtractionEvidence['kind']): boolean {
  return kind === 'vlm' || kind === 'connector'
}

function citesBasis(candidate: { evidenceIds: string[] }, basis: Basis): boolean {
  return candidate.evidenceIds.length === 1 && candidate.evidenceIds[0] === basis.evidence.id
}

type StandingContext = { intent: NoticeIntent; candidate: CandidateIntent; originalText: string }
type DayPermissionContext = { intent: NoticeIntent; effect: 'allow' | 'revoke' }

function roomVocative(input: ScopedEvidenceProjectionInput, policy: ScopedEvidenceProjectionPolicy, basis: Basis): string | undefined {
  const { payload } = basis.evidence
  if (!policy.verifyRoomContinuations || input.kind !== 'asr' || input.mode !== 'ambient' || !basis.addressee
    || !payload || typeof payload !== 'object' || Array.isArray(payload)) return
  if (typeof payload.addresseeVocative === 'string') return payload.addresseeVocative
}

function rememberRoomStandingRule(runtime: MemoryRuntime, input: ScopedEvidenceProjectionInput, policy: ScopedEvidenceProjectionPolicy,
  basis: Basis, candidate: CandidateIntent, intent: NoticeIntent): void {
  const room = policy.roomSourceBinding
  const { evidence, speaker, addressee } = basis
  if (!room || !policy.verifyRoomContinuations || input.kind !== 'asr' || input.mode !== 'ambient'
    || !speaker || !addressee || basis.people.length !== 2 || evidence.occurredTo === undefined
    || candidate.appliesTo !== 'future_episodes' || candidate.time || !candidate.when.length
    || candidate.actor?.personId !== addressee || candidate.recipientPersonId !== addressee) return
  runtime.store.db.prepare(`INSERT INTO v2_room_standing_rule
    (scope_id,intent_id,purpose,evidence_id,endpoint_id,binding_revision,speaker_id,recipient_id) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT DO NOTHING`).run(policy.scopeId, intent.rule.id, policy.purpose, evidence.id, room.endpointId, room.revision, speaker, addressee)
}

function temporaryPermissionContext(runtime: MemoryRuntime, input: ScopedEvidenceProjectionInput, policy: ScopedEvidenceProjectionPolicy,
  basis: Basis, now: number, linked: StandingContext | undefined): DayPermissionContext | undefined {
  const { evidence, speaker, addressee } = basis
  const excerpt = evidenceText(evidence, 'asr')
  const vocative = roomVocative(input, policy, basis)
  const standalone = vocative ? withoutVerifiedVocative(excerpt, vocative) : undefined
  const effectFor = (text: string, candidate: CandidateIntent, originalText: string) => exactDayPermission({
    task: 'standing_exception', text, originalText, action: candidate.message, conditions: [],
  })
  if (linked) {
    const effect = effectFor(standalone ?? excerpt, linked.candidate, linked.originalText)
    if (effect) return { intent: linked.intent, effect }
  }

  const room = policy.roomSourceBinding
  if (!room || !standalone || !parseDayPermissionStatement(standalone) || !speaker || !addressee || speaker === addressee
    || basis.people.length !== 2 || evidence.parentIds?.length || evidence.occurredFrom === undefined) return
  const configuredChannel = ownValue(ownValue(policy.ambientReminders?.channelsBySpeakerAndRecipient, speaker), addressee)
  if (!configuredChannel) return
  const terminal = runtime.terminalFor(policy.scopeId, addressee, configuredChannel)
  if (configuredChannel !== 'local-file' && !terminal) return
  if (!runtime.store.listGrants(policy.scopeId, now).some(grant =>
    matchesDelivery(grant, addressee, configuredChannel, policy.purpose, evidence.sourceKey, true, terminal?.id))) return
  const candidates = runtime.store.db.prepare(`SELECT intent_id,evidence_id FROM v2_room_standing_rule
    WHERE scope_id=? AND purpose=? AND endpoint_id=? AND binding_revision=? AND speaker_id=? AND recipient_id=?`)
    .all(policy.scopeId, policy.purpose, room.endpointId, room.revision, speaker, addressee) as { intent_id: string; evidence_id: string }[]
  const historicalInput = { ...input, requesterPersonId: undefined, addresseePersonId: undefined, episode: undefined }
  const isOriginalDirection = (source: Evidence): boolean => {
    if (source.kind !== 'asr' || source.sourceKey !== evidence.sourceKey || source.occurredTo === undefined
      || source.occurredTo > evidence.occurredFrom!) return false
    const verified = authorize(runtime, historicalInput, policy, source, now)
    return verified?.speaker === speaker && verified.addressee === addressee
  }
  let found: DayPermissionContext | undefined
  for (const row of candidates) {
    const intent = runtime.getIntent(policy.scopeId, row.intent_id)
    if (!intent || intent.state !== 'active' || intent.rule.source !== 'ambient_claim' || intent.episodeId || intent.handoverRoute
      || intent.recipientId !== addressee || intent.rule.actor?.person_id !== addressee || intent.purpose !== policy.purpose
      || intent.channel !== configuredChannel || intent.rule.due_at !== undefined || !intent.rule.when?.length
      || intent.rule.valid_until === undefined || intent.rule.valid_until <= now
      || (intent.channel !== 'local-file' && (terminal?.id !== intent.terminal?.id || terminal?.revision !== intent.terminal?.revision))) continue
    const original = runtime.store.getEvidence(policy.scopeId, row.evidence_id)
    const currentBasis = intent.basisEvidenceId === row.evidence_id ? original : runtime.store.getEvidence(policy.scopeId, intent.basisEvidenceId)
    if (!original || !isOriginalDirection(original) || !currentBasis || !isOriginalDirection(currentBasis)) continue
    const projection = readProjection(runtime, original.id, policy)
    const candidate = projection?.intents_json && (JSON.parse(projection.intents_json) as ProjectedIntent[])
      .find(item => item.id === row.intent_id && item.state === 'active')?.candidate
    if (!candidate || candidate.message !== intent.text) continue
    const effect = effectFor(standalone, candidate, evidenceText(original, 'asr'))
    if (!effect) continue
    if (found) return
    found = { intent, effect }
  }
  return found
}

/** Walk only ordered, admitted turns between the same two people in the same room and purpose. */
function standingExceptionContext(
  runtime: MemoryRuntime, input: ScopedEvidenceProjectionInput, policy: ScopedEvidenceProjectionPolicy, basis: Basis, now: number,
): StandingContext | undefined {
  const { evidence, speaker, addressee } = basis
  if (!policy.verifyRoomContinuations || input.kind !== 'asr' || input.mode !== 'ambient'
    || !speaker || !addressee || basis.people.length !== 2 || evidence.occurredTo === undefined
    || evidence.parentIds?.length !== 1) return
  const seen = new Set([evidence.id])
  const candidates = new Map<string, { candidate: CandidateIntent; originalText: string }>()
  let turn = evidence
  while (turn.parentIds?.length) {
    const [previousId] = turn.parentIds
    if (turn.parentIds.length !== 1 || !previousId || seen.size >= roomMaxTurns || seen.has(previousId)) return
    const previous = runtime.store.getEvidence(policy.scopeId, previousId)
    if (!previous || previous.kind !== 'asr' || previous.sourceKey !== evidence.sourceKey || previous.occurredTo === undefined
      || turn.occurredFrom === undefined || previous.occurredTo > turn.occurredFrom
      || evidence.occurredTo - previous.occurredTo > roomContinuationWindowMs) return
    const parties = authorize(runtime, { ...input, requesterPersonId: undefined, addresseePersonId: undefined, episode: undefined },
      policy, previous, now)
    const sameDirection = parties?.speaker === speaker && parties?.addressee === addressee
    if (!sameDirection && (parties?.speaker !== addressee || parties.addressee !== speaker)) return
    const projection = readProjection(runtime, previousId, policy)
    if (!projection?.intents_json) return
    if (sameDirection) {
      for (const { id, state, candidate } of JSON.parse(projection.intents_json) as ProjectedIntent[]) {
        if (state !== 'active' || candidate.appliesTo !== 'future_episodes' || candidate.time || !candidate.when.length
          || candidate.actor?.personId !== addressee || candidate.recipientPersonId !== addressee || candidate.evidenceIds[0] !== previousId) continue
        candidates.set(id, { candidate, originalText: evidenceText(previous, 'asr') })
      }
    }
    seen.add(previousId)
    turn = previous
  }
  const matches = [...candidates].flatMap(([id, origin]) => {
    const intent = runtime.getIntent(policy.scopeId, id)
    const channel = ownValue(ownValue(policy.ambientReminders?.channelsBySpeakerAndRecipient, speaker), addressee)
    if (!intent || intent.state === 'canceled' || intent.rule.source !== 'ambient_claim' || intent.episodeId
      || intent.recipientId !== addressee || intent.purpose !== policy.purpose || intent.channel !== channel
      || !seen.has(intent.basisEvidenceId) || !origin.originalText
      || intent.rule.valid_until === undefined || intent.rule.valid_until <= now) return []
    const terminal = runtime.terminalFor(policy.scopeId, addressee, intent.channel)
    if (intent.channel !== 'local-file' && (!terminal || terminal.id !== intent.terminal?.id || terminal.revision !== intent.terminal.revision)) return []
    const grants = runtime.store.listGrants(policy.scopeId, now)
    if (!grants.some(grant => matchesDelivery(grant, addressee, intent.channel, policy.purpose, evidence.sourceKey, true, terminal?.id))) return []
    return [{ intent, ...origin }]
  })
  if (matches.length === 1) return matches[0]
}

function applyStandingException(
  runtime: MemoryRuntime, input: ScopedEvidenceProjectionInput, policy: ScopedEvidenceProjectionPolicy, basis: Basis,
  startingIntent: NoticeIntent, amendment: NonNullable<SemanticExtractionResult['standingException']>, now: number,
): string[] {
  const current = standingExceptionContext(runtime, input, policy, basis, now)
  if (!current || current.intent.rule.id !== startingIntent.rule.id
    || current.intent.basisEvidenceId !== startingIntent.basisEvidenceId) return []
  const { intent, candidate } = current
  const appended = amendment.exceptions
  const bound = policy.bindStandingConditions
    ? policy.bindStandingConditions({ ...candidate, when: [], exceptions: appended }, intent.recipientId, now)?.exceptions
    : appended
  if (!bound?.length) return []
  const previousExceptions = intent.rule.exceptions ?? []
  const exceptions = previousExceptions.map(group => [...group])
  const groupKey = (group: readonly SemanticPredicate[]) => JSON.stringify(group.map(condition => JSON.stringify(condition)).sort())
  const present = new Set(exceptions.map(groupKey))
  for (const group of bound) {
    if (!group.length) continue
    const key = groupKey(group)
    if (present.has(key)) continue
    present.add(key)
    exceptions.push(group)
  }
  if (exceptions.length === previousExceptions.length) return []
  return runtime.reviseStandingExceptions(policy.scopeId, intent.rule.id, intent.revision, basis.evidence.id, exceptions)?.withdrawnActionIds ?? []
}

function applyTemporaryStandingPermission(
  runtime: MemoryRuntime, input: ScopedEvidenceProjectionInput, policy: ScopedEvidenceProjectionPolicy, basis: Basis,
  access: EvidenceAccess, starting: DayPermissionContext, now: number,
): string[] {
  const current = temporaryPermissionContext(runtime, input, policy, basis, now, standingExceptionContext(runtime, input, policy, basis, now))
  if (!current || current.intent.rule.id !== starting.intent.rule.id || current.intent.revision !== starting.intent.revision
    || current.effect !== starting.effect) return []
  const { intent, effect } = current
  const { occurredFrom, occurredTo } = basis.evidence
  if (occurredFrom === undefined || occurredTo === undefined || occurredTo > now) return []
  const from = Temporal.Instant.fromEpochMilliseconds(occurredFrom).toZonedDateTimeISO(policy.timeZone)
  const to = Temporal.Instant.fromEpochMilliseconds(occurredTo).toZonedDateTimeISO(policy.timeZone)
  if (!from.toPlainDate().equals(to.toPlainDate())) return []
  const midnight = to.add({ days: 1 }).startOfDay().epochMilliseconds
  const expires = Math.min(midnight, intent.rule.valid_until ?? Infinity)
  return runtime.addTemporaryStandingPermission(policy.scopeId, intent.rule.id, intent.revision,
    basis.evidence.id, access, occurredTo, expires, now, effect)
}

function validCandidatePeople(candidate: CandidateIntent, known: Set<string>, policy: ScopedEvidenceProjectionPolicy): boolean {
  const actor = candidate.actor
  if (candidate.recipientPersonId !== null && !known.has(candidate.recipientPersonId)) return false
  if (actor?.personId && !known.has(actor.personId)) return false
  const role = actor?.role
  if (role && ![...known].some(id => ownValue(policy.rolesByPerson, id)?.includes(role))) return false
  return true
}

function projectHandover(runtime: MemoryRuntime, policy: ScopedEvidenceProjectionPolicy, basis: Basis,
  handover: HandoverCandidate, route: AmbientHandover, now: number): ProjectedIntent | undefined {
  const source = policy.handoverSourceBinding
  const from = basis.evidence.occurredTo ?? basis.evidence.occurredFrom
  const { recipientId, speakerId, addresseeId, channel, validForMs } = route
  if (!source || from === undefined || from > now || !Number.isSafeInteger(validForMs) || validForMs <= 0) return
  const until = from + validForMs
  if (!Number.isSafeInteger(until) || now >= until) return
  const grants = runtime.store.listGrants(policy.scopeId, now)
  if (!grants.some(grant => grant.validFrom <= from
    && canRememberEvidence(grant, recipientId, policy.purpose, basis.evidence.sourceKey, 'asr'))) return

  const candidate = { evidenceIds: [basis.evidence.id], actor: { personId: recipientId }, recipientPersonId: recipientId,
    when: handover.when, exceptions: [], time: null, message: handover.message }
  const id = projectedIntentId(basis.evidence.id, policy.purpose, candidate)
  const terminal = runtime.terminalFor(policy.scopeId, recipientId, channel)
  if (!grants.some(grant => matchesDelivery(grant, recipientId, channel, policy.purpose, basis.evidence.sourceKey, true, terminal?.id))) {
    return { id, state: 'proposed', candidate, reason: 'delivery_not_authorized' }
  }
  const conditions = policy.bindStandingConditions?.(candidate, recipientId, now)
  if (!conditions?.when.length || conditions.when.some(predicate => !predicate.connector)) {
    return { id, state: 'proposed', candidate, reason: 'condition_binding_unavailable' }
  }
  runtime.putIntent({
    rule: { id, scope_id: policy.scopeId, source: 'ambient_claim', actor: { person_id: recipientId }, when: conditions.when,
      valid_from: from, valid_until: until, max_evidence_age_ms: 30_000 },
    handoverRoute: { scopeId: policy.scopeId, purpose: policy.purpose, sourceKey: basis.evidence.sourceKey,
      endpointId: source.endpointId, sourceRevision: source.revision, speakerId, addresseeId, recipientId },
    basisEvidenceId: basis.evidence.id, basisAccess: { kind: 'asr', subjectIds: [speakerId, addresseeId, recipientId] },
    recipientId, purpose: policy.purpose, channel, terminal, text: candidate.message, revision: 1, state: 'active',
  })
  return { id, state: 'active', candidate }
}

function activeNotice(
  runtime: MemoryRuntime,
  input: ScopedEvidenceProjectionInput,
  policy: ScopedEvidenceProjectionPolicy,
  basis: Basis,
  basisAccess: EvidenceAccess,
  candidate: CandidateIntent,
  origin: TimeOrigin,
  episode: SemanticEpisode | undefined,
  id: string,
  now: number,
  compiledStanding: boolean,
): NoticeIntent | ProposalActivationReason {
  const recipient = candidate.recipientPersonId
  if (!basis.speaker || (input.kind !== 'message' && input.kind !== 'asr')) return 'interaction_unverified'
  if (!recipient) return 'party_mismatch'
  const ambient = input.mode === 'ambient'
  const role = candidate.actor?.role
  const participantRoles = ownValue(policy.rolesByPerson, recipient) ?? []
  const targetsRecipient = candidate.actor?.personId
    ? candidate.actor.personId === recipient && (!role || participantRoles.includes(role))
    : role !== undefined && participantRoles.includes(role)
  if (ambient && (basis.addressee !== recipient || !targetsRecipient)) return 'party_mismatch'
  if (ambient && !candidate.when.length) return 'conditions_missing'
  const acrossEpisodes = ambient && candidate.appliesTo === 'future_episodes'
  const prospectiveRequest = !ambient && candidate.appliesTo === 'future_episodes' && candidate.when.length > 0
  const sourceTime = basis.evidence.occurredFrom
  if (prospectiveRequest && (sourceTime === undefined || sourceTime > now)) return 'standing_window_unavailable'
  let validUntil: number | undefined
  if (acrossEpisodes) {
    const start = basis.evidence.occurredFrom
    const window = policy.futureEpisodeWindowMs
    if (start === undefined || start > now || window === undefined || !Number.isSafeInteger(window) || window <= 0) {
      return 'standing_window_unavailable'
    }
    validUntil = start + window
    if (!Number.isSafeInteger(validUntil)) return 'standing_window_unavailable'
    if (validUntil <= now) return 'standing_window_expired'
  } else if (ambient && episode?.actor?.person_id !== recipient) return 'episode_unverified'
  const recipientChannels = ambient
    ? ownValue(policy.ambientReminders?.channelsBySpeakerAndRecipient, basis.speaker)
    : policy.addressedReminders?.channelsByRecipient
  const channel = ownValue(recipientChannels, recipient)
  if (typeof channel !== 'string' || !channel.trim()) return 'channel_unavailable'
  const terminal = runtime.terminalFor(policy.scopeId, recipient, channel)
  if (!runtime.store.listGrants(policy.scopeId, now).some(grant =>
    matchesDelivery(grant, recipient, channel, policy.purpose, basis.evidence.sourceKey, ambient, terminal?.id),
  )) return 'delivery_not_authorized'

  let dueAt: number | undefined
  if (candidate.time) {
    try {
      const candidateOrigin = 'origin' in candidate.time ? candidate.time.origin : undefined
      if (candidateOrigin && (candidateOrigin.id !== origin.id || candidateOrigin.kind !== origin.kind)) return 'time_unresolved'
      dueAt = Date.parse(resolveTime(candidate.time, {
        timeZone: policy.timeZone,
        findOrigin: ref => ref.kind === origin.kind && ref.id === origin.id && basis.evidence.occurredFrom !== undefined
          ? new Date(basis.evidence.occurredFrom).toISOString()
          : undefined,
      }).at)
    } catch {
      return 'time_unresolved'
    }
  }
  if (!candidate.when.length && (dueAt === undefined || candidate.exceptions.length)) return 'conditions_missing'
  if (dueAt !== undefined && validUntil !== undefined && dueAt >= validUntil) return 'time_outside_window'
  if (!ambient && input.legacyRequestHistory && !prospectiveRequest) return 'legacy_request_history'
  if (!ambient && input.inboxOneShotOwner && !prospectiveRequest) return 'inbox_reminder_owned'

  let conditions: { when: SemanticPredicate[]; exceptions: SemanticPredicate[][] } = candidate
  if (compiledStanding && policy.bindStandingConditions) {
    if (recipient !== (ambient ? basis.addressee : basis.speaker) || candidate.actor?.personId !== recipient) return 'party_mismatch'
    const bound = policy.bindStandingConditions(candidate, recipient, now)
    if (!bound) return 'condition_binding_unavailable'
    conditions = bound
  }

  return {
    rule: {
      scope_id: policy.scopeId,
      id,
      source: ambient ? 'ambient_claim' : 'explicit_request',
      actor: ambient ? { person_id: recipient } : candidate.actor === null ? undefined : {
        person_id: candidate.actor.personId, role: candidate.actor.role,
      },
      when: conditions.when,
      exceptions: conditions.exceptions,
      due_at: dueAt,
      valid_from: ambient || prospectiveRequest ? sourceTime : undefined,
      ...(prospectiveRequest && { future_episodes_only: true }),
      valid_until: validUntil,
    },
    basisEvidenceId: basis.evidence.id,
    basisAccess,
    episodeId: ambient && !acrossEpisodes ? episode?.id : undefined,
    recipientId: recipient,
    purpose: policy.purpose,
    text: candidate.message,
    channel,
    terminal,
    revision: 1,
    state: 'active',
  }
}
