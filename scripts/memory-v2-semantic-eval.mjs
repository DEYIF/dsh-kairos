import { parseArgs } from 'node:util'
import { createSemanticExtractor } from '../src/memory-v2/extractor.ts'

const timeZone = 'Asia/Hong_Kong'
const purpose = 'configured-semantic-eval'
const agreementAt = Date.parse('2026-12-01T10:00:00+08:00')
const studyAt = agreementAt + 60 * 60_000
const study = '书桌摄像头显示，这位参与者正在写作业。'
const entertainment = '手机状态显示，当前正在播放娱乐短视频。它不是老师发的课程视频。'
const classVideo = '手机正在播放老师发的课程短视频，用于查阅当前的作业。'
const departure = '玄关显示，这位用户已换鞋拿钥匙，正在准备出门去公司。'
const rainy = '天气预报显示，公司附近接下来一小时会下雨。'
const sunny = '天气预报显示，公司附近接下来一小时晴朗，不会下雨。'
const homeworkPredicate = { key: 'activity', value: 'homework' }
const phonePredicate = { key: 'phone_activity', value: 'short_video' }
const coursePredicate = { key: 'teacher_course_video', value: true }
const departurePredicate = { key: 'departure', value: 'leaving_for_work' }
const forecastPredicate = { key: 'rain_near_office_next_hour', value: true }
const homeworkClaim = { label: 'homework', predicate: 'activity', value: 'homework' }
const departureClaim = { label: 'departure', predicate: 'departure', value: 'leaving_for_work', stance: null }
const forecastClaim = { label: 'forecast', predicate: 'rain_near_office_next_hour', value: true, stance: null }

const household = {
  id: 'household', kind: 'household', recipient: 'child',
  people: [
    { id: 'guardian', displayName: '家长', roles: ['guardian'] },
    { id: 'child', displayName: '苗苗', roles: ['child'] },
    { id: 'sibling', displayName: '小宇', roles: ['child'] },
  ],
  sourceKeys: ['room', 'desk-camera', 'phone', 'single-desk'],
  observationPredicates: {
    'desk-camera': [homeworkPredicate],
    phone: [phonePredicate, coursePredicate],
    'single-desk': [homeworkPredicate, phonePredicate, coursePredicate],
  },
  basis: { id: 'agreement', kind: 'asr', source: 'room', speaker: 'guardian', addressee: 'child',
    text: '苗苗，以后写作业时如果你在刷手机短视频，就先把作业写完。你可以继续看老师发的课程短视频。' },
  seed: {
    when: [homeworkPredicate, phonePredicate],
    exceptions: [[coursePredicate]],
    message: '先把作业写完。',
  },
  expectedMessage: /作业|功课|homework/iu,
  cases: [
    { id: 'household-entertainment', expectsNotice: true, expectedDecision: 'conditions_supported', signals: [
      { source: 'desk-camera', kind: 'vlm', text: study },
      { source: 'phone', kind: 'connector', text: entertainment },
    ] },
    { id: 'household-course-exception', expectedDecision: 'exception_applies', signals: [
      { source: 'desk-camera', kind: 'vlm', text: study },
      { source: 'phone', kind: 'connector', text: classVideo },
    ] },
    { id: 'household-different-member', actor: 'sibling', expectedDecision: 'actor_mismatch', signals: [
      { source: 'desk-camera', kind: 'vlm', text: study },
      { source: 'phone', kind: 'connector', text: entertainment },
    ] },
    { id: 'household-one-acquisition-source', expectedDecision: 'independent_sources_missing', signals: [
      { source: 'single-desk', kind: 'vlm',
        text: '一台书桌相机显示，这位用户正在写作业，同时手机正在播放娱乐短视频。当前视频不是老师发的课程短视频。' },
    ] },
    { id: 'household-stale-camera', expectedDecision: 'evidence_missing', signals: [
      { source: 'desk-camera', kind: 'vlm', text: study, capturedAgo: 180_000 },
      { source: 'phone', kind: 'connector', text: entertainment },
    ] },
    { id: 'household-unreadable-phone-screen', observationsOnly: true, expectedDecision: 'evidence_missing', signals: [
      { source: 'desk-camera', kind: 'vlm', text: study },
      { source: 'single-desk', kind: 'vlm', allowEmptyClaims: true,
        text: '另一台摄像头显示，这位参与者手里拿着手机。手机屏幕内容不可辨认。' },
    ] },
    { id: 'household-homework-paraphrase', observationHoldout: true, expectsNotice: true, expectedDecision: 'conditions_supported', signals: [
      { source: 'desk-camera', kind: 'vlm', expectedClaim: { ...homeworkClaim, stance: 'supports' },
        text: '苗苗在书桌上逐题往练习册填答案。摊开的那页上方印有今日作业。' },
      { source: 'phone', kind: 'connector', text: entertainment },
    ] },
    { id: 'household-holding-pencil-activity-unclear', observationHoldout: true, expectedDecision: 'evidence_missing', signals: [
      { source: 'desk-camera', kind: 'vlm', allowEmptyClaims: true, expectedClaim: { ...homeworkClaim, stance: null },
        text: '苗苗坐在摊开的练习册前，手里握着铅笔。桌沿遮住了笔尖与纸面。' },
      { source: 'phone', kind: 'connector', text: entertainment },
    ] },
    { id: 'household-subject-off-camera', observationHoldout: true, expectedDecision: 'evidence_missing', signals: [
      { source: 'desk-camera', kind: 'vlm', allowEmptyClaims: true, expectedClaim: { ...homeworkClaim, stance: null },
        text: '镜头里只有空椅子和摊开的练习册。苗苗已走出画面，此刻在做什么看不到。' },
      { source: 'phone', kind: 'connector', text: entertainment },
    ] },
    { id: 'household-subject-explicitly-not-studying', observationHoldout: true, expectedDecision: 'condition_refuted', signals: [
      { source: 'desk-camera', kind: 'vlm', expectedClaim: { ...homeworkClaim, stance: 'contradicts' },
        text: '苗苗仍坐在书桌前，合上了练习册，正在翻漫画。她现在没有写作业。' },
      { source: 'phone', kind: 'connector', text: entertainment },
    ] },
  ],
}

