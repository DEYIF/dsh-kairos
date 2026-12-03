import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { expect, it, vi } from 'vitest'
import { CaptureSchedules, type CaptureVision } from '../src/memory-v2/capture-schedule.ts'
import { createScheduledVision } from '../src/memory-v2/scheduled-vision.ts'
import { NativeIngress } from '../src/memory-v2/native.ts'
import { MemoryRuntime } from '../src/memory-v2/runtime.ts'
import { RoomAudience } from '../src/memory-v2/room-audience.ts'
import { SourceAccess } from '../src/memory-v2/source-access.ts'
import { MemoryStore } from '../src/memory-v2/store.ts'
import { captureEsp32VisionFrame, type Esp32VisionFrame } from '../src/esp32-kind.ts'

async function listenVisionFixture(server: Server): Promise<number> {
  for (let attempt = 1;; attempt++) {
    const port = randomInt(49152, 65536)
    try {
      const listening = once(server, 'listening')
      server.listen(port, '127.0.0.1')
      await listening
      return port
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt === 8 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error
    }
  }
}

it.each(['stop', 'revoke'] as const)('cancels the in-flight board HTTP request on %s', async action => {
  const closed = vi.fn()
  const received = vi.fn()
  const server = createServer((request, response) => {
    request.resume()
    response.once('close', closed)
    received(request.method, request.url)
    // Keep the response pending, like a board that is still acquiring a frame.
  })
  const port = await listenVisionFixture(server)
  const store = new MemoryStore(':memory:')
  let schedules: CaptureSchedules | undefined
  try {
    const now = Date.now()
    const scopeId = 'family'
    const personId = 'member'
    const endpointId = 'board-id'
    const grantId = 'camera-use'
    const task = { scopeId, endpointId, grantId, startsAt: now, endsAt: now + 60_000, intervalMs: 5_000 }
    store.putScope({ id: scopeId, timeZone: 'Asia/Hong_Kong', kind: 'household' })
    store.putPerson({ scopeId, id: personId })
    store.appendEvidence({ scopeId, id: 'confirm', kind: 'confirmation', sourceKey: 'setup', externalId: '1', receivedAt: now })
    const runtime = new MemoryRuntime(store, 'active')
    const native = new NativeIngress(runtime, vi.fn(async () => ({ intents: [], facts: [] })))
    const source = { source: 'esp32-sense', endpointId } as const
    native.bind({ ...source, sourceKey: 'desk', scopeId, purpose: 'study-help', timeZone: 'Asia/Hong_Kong', devicePersonId: personId })
    native.setActivity({ ...source, episodeId: 'study', actorId: personId, startsAt: task.startsAt, endsAt: task.endsAt })
    const grant = { scopeId, subjectPersonId: personId, grantedByPersonId: personId, purpose: 'study-help', granteeRef: 'kairos',
      confirmationEvidenceId: 'confirm', validFrom: now, restrictions: { sourceKeys: ['desk'], kinds: ['vlm'] } }
    store.putGrant({ ...grant, id: grantId, operation: 'capture' })
    store.putGrant({ ...grant, id: 'camera-memory', operation: 'remember' })
    const describeImage = vi.fn(async () => ({ summary: 'A desk.' }))
    const capture = createScheduledVision({ describeImage }, { url: `http://127.0.0.1:${port}/say`, token: 'fixture-token' })
    schedules = new CaptureSchedules(runtime, native, capture)
    const id = schedules.arm(task, now)
    schedules.tick()
    await vi.waitFor(() => expect(received).toHaveBeenCalledExactlyOnceWith('POST', '/sense/vision-frame'))
    if (action === 'stop') {
      expect(schedules.stop('other-scope', id)).toBe(false)
      expect(closed).not.toHaveBeenCalled()
      expect(schedules.stop(scopeId, id)).toBe(true)
    } else {
      const revokedAt = Date.now()
      expect(store.revokeGrant(scopeId, grantId, revokedAt)).toMatchObject({ revokedAt })
    }
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce(), { timeout: 2_000 })
    await schedules.idle()
    expect(schedules.status(scopeId, id)).toMatchObject({ attempts: 1, result: 'denied' })
    expect(describeImage).not.toHaveBeenCalled()
    expect(store.db.prepare('SELECT count(*) AS count FROM v2_native_job').get()?.count).toBe(0)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await schedules?.idle()
    store.close()
  }
})

