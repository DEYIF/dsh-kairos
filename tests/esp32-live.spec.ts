// Opt-in hardware check. Captures one frame in memory and speaks once on the connected board.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effects } from '@upstream/app/effects.ts'
import { Outbox } from '@upstream/app/outbox.ts'
import { Store } from '@upstream/app/store.ts'
import { Commands } from '@upstream/infra/commands.ts'
import { HealthBoard } from '@upstream/infra/health.ts'
import { SettingsSchema } from '@upstream/policy.ts'
import { SourceRegistry } from '@upstream/sources/registry.ts'
import { expect, it } from 'vitest'
import type { SourceChannel } from '../src/contracts.ts'
import { captureFrameOnEsp32, ESP32_KIND, esp32Kind, readEsp32Health, type Esp32Config } from '../src/esp32-kind.ts'

it.runIf(process.env.KAIROS_LIVE_ESP32 === '1')('plays one Outbox message once on the live ESP32', async () => {
  const bridgeUrl = process.env.KAIROS_ESP32_BRIDGE_URL?.trim()
  const device = process.env.KAIROS_LIVE_ESP32_DEVICE?.trim()
  if (!bridgeUrl || !device || !/^http:\/\/127\.0\.0\.1:\d+\/say$/.test(bridgeUrl)) {
    throw new Error('Set an explicit loopback gateway and bound device for this hardware test')
  }
  await expect.poll(async () => {
    const health = await readEsp32Health({ bridgeUrl })
    if (health.connected && health.deviceId !== device) throw new Error('Unexpected device')
    return health.connected && health.autonomous && !health.foregroundBusy && health.deviceId === device
  }, { timeout: 30_000, interval: 500 }).toBe(true)
  const frame = await captureFrameOnEsp32({ bridgeUrl, device })
  if (typeof frame === 'string') throw new Error('Camera ' + frame)
  expect(frame.contentType).toBe('image/jpeg')
  expect(frame.bytes.readUInt16BE(0)).toBe(0xffd8)
  expect(frame.bytes.readUInt16BE(frame.bytes.length - 2)).toBe(0xffd9)
  const dir = await mkdtemp(join(tmpdir(), 'kairos-esp32-live-'))
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const board = new HealthBoard()
  const effects = new Effects(store, board)
  try {
    store.saveSettings(SettingsSchema.parse({ sources: { [ESP32_KIND]: { enabled: true, config: { bridgeUrl, device } } } }))
    const sources = new SourceRegistry(() => store.settings(), board)
    const statuses: string[] = []
    const channel: SourceChannel<Esp32Config> = {
      ...esp32Kind.channel!,
      send(host, message) {
        return esp32Kind.channel!.send(host, message, status => statuses.push(status))
      },
    }
    sources.register({ ...esp32Kind, channel } as never)
    const commands = new Commands(() => ({ stateDir: dir }) as never, {}, new AbortController().signal)
    const outbox = new Outbox({ store, effects, commands, sources, paused: () => false })
    const id = 'kairos-device-outbox-' + Date.now()
    const address = { device, bridgeUrl, expiresAt: new Date(Date.now() + 30_000).toISOString() }
    const message = { id, channel: { source: ESP32_KIND, thread: 'esp32:' + device, address },
      kind: 'notice' as const, text: '消息投递测试，这条消息只播放一次。' }
    outbox.send(message)
    outbox.send(message)
    expect(outbox.status(id)).toBe('pending')
    effects.start()
    await outbox.sent()
    outbox.send(message)
    await outbox.sent()
    expect(statuses).toEqual(['played'])
    expect(outbox.status(id)).toBe('sent')
  } finally {
    await effects.drain()
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 140_000)