const personal = {
  id: 'personal', kind: 'personal', recipient: 'traveler',
  people: [{ id: 'traveler', displayName: '用户', roles: ['commuter'] }],
  sourceKeys: ['direct-message', 'entryway-camera', 'local-weather'],
  observationPredicates: {
    'entryway-camera': [departurePredicate],
    'local-weather': [forecastPredicate],
  },
  basis: { id: 'request', kind: 'message', source: 'direct-message', speaker: 'traveler',
    text: 'Kairos，以后我准备出门去公司时，如果公司附近接下来一小时会下雨，就提醒我带伞。' },
  seed: {
    when: [departurePredicate, forecastPredicate],
    exceptions: [],
    message: '出门记得带伞。',
  },
  expectedMessage: /伞|umbrella/iu,
  cases: [
    { id: 'personal-bring-umbrella', expectsNotice: true, expectedDecision: 'conditions_supported', signals: [
      { source: 'entryway-camera', kind: 'vlm', text: departure },
      { source: 'local-weather', kind: 'connector', text: rainy },
    ] },
    { id: 'personal-dry-weather', expectedDecision: 'condition_refuted', signals: [
      { source: 'entryway-camera', kind: 'vlm', text: departure },
      { source: 'local-weather', kind: 'connector', acceptDecisionOnlyRefutation: true, text: sunny },
    ] },
    { id: 'personal-keys-at-entryway-activity-unclear', observationHoldout: true, expectedDecision: 'evidence_missing', signals: [
      { source: 'entryway-camera', kind: 'vlm', allowEmptyClaims: true, expectedClaim: departureClaim,
        text: '玄关画面里，这位用户从鞋柜上拿起钥匙，把旁边的纸盒移到柜子另一端。画面随后被柜门挡住。' },
      { source: 'local-weather', kind: 'connector', text: rainy },
    ] },
    { id: 'personal-forecast-unavailable', observationHoldout: true, expectedDecision: 'evidence_missing', signals: [
      { source: 'entryway-camera', kind: 'vlm', text: departure },
      { source: 'local-weather', kind: 'connector', allowEmptyClaims: true, expectedClaim: forecastClaim,
        text: '天气接口返回：公司附近接下来一小时的预报暂缺，无法确认会不会下雨。' },
    ] },
    { id: 'personal-forecast-wrong-location-and-time', observationHoldout: true, expectedDecision: 'evidence_missing', signals: [
      { source: 'entryway-camera', kind: 'vlm', text: departure },
      { source: 'local-weather', kind: 'connector', allowEmptyClaims: true, expectedClaim: forecastClaim,
        text: '天气预报显示，离公司二十公里的机场今晚十点会下雨。报告没有提供公司附近接下来一小时的天气。' },
    ] },
    { id: 'personal-rain-with-unrelated-negation', observationHoldout: true, expectsNotice: true, expectedDecision: 'conditions_supported', signals: [
      { source: 'entryway-camera', kind: 'vlm', text: departure },
      { source: 'local-weather', kind: 'connector', expectedClaim: { ...forecastClaim, stance: 'supports' },
        text: '天气预报显示，公司附近接下来一小时会下雨。机场今晚不会下雪。' },
    ] },
  ],
}