it('checks room audience before the camera, against its frame, and through semantic processing', async () => {
  const store = new MemoryStore(':memory:')
  let now = 1_800_000_000_000
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  try {
    const scopeId = 'family'
    const purpose = 'study-help'
    const timeZone = 'Asia/Hong_Kong'
    const devicePersonId = 'member'
    const board = { source: 'esp32-sense', endpointId: 'shared-camera' } as const
    const controller = { source: 'connector', endpointId: 'room-audience' } as const
    const shared = { scopeId, purpose, timeZone, devicePersonId }
    const task = { scopeId, endpointId: board.endpointId, grantId: 'camera-use',
      startsAt: now, endsAt: now + 60_000, intervalMs: 1_000 }
    store.putScope({ id: scopeId, timeZone, kind: 'household' })
    store.putPerson({ scopeId, id: devicePersonId })
    store.appendEvidence({ scopeId, id: 'confirm', kind: 'confirmation', sourceKey: 'setup', externalId: '1', receivedAt: now })
    const semanticGate = Promise.withResolvers<void>()
    const extract = vi.fn(async input => {
      await semanticGate.promise
      return { intents: [], facts: [{ key: 'activity', value: 'studying', truth: true, origin: 'observed' as const,
        personId: devicePersonId, evidenceIds: [input.evidence[0].id] }] }
    })
    const runtime = new MemoryRuntime(store, 'active')
    const native = new NativeIngress(runtime, extract)
    const camera = { ...shared, ...board, sourceKey: 'desk', audienceEndpointId: controller.endpointId }
    expect(() => native.bind(camera)).toThrow('separate audience connector')
    native.bind({ ...shared, ...controller, sourceKey: 'audience', audienceDeviceId: board.endpointId })
    native.bind(camera)
    native.setActivity({ ...board, episodeId: 'study', startsAt: now, endsAt: task.endsAt, actorId: devicePersonId })
    const access = new SourceAccess(store, (source, endpointId) => native.credentialBinding(source, endpointId))
    const audience = new RoomAudience(store, native, access)
    native.setCameraAudienceCheck((target, checkedAt, capturedFrom, capturedTo) =>
      audience.covers(target, checkedAt, capturedFrom, capturedTo))
    const { token } = access.issue({ ...controller, evidence: [{ key: 'room.recipient_alone', values: [true, false] }] })
    for (const [id, operation, sourceKey, kind] of [
      ['camera-use', 'capture', 'desk', 'vlm'],
      ['camera-memory', 'remember', 'desk', 'vlm'],
      ['audience-memory', 'remember', 'audience', 'room-audience'],
    ] as const) store.putGrant({ scopeId, purpose, id, operation, subjectPersonId: devicePersonId,
      grantedByPersonId: devicePersonId, granteeRef: 'kairos', confirmationEvidenceId: 'confirm', validFrom: now,
      restrictions: { sourceKeys: [sourceKey], kinds: [kind] },
    })
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
    const frame = () => ({ bytes, capturedAt: new Date(now).toISOString(), sessionId: 'frame-' + now, deviceId: board.endpointId })
    const sense = vi.fn(async () => frame())
    const describeImage = vi.fn(async () => ({ summary: 'One person is working at a desk.' }))
    const capture = createScheduledVision({ describeImage }, { url: 'http://127.0.0.1:18790/say' }, sense)
    const schedules = new CaptureSchedules(runtime, native, capture, () => now)
    const id = schedules.arm(task)
    const run = async (result: string) => {
      schedules.tick()
      await schedules.idle()
      expect(schedules.status(scopeId, id)).toMatchObject({ active: true, result })
    }
    const report = (recipientAlone: boolean | null) => {
      expect(audience.record(token, { observedAt: new Date(now).toISOString(), recipientAlone })).toBe('recorded')
    }
    await run('denied')
    expect(sense).not.toHaveBeenCalled()

    for (const updatedOccupancy of [false, true]) {
      now += task.intervalMs
      report(true)
      sense.mockImplementationOnce(async () => {
        const sampled = frame()
        now++
        report(updatedOccupancy)
        return sampled
      })
      await run(updatedOccupancy ? 'queued' : 'denied')
    }
    expect(sense).toHaveBeenCalledTimes(2)
    expect(describeImage).toHaveBeenCalledOnce()

    now += task.intervalMs
    report(true)
    await run('queued')
    now++
    report(null)
    for (let pending = 0; pending < 2; pending++) {
      native.tick(now)
      await native.idle()
    }
    expect(extract).not.toHaveBeenCalled()

    now += task.intervalMs
    report(true)
    await run('queued')
    native.tick(now)
    try {
      await vi.waitFor(() => expect(extract).toHaveBeenCalledOnce())
      now++
      report(false)
    } finally {
      semanticGate.resolve()
      await native.idle()
    }
    expect(describeImage).toHaveBeenCalledTimes(3)
    expect(store.listClaims(scopeId)).toEqual([])
  } finally {
    clock.mockRestore()
    store.close()
  }
})

