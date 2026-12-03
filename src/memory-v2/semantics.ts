export type SemanticValue = string | number | boolean

interface SemanticConnectorEndpoint {
  endpointId: string
  bindingRevision: number
}

export interface SemanticObservationBinding extends SemanticConnectorEndpoint {
  source: 'esp32-sense' | 'connector'
  sourceKey: string
}

export interface SemanticPredicate {
  key: string
  value: SemanticValue
  /** An observed different value refutes this predicate only for a single-valued state. */
  exclusive?: boolean
  /** Canonical structured fact accepted from this binding for the displayed predicate. */
  connector?: SemanticConnectorEndpoint & { sourceKey: string; key: string; value: SemanticValue }
  /** Observation of this fact must come from this enrolled camera binding. */
  observation?: SemanticObservationBinding & { source: 'esp32-sense' }
}

export interface SemanticFact {
  key: string
  value: SemanticValue
  /** Supply false when a source has affirmatively ruled out this exact fact. */
  truth?: boolean
  /** Secondary connector evidence can only refute an otherwise unknown required condition. */
  refutationOnly?: true
  /** Positive context reported by the provider that owns this bounded activity. */
  scheduledContext?: true
}

export interface SemanticEvidence {
  id: string
  scope_id: string
  episode_id?: string
  person_id?: string
  event_at: number
  valid_until?: number
  state_source?: string
  connector?: SemanticConnectorEndpoint
  /** A structured source reports that these fields cannot currently be observed. */
  unknown_keys?: readonly string[]
  observationBinding?: SemanticObservationBinding
  /** Acquisition roots, shared by all derivatives of the same original observation. */
  roots: readonly string[]
  facts: readonly SemanticFact[]
}

export interface SemanticActor {
  person_id?: string
  roles?: readonly string[]
  certainty?: 'confirmed' | 'ambiguous'
}

export interface SemanticEpisode {
  id: string
  scope_id: string
  event_at: number
  starts_at?: number
  ends_at?: number
  actor?: SemanticActor
}

export interface SemanticIntent {
  id: string
  scope_id: string
  source: 'ambient_claim' | 'explicit_request'
  actor?: { person_id?: string; role?: string }
  /** Every predicate must be supported. */
  when?: readonly SemanticPredicate[]
  /** Each group is an alternative exception. All its predicates must be supported. */
  exceptions?: readonly (readonly SemanticPredicate[])[]
  due_at?: number
  valid_from?: number
  future_episodes_only?: true
  valid_until?: number
  max_evidence_age_ms?: number
}

export interface SemanticEvaluationInput {
  intent: SemanticIntent
  episode?: SemanticEpisode
  evidence: readonly SemanticEvidence[]
  /** UTC epoch milliseconds, supplied by the caller so decisions are replayable. */
  now: number
  authorization: 'allowed' | 'pending' | 'denied'
  min_independent_sources?: 1 | 2
}

export type SemanticDecision =
  | {
    kind: 'wait'
    reason: 'not_yet_valid' | 'not_due' | 'episode_in_future'
    evidence_ids: string[]
    wake_at: number
  }
  | {
    kind: 'observe'
    reason: 'episode_missing' | 'actor_uncertain' | 'evidence_missing'
      | 'evidence_conflicting' | 'exception_uncertain' | 'independent_sources_missing'
    evidence_ids: string[]
    predicates: SemanticPredicate[]
  }
  | {
    kind: 'silent'
    reason: 'invalid_intent' | 'scope_mismatch' | 'expired' | 'episode_outside_validity'
      | 'actor_mismatch' | 'condition_refuted' | 'exception_applies' | 'temporary_exception_applies'
      | 'authorization_pending' | 'authorization_denied' | 'handover_already_scheduled'
    evidence_ids: string[]
  }
  | {
    kind: 'deliver'
    reason: 'clock_due' | 'conditions_supported'
    evidence_ids: string[]
    proof_expires_at?: number
  }

interface FactProof { evidence: SemanticEvidence; fact: SemanticFact }