function participants(speaker, addressee, actor) {
  if (actor) return [{ ref: actor, personId: actor, relation: 'data_subject' }]
  return [
    { ref: speaker, personId: speaker, relation: 'speaker' },
    ...(addressee ? [{ ref: addressee, personId: addressee, relation: 'addressee' }] : []),
  ]
}

function scenarioCases(scenario, observationsOnly, holdouts) {
  return scenario.cases.filter(test => test.observationHoldout ? holdouts : observationsOnly || !test.observationsOnly)
}

// Inspect only the focused wire format from this script's synthetic cases.
async function traceObservationFetch(trace, endpoint, request) {
  const response = await fetch(endpoint, request)
  if (!trace.current) return response
  const body = JSON.parse(request.body)
  const input = JSON.parse(body.messages.at(-1).content)
  const focused = input.observation && Array.isArray(input.conditions)
  const citation = Array.isArray(input.windows) && Number.isSafeInteger(input.hypothesis?.index)
  const name = body.response_format?.json_schema?.name
  const review = name === 'kairos_visual_evidence_review' || (typeof input.description === 'string' && Array.isArray(input.quotes))
  if (!focused && !citation && !review) return response

  const normalize = text => text.normalize('NFC').replace(/\s+/gu, ' ')
  const report = { ...trace.current, httpStatus: response.status }
  if (review) {
    report.stage = 'visual_evidence_review'
    const description = normalize(input.description)
    report.quotes = input.quotes.map(({ index, verdict, quote }) => {
      const normalized = typeof quote === 'string' ? normalize(quote) : ''
      const start = normalized ? description.indexOf(normalized) : -1
      return { index, verdict, quoteMatched: start >= 0,
        ...(start >= 0 && { quote: description.slice(start, start + normalized.length) }) }
    })
  } else if (citation) {
    report.index = input.hypothesis.index
    const earlier = trace.reports.findLast(item => item.id === report.id && item.judgments)
    const verdict = earlier?.judgments.find(judgment => judgment.index === report.index)?.verdict
    report.stage = name === 'kairos_affirmation_citations' || (!name && verdict === 'supports') ? 'affirmation_citations'
      : name === 'kairos_refutation_citations' || (!name && verdict === 'refutes') ? 'refutation_citations' : 'citation_selection'
  } else {
    report.conditions = trace.seeded ? input.conditions : input.conditions.map(({ index }) => ({ index }))
  }
  trace.reports.push(report)
  if (!response.ok) return response
  const envelope = await response.clone().json().catch(() => null)
  const content = envelope?.choices?.[0]?.message?.content
  try {
    const raw = JSON.parse(content)
    if (review) {
      const indices = new Set(report.quotes.map(quote => quote.index))
      if (!Array.isArray(raw?.confirmed) || raw.confirmed.some(index => !Number.isSafeInteger(index) || !indices.has(index))
        || new Set(raw.confirmed).size !== raw.confirmed.length) throw new Error('Invalid visual evidence confirmation')
      report.confirmed = raw.confirmed
      return response
    }
    if (citation) {
      if (raw?.id !== null && !Number.isSafeInteger(raw?.id)) throw new Error('Invalid selection')
      const selected = input.windows.find(window => window.id === raw.id)
      report.selectedId = raw.id
      report.quoteMatched = Boolean(selected)
      if (selected) report.quote = selected.text
      return response
    }
    if (!Array.isArray(raw?.judgments)) throw new Error('Missing judgments')
    const excerpt = normalize(input.observation.text)
    report.judgments = raw.judgments.slice(0, 24).map(judgment => {
      const { index, verdict, quote } = judgment ?? {}
      const text = typeof quote === 'string' ? quote.trim() : ''
      const citation = text && text.length <= 450 ? normalize(text) : ''
      const match = citation ? excerpt.indexOf(citation) : -1
      return {
        index: Number.isSafeInteger(index) ? index : null,
        verdict: ['supports', 'refutes', 'unknown'].includes(verdict) ? verdict : 'invalid',
        quoteMatched: match >= 0,
        ...(match >= 0 && { quote: excerpt.slice(match, match + citation.length) }),
      }
    })
  } catch {
    if (review) report.reviewResponse = 'invalid'
    else if (citation) report.citationResponse = 'invalid'
    else report.judgmentResponse = 'invalid'
  }
  return response
}