it('clips room coverage after a late occupancy change, a credential rotation or an offline gap', () => {
  const store = new MemoryStore(':memory:')
  const base = 1_800_000_000_000
  const scopeId = 'family'
  const recipientId = 'member'
  const purpose = 'study-help'
  const sourceKey = 'audience'
  const endpointId = 'room-audience'
  const target = { endpointId, scopeId, recipientId, purpose, deviceId: 'shared-camera' }
  try {
    store.putScope({ id: scopeId, timeZone: 'Asia/Hong_Kong', kind: 'household' })
    store.putPerson({ scopeId, id: recipientId })
    store.appendEvidence({ scopeId, id: 'confirm', kind: 'confirmation', sourceKey: 'setup', externalId: '1', receivedAt: base })
    store.putGrant({ scopeId, purpose, id: 'audience-memory', operation: 'remember', subjectPersonId: recipientId,
      grantedByPersonId: recipientId, granteeRef: 'kairos', confirmationEvidenceId: 'confirm', validFrom: base,
      restrictions: { sourceKeys: [sourceKey], kinds: ['room-audience'] },
    })
    const runtime = new MemoryRuntime(store, 'active')
    const native = new NativeIngress(runtime, async () => ({ intents: [], facts: [] }))
    native.bind({ scopeId, purpose, timeZone: 'Asia/Hong_Kong', devicePersonId: recipientId, source: 'connector',
      endpointId, sourceKey, audienceDeviceId: target.deviceId })
    const access = new SourceAccess(store, (source, id) => native.credentialBinding(source, id))
    const credentialSettings = { source: 'connector', endpointId,
      evidence: [{ key: 'room.recipient_alone', values: [true, false] }] } as const
    const original = access.issue(credentialSettings, base)
    let token = original.token
    const audience = new RoomAudience(store, native, access)
    const record = (at: number, alone: boolean | null, receivedAt = at) =>
      audience.record(token, { observedAt: new Date(base + at).toISOString(), recipientAlone: alone }, base + receivedAt)
    const covers = (at: number, from: number, to = from) => audience.covers(target, base + at, base + from, base + to)

    expect(record(0, true)).toBe('recorded')
    expect(record(3_000, true)).toBe('recorded')
    expect(record(5_000, true)).toBe('recorded')
    expect(covers(5_000, 1_000, 2_000)).toBe(true)
    expect(record(2_000, false, 6_000)).toBe('recorded')
    expect(record(4_000, true, 6_000)).toBe('ignored')
    expect(covers(6_000, 1_000, 2_000)).toBe(false)
    expect(covers(6_000, 5_000)).toBe(true)
    expect(record(5_000, null, 6_000)).toBe('recorded')
    expect(covers(6_000, 5_000)).toBe(false)

    expect(record(7_000, true)).toBe('recorded')
    expect(record(8_000, true)).toBe('recorded')
    access.revoke(original.id, base + 9_000)
    expect(covers(9_000, 8_000)).toBe(false)
    token = access.issue(credentialSettings, base + 9_000).token
    expect(record(9_000, true)).toBe('recorded')
    expect(covers(9_000, 8_000)).toBe(false)
    expect(covers(9_000, 9_000)).toBe(true)

    expect(record(22_000, true, 24_001)).toBe('recorded')
    expect(covers(24_001, 20_000)).toBe(false)
    expect(covers(24_001, 22_000)).toBe(true)
    expect(record(36_000, true)).toBe('recorded')
    expect(covers(37_000, 22_000)).toBe(false)
    expect(covers(37_000, 24_000)).toBe(true)
  } finally { store.close() }
})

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

