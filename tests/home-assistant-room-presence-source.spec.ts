import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { createHomeAssistantRoomPresenceSource } from '../scripts/home-assistant-room-presence-source.mjs'

it('reads one Home Assistant entity and sends only source-timestamped audience states to opted-in recipients', async () => {
  const now = Date.parse('2026-12-03T04:20:00Z')
  const env = {
    HA_ROSTER_TOKEN: 'synthetic-ha-token',
    ROOM_MEI_TOKEN: 'kairos-src-' + 'M'.repeat(43),
    ROOM_LIN_TOKEN: 'kairos-src-' + 'L'.repeat(43),
  }
  const originalObservation = '2026-12-03T12:19:58.120+08:00'
  const room = 'room.study'
  const entityId = 'sensor.study_identity_roster'
  const entityPath = '/api/states/' + entityId
  const audiencePath = '/kairos/api/memory-v2/room-audience'
  let entity: Record<string, unknown> = {}
  let rawResponse: string | undefined
  let response = 200
  let reads = 0
  let failedToken = ''
  const posted: Array<{ token: string | undefined; content: unknown }> = []
  const server = createServer(async (request, reply) => {
    if (request.url === entityPath) {
      expect(request.method).toBe('GET')
      expect(request.headers.authorization).toBe('Bearer ' + env.HA_ROSTER_TOKEN)
      expect(request.headers['x-kairos-source-token']).toBeUndefined()
      reads++
      if (response === 302) return reply.writeHead(302, { location: '/unexpected-redirect' }).end()
      return reply.writeHead(response, { 'content-type': 'application/json' }).end(rawResponse ?? JSON.stringify(entity))
    }
    expect(request.url).toBe(audiencePath)
    expect(request.method).toBe('POST')
    expect(request.headers.authorization).toBeUndefined()
    const token = String(request.headers['x-kairos-source-token'])
    const content = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString())
    posted.push({ token, content })
    if (token === failedToken) return reply.writeHead(503).end()
    reply.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'recorded' }))
  })
  for (let attempt = 1; ; attempt++) {
    try {
      const listening = once(server, 'listening')
      server.listen(randomInt(49_152, 65_536), '127.0.0.1')
      await listening
      break
    } catch (error) {
      if (attempt === 8 || !['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
  const baseUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const poll = createHomeAssistantRoomPresenceSource({
    homeAssistantUrl: baseUrl, homeAssistantTokenEnv: 'HA_ROSTER_TOKEN', entityId, baseUrl, roomId: room,
    recipients: [
      { recipientId: 'mei', tokenEnv: 'ROOM_MEI_TOKEN' },
      { recipientId: 'lin', tokenEnv: 'ROOM_LIN_TOKEN' },
    ],
  }, { env, now: () => now })
  const snapshot = (observedAt: string, occupants: Array<string | null>, complete: unknown = true,
    options: { roomId?: string; id?: string; state?: string } = {}) => {
    entity = { entity_id: options.id ?? entityId, state: options.state ?? 'tracking',
      last_changed: new Date(now).toISOString(), last_updated: new Date(now).toISOString(), last_reported: new Date(now).toISOString(),
      attributes: { friendly_name: 'Study room', kairos_roster: { roomId: options.roomId ?? room, observedAt, complete, occupants } } }
  }
  const result = (recorded: number, duplicate: number, ignored = 0, failed = 0) =>
    ({ status: 'polled', recorded, duplicate, ignored, failed })
  const recipientStates = (observedAt: string, mei: boolean | null, lin: boolean | null) => [
    { token: env.ROOM_MEI_TOKEN, content: { observedAt, recipientAlone: mei } },
    { token: env.ROOM_LIN_TOKEN, content: { observedAt, recipientAlone: lin } },
  ]
  try {
    snapshot(originalObservation, ['mei'])
    expect(await poll()).toEqual(result(2, 0))
    expect(posted).toHaveLength(2)
    expect(posted).toEqual(expect.arrayContaining(recipientStates(originalObservation, true, false)))
    expect(await poll()).toEqual(result(0, 2))
    expect(posted).toHaveLength(2)

    // A newer report admits an incomplete roster, so its apparent sole occupant cannot renew a positive lease.
    const incompleteAt = '2026-12-03T04:19:59.100Z'
    snapshot(incompleteAt, ['mei'], false)
    expect(await poll()).toEqual(result(2, 0))
    expect(posted.slice(2)).toEqual(expect.arrayContaining(recipientStates(incompleteAt, null, null)))
    const visitorAt = '2026-12-03T04:19:59.200Z'
    snapshot(visitorAt, ['mei', null])
    expect(await poll()).toEqual(result(2, 0))
    expect(posted.slice(4)).toEqual(expect.arrayContaining(recipientStates(visitorAt, null, null)))

    const crowdAt = '2026-12-03T04:19:59.300Z'
    snapshot(crowdAt, ['mei', 'lin'])
    failedToken = env.ROOM_LIN_TOKEN
    expect(await poll()).toEqual(result(1, 0, 0, 1))
    failedToken = ''
    expect(await poll()).toEqual(result(1, 1))
    expect(posted.slice(6)).toHaveLength(3)
    expect(posted.slice(6)).toEqual(expect.arrayContaining(recipientStates(crowdAt, false, false)))

    snapshot('2026-12-03T04:19:44Z', ['mei'])
    expect(await poll()).toEqual({ status: 'ignored' }) // Refuse old data even with fresh HA state timestamps.
    snapshot('2026-12-03T04:20:01Z', ['mei'])
    expect(await poll()).toEqual({ status: 'ignored' })
    snapshot(originalObservation, ['mei'])
    expect(await poll()).toEqual(result(0, 0, 2))
    snapshot(crowdAt, ['mei'], 'true')
    expect(await poll()).toEqual({ status: 'invalid' })
    snapshot(crowdAt, ['mei'], true, { roomId: 'other_room' })
    expect(await poll()).toEqual({ status: 'invalid' })
    snapshot(crowdAt, ['mei'], true, { id: 'sensor.other_roster' })
    expect(await poll()).toEqual({ status: 'invalid' })
    entity = { entity_id: entityId, state: 'unavailable', attributes: {} }
    expect(await poll()).toEqual({ status: 'unavailable' })
    rawResponse = '{'.repeat(70_000)
    expect(await poll()).toEqual({ status: 'invalid' })
    rawResponse = undefined
    response = 302
    expect(await poll()).toEqual({ status: 'unavailable' })
    response = 503
    expect(await poll()).toEqual({ status: 'unavailable', httpStatus: 503 })
    expect(posted).toHaveLength(9)
    expect(reads).toBe(16)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
