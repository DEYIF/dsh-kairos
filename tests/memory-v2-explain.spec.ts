import { afterEach, expect, it } from 'vitest'
import { explainAction } from '../src/memory-v2/explain.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import type { SemanticEpisode, SemanticFact } from '../src/memory-v2/semantics.ts'

const now = 1_800_000_000_000
const scopeId = 'home'
let store: MemoryStore | undefined
afterEach(() => { store?.close(); store = undefined })

function setup() {
  store = new MemoryStore(':memory:')
  const runtime = new MemoryRuntime(store, 'active')
  for (const scope of [scopeId, 'other']) store.putScope({ id: scope, kind: 'household', timeZone: 'Asia/Hong_Kong' })
  store.putPerson({ scopeId, id: 'subject' })
  store.appendEvidence({ scopeId, id: 'basis', sourceKey: 'private-room-connector', externalId: 'original-message-id',
    kind: 'message', receivedAt: now - 1000, payload: { text: 'sensitive ambient conversation' },
  })
  store.putGrant({ scopeId, id: 'private-grant', operation: 'deliver', purpose: 'routine', granteeRef: 'kairos',
    subjectPersonId: 'subject', grantedByPersonId: 'subject', confirmationEvidenceId: 'basis', validFrom: now - 1000,
    restrictions: { channels: ['local-file'] },
  })
  return runtime
}

function observe(runtime: MemoryRuntime, episode: SemanticEpisode, input: {
  id: string; kind: string; source: string; facts: SemanticFact[]; parents?: string[]; at?: number;
}) {
  const at = input.at ?? now
  return runtime.recordObservation({ scopeId, id: input.id, sourceKey: input.source, externalId: `native:${input.id}`,
    kind: input.kind, receivedAt: at, occurredFrom: at, occurredTo: at + 1, parentIds: input.parents,
    payload: { text: 'raw evidence contents' },
  }, { ...episode, event_at: at }, input.facts, at)
}

it('returns scoped timing, decision changes, and only safe causal evidence metadata', () => {
  const runtime = setup()
  const { store } = runtime
  runtime.putIntent({ rule: { scope_id: scopeId, id: 'routine', source: 'ambient_claim',
    actor: { person_id: 'subject' }, when: [{ key: 'routine.activity', value: 'in-progress' }, { key: 'external.cue', value: true }],
  }, basisEvidenceId: 'basis', recipientId: 'subject', purpose: 'routine', text: 'private reminder text',
  channel: 'local-file', revision: 1, state: 'active' })
  const episode: SemanticEpisode = { scope_id: scopeId, id: 'episode', event_at: now,
    actor: { person_id: 'subject', certainty: 'confirmed' },
  }
  store.appendEvidence({ scopeId, id: 'camera-root', sourceKey: 'camera-origin', externalId: 'root-recording',
    kind: 'image', receivedAt: now - 1, payload: { text: 'original private content' },
  })
  observe(runtime, episode, { id: 'camera', kind: 'vlm', source: 'derived-camera', parents: ['camera-root'],
    facts: [{ key: 'routine.activity', value: 'in-progress' }],
  })
  observe(runtime, episode, { id: 'app', kind: 'connector', source: 'digital-app', facts: [{ key: 'external.cue', value: true }] })
  const actionId = runtime.listActions(scopeId)[0]!.action.id
  const approved = explainAction(runtime, scopeId, actionId)!
  expect(explainAction(runtime, 'other', actionId)).toBeUndefined()
  expect(explainAction(runtime, scopeId, 'unknown')).toBeUndefined()
  expect(approved).toMatchObject({ action: { id: actionId, status: 'queued', attempted: false, terminalUncertain: false },
    decision: { kind: 'deliver', reason: 'conditions_supported', evaluatedAt: now },
  })
  expect(approved.evidence).toEqual(expect.arrayContaining([
    { id: 'basis', relations: ['intent_basis'], status: 'available', kind: 'message', receivedAt: now - 1000 },
    { id: 'camera', relations: ['approval'], status: 'available', kind: 'vlm', receivedAt: now, occurredFrom: now, occurredTo: now + 1 },
  ]))
  observe(runtime, episode, { id: 'correction', kind: 'untrusted free-text label', source: 'correction-source',
    facts: [{ key: 'external.cue', value: true, truth: false }], at: now + 1,
  })
  expect(store.withdrawEvidence(scopeId, 'camera-root', now + 2)).toEqual(['camera', 'camera-root'])
  const corrected = explainAction(runtime, scopeId, actionId)!
  expect(corrected).toMatchObject({ action: { status: 'canceled' }, decision: { kind: 'deliver', evaluatedAt: now },
    latestDecision: { kind: 'observe', reason: 'evidence_conflicting', evaluatedAt: now + 1 },
  })
  expect(corrected.evidence.find(item => item.id === 'camera')).toEqual({ id: 'camera', relations: ['approval', 'latest_decision'], status: 'withdrawn' })
  expect(corrected.evidence.find(item => item.id === 'correction')).not.toHaveProperty('kind')
  expect(JSON.stringify(corrected)).not.toMatch(/private reminder text|raw evidence contents|original-message-id|private-room-connector|untrusted free-text label|external\.cue/)
})