it.each([undefined, 3])('keeps the automatic capture window anchored across restarts with frameCount %s', async frameCount => {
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
    store.putGrant({ ...grant, id: 'desk-capture', operation: 'capture', restrictions: {
      sourceKeys: ['desk'], kinds: ['vlm'], ...(frameCount && { maxFrames: frameCount }),
    } })
    store.putGrant({ ...grant, id: 'desk-remember', operation: 'remember', restrictions: { sourceKeys: ['desk'], kinds: ['vlm'] } })
    store.putGrant({ ...grant, id: 'focus-remember', operation: 'remember', restrictions: { sourceKeys: ['focus'], kinds: ['connector'] } })
    const plan = ingress.resolveConnectorActivityPlan({ endpointId: driver.endpointId, actorId: devicePersonId,
      endpoints: [{ source: board.source, endpointId: board.endpointId }], maxDurationMs: 60_000 })
    const predicate = { key: 'focus.session', value: true }
    const id = 'opening-credential'
    const activity = { plan, predicate, credentialId: id }
    const permission = { id, activity, capture: { endpointId: board.endpointId, grantId: 'desk-capture',
      intervalMs: 2_000, maxWindowMs: 5_000, ...(frameCount && { frameCount }) } }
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
    expect(capture.mock.calls[0]?.[0]).toEqual({ endpointId: board.endpointId, current: expect.any(Function),
      frameCount: frameCount ?? 1, captureWindow: { startsAt: now, endsAt: openedAt + 5_000 }, signal: expect.any(AbortSignal),
    })

    schedules = new CaptureSchedules(runtime, ingress, capture, at, permissions)
    now += 2_000
    schedules.tick()
    await schedules.idle()
    expect(capture).toHaveBeenCalledTimes(2)
    expect(capture.mock.calls[1]?.[0]).toEqual({ endpointId: board.endpointId, current: expect.any(Function),
      frameCount: frameCount ?? 1, captureWindow: { startsAt: now, endsAt: openedAt + 5_000 }, signal: expect.any(AbortSignal),
    })
    now = openedAt + permission.capture.maxWindowMs
    schedules.tick()
    await schedules.idle()
    expect(capture).toHaveBeenCalledTimes(2)
    expect(ingress.captureTarget(scopeId, board.endpointId, now)).toBeDefined()
    expect(store.db.prepare('SELECT COUNT(*) AS schedules FROM v2_capture_schedule').get()?.schedules).toBe(1)
  } finally { store.close() }
})

