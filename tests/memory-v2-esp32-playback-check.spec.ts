import { expect, it, vi } from 'vitest'
import { Esp32PlaybackChecks } from '../src/memory-v2/esp32-playback-check.ts'

it('permits repeated checks only for the same active board and stops granting after a denial', () => {
  const checks = new Esp32PlaybackChecks()
  const id = 'kairos-v2:' + 'a'.repeat(64)
  const deviceId = 'room-a'
  const allowed = vi.fn(() => true)
  const active = checks.register({ id, deviceId, expiresAt: 5_000, allowed })
  const request = { id, deviceId, proof: active.proof }

  expect(checks.check({ ...request, deviceId: 'room-b' }, 1_000)).toBe(false)
  expect(allowed).not.toHaveBeenCalled()
  expect(checks.check(request, 1_000)).toBe(true)
  expect(checks.check(request, 1_500)).toBe(true)
  allowed.mockReturnValue(false)
  expect(checks.check(request, 2_000)).toBe(false)
  allowed.mockReturnValue(true)
  expect(checks.check(request, 2_500)).toBe(false)
  expect(allowed.mock.calls).toHaveLength(3)
})

it('expires at the original deadline and drops callbacks when the playback request ends', () => {
  const checks = new Esp32PlaybackChecks()
  const id = 'kairos-room-recall:' + 'b'.repeat(64)
  const deviceId = 'room-a'
  const allowed = vi.fn(() => true)
  const expired = checks.register({ id, deviceId, expiresAt: 5_000, allowed })
  expect(checks.check({ id, deviceId, proof: expired.proof }, 5_000)).toBe(false)
  const completed = checks.register({ id, deviceId, expiresAt: 6_000, allowed })
  completed.dispose()
  expect(checks.check({ id, deviceId, proof: completed.proof }, 5_000)).toBe(false)
  expect(allowed).not.toHaveBeenCalled()
})
