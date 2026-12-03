import { expect, it, vi } from 'vitest'
import { createRoomPresenceSource } from '../scripts/room-presence-source.mjs'

const config = { baseUrl: 'http://127.0.0.1:3184', tokenEnv: 'ROOM_PRESENCE_TOKEN', roomId: 'study', recipientId: 'Alice#A' }
const token = 'kairos-src-' + 'a'.repeat(43)
const now = Date.UTC(2026, 11, 3, 12)
const iso = (delta: number) => new Date(now + delta).toISOString()
const snapshot = (observedAt: string, occupants: Array<string | null>, complete = true) => ({
  roomId: config.roomId, observedAt, complete, occupants,
})
const recorded = () => Response.json({ status: 'recorded' }, { status: 202 })

it('publishes only the raw observation time and exact tri-state occupancy judgment', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (endpoint, init) => {
    expect(String(endpoint)).toBe(config.baseUrl + '/kairos/api/memory-v2/room-audience')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'x-kairos-source-token': token } })
    return recorded()
  })
  const publish = createRoomPresenceSource(config, { token, fetchImpl, now: () => now })
  const rows = [
    { input: snapshot('2026-12-03T19:59:59.990+08:00', ['Alice#A']), expected: true },
    { input: snapshot(iso(-9), ['alice#A']), expected: false },
    { input: snapshot(iso(-8), ['Alice#A', 'Visitor-1']), expected: false },
    { input: snapshot(iso(-7), []), expected: false },
    { input: snapshot(iso(-6), ['Alice#A', null]), expected: null },
    { input: snapshot(iso(-5), ['Alice#A', 'Alice#A']), expected: null },
    { input: snapshot(iso(-4), ['Alice#A'], false), expected: null },
  ]
  for (const { input } of rows) await expect(publish(input)).resolves.toEqual({ status: 'recorded' })
  expect(fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual(rows.map(({ input, expected }) => ({
    observedAt: input.observedAt, recipientAlone: expected,
  })))
})

it('does not send stale snapshots, duplicates or snapshots for other rooms', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => recorded())
  const publish = createRoomPresenceSource(config, { token, fetchImpl, now: () => now })
  const report = snapshot(iso(-100), ['Alice#A'])
  await expect(publish({ ...report, roomId: 'neighbor' })).resolves.toEqual({ status: 'ignored' })
  await expect(publish(snapshot(iso(1), ['Alice#A']))).resolves.toEqual({ status: 'ignored' })
  await expect(publish(snapshot(iso(-15_000), ['Alice#A']))).resolves.toEqual({ status: 'ignored' })
  await expect(publish(report)).resolves.toEqual({ status: 'recorded' })
  await expect(publish(report)).resolves.toEqual({ status: 'duplicate' })
  await expect(publish(snapshot(iso(-101), []))).resolves.toEqual({ status: 'ignored' })
  expect(fetchImpl).toHaveBeenCalledOnce()
})

it('collapses same-time contradictions to unknown even after a failed send', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('private transport detail'))
    .mockImplementation(async () => recorded())
  const publish = createRoomPresenceSource(config, { token, fetchImpl, now: () => now })
  const report = snapshot(iso(-1), ['Alice#A'])
  await expect(publish({ ...report, occupants: ['other-person'] })).rejects.toThrow(/^Could not publish room presence$/u)
  await expect(publish(report)).resolves.toEqual({ status: 'recorded' })
  await expect(publish(report)).resolves.toEqual({ status: 'duplicate' })
  expect(fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).recipientAlone)).toEqual([false, null])
})

it('requires the private endpoint and rejects extra snapshot fields', async () => {
  expect(() => createRoomPresenceSource({ ...config, baseUrl: 'http://unknown.example/' }, { token })).toThrow(/private HTTPS/u)
  expect(() => createRoomPresenceSource({ ...config, baseUrl: 'https://user:password@example.test/' }, { token })).toThrow(/private HTTPS/u)
  const fetchImpl = vi.fn<typeof fetch>()
  const publish = createRoomPresenceSource(config, { token, fetchImpl, now: () => now })
  await expect(publish({ ...snapshot(iso(-1), ['Alice#A']), audio: 'not allowed' })).rejects.toThrow('Invalid room presence snapshot')
  await expect(publish(snapshot('2026-12-03T11:59:59.9999Z', ['Alice#A']))).rejects.toThrow('Invalid room presence snapshot')
  expect(fetchImpl).not.toHaveBeenCalled()
})