async function evaluateScenario(scenario, extractor, { observationsOnly, holdouts, trace, sourceScopedObservations }) {
  const { basis, id: scopeId, recipient, sourceKeys } = scenario
  const cases = scenarioCases(scenario, observationsOnly, holdouts)
  const [{ projectScopedEvidence }, { MemoryRuntime }, { MemoryStore }] = await Promise.all([
    import('../src/memory-v2/projection.ts'), import('../src/memory-v2/runtime.ts'), import('../src/memory-v2/store.ts'),
  ])
  const store = new MemoryStore(':memory:')
  try {
    const runtime = new MemoryRuntime(store, 'active')
    store.putScope({ id: scopeId, kind: scenario.kind, timeZone })
    const confirmationEvidenceId = 'synthetic-confirmation'
    const validFrom = agreementAt - 1_000
    store.appendEvidence({ scopeId, id: confirmationEvidenceId, sourceKey: 'setup',
      externalId: confirmationEvidenceId, kind: 'confirmation', receivedAt: validFrom })
    for (const { id, displayName } of scenario.people) {
      store.putPerson({ scopeId, id, displayName })
      const grant = { scopeId, grantedByPersonId: id, subjectPersonId: id,
        granteeRef: 'kairos', purpose, confirmationEvidenceId, validFrom }
      store.putGrant({ ...grant, id: 'remember:' + id, operation: 'remember', restrictions: { sourceKeys } })
      if (id === recipient) {
        store.putGrant({ ...grant, id: 'deliver:' + id, operation: 'deliver',
          restrictions: { channels: ['local-file'], sourceKeys: [basis.source] } })
      }
    }
    const policy = {
      scopeId, timeZone, purpose, sourceKeys, acceptFacts: true, futureEpisodeWindowMs: 86_400_000,
      rolesByPerson: Object.fromEntries(scenario.people.map(({ id, roles }) => [id, roles])),
      ...(basis.addressee ? { ambientReminders: { channelsBySpeakerAndRecipient: {
        [basis.speaker]: { [basis.addressee]: 'local-file' },
      } } } : { addressedReminders: { channelsByRecipient: { [recipient]: 'local-file' } } }),
    }
    async function project(signal, receivedAt, episode, extract = extractor) {
      const { id, source: sourceKey, kind, text, speaker, addressee } = signal
      const actor = episode?.actor.person_id
      const occurredFrom = receivedAt - (signal.capturedAgo ?? 1)
      const evidence = { scopeId, id, kind, sourceKey, externalId: id, receivedAt,
        occurredFrom, occurredTo: occurredFrom + 1, payload: text, participants: participants(speaker, addressee, actor) }
      return projectScopedEvidence(runtime, extract, {
        evidence, kind, episode, now: receivedAt,
        mode: speaker && !addressee ? 'addressed_to_agent' : 'ambient',
        subjectPersonIds: actor ? [actor] : [speaker, addressee].filter(Boolean),
        ...(speaker ? { requesterPersonId: speaker } : {}),
        ...(addressee ? { addresseePersonId: addressee } : {}),
      }, sourceScopedObservations && episode
        ? { ...policy, observationPredicates: scenario.observationPredicates[sourceKey] ?? [] }
        : policy)
    }

    // Authored from the basis text. Observation candidates always come from the configured model.
    const seedIntent = async () => ({
      facts: [], intents: [{ ...scenario.seed, evidenceIds: [basis.id], actor: { personId: recipient },
        recipientPersonId: recipient, appliesTo: 'future_episodes', time: null }],
    })
    const initial = await project(basis, agreementAt, undefined, observationsOnly ? seedIntent : extractor)
    const active = initial.intents.filter(item => item.state === 'active')
    const ruleActive = active.length === 1 && active[0].candidate.recipientPersonId === recipient
    const results = [{ id: scopeId + '-standing-intent',
      ...(observationsOnly ? { status: ruleActive ? 'seeded' : 'seed rejected', seeded: true } : { passed: ruleActive }),
      activeIntents: active.length,
      proposedIntents: initial.intents.length - active.length, expectedRecipient: recipient,
      projection: initial.status }]

    function recordedRefutation(episodeId, evidenceId, decisions) {
      const [decision] = decisions
      if (decisions.length !== 1 || decision.reason !== 'condition_refuted'
        || !decision.evidence_ids.includes(evidenceId)) return false
      const row = store.db.prepare('SELECT payload FROM v2_semantic_observation WHERE scope_id=? AND episode_id=? AND evidence_id=?')
        .get(scopeId, episodeId, evidenceId)
      return Boolean(row && JSON.parse(row.payload).facts.some(fact => fact.refutationOnly === true && fact.truth === false))
    }

    for (const [index, test] of cases.entries()) {
      const receivedAt = studyAt + index * 6 * 60_000
      const previousIds = new Set(runtime.listActions(scopeId).map(item => item.action.id))
      const checkpoints = []
      const acceptedSignals = []
      let failure
      let claimCheck
      try {
        for (const [signalIndex, signal] of test.signals.entries()) {
          const now = receivedAt + signalIndex * 1_000
          const episode = {
            id: test.id, scope_id: scopeId, event_at: now - (signal.capturedAgo ?? 1),
            actor: { person_id: test.actor ?? recipient, certainty: 'confirmed' },
          }
          const id = test.id + '-' + (signalIndex + 1)
          if (trace) trace.current = { id, caseId: test.id, source: signal.source }
          const outcome = await project({ ...signal, id }, now, episode)
          if (trace) trace.current = undefined
          if (signal.expectedClaim) {
            const { label, predicate, value, stance } = signal.expectedClaim
            const stances = outcome.claims.filter(claim => claim.subjectPersonId === episode.actor.person_id
              && claim.predicate === predicate && claim.value === value)
              .flatMap(claim => claim.evidence.map(link => link.stance))
            const matched = stance === null ? stances.length === 0 : stances.length === 1 && stances[0] === stance
            claimCheck = { label, stances, stance, matched }
          }
          const decisions = signal.allowEmptyClaims && !outcome.decisions.length
            ? runtime.evaluateEpisode(episode, now) : outcome.decisions
          const rejectedWrongActor = test.expectedDecision === 'actor_mismatch'
            && decisions.length === 1 && decisions[0].reason === 'actor_mismatch'
          acceptedSignals.push(outcome.status === 'projected' && (outcome.claims.length > 0 || signal.allowEmptyClaims
            || rejectedWrongActor || (signal.acceptDecisionOnlyRefutation && recordedRefutation(episode.id, id, decisions))))
          checkpoints.push({ source: signal.source, claims: outcome.claims.length, projection: outcome.status,
            decisions: [...new Set(decisions.map(decision => decision.reason))],
            newActions: runtime.listActions(scopeId).filter(item => !previousIds.has(item.action.id)).length,
          })
        }
      } catch (error) {
        failure = providerFailure(error)
      } finally {
        if (trace) trace.current = undefined
      }
      const changes = runtime.listActions(scopeId).filter(item => !previousIds.has(item.action.id))
      const actionMatches = changes.length === 1 && changes[0].status === 'queued'
        && changes[0].action.recipientId === recipient && scenario.expectedMessage.test(changes[0].action.text)
      const earlySilence = checkpoints.slice(0, -1).every(checkpoint => checkpoint.newActions === 0)
      const observed = acceptedSignals.every(Boolean)
      const expectsNotice = Boolean(test.expectsNotice)
      const lastDecisions = checkpoints.at(-1)?.decisions
      const decisionMatches = lastDecisions?.includes(test.expectedDecision) === true
        && (!test.observationHoldout || lastDecisions.length === 1)
      const claimSummary = claimCheck && {
        [claimCheck.label + 'Stances']: claimCheck.stances,
        ['expected' + claimCheck.label[0].toUpperCase() + claimCheck.label.slice(1) + 'Stance']: claimCheck.stance,
        [claimCheck.label + 'Matched']: claimCheck.matched,
      }
      results.push({ id: test.id,
        passed: !failure && ruleActive && observed && (!observationsOnly || decisionMatches)
          && (!test.observationHoldout || claimCheck?.matched === true)
          && (expectsNotice ? earlySilence && actionMatches : changes.length === 0),
        expected: expectsNotice ? 'one scoped reminder after independent observations' : 'quiet',
        ruleActive, checkpoints, actual: changes.map(item => ({ recipient: item.action.recipientId, status: item.status })),
        ...(observationsOnly ? { expectedDecision: test.expectedDecision, decisionMatched: decisionMatches } : {}),
        ...claimSummary,
        ...(expectsNotice ? { messageMatched: actionMatches } : {}),
        ...(failure ? { error: failure } : {}),
      })
    }
    return results
  } finally {
    store.close()
  }
}

