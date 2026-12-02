import { open } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { createSemanticExtractor } from '../src/memory-v2/extractor.ts'
import { sourceTimestamp } from '../src/source-time.ts'
import { isTimeZone } from '../src/time.ts'

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u)
const timestamp = z.string().refine(value => sourceTimestamp(value) !== undefined)
const excerpt = {
  id: identifier,
  sourceId: identifier,
  capturedFrom: timestamp,
  capturedTo: timestamp.optional(),
  receivedAt: timestamp.optional(),
  text: z.string().trim().min(1).max(4000),
}
const bundleSchema = z.strictObject({
  version: z.literal(1),
  id: identifier,
  timeZone: z.string().refine(isTimeZone),
  purpose: identifier,
  people: z.array(z.strictObject({ id: identifier, roles: z.array(identifier).max(12).optional() })).min(1).max(20),
  sources: z.array(z.strictObject({
    id: identifier,
    kind: z.enum(['asr', 'vlm', 'connector']),
    acquisitionRoot: identifier.optional(),
  })).min(1).max(20),
  futureEpisodeWindowMs: z.number().int().positive().optional(),
  reminderPairs: z.array(z.strictObject({ speakerId: identifier, recipientId: identifier })).max(40).default([]),
  episodes: z.array(z.strictObject({
    id: identifier,
    actorId: identifier,
    startsAt: timestamp,
    endsAt: timestamp,
  })).max(100).default([]),
  dialogue: z.array(z.strictObject({
    ...excerpt, speakerId: identifier, addresseeId: identifier, episodeId: identifier.optional(),
  })).max(200).default([]),
  observations: z.array(z.strictObject({ ...excerpt, episodeId: identifier })).max(1000).default([]),
})

const millis = value => Date.parse(sourceTimestamp(value))
const maxBundleBytes = 1024 * 1024

function byId(items, field) {
  const lookup = new Map(items.map(item => [item.id, item]))
  if (lookup.size !== items.length) throw new Error(`Duplicate IDs in ${field}`)
  return lookup
}

function eventTimes(item) {
  const startsAt = millis(item.capturedFrom)
  const endsAt = item.capturedTo === undefined ? startsAt + 1 : millis(item.capturedTo)
  const receivedAt = item.receivedAt === undefined ? endsAt : millis(item.receivedAt)
  return { startsAt, endsAt, receivedAt }
}

export function validateRecordedBundle(raw) {
  const parsed = bundleSchema.safeParse(raw)
  if (!parsed.success) {
    const fields = parsed.error.issues.map(issue => issue.path.join('.') || '<bundle>')
    throw new Error(`Invalid recorded bundle fields: ${[...new Set(fields)].join(', ')}`)
  }
  const bundle = parsed.data
  const people = byId(bundle.people, 'people')
  const sources = byId(bundle.sources, 'sources')
  const episodes = byId(bundle.episodes, 'episodes')
  const signals = byId([...bundle.dialogue, ...bundle.observations], 'dialogue and observations')
  if (!signals.size) throw new Error('A recorded bundle requires at least one excerpt')

  for (const [index, pair] of bundle.reminderPairs.entries()) {
    if (!people.has(pair.speakerId) || !people.has(pair.recipientId) || pair.speakerId === pair.recipientId) {
      throw new Error(`Invalid participant references in reminderPairs[${index}]`)
    }
  }
  for (const [index, episode] of bundle.episodes.entries()) {
    if (!people.has(episode.actorId) || millis(episode.startsAt) >= millis(episode.endsAt)) {
      throw new Error(`Invalid actor or time bounds in episodes[${index}]`)
    }
  }
  for (const field of ['dialogue', 'observations']) {
    for (const [index, signal] of bundle[field].entries()) {
      const source = sources.get(signal.sourceId)
      const room = field === 'dialogue'
      if (!source || (source.kind === 'asr') !== room) throw new Error(`Invalid source in ${field}[${index}]`)
      if (room && (!people.has(signal.speakerId) || !people.has(signal.addresseeId) || signal.speakerId === signal.addresseeId)) {
        throw new Error(`Invalid room participants in ${field}[${index}]`)
      }
      const { startsAt, endsAt, receivedAt } = eventTimes(signal)
      if (startsAt >= endsAt || receivedAt < endsAt || endsAt > 8_640_000_000_000_000) {
        throw new Error(`Invalid capture or receipt time in ${field}[${index}]`)
      }
      const episode = episodes.get(signal.episodeId)
      if (signal.episodeId !== undefined && (!episode || startsAt < millis(episode.startsAt)
        || endsAt > millis(episode.endsAt) || (room && episode.actorId !== signal.addresseeId))) {
        throw new Error(`Invalid episode association in ${field}[${index}]`)
      }
    }
  }
  return bundle
}