interface PredicateEvaluation {
  predicate: SemanticPredicate
  support: FactProof[]
  refutation: FactProof[]
  state: 'supported' | 'refuted' | 'unknown' | 'conflicting'
}

export const DEFAULT_MAX_EVIDENCE_AGE_MS = 120_000

/** Resolve a proposed opportunity. The caller owns accepted claims, grants, and dispatch. */
export function evaluateOpportunity(input: SemanticEvaluationInput): SemanticDecision {
  const { intent, episode, now } = input
  const conditions = intent.when ?? []
  const exceptions = intent.exceptions ?? []
  const { due_at, valid_from, valid_until } = intent
  const maxAge = intent.max_evidence_age_ms ?? DEFAULT_MAX_EVIDENCE_AGE_MS
  const clockOnly = intent.source === 'explicit_request' && due_at !== undefined
    && conditions.length === 0 && exceptions.length === 0
  const invalidTime = [now, due_at, valid_from, valid_until, maxAge]
    .some(value => value !== undefined && !Number.isFinite(value))

  if (invalidTime || maxAge < 0 || (!clockOnly && conditions.length === 0)
    || exceptions.some(group => group.length === 0)
    || (valid_from !== undefined && valid_until !== undefined && valid_from >= valid_until)
    || (due_at !== undefined && valid_until !== undefined && due_at >= valid_until)) {
    return { kind: 'silent', reason: 'invalid_intent', evidence_ids: [] }
  }
  if (episode && episode.scope_id !== intent.scope_id) {
    return { kind: 'silent', reason: 'scope_mismatch', evidence_ids: [] }
  }
  if (valid_until !== undefined && now >= valid_until) {
    return { kind: 'silent', reason: 'expired', evidence_ids: [] }
  }
  if (valid_from !== undefined && now < valid_from) {
    return { kind: 'wait', reason: 'not_yet_valid', evidence_ids: [], wake_at: valid_from }
  }
  if (due_at !== undefined && now < due_at) {
    return { kind: 'wait', reason: 'not_due', evidence_ids: [], wake_at: due_at }
  }

  if (clockOnly) return authorizedDecision(input.authorization, 'clock_due', [])
  if (!episode || !Number.isFinite(episode.event_at)) {
    return { kind: 'observe', reason: 'episode_missing', evidence_ids: [], predicates: [...conditions] }
  }
  if (episode.event_at > now) {
    return { kind: 'wait', reason: 'episode_in_future', evidence_ids: [], wake_at: episode.event_at }
  }
  if ((episode.ends_at !== undefined && now >= episode.ends_at)
    || episodePredatesIntent(episode, intent)) {
    return { kind: 'silent', reason: 'episode_outside_validity', evidence_ids: [] }
  }

  const actorMatch = compareActor(intent.actor, episode.actor)
  if (actorMatch === 'mismatch') {
    return { kind: 'silent', reason: 'actor_mismatch', evidence_ids: [] }
  }
  if (actorMatch === 'uncertain') {
    return { kind: 'observe', reason: 'actor_uncertain', evidence_ids: [], predicates: [] }
  }

  const episodeEvidence = input.evidence.filter(item =>
    item.scope_id === intent.scope_id
    && Number.isFinite(item.event_at)
    && item.event_at <= now
    && (item.episode_id === undefined || item.episode_id === episode.id)
    && (item.person_id === undefined || item.person_id === episode.actor?.person_id)
    && (item.episode_id === episode.id || item.person_id !== undefined),
  ).map(item => item.event_at >= now - maxAge ? item : {
    ...item, facts: item.facts.filter(fact => scheduledContext(item, fact, episode)),
  })
  const latestStates = new Map<string, number>()
  const latestUnknown = new Map<string, number>()
  const fieldIdentity = (item: SemanticEvidence, key: string) =>
    [item.state_source, item.connector?.endpointId, item.connector?.bindingRevision, key]
  const stateKey = (item: SemanticEvidence, fact: SemanticFact) => JSON.stringify([
    ...fieldIdentity(item, fact.key), fact.value, fact.refutationOnly === true,
  ])
  for (const item of episodeEvidence) {
    if (!item.state_source) continue
    if (item.connector && item.episode_id === episode.id && item.person_id !== undefined
      && item.person_id === episode.actor?.person_id) {
      for (const field of item.unknown_keys ?? []) {
        const key = JSON.stringify(fieldIdentity(item, field))
        latestUnknown.set(key, Math.max(item.event_at, latestUnknown.get(key) ?? -Infinity))
      }
    }
    for (const fact of item.facts) {
      const key = stateKey(item, fact)
      latestStates.set(key, Math.max(item.event_at, latestStates.get(key) ?? -Infinity))
    }
  }
  const evidence = episodeEvidence.filter(item => item.valid_until === undefined || now < item.valid_until)
    .map(item => item.state_source ? {
      ...item, facts: item.facts.filter(fact => latestStates.get(stateKey(item, fact)) === item.event_at
        && (fact.scheduledContext === true
          || item.event_at > (latestUnknown.get(JSON.stringify(fieldIdentity(item, fact.key))) ?? -Infinity))),
    } : item)
  const required = conditions.map(predicate => evaluatePredicate(predicate, evidence, true))
  const provenFalse = required.filter(result => result.state === 'refuted')
  if (provenFalse.length) {
    return { kind: 'silent', reason: 'condition_refuted', evidence_ids: evidenceIds(provenFalse) }
  }

  const evaluatedExceptions = exceptions
    .map(group => group.map(predicate => evaluatePredicate(predicate, evidence)))
  const possibleExceptions = evaluatedExceptions
    .filter(group => !group.some(result => result.state === 'refuted'))
  const provenException = possibleExceptions.find(group =>
    group.every(result => result.state === 'supported'),
  )
  if (provenException) {
    return { kind: 'silent', reason: 'exception_applies', evidence_ids: evidenceIds(provenException) }
  }

  const unresolved = required.filter(result => result.state !== 'supported')
  if (unresolved.length) {
    return {
      kind: 'observe',
      reason: unresolved.some(result => result.state === 'conflicting')
        ? 'evidence_conflicting'
        : 'evidence_missing',
      evidence_ids: evidenceIds(required),
      predicates: unresolved.map(result => result.predicate),
    }
  }
  if (possibleExceptions.length) {
    return {
      kind: 'observe',
      reason: 'exception_uncertain',
      evidence_ids: evidenceIds([...required, ...possibleExceptions.flat()]),
      predicates: possibleExceptions.flat()
        .filter(result => result.state !== 'supported')
        .map(result => result.predicate),
    }
  }

  const usedEvidence = evidenceIds([...required, ...evaluatedExceptions.flat()])
  const support = required.flatMap(result => result.support)
  if (!hasIndependentSources(support.map(match => match.evidence), input.min_independent_sources === 1 ? 1 : 2)) {
    return {
      kind: 'observe',
      reason: 'independent_sources_missing',
      evidence_ids: usedEvidence,
      predicates: [...conditions],
    }
  }
  const result = authorizedDecision(input.authorization, 'conditions_supported', usedEvidence)
  if (result.kind !== 'deliver') return result
  const factsUsed = [...required, ...evaluatedExceptions.flat()].flatMap(({ support, refutation }) => [...support, ...refutation])
  if (!factsUsed.some(({ evidence, fact }) => scheduledContext(evidence, fact, episode))) return result
  const proofExpiresAt = Math.min(...factsUsed.map(({ evidence, fact }) => scheduledContext(evidence, fact, episode)
    ? evidence.valid_until!
    : Math.min(evidence.valid_until ?? Infinity, evidence.event_at + maxAge)))
  return { ...result, proof_expires_at: proofExpiresAt }
}

