import { expect, it, onTestFinished, vi } from 'vitest'
import { openArchive } from '../scripts/home/archive.mjs'
import { HomeDevice } from '../src/home-device.ts'
import { RunDelivery } from '../src/run-delivery.ts'
import type { Esp32MemoryFrame } from '../src/esp32-kind.ts'
import { setup } from './run-fixture.ts'

function fixture() {
  const h = setup({}, true)
  const archive = openArchive(h.root, { now: () => h.now })
  onTestFinished(() => archive.close())
  const health = { autonomous: true, connected: true, standalone: false, observationIsolated: false,
    foregroundBusy: false, deviceId: h.grant.device, observationEpoch: 'active' }
  const sample = (): Esp32MemoryFrame => ({ bytes: Buffer.from('test'), contentType: 'image/jpeg',
    deviceId: h.grant.device, capturedAt: new Date(h.now).toISOString() })
  const capture = vi.fn(async () => sample())
  const device = new HomeDevice(h.control, () => health, () => archive, 'fixture', new AbortController().signal, capture)
  const delivery = new RunDelivery(h.control, {} as never, vi.fn(), () => true, () => device.session())
  const send = (text: string) => device.shortcut(h.grant.epoch, text)
  const last = () => h.store.list('home', h.grant.epoch)[0]!
  return { h, device, health, send, delivery, last, sample, capture, archive }
}

it('does not turn a quoted or previously archived Home command into an action', async () => {
  const { send, h, device } = fixture()
  expect(await send('我刚才说过 /喊话 起立')).toBe(false)
  expect(await send('/看现场 帮忙')).toBe(false)
  expect(device.announce(h.grant.epoch, 'missing', '起立', device.session()).ok).toBe(false)
  await send('/喊话 <tts>标签</tts>')
  await send('/喊话 ' + '字'.repeat(141))
  expect(h.store.pending(h.grant.epoch)).toEqual([])
})

it.each(['standby', 'muted', 'device', 'isolated', 'paused', 'standalone'] as const)(
  'does not queue a message to be played later when the device is %s', async state => {
    const { h, health, send, last } = fixture()
    if (state === 'standby') health.autonomous = false
    if (state === 'muted' || state === 'paused') {
      h.start()
      h.command(state === 'muted' ? 'mute' : 'pause')
    }
    if (state === 'device') health.deviceId = 'another'
    if (state === 'isolated') health.observationIsolated = true
    if (state === 'standalone') health.standalone = true
    await send('/喊话 请集合')
    expect(last().text).toContain('没有播报')
    expect(h.store.pending(h.grant.epoch)).toEqual([])
  })

it('rechecks the live session before playback and expires a busy queue', async () => {
  const { h, device, send, last, delivery, health } = fixture()
  await send('/喊话 该出发了')
  const id = last().announcementId!
  delivery.tick(true)
  expect(delivery.permit(id, h.grant.device)).toBe(true)
  health.observationEpoch = 'changed'
  expect(delivery.permit(id, h.grant.device)).toBe(false)
  delivery.tick(true)
  expect(h.store.get('action', id)?.result).toBe('device_changed')
  health.foregroundBusy = true
  await send('/喊话 再等一下')
  const next = last().announcementId!
  await send('/喊话 再等一下')
  expect(last().announcementId).toBeUndefined()
  h.advance(20_001)
  delivery.tick(false)
  expect(device.receipt(h.grant.epoch, next)).toContain('超时')
  expect(h.store.pending(h.grant.epoch)).toEqual([])
})

it('saves a fresh still and returns a revocable picture id to the paired chat', async () => {
  const { send, archive, h, last, capture } = fixture()
  const run = h.start()
  await send('/看现场')
  expect(capture).toHaveBeenCalledWith(expect.objectContaining({ device: 'board', requireAutonomous: true }))
  const reply = last()
  expect(reply.runs).toEqual([run])
  expect(archive.picture(reply.imageId!)).toEqual(Buffer.from('test'))
  h.command('unshare')
  expect(archive.picture(reply.imageId!)).toBeUndefined()
  await send('/看现场')
  expect(capture).toHaveBeenCalledTimes(1)
})

it('discards late, cross-device or no-longer-authorized photos', async () => {
  const { sample, send, h, health, last, capture, archive } = fixture()
  const old = sample()
  h.advance(3000)
  capture.mockResolvedValueOnce(old).mockResolvedValueOnce({ ...sample(), deviceId: 'another' })
  await send('/看现场')
  expect(last().imageId).toBeUndefined()
  await send('/看现场')
  expect(last().imageId).toBeUndefined()
  const pending = Promise.withResolvers<Esp32MemoryFrame>()
  capture.mockReturnValueOnce(pending.promise)
  const request = send('/看现场')
  health.autonomous = false
  pending.resolve(sample())
  await request
  await send('/看现场')
  expect(capture).toHaveBeenCalledTimes(3)
  expect(archive.feed().images).toEqual([])
})