export async function loadRecordedBundle(path) {
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxBundleBytes) throw new Error('Expected a recorded JSON bundle of at most 1 MiB')
    const bytes = await file.readFile()
    if (bytes.length > maxBundleBytes) throw new Error('Expected a recorded JSON bundle of at most 1 MiB')
    let raw
    try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
    catch { throw new Error('Expected a valid UTF-8 JSON bundle') }
    return validateRecordedBundle(raw)
  } finally {
    await file.close()
  }
}

/** Replays only explicitly supplied excerpts through the native semantic projection in a fresh memory database. */
export async function replayRecordedBundle(raw, { extractor } = {}) {
  const bundle = validateRecordedBundle(raw)
  if (typeof extractor !== 'function') throw new Error('Recorded replay requires a semantic extractor')
  const [{ projectScopedEvidence }, { MemoryRuntime }, { MemoryStore }] = await Promise.all([
    import('../src/memory-v2/projection.ts'), import('../src/memory-v2/runtime.ts'), import('../src/memory-v2/store.ts'),
  ])
  const sources = byId(bundle.sources, 'sources')
  const episodes = byId(bundle.episodes, 'episodes')
  const sourceKeys = [...new Set(bundle.sources.map(source => source.acquisitionRoot ?? source.id))]
  const roomRoots = [...new Set(bundle.sources.filter(source => source.kind === 'asr')
    .map(source => source.acquisitionRoot ?? source.id))]
  const timeline = [...bundle.dialogue, ...bundle.observations]
    .map(item => ({ item, ...eventTimes(item) }))
    .sort((a, b) => a.receivedAt - b.receivedAt)
  const scopeId = `recorded:${bundle.id}`
  const store = new MemoryStore(':memory:')
  try {
    const runtime = new MemoryRuntime(store, 'active')
    const { timeZone, purpose } = bundle
    const validFrom = Math.min(...timeline.map(event => event.startsAt))
    const confirmationEvidenceId = 'recorded-bundle'
    store.putScope({ id: scopeId, kind: 'household', timeZone })
    store.appendEvidence({ scopeId, id: confirmationEvidenceId, sourceKey: 'replay-confirmation',
      externalId: confirmationEvidenceId, kind: 'confirmation', receivedAt: validFrom })
    const recipients = new Set(bundle.reminderPairs.map(pair => pair.recipientId))
    for (const { id } of bundle.people) {
      store.putPerson({ scopeId, id })
      const grant = { scopeId, grantedByPersonId: id, subjectPersonId: id, granteeRef: 'kairos',
        purpose, confirmationEvidenceId, validFrom }
      store.putGrant({ ...grant, id: `remember:${id}`, operation: 'remember', restrictions: { sourceKeys } })
      if (recipients.has(id)) store.putGrant({ ...grant, id: `deliver:${id}`, operation: 'deliver',
        restrictions: { channels: ['local-file'], sourceKeys: roomRoots } })
    }
    const channelsBySpeakerAndRecipient = Object.create(null)
    for (const { speakerId, recipientId } of bundle.reminderPairs) {
      const recipientsBySpeaker = channelsBySpeakerAndRecipient[speakerId] ??= Object.create(null)
      recipientsBySpeaker[recipientId] = 'local-file'
    }
    const policy = { scopeId, timeZone, purpose, sourceKeys, acceptFacts: true,
      ambientReminders: { channelsBySpeakerAndRecipient }, futureEpisodeWindowMs: bundle.futureEpisodeWindowMs,
      rolesByPerson: Object.fromEntries(bundle.people.map(person => [person.id, person.roles ?? []])),
    }

    const signals = []
    for (const { item, startsAt, endsAt, receivedAt } of timeline) {
      const source = sources.get(item.sourceId)
      const actor = episodes.get(item.episodeId)?.actorId
      const subjectPersonIds = item.speakerId ? [item.speakerId, item.addresseeId] : [actor]
      const participants = subjectPersonIds.map(personId => ({ ref: personId, personId, relation: 'data_subject' }))
      if (item.speakerId) {
        participants.push({ ref: item.speakerId, personId: item.speakerId, relation: 'speaker' },
          { ref: item.addresseeId, personId: item.addresseeId, relation: 'addressee' })
      }
      const outcome = await projectScopedEvidence(runtime, extractor, {
        evidence: { scopeId, id: `clip:${item.id}`, sourceKey: source.acquisitionRoot ?? source.id,
          externalId: `${source.id}:${item.id}`, kind: source.kind, receivedAt, occurredFrom: startsAt,
          occurredTo: endsAt, payload: item.text, participants },
        kind: source.kind, mode: 'ambient', subjectPersonIds, now: receivedAt,
        episode: actor ? { id: `episode:${item.episodeId}`, scope_id: scopeId, event_at: startsAt,
          actor: { person_id: actor, certainty: 'confirmed' } } : undefined,
      }, policy)
      signals.push({ id: item.id, sourceId: item.sourceId, capturedFrom: startsAt, receivedAt,
        status: outcome.status, claimCount: outcome.claims.length,
        intents: outcome.intents.map(({ id, state }) => ({ id, state })),
        decisions: outcome.decisions.map(({ kind, reason, evidence_ids }) => ({ kind, reason, evidenceIds: evidence_ids })),
      })
    }
    return { bundleId: bundle.id, signals, actions: runtime.listActions(scopeId)
      .map(({ action, status }) => ({ id: action.id, recipientId: action.recipientId, status })) }
  } finally {
    store.close()
  }
}

