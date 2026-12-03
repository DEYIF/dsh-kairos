import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage } from '../src/contracts.ts'
import { queryMemory } from '../src/memory-v2/query.ts'
import { RoomMemoryRecall, type RoomRecallDelivery } from '../src/memory-v2/room-recall.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { TerminalRoutes } from '../src/memory-v2/terminal-routes.ts'
import type { Grant } from '../src/memory-v2/types.ts'

const now = Date.parse('2026-12-02T08:00:00Z')
const context = { scopeId: 'home', principalId: 'member', purpose: 'assist' }
const endpointId = 'board-a'
const speakerKey = 'voice-member'
const credentialId = 'credential-a'
const roomSource = 'room-voice'
const claimSource = 'planner'

let memory: MemoryStore | undefined
afterEach(() => {
  memory?.close()
  memory = undefined
  vi.useRealTimers()
})

function setup(shared = false) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const store = memory = new MemoryStore(':memory:')
  const { scopeId, principalId, purpose } = context
  store.putScope({ id: scopeId, kind: 'household', timeZone: 'Asia/Hong_Kong' })
  for (const personId of [principalId, 'parent']) store.putPerson({ scopeId, id: personId })
  store.appendEvidence({ id: 'approval', scopeId, sourceKey: 'setup', externalId: 'approval',
    kind: 'confirmation', receivedAt: now - 1_000,
  })
  function grant(id: string, personId: string, operation: Grant['operation'], restrictions: Grant['restrictions']) {
    store.putGrant({ id, scopeId, subjectPersonId: personId, grantedByPersonId: personId, purpose, operation,
      granteeRef: operation === 'read' ? 'person:' + principalId : 'kairos',
      confirmationEvidenceId: 'approval', validFrom: now - 1_000, restrictions,
    })
  }
  for (const personId of [principalId, 'parent']) grant('read-' + personId, personId, 'read', { sourceKeys: [claimSource] })

  function record(id: string, value: string, people: string[], parentIds?: string[]) {
    store.appendEvidence({ id, scopeId, sourceKey: claimSource, externalId: id, kind: 'message', receivedAt: now - 500, parentIds,
      participants: people.map(personId => ({ ref: personId, personId, relation: 'data_subject' })),
    })
    store.putClaim({ id, scopeId, revision: 1, predicate: 'study.plan', value, recordedAt: now - 100,
      subjectPersonId: principalId, origin: 'observed', state: 'asserted', evidence: [{ evidenceId: id, stance: 'supports' }],
    }, { purpose })
  }
  record('self', '本人台灯设置', [principalId])
  record('shared', '家庭台灯约定', [principalId, 'parent'])
  record('mixed-ancestor', '引用共有来源的台灯偏好', [principalId], ['shared'])

  const routes = new TerminalRoutes(store, ['esp32'])
  const terminal = routes.bind({ scopeId, recipientId: principalId, channel: 'esp32', destination: endpointId,
    ...(shared && { audienceEndpointId: 'room-presence' }) })
  const allowRoom = () => grant('room-playback', principalId, 'deliver', {
    channels: ['esp32'], routeIds: [terminal.id], sourceKeys: [roomSource], roomRecall: true,
  })
  const current = { credential: true, bindingRevision: 1, alone: true }
  const deliver = vi.fn<(request: RoomRecallDelivery) => Promise<'sent' | 'gone' | 'unknown'>>(async () => 'sent')
  const createRecall = () => new RoomMemoryRecall(store, routes,
    (endpoint, speaker) => endpoint === endpointId && speaker === speakerKey
      ? { ...context, sourceKey: roomSource, bindingRevision: current.bindingRevision } : undefined,
    deliver, (credential, endpoint, speaker) =>
      current.credential && credential === credentialId && endpoint === endpointId && speaker === speakerKey,
    (_route, _purpose, at) => current.alone ? at + 15_000 : undefined)
  const recall = createRecall()
  const notify = vi.fn<(message: OutboundMessage) => void>()
  const request = { endpointId, speakerKey, externalId: 'voice-query', credentialId, query: '台灯', capturedFrom: now }
  const enqueue = () => recall.enqueue(request, { notify }, now)
  const pending = () => notify.mock.calls[0]![0]
  const send = (message: OutboundMessage, worker = recall) =>
    worker.channel().channel!.send({ commands: undefined }, message)
  return { store, allowRoom, current, deliver, createRecall, notify, enqueue, pending, send }
}

describe('ESP32 room memory recall', () => {
  it('requires explicit playback consent and speaks only self-only evidence through the bound board', async () => {
    const { store, allowRoom, enqueue, notify, send, pending, deliver } = setup()
    expect(queryMemory(store, context, { query: '台灯' }, now).map(hit => hit.id).sort())
      .toEqual(['mixed-ancestor', 'self', 'shared'])
    expect(enqueue()).toBe(false)
    expect(notify).not.toHaveBeenCalled()
    allowRoom()
    expect(enqueue()).toBe(true)
    const outbound = pending()
    expect(outbound).toEqual({ id: expect.stringMatching(/^kairos-room-recall:[a-f0-9]{64}$/u), kind: 'reply',
      text: 'Kairos room memory reply', channel: { source: 'kairos-room-recall', thread: outbound.id, address: { routeId: outbound.id } },
    })
    await expect(send(outbound)).resolves.toBe('sent')
    expect(deliver).toHaveBeenCalledExactlyOnceWith({
      id: outbound.id, deviceId: endpointId, expiresAt: now + 90_000, text: '观察记录｜study.plan＝本人台灯设置',
    })
  })

  it.each(['credential', 'grant', 'binding'] as const)('drops an already queued request after its %s changes', async reason => {
    const { store, allowRoom, current, deliver, enqueue, pending, send } = setup()
    allowRoom()
    expect(enqueue()).toBe(true)
    if (reason === 'credential') current.credential = false
    else if (reason === 'grant') store.revokeGrant(context.scopeId, 'room-playback', now)
    else current.bindingRevision++
    await expect(send(pending())).resolves.toBe('gone')
    expect(deliver).not.toHaveBeenCalled()
  })

  it('clears the query and avoids repeating playback after an uncertain result', async () => {
    const { store, allowRoom, createRecall, deliver, enqueue, pending, send } = setup()
    allowRoom()
    expect(enqueue()).toBe(true)
    deliver.mockResolvedValueOnce('unknown')
    const outbound = pending()
    await expect(send(outbound)).resolves.toBe('gone')
    const restarted = createRecall()
    await expect(send(outbound, restarted)).resolves.toBe('gone')
    expect(enqueue()).toBe(false)
    expect(deliver).toHaveBeenCalledOnce()
    expect(store.db.prepare('SELECT query,status FROM v2_room_recall_request WHERE id=?').get(outbound.id))
      .toEqual({ query: null, status: 'unknown' })
  })

  it.each(['audience', 'read grant'] as const)('rechecks the %s after producing the spoken reply', async changed => {
    const { store, allowRoom, current, deliver, enqueue, pending, send } = setup(true)
    allowRoom()
    expect(enqueue()).toBe(true)
    deliver.mockImplementationOnce(async request => {
      expect(request.expiresAt).toBe(now + 15_000)
      expect(request.playbackAllowed?.(now)).toBe(true)
      if (changed === 'audience') current.alone = false
      else store.revokeGrant(context.scopeId, 'read-' + context.principalId, now)
      expect(request.playbackAllowed?.(now)).toBe(false)
      return 'gone'
    })
    await expect(send(pending())).resolves.toBe('gone')
    expect(deliver).toHaveBeenCalledOnce()
  })
})