it('retains clock timing and terminal uncertainty without borrowing a newer revision basis', async () => {
  const runtime = setup()
  const intent = { rule: { scope_id: scopeId, id: 'clock', source: 'explicit_request' as const, due_at: now, valid_until: now + 1000 },
    basisEvidenceId: 'basis', recipientId: 'subject', purpose: 'routine', text: 'private content',
    channel: 'local-file', revision: 1, state: 'active' as const,
  }
  runtime.putIntent(intent)
  runtime.evaluateDue(now)
  const actionId = runtime.listActions(scopeId)[0]!.action.id
  await runtime.dispatchNext(() => 'submitted', now)
  runtime.markUnknown(actionId)
  runtime.store.appendEvidence({ scopeId, id: 'new-basis', sourceKey: 'other-source', externalId: 'new', kind: 'message', receivedAt: now + 1 })
  runtime.putIntent({ ...intent, revision: 2, basisEvidenceId: 'new-basis', rule: { ...intent.rule, due_at: now + 10 } })
  const report = explainAction(runtime, scopeId, actionId)
  expect(report).toMatchObject({ action: { revision: 1, status: 'unknown', attempted: true, terminalUncertain: true,
    dueAt: now, expiresAt: now + 1000 }, decision: { kind: 'deliver', reason: 'clock_due', evaluatedAt: now },
    evidence: [{ id: 'basis', relations: ['intent_basis'], status: 'available' }],
  })
})

it('drops a historical decision evidence reference that resolves only in a different scope', () => {
  const runtime = setup()
  runtime.putIntent({ rule: { scope_id: scopeId, id: 'clock', source: 'explicit_request', due_at: now },
    basisEvidenceId: 'basis', recipientId: 'subject', purpose: 'routine', text: 'test',
    channel: 'local-file', revision: 1, state: 'active',
  })
  runtime.evaluateDue(now)
  runtime.store.appendEvidence({ scopeId: 'other', id: 'cross-scope', sourceKey: 'other-secret-source', externalId: 'other-secret-native-id',
    kind: 'message', receivedAt: now, payload: { text: 'foreign secret' },
  })
  runtime.store.db.prepare(`UPDATE v2_notice_decision SET payload=json_set(payload,'$.result.evidence_ids',json(?)) WHERE scope_id=?`)
    .run(JSON.stringify(['cross-scope']), scopeId)
  const actionId = runtime.listActions(scopeId)[0]!.action.id
  const explanation = explainAction(runtime, scopeId, actionId)!
  expect(explanation.evidence.map(item => item.id)).toEqual(['basis'])
  expect(JSON.stringify(explanation)).not.toContain('foreign secret')
})