const syntheticNarration = '苗苗，以后做作业时如果手机在放娱乐短视频，就先把作业写完。'
const study = { key: 'activity', value: 'homework' }
const shortVideo = { key: 'phone_activity', value: 'short_video' }

export function syntheticHouseholdBundle() {
  return {
    version: 1, id: 'synthetic-household', timeZone: 'Asia/Hong_Kong', purpose: 'recorded-evaluation',
    people: [{ id: 'guardian', roles: ['guardian'] }, { id: 'child', roles: ['child'] }],
    sources: [{ id: 'room', kind: 'asr' }, { id: 'camera', kind: 'vlm' }, { id: 'phone', kind: 'connector' }],
    reminderPairs: [{ speakerId: 'guardian', recipientId: 'child' }], futureEpisodeWindowMs: 86_400_000,
    episodes: [{ id: 'afternoon', actorId: 'child', startsAt: '2026-12-01T15:00:00+08:00', endsAt: '2026-12-01T16:00:00+08:00' }],
    dialogue: [{ id: 'agreement', sourceId: 'room', speakerId: 'guardian', addresseeId: 'child',
      capturedFrom: '2026-12-01T10:00:00+08:00', text: syntheticNarration }],
    observations: [
      { id: 'desk', sourceId: 'camera', episodeId: 'afternoon', capturedFrom: '2026-12-01T15:04:00+08:00',
        text: '桌前的参与者正在写作业。' },
      { id: 'phone', sourceId: 'phone', episodeId: 'afternoon', capturedFrom: '2026-12-01T15:04:03+08:00',
        text: '手机正在播放娱乐短视频。' },
    ],
  }
}

export async function syntheticRecordedExtractor({ evidence: [item] }) {
  if (item.id === 'clip:agreement' && item.text === syntheticNarration) {
    return { facts: [], intents: [{
      evidenceIds: [item.id], actor: { personId: 'child' }, recipientPersonId: 'child',
      appliesTo: 'future_episodes', when: [study, shortVideo], exceptions: [], time: null,
      message: '先把作业写完。',
    }] }
  }
  const fact = item.id === 'clip:desk' ? study : item.id === 'clip:phone' ? shortVideo : undefined
  return { intents: [], facts: fact ? [{ ...fact, personId: 'child', truth: true, origin: 'observed', evidenceIds: [item.id] }] : [] }
}

async function main() {
  const { values } = parseArgs({ options: {
    bundle: { type: 'string' }, endpoint: { type: 'string' }, model: { type: 'string' }, 'print-template': { type: 'boolean' },
  } })
  if (values['print-template']) {
    console.log(JSON.stringify(syntheticHouseholdBundle(), null, 2))
    return
  }
  if (Boolean(values.endpoint) !== Boolean(values.model) || (!values.bundle && values.endpoint)) {
    throw new Error('Supply --bundle with both --endpoint and --model for a configured semantic extractor')
  }
  const bundle = values.bundle ? await loadRecordedBundle(values.bundle) : syntheticHouseholdBundle()
  if (values.bundle && !values.endpoint) {
    console.log(JSON.stringify({ bundleId: bundle.id, valid: true, snippets: bundle.dialogue.length + bundle.observations.length }))
    return
  }
  const extractor = values.endpoint
    ? createSemanticExtractor({ endpoint: values.endpoint, model: values.model, apiKey: process.env.KAIROS_REPLAY_API_KEY })
    : syntheticRecordedExtractor
  console.log(JSON.stringify(await replayRecordedBundle(bundle, { extractor }), null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Recorded replay failed')
    process.exitCode = 1
  })
}
