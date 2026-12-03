import { describe, expect, it, vi } from 'vitest'
import { createRoomRealtimeWeather } from '../scripts/room-realtime-weather.mjs'

const start = Date.parse('2026-12-03T12:15:00Z')
const field = 'weather.rain_soon'
const token = 'kairos-src-' + 'a'.repeat(43)
const origin = 'http://127.0.0.1:39291'

const providerForecast = (rain: number | null = 1) => Response.json({
  utc_offset_seconds: 0,
  hourly_units: { time: 'unixtime', rain: 'mm', showers: 'mm' },
  hourly: { time: [Date.parse('2026-12-03T14:00:00Z') / 1000], rain: [rain], showers: [0] },
})

function adapter(clock: () => number, provider: () => Response | Promise<Response>) {
  const received: Array<{
    externalId: string; capturedFrom: string; validUntil: string
    facts: Array<{ key: string; value: boolean; truth: boolean }>; unknownKeys?: string[]
  }> = []
  const fetchImpl = vi.fn<typeof fetch>(async (url, options) => {
    if (new URL(String(url)).origin === 'https://api.open-meteo.com') {
      expect(options?.headers).not.toHaveProperty('x-kairos-source-token')
      return provider()
    }
    expect(String(url)).toBe(origin + '/kairos/api/memory-v2/connector-evidence')
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'x-kairos-source-token': token } })
    received.push(JSON.parse(String(options?.body)))
    return Response.json({ status: 'recorded' }, { status: 202 })
  })
  const weather = createRoomRealtimeWeather({ baseUrl: origin, sourceToken: token,
    latitude: 22.3, longitude: 114.2, fetchImpl, clock })
  return { weather, received }
}

describe('Open-Meteo connector evidence', () => {
  it.each([
    { name: 'unavailable provider', provider: () => Promise.reject(new Error('provider offline')) },
    { name: 'HTTP error', provider: () => new Response('', { status: 503 }) },
    { name: 'missing rain amount', provider: () => providerForecast(null) },
    { name: 'malformed payload', provider: () => Response.json({ hourly: {} }) },
  ])('publishes an unknown current weather state when the forecast is unusable ($name)', async ({ provider }) => {
    const { weather, received } = adapter(() => start, provider)
    await expect(weather.sample()).resolves.toEqual({ status: 'unavailable', receiptStatus: 'recorded' })
    expect(received).toEqual([{
      externalId: expect.stringMatching(/^open-meteo-rain:[a-f\d]{64}$/u),
      capturedFrom: new Date(start).toISOString(), validUntil: new Date(start + 600_000).toISOString(),
      facts: [], unknownKeys: [field],
    }])
  })

  it('uses a fresh observation when the same forecast recovers inside the original five-minute interval', async () => {
    let now = start
    const responses = [providerForecast(), providerForecast(null), providerForecast(), providerForecast(0)]
    const { weather, received } = adapter(() => now, () => responses.shift()!)
    await expect(weather.sample()).resolves.toEqual({ status: 'recorded' })
    now += 1_000
    await expect(weather.sample()).resolves.toEqual({ status: 'unavailable', receiptStatus: 'recorded' })
    now += 1_000
    await expect(weather.sample()).resolves.toEqual({ status: 'recorded' })
    now += 1_000
    await expect(weather.sample()).resolves.toEqual({ status: 'recorded' })
    expect(new Set(received.map(event => event.externalId)).size).toBe(4)
    expect(received.map(event => event.facts)).toEqual([
      [{ key: field, value: true, truth: true }],
      [],
      [{ key: field, value: true, truth: true }],
      [{ key: field, value: true, truth: false }],
    ])
  })

  it('timestamps a slow failed read before newer successful evidence', async () => {
    let now = start
    let finishFailed!: (response: Response) => void
    const slowFailure = new Promise<Response>(resolve => { finishFailed = resolve })
    const responses = [slowFailure, providerForecast()]
    const { weather, received } = adapter(() => now, () => responses.shift()!)
    const failed = weather.sample()
    now += 1000
    await weather.sample()
    now += 1000
    finishFailed(new Response('', { status: 503 }))
    await expect(failed).resolves.toEqual({ status: 'unavailable', receiptStatus: 'recorded' })
    expect(received.map(event => Date.parse(event.capturedFrom))).toEqual([start + 1000, start])
    expect(received[1]).toMatchObject({ facts: [], unknownKeys: [field] })
  })
})