export function episodePredatesIntent(episode: SemanticEpisode, intent: SemanticIntent): boolean {
  if (intent.valid_from === undefined) return false
  const eventAt = intent.future_episodes_only ? episode.starts_at ?? episode.event_at : episode.event_at
  return eventAt < intent.valid_from
}

function scheduledContext(item: SemanticEvidence, fact: SemanticFact, episode: SemanticEpisode): boolean {
  return fact.scheduledContext === true && fact.truth === true && fact.refutationOnly !== true
    && item.episode_id === episode.id && item.connector !== undefined && item.state_source !== undefined
    && episode.ends_at !== undefined && item.valid_until !== undefined && item.valid_until <= episode.ends_at
}

export function compareActor(
  target: SemanticIntent['actor'],
  actor: SemanticActor | undefined,
): 'match' | 'mismatch' | 'uncertain' {
  if (!target?.person_id && !target?.role) return 'match'
  if (!actor?.person_id || actor.certainty !== 'confirmed') return 'uncertain'
  if (target.person_id && actor.person_id !== target.person_id) return 'mismatch'
  if (target.role && !actor.roles?.length) return 'uncertain'
  if (target.role && !actor.roles?.includes(target.role)) return 'mismatch'
  return 'match'
}

export function matchesObservationBinding(
  expected: NonNullable<SemanticPredicate['observation']>,
  actual: SemanticObservationBinding | undefined,
): boolean {
  return actual !== undefined && actual.source === expected.source && actual.sourceKey === expected.sourceKey
    && actual.endpointId === expected.endpointId && actual.bindingRevision === expected.bindingRevision
}

