import { expect, it, vi } from 'vitest'
import { CaptureSchedules, type CaptureVision } from '../src/memory-v2/capture-schedule.ts'
import { createScheduledVision } from '../src/memory-v2/scheduled-vision.ts'
import { NativeIngress } from '../src/memory-v2/native.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { captureEsp32VisionFrame, type Esp32VisionFrame } from '../src/esp32-kind.ts'

it('accepts one bounded JPEG with exact bridge attribution', async () => {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
  const capturedAt = '2026-12-02T12:30:00.000Z'
  const headers = { 'content-type': 'image/jpeg', 'content-length': String(bytes.length),
    'x-kairos-source-event-id': 'frame-1', 'x-kairos-captured-from': capturedAt, 'x-kairos-device-id': 'board-id' }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(bytes, { headers }))
    .mockResolvedValueOnce(new Response(bytes, { headers: { ...headers, 'x-kairos-device-id': 'other-board' } }))
    .mockResolvedValueOnce(new Response(bytes, { headers: { ...headers, 'content-length': String(256 * 1024 + 1) } }))
    .mockResolvedValueOnce(new Response(bytes, { headers: { ...headers, 'content-length': String(bytes.length + 1) } }))
  vi.stubGlobal('fetch', fetch)
  const frameRequest = { bridgeUrl: 'http://127.0.0.1:18790/say', deviceId: 'board-id', token: 'bridge-fixture' }
  try {
    await expect(captureEsp32VisionFrame(frameRequest)).resolves.toEqual({
      bytes, sessionId: 'frame-1', capturedAt, deviceId: 'board-id',
    })
    expect(fetch).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:18790/sense/vision-frame', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ authorization: 'Bearer bridge-fixture' }),
      body: JSON.stringify({ deviceId: 'board-id' }),
    }))
    await expect(captureEsp32VisionFrame(frameRequest)).rejects.toThrow('metadata is invalid')
    await expect(captureEsp32VisionFrame(frameRequest)).rejects.toThrow('metadata is invalid')
    await expect(captureEsp32VisionFrame(frameRequest)).rejects.toThrow('frame is incomplete')
  } finally { vi.unstubAllGlobals() }
})

it('captures a verified activity through the V2 native queue and stops projecting after revoke', async () => {
  const store = new MemoryStore(':memory:')
  try {
    let now = 1_800_000_000_000
    const runtime = new MemoryRuntime(store, 'active')
    const extract = vi.fn(async input => ({ intents: [], facts: [{
      key: 'activity', value: 'studying', truth: true, origin: 'observed' as const,
      personId: 'member', evidenceIds: [input.evidence[0].id],
    }] }))
    const ingress = new NativeIngress(runtime, extract)
    const at = () => now
    const task = { scopeId: 'family', endpointId: 'board-id', grantId: 'camera-use',
      startsAt: now, endsAt: now + 60_000, intervalMs: 5_000,
    }
    store.putScope({ id: 'family', timeZone: 'Asia/Hong_Kong', kind: 'household' })
    store.putPerson({ scopeId: 'family', id: 'member' })
    store.appendEvidence({ scopeId: 'family', id: 'confirm', kind: 'confirmation', sourceKey: 'setup', externalId: '1', receivedAt: now })
    ingress.bind({ source: 'esp32-sense', endpointId: 'board-id', sourceKey: 'desk',
      scopeId: 'family', purpose: 'study-help', timeZone: 'Asia/Hong_Kong', devicePersonId: 'member',
    })
    ingress.setActivity({ source: 'esp32-sense', endpointId: 'board-id', episodeId: 'study',
      startsAt: now, endsAt: task.endsAt, actorId: 'member',
    })
    const baseGrant = { scopeId: 'family', subjectPersonId: 'member', grantedByPersonId: 'member',
      purpose: 'study-help', granteeRef: 'kairos', confirmationEvidenceId: 'confirm', validFrom: now,
      restrictions: { sourceKeys: ['desk'], kinds: ['vlm'] },
    }
    const frame = (sessionId: string): Esp32VisionFrame => ({
      sessionId, deviceId: 'board-id', capturedAt: new Date(now).toISOString(), bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    })
    const sense = vi.fn(async () => frame('first'))
    const describeImage = vi.fn(async () => ({ summary: 'One person is working at a desk.' }))
    const capture = createScheduledVision({ describeImage }, { url: 'http://127.0.0.1:18790/say', token: 'local-example' }, sense)
    let schedules = new CaptureSchedules(runtime, ingress, capture, at)
    expect(() => schedules.arm(task)).toThrow('source authorization')
    store.putGrant({ ...baseGrant, id: task.grantId, operation: 'capture' })
    store.putGrant({ ...baseGrant, id: 'desk-evidence', operation: 'remember' })
    const id = schedules.arm(task)
    schedules.tick()
    await schedules.idle()
    expect(schedules.status('family', id)).toMatchObject({ attempts: 1, result: 'queued' })
    expect(sense).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'board-id' }))
    ingress.tick(now)
    await ingress.idle()
    // Registered source, purpose and activity resolve the captured member; camera text supplies only facts.
    expect(extract).toHaveBeenCalledOnce()
    expect(extract.mock.calls[0]?.[0].people[0]?.id).toBe('member')
    expect(extract.mock.calls[0]?.[0].evidence[0]?.occurredAt).toBe(now)
    expect(describeImage).toHaveBeenCalledWith({ bytes: frame('first').bytes, contentType: 'image/jpeg' })

    schedules = new CaptureSchedules(runtime, ingress, capture, at)
    schedules.tick()
    await schedules.idle()
    expect(sense).toHaveBeenCalledOnce()
    now += task.intervalMs
    sense.mockImplementationOnce(async () => {
      store.revokeGrant('family', task.grantId, now)
      return frame('second')
    })
    schedules.tick()
    await schedules.idle()
    expect(describeImage).toHaveBeenCalledOnce()
    expect(schedules.status('family', id)).toMatchObject({ attempts: 2, result: 'denied' })
    now += task.intervalMs
    schedules.tick()
    await schedules.idle()
    expect(sense).toHaveBeenCalledTimes(2)
    expect(schedules.status('family', id)?.active).toBe(false)
  } finally { store.close() }
})