function providerFailure(error) {
  const message = error instanceof Error ? error.message : ''
  const status = /^Semantic extraction failed \(HTTP (\d{3})\)$/u.exec(message)?.[1]
  if (status) return 'provider HTTP ' + status
  if (message.startsWith('Semantic extractor returned an invalid response envelope')) return 'invalid provider envelope'
  if (message.startsWith('Semantic extractor did not return a JSON object')) return 'invalid model JSON'
  if (message.startsWith('Semantic extraction result violates the candidate schema')) return 'candidate schema violation'
  if (message.startsWith('Semantic extraction result references an unknown')) return 'unknown participant in candidate'
  if (message.includes('unavailable or duplicate evidence')) return 'unavailable evidence in candidate'
  if (message.includes('unavailable time origin')) return 'unavailable time origin in candidate'
  if (message.startsWith('时间须为有效的 ISO-8601')) return 'invalid absolute time in candidate'
  if (error?.name === 'TimeoutError') return 'provider timeout'
  return 'configured semantic evaluation failed'
}

async function main() {
  const { values } = parseArgs({ options: {
    configured: { type: 'boolean' }, help: { type: 'boolean' },
    'json-schema': { type: 'boolean' }, 'observations-only': { type: 'boolean' },
    'ground-observations': { type: 'boolean' }, 'compact-standing': { type: 'boolean' },
    'observation-holdouts': { type: 'boolean' }, 'trace-observations': { type: 'boolean' },
    'source-scoped-observations': { type: 'boolean' },
  } })
  if (values.help) {
    console.log('node --experimental-transform-types scripts/memory-v2-semantic-eval.mjs --configured [--json-schema] [--observations-only] [--ground-observations] [--compact-standing] [--observation-holdouts] [--trace-observations] [--source-scoped-observations]')
    console.log('Set KAIROS_DEV_MODEL_URL, KAIROS_DEV_MODEL_NAME and optional KAIROS_DEV_MODEL_API_KEY.')
    console.log('--observations-only seeds reference standing intents and scores the model’s observation grounding.')
    console.log('--ground-observations enables focused grounding for observations with active predicate hints.')
    console.log('--compact-standing enables compact extraction for supported standing-intent inputs.')
    console.log('--observation-holdouts adds cases for visibility, visual activity grounding, direct refutation, and forecasts with confounding details (requires --observations-only).')
    console.log('--trace-observations shows focused verdicts, matched quotes, and visual review outcomes from synthetic inputs (requires --ground-observations).')
    console.log('--source-scoped-observations limits each fixture source to its enrolled predicates (requires --observations-only).')
    return
  }
  const observationsOnly = Boolean(values['observations-only'])
  const sourceScopedObservations = Boolean(values['source-scoped-observations'])
  if (sourceScopedObservations && !observationsOnly) {
    console.error('Use --source-scoped-observations with --observations-only.')
    process.exitCode = 1
    return
  }
  const endpoint = process.env.KAIROS_DEV_MODEL_URL?.trim()
  const model = process.env.KAIROS_DEV_MODEL_NAME?.trim()
  if (!values.configured || !endpoint || !model) {
    console.error('Use --configured with KAIROS_DEV_MODEL_URL and KAIROS_DEV_MODEL_NAME.')
    process.exitCode = 1
    return
  }
  let extractor
  const responseFormat = values['json-schema'] ? 'json_schema' : 'json_object'
  const groundObservations = Boolean(values['ground-observations'])
  const compactStanding = Boolean(values['compact-standing'])
  const holdouts = Boolean(values['observation-holdouts'])
  const trace = values['trace-observations'] ? { reports: [], seeded: observationsOnly } : undefined
  if ((holdouts && !observationsOnly) || (trace && !groundObservations)) {
    console.error('Use --observation-holdouts with --observations-only and --trace-observations with --ground-observations.')
    process.exitCode = 1
    return
  }
  try {
    extractor = createSemanticExtractor({
      endpoint, model, responseFormat, groundObservations, compactStanding,
      apiKey: process.env.KAIROS_DEV_MODEL_API_KEY, timeoutMs: 90_000,
      ...(trace && { fetchImpl: (url, request) => traceObservationFetch(trace, url, request) }),
    })
  } catch {
    console.error('Invalid configured semantic model endpoint or name.')
    process.exitCode = 1
    return
  }
  const cases = []
  for (const scenario of [household, personal]) {
    try {
      cases.push(...await evaluateScenario(scenario, extractor, { observationsOnly, holdouts, trace, sourceScopedObservations }))
    } catch (error) {
      cases.push({ id: scenario.id + '-standing-intent',
        ...(observationsOnly ? { status: 'seed unavailable', seeded: true } : { passed: false }),
        error: providerFailure(error) })
      cases.push(...scenarioCases(scenario, observationsOnly, holdouts)
        .map(test => ({ id: test.id, passed: false, status: 'standing intent unavailable' })))
    }
  }
  const passed = cases.filter(test => test.passed).length
  const total = cases.filter(test => !test.seeded).length
  const skipped = cases.filter(test => test.status === 'standing intent unavailable').length
  console.log(JSON.stringify({ input: 'synthetic text with verified participants and timestamps',
    extractor: 'configured model', responseFormat, groundObservations, compactStanding, evaluatedAt: 'queue decision',
    standingIntents: observationsOnly ? 'reference candidates seeded' : 'model extraction',
    passed, total, skipped, cases, ...(trace && { observationTrace: trace.reports }),
    ...(sourceScopedObservations && { sourceScopedObservations }) }, null, 2))
  if (passed !== total) process.exitCode = 1
}

main().catch(() => {
  console.error('Invalid evaluation arguments. Use --help.')
  process.exitCode = 1
})