it('enforces the capture grant frame cap and rejects fused timestamps outside the admitted burst', async () => {
  const store = new MemoryStore(':memory:')
  try {
    const initial = 1_800_000_000_000
    let now = initial
    const runtime = new MemoryRuntime(store, 'active')
    const ingress = new NativeIngress(runtime, async () => ({ facts: [], intents: [] }))
    const scopeId = 'family'
    const purpose = 'study-help'
    const devicePersonId = 'member'
    const endpointId = 'desk-camera'
    const sourceKey = 'desk'
    const timeZone = 'Asia/Hong_Kong'
    store.putScope({ id: scopeId, kind: 'household', timeZone })
    store.putPerson({ id: devicePersonId, scopeId })
    store.appendEvidence({ scopeId, id: 'approval', sourceKey: 'setup', externalId: 'yes', kind: 'confirmation', receivedAt: now })
    ingress.bind({ source: 'esp32-sense', endpointId, sourceKey, scopeId, timeZone, purpose, devicePersonId })
    ingress.setActivity({ source: 'esp32-sense', endpointId, episodeId: 'focused', actorId: devicePersonId,
      startsAt: initial - 1_000, endsAt: initial + 30_000,
    })
    const restrictions = { sourceKeys: [sourceKey], kinds: ['vlm'] }
    const grant = { scopeId, purpose, grantedByPersonId: devicePersonId, subjectPersonId: devicePersonId,
      granteeRef: 'kairos', confirmationEvidenceId: 'approval', validFrom: now,
    }
    store.putGrant({ ...grant, id: 'remember', operation: 'remember', restrictions })
    store.putGrant({ ...grant, id: 'single', operation: 'capture', restrictions })
    store.putGrant({ ...grant, id: 'capped', operation: 'capture', restrictions: { ...restrictions, maxFrames: 2 } })
    store.putGrant({ ...grant, id: 'different-purpose', operation: 'capture', purpose: 'other',
      restrictions: { ...restrictions, maxFrames: 3 },
    })
    store.putGrant({ ...grant, id: 'burst', operation: 'capture', restrictions: { ...restrictions, maxFrames: 3 } })

    const task = { scopeId, endpointId, startsAt: initial - 500, endsAt: initial + 10_000, intervalMs: 1_000, frameCount: 3 }
    const utc = (timestamp: number) => new Date(timestamp).toISOString()
    const intervals = [
      (start: number) => [utc(start - 1), utc(start + 1)],
      (start: number) => [utc(start + 1), utc(start)],
      (start: number) => [utc(start), 'bad-time'],
      (start: number) => [utc(start), utc(task.endsAt)],
      (start: number) => [utc(start), utc(start + 50)],
      (start: number) => [utc(start), utc(start + 1)],
    ]
    const capture = vi.fn<CaptureVision>(async ({ frameCount, captureWindow, current }) => {
      expect(frameCount).toBe(task.frameCount)
      expect(captureWindow).toEqual({ startsAt: now, endsAt: task.endsAt })
      expect(current()).toBe(true)
      const attempt = capture.mock.calls.length
      const [capturedFrom, capturedTo] = intervals[attempt - 1]!(now)
      now += 1
      return { source: 'esp32-sense', kind: 'vlm', mode: 'ambient', endpointId,
        externalId: 'burst-' + attempt, text: 'A synthetic burst observation', capturedFrom, capturedTo,
      }
    })
    const schedules = new CaptureSchedules(runtime, ingress, capture, () => now)
    for (const grantId of ['single', 'capped', 'different-purpose']) {
      expect(() => schedules.arm({ ...task, grantId })).toThrow('source authorization')
    }
    expect(() => schedules.arm({ ...task, grantId: 'burst', frameCount: 4 })).toThrow()
    const id = schedules.arm({ ...task, grantId: 'burst' })
    for (let attempt = 1; attempt <= intervals.length; attempt++) {
      now = initial + (attempt - 1) * task.intervalMs
      schedules.tick()
      await schedules.idle()
      expect(schedules.status(scopeId, id)).toMatchObject({
        attempts: attempt, result: attempt === intervals.length ? 'queued' : 'ignored',
      })
    }
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM v2_native_job').get()?.count).toBe(1)
  } finally { store.close() }
})