it('keeps the automatic capture window anchored to its opening activity across restarts', async () => {
  const store = new MemoryStore(':memory:')
  try {
    const openedAt = 1_800_000_000_000
    let now = openedAt
    const runtime = new MemoryRuntime(store, 'active')
    const ingress = new NativeIngress(runtime, async () => ({ facts: [], intents: [] }))
    const { scopeId, purpose, devicePersonId } = { scopeId: 'family', purpose: 'study-help', devicePersonId: 'member' }
    const timeZone = 'Asia/Hong_Kong'
    const board = { source: 'esp32-sense' as const, endpointId: 'board', sourceKey: 'desk' }
    const driver = { source: 'connector' as const, endpointId: 'focus-source', sourceKey: 'focus' }
    const shared = { scopeId, purpose, devicePersonId, timeZone }
    store.putScope({ id: scopeId, timeZone, kind: 'household' })
    store.putPerson({ scopeId, id: devicePersonId })
    store.appendEvidence({ scopeId, id: 'confirmation', kind: 'confirmation', sourceKey: 'setup', externalId: 'yes', receivedAt: now })
    ingress.bind({ ...board, ...shared })
    ingress.bind({ ...driver, ...shared })
    const grant = { scopeId, subjectPersonId: devicePersonId, grantedByPersonId: devicePersonId,
      purpose, granteeRef: 'kairos', confirmationEvidenceId: 'confirmation', validFrom: now }
    store.putGrant({ ...grant, id: 'desk-capture', operation: 'capture', restrictions: { sourceKeys: ['desk'], kinds: ['vlm'] } })
    store.putGrant({ ...grant, id: 'desk-remember', operation: 'remember', restrictions: { sourceKeys: ['desk'], kinds: ['vlm'] } })
    store.putGrant({ ...grant, id: 'focus-remember', operation: 'remember', restrictions: { sourceKeys: ['focus'], kinds: ['connector'] } })
    const plan = ingress.resolveConnectorActivityPlan({ endpointId: driver.endpointId, actorId: devicePersonId,
      endpoints: [{ source: board.source, endpointId: board.endpointId }], maxDurationMs: 60_000 })
    const predicate = { key: 'focus.session', value: true }
    const id = 'opening-credential'
    const activity = { plan, predicate, credentialId: id }
    const permission = { id, activity, capture: { endpointId: board.endpointId, grantId: 'desk-capture',
      intervalMs: 2_000, maxWindowMs: 5_000 } }
    const permissions = {
      listObservedCapturePermissions: () => [permission],
      observedCapturePermission: (credentialId: string) => credentialId === id ? permission : undefined,
    }
    const capture = vi.fn<CaptureVision>(async ({ current }) => {
      expect(current()).toBe(true)
    })
    const at = () => now

    let schedules = new CaptureSchedules(runtime, ingress, capture, at, permissions)
    schedules.tick()
    await schedules.idle()
    expect(capture).not.toHaveBeenCalled()
    expect(ingress.recordStructuredConnector({ endpointId: driver.endpointId, externalId: 'start',
      capturedFrom: new Date(now).toISOString(), facts: [{ ...predicate, truth: true }] }, now, activity)).toBe('recorded')
    now += 1_000
    schedules.tick()
    await schedules.idle()
    expect(capture).toHaveBeenCalledOnce()

    schedules = new CaptureSchedules(runtime, ingress, capture, at, permissions)
    now += 2_000
    schedules.tick()
    await schedules.idle()
    expect(capture).toHaveBeenCalledTimes(2)
    now = openedAt + permission.capture.maxWindowMs
    schedules.tick()
    await schedules.idle()
    expect(capture).toHaveBeenCalledTimes(2)
    expect(ingress.captureTarget(scopeId, board.endpointId, now)).toBeDefined()
    expect(store.db.prepare('SELECT COUNT(*) AS schedules FROM v2_capture_schedule').get()?.schedules).toBe(1)
  } finally { store.close() }
})
