import { describe, expect, it, vi } from 'vitest'
import { ESP32_SEND_URL, esp32Kind, listenOnEsp32, sayOnEsp32, snapshotOnEsp32 } from '../src/esp32-kind.ts'

function message(overrides: Record<string, unknown> = {}) {
  return {
    id: 'kairos-reminder:f1',
    channel: {
      source: 'kairos-esp32',
      thread: 'kairos-szpi',
      address: { device: 'kairos-szpi' },
    },
    text: '提醒：准备会议材料',
    kind: 'notice' as const,
    ...overrides,
  }
}

describe('ESP32 output channel', () => {
  it('posts an announcement to the bridge', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, status: 'played' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(esp32Kind.channel?.send({ commands: {} } as never, message() as never)).resolves.toBe('sent')
    expect(fetchMock).toHaveBeenCalledWith(ESP32_SEND_URL, expect.objectContaining({ method: 'POST' }))
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toMatchObject({
      id: 'kairos-reminder:f1',
      text: '提醒：准备会议材料',
      device: 'kairos-szpi',
    })
    vi.unstubAllGlobals()
  })

  it('uses a per-message bridge URL and token', async () => {
    const fetchMock = vi.fn(async () => new Response('{"status":"played"}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await sayOnEsp32(
      { id: 'demo', text: 'hello' },
      { bridgeUrl: 'http://127.0.0.1:9999/say', token: 'secret' },
    )
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:9999/say',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-kairos-token': 'secret' }),
      }),
    )
    vi.unstubAllGlobals()
  })

  it('distinguishes system cancellation from user interruption in channel receipts', async () => {
    const receipt = vi.fn()
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('{"status":"interrupted","systemCancelled":true}'))
      .mockResolvedValueOnce(new Response('{"status":"interrupted"}')))
    try {
      for (const id of ['cancelled', 'barge-in']) {
        await expect(esp32Kind.channel?.send({ commands: {} }, message({ id }), receipt)).resolves.toBe('gone')
      }
      expect(receipt.mock.calls).toEqual([['cancelled'], ['interrupted']])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not retry interrupted or uncertain playback and requires a device receipt for sent', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"status":"interrupted"}'))
      .mockResolvedValueOnce(new Response('{"status":"failed","retryable":false}', { status: 502 }))
      .mockResolvedValueOnce(new Response('{"status":"offline","retryable":true}', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"ok":true}'))
    vi.stubGlobal('fetch', fetchMock)
    const input = { id: 'demo', text: '你好' }
    try {
      await expect(sayOnEsp32(input)).resolves.toBe('gone')
      await expect(sayOnEsp32(input)).resolves.toBe('gone')
      await expect(sayOnEsp32(input)).rejects.toThrow('ESP32 playback offline')
      await expect(sayOnEsp32(input)).rejects.toThrow('did not return a playback result')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('treats a missing device route as gone and propagates bridge failures', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(sayOnEsp32({ id: 'demo', text: 'hello' })).resolves.toBe('gone')

    fetchMock.mockResolvedValueOnce(new Response('boom', { status: 502 }))
    await expect(sayOnEsp32({ id: 'demo', text: 'hello' })).rejects.toThrow('ESP32 bridge send failed: 502')
    vi.unstubAllGlobals()
  })

  it('routes autonomous operations through gateway paths that enforce the device mode', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"status":"disabled"}', { status: 409 }))
      .mockResolvedValueOnce(new Response('{"status":"disabled"}', { status: 409 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const delivery = message()
      const channel = { ...delivery.channel, address: { device: 'kairos-szpi', requireAutonomous: 'true' } }
      await expect(esp32Kind.channel?.send({ commands: {} }, { ...delivery, channel })).resolves.toBe('gone')
      expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:8790/say/autonomous')
      expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({ requireAutonomous: true })
      await expect(snapshotOnEsp32({ device: 'lckfb-szpi', requireAutonomous: true })).resolves.toBe('gone')
      expect(fetchMock.mock.calls[1]?.[0]).toBe('http://127.0.0.1:8790/camera/snapshot/autonomous')
      expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body)).toEqual({ deviceId: 'lckfb-szpi', requireAutonomous: true })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('requests a one-shot voice recording from the bridge', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      path: 'C:\\data\\voice\\listen.wav',
      bytes: 44,
      audioBytes: 0,
      durationMs: 0,
      sampleRate: 16000,
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(listenOnEsp32({ bridgeUrl: 'http://127.0.0.1:9999/say', token: 'secret' }))
      .resolves.toMatchObject({ path: 'C:\\data\\voice\\listen.wav', sampleRate: 16000 })
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:9999/listen',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-kairos-token': 'secret' }),
      }),
    )
    vi.unstubAllGlobals()
  })

  it('treats a missing listen endpoint as gone', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(listenOnEsp32()).resolves.toBe('gone')
    vi.unstubAllGlobals()
  })

  it('keeps the blank-frame diagnostic from the camera bridge', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      path: 'C:\\data\\observations\\camera.jpg',
      bytes: 1828,
      contentType: 'image/jpeg',
      likelyBlank: true,
      hint: '检查镜头盖/保护膜、排线和环境光',
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(snapshotOnEsp32({ bridgeUrl: 'http://127.0.0.1:9999/say' })).resolves.toMatchObject({
      bytes: 1828,
      likelyBlank: true,
      hint: '检查镜头盖/保护膜、排线和环境光',
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:9999/camera/snapshot',
      expect.objectContaining({ method: 'POST' }),
    )
    vi.unstubAllGlobals()
  })

  it('allows an explicit ESP32 channel and rejects an empty bridge URL', () => {
    expect(esp32Kind.channel?.allowed({ device: 'kairos-szpi' }, {} as never)).toBe(true)
    expect(esp32Kind.channel?.allowed({ bridgeUrl: '' }, {} as never)).toBe(false)
  })

  it('drops stale turnId replies as gone without a fallback retry', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: 'stale', retryable: false }), { status: 409 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const delivery = message({
        id: 'kairos-esp32-reply:obs-1',
        channel: {
          source: 'kairos-esp32',
          thread: 'esp32:kairos-szpi',
          address: { device: 'kairos-szpi', turnId: 'old-turn', expiresAt: new Date(Date.now() + 60_000).toISOString() },
        },
      })
      await expect(esp32Kind.channel?.send({ commands: {} } as never, delivery as never)).resolves.toBe('gone')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
