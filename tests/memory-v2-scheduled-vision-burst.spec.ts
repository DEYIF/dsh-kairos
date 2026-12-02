import { expect, it, vi } from 'vitest'
import { captureEsp32VisionFrames, type Esp32VisionBurst } from '../src/esp32-kind.ts'
import { createScheduledVision } from '../src/memory-v2/scheduled-vision.ts'

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
const deviceId = 'board-id'
const bridgeUrl = 'http://127.0.0.1:18790/say'
const token = 'bridge-fixture'

function captureTimes(start: number) {
  return [0, 300, 700].map(offset => new Date(start + offset).toISOString())
}

function burstResponse(times: string[], ref = times, board = deviceId) {
  const payload = JSON.stringify({ frames: times.map(capturedAt => ({ capturedAt, jpegBase64: jpeg.toString('base64') })) })
  return new Response(payload, { headers: {
    'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)),
    'x-kairos-source-event-id': 'event-id', 'x-kairos-device-id': board,
    'x-kairos-captured-from': ref[0]!, 'x-kairos-captured-to': ref.at(-1)!,
  } })
}

it('receives a complete bounded burst and rejects incorrect counts, attribution and ordering', async () => {
  const times = captureTimes(Date.now())
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(burstResponse(times))
    .mockResolvedValueOnce(burstResponse(times.slice(0, 2), times))
    .mockResolvedValueOnce(burstResponse([times[0]!, times[0]!, times[2]!]))
    .mockResolvedValueOnce(burstResponse(times, [...times].reverse()))
    .mockResolvedValueOnce(burstResponse(times, times, 'wrong-board'))
  vi.stubGlobal('fetch', fetch)
  const options = { bridgeUrl, token, deviceId, frameCount: 3 }
  try {
    await expect(captureEsp32VisionFrames(options)).resolves.toEqual({
      sessionId: 'event-id', deviceId, frames: times.map(capturedAt => ({ capturedAt, bytes: jpeg })),
    })
    expect(fetch).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:18790/sense/vision-frame', expect.objectContaining({
      redirect: 'error', body: JSON.stringify({ deviceId, frames: 3 }),
      headers: expect.objectContaining({ authorization: `Bearer ${token}` }),
    }))
    await expect(captureEsp32VisionFrames(options)).rejects.toThrow('burst is incomplete')
    await expect(captureEsp32VisionFrames(options)).rejects.toThrow('burst frame is invalid')
    await expect(captureEsp32VisionFrames(options)).rejects.toThrow('burst is incomplete')
    await expect(captureEsp32VisionFrames(options)).rejects.toThrow('burst metadata is invalid')
    await expect(captureEsp32VisionFrames({ ...options, signal: AbortSignal.abort() })).resolves.toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(5)
  } finally { vi.unstubAllGlobals() }
})

it('analyzes ordered frames together with relative times and returns one timestamped observation', async () => {
  const start = Date.now() - 3_000
  const frames = captureTimes(start).map(capturedAt => ({ capturedAt, bytes: jpeg }))
  const receive = vi.fn(async (): Promise<Esp32VisionBurst> => ({ sessionId: 'event-id', deviceId, frames }))
  const describeImage = vi.fn()
  const describeImages = vi.fn(async () => ({
    summary: 'One person is beside the door.', changes: ['The person steps outside.'], uncertain: ['The destination is unclear.'],
  }))
  const capture = createScheduledVision({ describeImages, describeImage }, { url: bridgeUrl, token }, undefined, receive)
  const signal = await capture({ endpointId: deviceId, frameCount: 3, current: () => true,
    captureWindow: { startsAt: start, endsAt: start + 10_000 } })
  expect(describeImages).toHaveBeenCalledExactlyOnceWith({ frames: [0, 300, 700].map(elapsedMs => ({
    elapsedMs, bytes: jpeg, contentType: 'image/jpeg',
  })) })
  expect(describeImage).not.toHaveBeenCalled()
  expect(signal).toMatchObject({ source: 'esp32-sense', endpointId: deviceId, externalId: 'event-id',
    kind: 'vlm', text: 'One person is beside the door.\nThe person steps outside.\n不确定：The destination is unclear.' })
  expect(Date.parse(signal!.capturedFrom!)).toBe(start)
  expect(Date.parse(signal!.capturedTo!)).toBe(start + 700)
})

it('checks window and model availability before passing any burst to perception', async () => {
  const start = Date.now() - 3_000
  const [first, middle, last] = captureTimes(start)
  const toFrames = (times: string[]) => ({ sessionId: 'event-id', deviceId,
    frames: times.map(capturedAt => ({ capturedAt, bytes: jpeg })) })
  const receive = vi.fn<() => Promise<Esp32VisionBurst>>()
    .mockResolvedValueOnce(toFrames([first!, last!, middle!]))
    .mockResolvedValueOnce(toFrames([first!, middle!, last!]))
  const describeImage = vi.fn()
  const describeImages = vi.fn()
  const request = { endpointId: deviceId, frameCount: 3, current: () => true,
    captureWindow: { startsAt: start, endsAt: start + 10_000 } }
  const capture = createScheduledVision({ describeImages, describeImage }, { url: bridgeUrl, token }, undefined, receive)
  const singleOnly = createScheduledVision({ describeImage }, { url: bridgeUrl, token }, undefined, receive)
  await expect(capture(request)).resolves.toBeUndefined()
  await expect(capture({ ...request, captureWindow: { ...request.captureWindow, startsAt: start + 1 } })).resolves.toBeUndefined()
  await expect(capture({ ...request, captureWindow: { startsAt: start, endsAt: start + 700 } })).resolves.toBeUndefined()
  await expect(singleOnly(request)).resolves.toBeUndefined()
  expect(receive).toHaveBeenCalledTimes(2)
  expect(describeImages).not.toHaveBeenCalled()
  expect(describeImage).not.toHaveBeenCalled()
})
