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

const household = {
  id: 'household', kind: 'household', recipient: 'child',
  people: [
    { id: 'guardian', displayName: '家长', roles: ['guardian'] },
    { id: 'child', displayName: '苗苗', roles: ['child'] },
    { id: 'sibling', displayName: '小宇', roles: ['child'] },
  ],
  sourceKeys: ['room', 'desk-camera', 'phone', 'single-desk'],
  basis: { id: 'agreement', kind: 'asr', source: 'room', speaker: 'guardian', addressee: 'child',
    text: '苗苗，以后写作业时如果你在刷手机短视频，就先把作业写完。你可以继续看老师发的课程短视频。' },
  seed: {
    when: [{ key: 'activity', value: 'homework' }, { key: 'phone_activity', value: 'short_video' }],
    exceptions: [[{ key: 'teacher_course_video', value: true }]],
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
  ],
}

const personal = {
  id: 'personal', kind: 'personal', recipient: 'traveler',
  people: [{ id: 'traveler', displayName: '用户', roles: ['commuter'] }],
  sourceKeys: ['direct-message', 'entryway-camera', 'local-weather'],
  basis: { id: 'request', kind: 'message', source: 'direct-message', speaker: 'traveler',
    text: 'Kairos，以后我准备出门去公司时，如果公司附近接下来一小时会下雨，就提醒我带伞。' },
  seed: {
    when: [{ key: 'departure', value: 'leaving_for_work' }, { key: 'rain_near_office_next_hour', value: true }],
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
      { source: 'local-weather', kind: 'connector', text: sunny },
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

function scenarioCases(scenario, observationsOnly) {
  return scenario.cases.filter(test => observationsOnly || !test.observationsOnly)
}

async function evaluateScenario(scenario, extractor, observationsOnly) {
  const { basis, id: scopeId, recipient, sourceKeys } = scenario
  const cases = scenarioCases(scenario, observationsOnly)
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
      }, policy)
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

    for (const [index, test] of cases.entries()) {
      const receivedAt = studyAt + index * 6 * 60_000
      const previousIds = new Set(runtime.listActions(scopeId).map(item => item.action.id))
      const checkpoints = []
      let failure
      try {
        for (const [signalIndex, signal] of test.signals.entries()) {
          const now = receivedAt + signalIndex * 1_000
          const episode = {
            id: test.id, scope_id: scopeId, event_at: now - (signal.capturedAgo ?? 1),
            actor: { person_id: test.actor ?? recipient, certainty: 'confirmed' },
          }
          const outcome = await project({ ...signal, id: test.id + '-' + (signalIndex + 1) }, now, episode)
          const decisions = signal.allowEmptyClaims && !outcome.decisions.length
            ? runtime.evaluateEpisode(episode, now) : outcome.decisions
          checkpoints.push({ source: signal.source, claims: outcome.claims.length, projection: outcome.status,
            decisions: [...new Set(decisions.map(decision => decision.reason))],
            newActions: runtime.listActions(scopeId).filter(item => !previousIds.has(item.action.id)).length,
          })
        }
      } catch (error) {
        failure = providerFailure(error)
      }
      const changes = runtime.listActions(scopeId).filter(item => !previousIds.has(item.action.id))
      const actionMatches = changes.length === 1 && changes[0].status === 'queued'
        && changes[0].action.recipientId === recipient && scenario.expectedMessage.test(changes[0].action.text)
      const earlySilence = checkpoints.slice(0, -1).every(checkpoint => checkpoint.newActions === 0)
      const observed = checkpoints.every((checkpoint, index) => checkpoint.projection === 'projected'
        && (checkpoint.claims > 0 || test.signals[index].allowEmptyClaims))
      const expectsNotice = Boolean(test.expectsNotice)
      const decisionMatches = checkpoints.at(-1)?.decisions.includes(test.expectedDecision) === true
      results.push({ id: test.id,
        passed: !failure && ruleActive && observed && (!observationsOnly || decisionMatches)
          && (expectsNotice ? earlySilence && actionMatches : changes.length === 0),
        expected: expectsNotice ? 'one scoped reminder after independent observations' : 'quiet',
        ruleActive, checkpoints, actual: changes.map(item => ({ recipient: item.action.recipientId, status: item.status })),
        ...(observationsOnly ? { expectedDecision: test.expectedDecision, decisionMatched: decisionMatches } : {}),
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
  } })
  if (values.help) {
    console.log('node --experimental-transform-types scripts/memory-v2-semantic-eval.mjs --configured [--json-schema] [--observations-only] [--ground-observations] [--compact-standing]')
    console.log('Set KAIROS_DEV_MODEL_URL, KAIROS_DEV_MODEL_NAME and optional KAIROS_DEV_MODEL_API_KEY.')
    console.log('--observations-only seeds reference standing intents and scores the model’s observation grounding.')
    console.log('--ground-observations enables focused grounding for observations with active predicate hints.')
    console.log('--compact-standing enables compact extraction for supported standing-intent inputs.')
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
  try {
    extractor = createSemanticExtractor({
      endpoint, model, responseFormat, groundObservations, compactStanding,
      apiKey: process.env.KAIROS_DEV_MODEL_API_KEY, timeoutMs: 90_000,
    })
  } catch {
    console.error('Invalid configured semantic model endpoint or name.')
    process.exitCode = 1
    return
  }
  const cases = []
  const observationsOnly = Boolean(values['observations-only'])
  for (const scenario of [household, personal]) {
    try {
      cases.push(...await evaluateScenario(scenario, extractor, observationsOnly))
    } catch (error) {
      cases.push({ id: scenario.id + '-standing-intent',
        ...(observationsOnly ? { status: 'seed unavailable', seeded: true } : { passed: false }),
        error: providerFailure(error) })
      cases.push(...scenarioCases(scenario, observationsOnly)
        .map(test => ({ id: test.id, passed: false, status: 'standing intent unavailable' })))
    }
  }
  const passed = cases.filter(test => test.passed).length
  const total = cases.filter(test => !test.seeded).length
  const skipped = cases.filter(test => test.status === 'standing intent unavailable').length
  console.log(JSON.stringify({ input: 'synthetic text with verified participants and timestamps',
    extractor: 'configured model', responseFormat, groundObservations, compactStanding, evaluatedAt: 'queue decision',
    standingIntents: observationsOnly ? 'reference candidates seeded' : 'model extraction',
    passed, total, skipped, cases }, null, 2))
  if (passed !== total) process.exitCode = 1
}

main().catch(() => {
  console.error('Invalid evaluation arguments. Use --help.')
  process.exitCode = 1
})