function evaluatePredicate(
  predicate: SemanticPredicate,
  evidence: readonly SemanticEvidence[],
  required = false,
): PredicateEvaluation {
  const support: FactProof[] = []
  const refutation: FactProof[] = []
  const secondaryRefutation: FactProof[] = []
  const binding = predicate.connector
  const { key, value } = binding ?? predicate
  for (const item of evidence) {
    if (binding && (item.state_source !== binding.sourceKey || item.connector?.endpointId !== binding.endpointId
      || item.connector.bindingRevision !== binding.bindingRevision)) continue
    if (predicate.observation && (item.state_source !== undefined || item.connector !== undefined
      || !matchesObservationBinding(predicate.observation, item.observationBinding))) continue
    for (const fact of item.facts) {
      if (fact.key !== key) continue
      if (fact.refutationOnly === true) {
        if (required && fact.truth === false && fact.value === value) secondaryRefutation.push({ evidence: item, fact })
        continue
      }
      if (fact.value === value) {
        if (fact.truth === false) refutation.push({ evidence: item, fact })
        else support.push({ evidence: item, fact })
      } else if (predicate.exclusive && fact.truth !== false) {
        refutation.push({ evidence: item, fact })
      }
    }
  }
  if (!support.length && !refutation.length) refutation.push(...secondaryRefutation)

  let state: PredicateEvaluation['state'] = 'unknown'
  if (support.length) state = refutation.length ? 'conflicting' : 'supported'
  else if (refutation.length) state = 'refuted'
  return { predicate, support, refutation, state }
}

function evidenceIds(evaluations: readonly PredicateEvaluation[]): string[] {
  const ids = evaluations.flatMap(result =>
    [...result.support, ...result.refutation].map(({ evidence }) => evidence.id),
  )
  return [...new Set(ids)].sort()
}

function hasIndependentSources(
  evidence: readonly SemanticEvidence[],
  minimum: 1 | 2,
): boolean {
  const rooted = evidence.filter(item =>
    item.roots.length > 0 && item.roots.every(root => root.trim().length > 0),
  )
  if (minimum === 1) return rooted.length > 0
  return rooted.some(first => rooted.some(second =>
    first.id !== second.id && !first.roots.some(root => second.roots.includes(root)),
  ))
}

function authorizedDecision(
  authorization: SemanticEvaluationInput['authorization'],
  reason: Extract<SemanticDecision, { kind: 'deliver' }>['reason'],
  evidence_ids: string[],
): SemanticDecision {
  if (authorization === 'allowed') return { kind: 'deliver', reason, evidence_ids }
  return {
    kind: 'silent',
    reason: authorization === 'pending' ? 'authorization_pending' : 'authorization_denied',
    evidence_ids,
  }
}
