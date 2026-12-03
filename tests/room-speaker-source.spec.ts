import { expect, it, vi } from 'vitest'
import { createRoomSpeakerCapture } from '../scripts/room-speaker-capture.mjs'
import { checkRoomSpeakerSetup, createRoomSpeakerSource } from '../scripts/room-speaker-source.mjs'

const baseUrl = 'http://127.0.0.1:3183'
const token = `kairos-src-${'a'.repeat(43)}`
const capturedFrom = '2026-12-02T08:00:00.000Z'
const capturedTo = '2026-12-02T08:00:02.000Z'
const matched = { speakerId: 'guardian', score: 0.98, margin: 0.24 }

function wave() {
  const audioBytes = 16_000 * 2 * 2
  const bytes = Buffer.alloc(44 + audioBytes)
  bytes.write('RIFF', 0)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16_000, 24)
  bytes.writeUInt32LE(32_000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(audioBytes, 40)
  bytes.writeInt16LE(120, 60)
  return bytes
}

const clip = { wav: wave(), externalId: 'mic-turn-1', capturedFrom, capturedTo }
const accepted = (queued: boolean) => Response.json({ queued }, { status: 202 })

const gateway = { url: 'http://127.0.0.1:19101', deviceId: 'fixture-room', captureSpeakerId: 'guardian', continuousAudio: true }
const healthyBoard = { deviceId: gateway.deviceId, roomPcmClock: true, streamAudio: false }
const gatewayCheck = (url: string) => new URL(url).origin === gateway.url
const setup = { baseUrl, gateway, people: [{ speakerId: 'guardian' }, { speakerId: 'child' }] }
const childToken = `kairos-src-${'b'.repeat(43)}`
const gatewayToken = 'gateway-secret-fixture'

it('preflights local room credentials and gateway capabilities with only body-free readiness requests', async () => {
  const fetchImpl = vi.fn(async (url: string, _init: RequestInit) => gatewayCheck(url)
    ? Response.json(healthyBoard)
    : Response.json({ endpointId: gateway.deviceId }))
  const result = await checkRoomSpeakerSetup(setup, (speakerId: string) => speakerId === 'guardian' ? token : childToken,
    gatewayToken, fetchImpl)
  expect(result).toEqual({
    ready: true,
    gateway: { status: 'ready', credential: 'authorized', captureSpeakerConfigured: true },
    speakers: [{ speakerId: 'guardian', status: 'authorized' }, { speakerId: 'child', status: 'authorized' }],
  })
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    `${gateway.url}/sense/room-audio?deviceId=fixture-room&roomPcmClock=true`,
    `${baseUrl}/kairos/api/memory-v2/room-audio`, `${baseUrl}/kairos/api/memory-v2/room-audio`,
  ])
  for (const [, init] of fetchImpl.mock.calls) {
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal) })
    expect(init.body).toBeUndefined()
  }
  expect(fetchImpl.mock.calls.map(([, init]) => new Headers(init.headers).get('x-kairos-source-token')))
    .toEqual([null, token, childToken])
  expect(fetchImpl.mock.calls.map(([, init]) => new Headers(init.headers).get('authorization')))
    .toEqual(['Bearer ' + gatewayToken, null, null])
  for (const secret of [token, childToken, gatewayToken]) expect(JSON.stringify(result)).not.toContain(secret)
})

it('reports rejected, denied, mismatched, and missing room credentials without leaking remote content', async () => {
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    expect(gatewayCheck(url)).toBe(false)
    const value = new Headers(init.headers).get('x-kairos-source-token')
    if (value === token) return Response.json({ detail: 'private rejection' }, { status: 401 })
    if (value === childToken) return Response.json({ detail: 'private rejection' }, { status: 403 })
    return Response.json({ endpointId: 'private-room-name' })
  })
  const credentials = new Map([['guardian', token], ['child', childToken], ['sibling', `kairos-src-${'c'.repeat(43)}`],
    ['bad', 'malformed-secret']])
  const result = await checkRoomSpeakerSetup({ ...setup,
    people: ['guardian', 'child', 'sibling', 'missing', 'bad'].map(speakerId => ({ speakerId })) },
  (speakerId: string) => credentials.get(speakerId), undefined, fetchImpl)
  expect(result).toEqual({
    ready: false,
    gateway: { status: 'unavailable', credential: 'missing', captureSpeakerConfigured: true },
    speakers: [
      { speakerId: 'guardian', status: 'credential_rejected' }, { speakerId: 'child', status: 'permission_denied' },
      { speakerId: 'sibling', status: 'different_room' }, { speakerId: 'missing', status: 'credential_missing' },
      { speakerId: 'bad', status: 'credential_invalid' },
    ],
  })
  expect(fetchImpl).toHaveBeenCalledTimes(3)
})

it.each([
  [503, { status: 'offline' }, 'device_disconnected', 'authorized'],
  [409, { status: 'different_device' }, 'different_device', 'authorized'],
  [409, { status: 'disabled' }, 'autonomous_disabled', 'authorized'],
  [409, { status: 'audio_unavailable' }, 'audio_unavailable', 'authorized'],
  [409, { status: 'unsupported' }, 'clock_unavailable', 'authorized'],
  [200, { ...healthyBoard, deviceId: 'other-device' }, 'different_device', 'authorized'],
  [200, { ...healthyBoard, roomPcmClock: false }, 'clock_unavailable', 'authorized'],
  [200, { ...healthyBoard, streamAudio: true }, 'unavailable', 'unchecked'],
  [401, { status: 'unauthorized' }, 'unavailable', 'rejected'],
  [404, { error: 'not found' }, 'room_audio_disabled', 'unchecked'],
])('blocks room preflight for gateway HTTP %s (%j)', async (code, body, status, credential) => {
  const fetchImpl = vi.fn(async (url: string) => gatewayCheck(url)
    ? Response.json(body, { status: code })
    : Response.json({ endpointId: gateway.deviceId }))
  await expect(checkRoomSpeakerSetup(setup, () => token, gatewayToken, fetchImpl)).resolves.toMatchObject({
    ready: false, gateway: { status, credential },
  })
})

it('checks the streaming route and requires an exact stream response', async () => {
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    if (!gatewayCheck(url)) return Response.json({ endpointId: gateway.deviceId })
    expect(url).toBe(`${gateway.url}/sense/room-audio-stream?deviceId=fixture-room`)
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + gatewayToken)
    return Response.json({ ...healthyBoard, streamAudio: true })
  })
  const config = { ...setup, gateway: { ...gateway, streamAudio: true } }
  await expect(checkRoomSpeakerSetup(config, () => token, gatewayToken, fetchImpl)).resolves.toMatchObject({ ready: true })
})

it('blocks readiness for malformed responses and incomplete gateway setup', async () => {
  const fetchImpl = vi.fn(async () => new Response('x'.repeat(4097)))
  await expect(checkRoomSpeakerSetup({ ...setup, gateway: { ...gateway, captureSpeakerId: 'not-enrolled' } },
    () => token, 'invalid token', fetchImpl)).resolves.toEqual({
    ready: false,
    gateway: { status: 'unavailable', credential: 'invalid', captureSpeakerConfigured: false },
    speakers: [{ speakerId: 'guardian', status: 'unavailable' }, { speakerId: 'child', status: 'unavailable' }],
  })
  fetchImpl.mockClear()
  await expect(checkRoomSpeakerSetup({ ...setup, gateway: undefined }, () => token, gatewayToken, fetchImpl)).resolves.toEqual({
    ready: false, gateway: { status: 'not_configured' }, speakers: [],
  })
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('keeps unattributed audio local without looking up any speaker credential', async () => {
  const matchSpeaker = vi.fn(() => undefined)
  const tokenFor = vi.fn(() => token)
  const fetchImpl = vi.fn<typeof fetch>(async () => accepted(true))
  const source = createRoomSpeakerSource({ baseUrl, matchSpeaker, tokenFor, fetchImpl })

  expect(await source.submit(clip)).toEqual({ status: 'unattributed' })
  expect(matchSpeaker).toHaveBeenCalledOnce()
  expect(tokenFor).not.toHaveBeenCalled()
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('uses only the matched speaker credential and sends the exact WAV and capture metadata', async () => {
  const matchSpeaker = vi.fn((wav: Uint8Array) => Buffer.from(wav).equals(clip.wav) ? matched : undefined)
  const tokenFor = vi.fn((speakerId: string) => speakerId === matched.speakerId ? token : undefined)
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init)
    expect(request.url).toBe(`${baseUrl}/kairos/api/memory-v2/room-audio`)
    expect(request.method).toBe('POST')
    expect(request.redirect).toBe('error')
    expect(request.headers.get('content-type')).toBe('audio/wav')
    expect(request.headers.get('x-kairos-source-token')).toBe(token)
    expect(request.headers.get('x-kairos-source-event-id')).toBe(clip.externalId)
    expect(request.headers.get('x-kairos-captured-from')).toBe(capturedFrom)
    expect(request.headers.get('x-kairos-captured-to')).toBe(capturedTo)
    expect(request.headers.get('x-kairos-conversation-id')).toBe('room-visit')
    expect(request.headers.get('x-kairos-previous-event-id')).toBe('mic-turn-0')
    expect(Buffer.from(await request.arrayBuffer())).toEqual(clip.wav)
    return accepted(true)
  })
  const source = createRoomSpeakerSource({ baseUrl, matchSpeaker, tokenFor, fetchImpl })

  expect(await source.submit({ ...clip, conversationId: 'room-visit', previousExternalId: 'mic-turn-0' }))
    .toEqual({ status: 'queued', speakerId: matched.speakerId })
  expect(tokenFor).toHaveBeenCalledExactlyOnceWith(matched.speakerId)
  expect(fetchImpl).toHaveBeenCalledOnce()
})

it('sends nothing when capture metadata is invalid or the matched speaker has no registered credential', async () => {
  const matchSpeaker = vi.fn(() => matched)
  const tokenFor = vi.fn(() => undefined)
  const fetchImpl = vi.fn<typeof fetch>(async () => accepted(true))
  const source = createRoomSpeakerSource({ baseUrl, matchSpeaker, tokenFor, fetchImpl })

  for (const invalid of [
    { ...clip, capturedFrom: 'invalid date' },
    { ...clip, capturedTo: capturedFrom },
    { ...clip, previousExternalId: 'unbound-turn' },
  ]) await expect(source.submit(invalid)).rejects.toThrow()
  expect(tokenFor).not.toHaveBeenCalled()

  await expect(source.submit(clip)).rejects.toThrow()
  expect(tokenFor).toHaveBeenCalledExactlyOnceWith(matched.speakerId)
  expect(fetchImpl).not.toHaveBeenCalled()
  expect(() => createRoomSpeakerSource({ baseUrl: 'http://example.com', matchSpeaker, tokenFor, fetchImpl })).toThrow()
})

it('redacts remote failures, enforces redirect refusal, and exposes only the expected response fields', async () => {
  const leaked = 'private-transcript-from-bridge'
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(leaked, { status: 302, headers: { location: 'https://other.invalid/' } }))
    .mockResolvedValueOnce(Response.json({ queued: 'true', text: leaked }, { status: 202 }))
    .mockRejectedValueOnce(new Error(`${token} ${leaked}`))
    .mockResolvedValueOnce(Response.json({ queued: false, text: leaked, token }, { status: 202 }))
  const source = createRoomSpeakerSource({ baseUrl: 'https://kairos.invalid', matchSpeaker: () => matched, tokenFor: () => token, fetchImpl })

  for (let index = 0; index < 3; index++) {
    const outcome = await source.submit(clip).catch(error => error as Error)
    expect(outcome).toBeInstanceOf(Error)
    expect(String(outcome)).not.toContain(leaked)
    expect(String(outcome)).not.toContain(token)
  }
  expect(await source.submit(clip)).toEqual({ status: 'quiet', speakerId: matched.speakerId })
  expect(fetchImpl).toHaveBeenCalledTimes(4)
  expect(fetchImpl.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true)
})

it('links accepted turns only within an authorized capture and breaks after unknown or dropped speech', async () => {
  const time = (offset: number) => new Date(Date.parse(capturedFrom) + offset).toISOString()
  const planned = [
    [0, 'first', true], [200, 'next', false], [400, 'unknown', false], [600, 'after-unknown', false],
    [800, 'after-noise', true],
  ] as const
  const push = vi.fn(() => planned.map(([offset, externalId, breakBefore]) => ({
    ...clip, externalId, breakBefore, capturedFrom: time(offset), capturedTo: time(offset + 150),
  })))
  const submit = vi.fn(async (input: { externalId: string; conversationId?: string; previousExternalId?: string }) =>
    input.externalId === 'unknown' ? { status: 'unattributed' } : { status: 'queued', speakerId: 'room-member' })
  let approvals = 0
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input))
    if (init?.method === 'GET') {
      expect(url.origin).toBe(baseUrl)
      approvals++
      return Response.json({ endpointId: 'board' })
    }
    expect(url.pathname).toBe('/sense/room-audio')
    return new Response(new Uint8Array(clip.wav), { headers: {
      'content-type': 'audio/wav', 'x-kairos-device-id': 'board', 'x-kairos-source-event-id': clip.externalId,
      'x-kairos-captured-from': clip.capturedFrom, 'x-kairos-captured-to': clip.capturedTo,
    } })
  })
  const capture = createRoomSpeakerCapture({ baseUrl, gatewayUrl: 'http://127.0.0.1:19101', gatewayToken: 'gateway-proof',
    captureToken: token, deviceId: 'board', seconds: 2, source: { submit }, segmenter: { push }, fetchImpl })
  const result = await capture.sample()
  expect(result).toMatchObject({ status: 'segmented', turns: planned.map(([, externalId]) => ({ externalId })) })
  expect(approvals).toBe(2 + planned.length)
  expect(push).toHaveBeenCalledExactlyOnceWith(clip)
  expect(submit.mock.calls.map(([{ externalId, conversationId, previousExternalId }]) =>
    [externalId, conversationId, previousExternalId])).toEqual([
    ['first', 'first', undefined], ['next', 'first', 'first'], ['unknown', 'first', 'next'],
    ['after-unknown', 'after-unknown', undefined], ['after-noise', 'after-noise', undefined],
  ])
})

it('refuses clocked audio without a matching device sample span', async () => {
  const push = vi.fn(() => [])
  const reset = vi.fn()
  const submit = vi.fn()
  const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
    if (init?.method === 'GET') return Response.json({ endpointId: 'board' })
    expect(JSON.parse(String(init?.body))).toEqual({ deviceId: 'board', seconds: 2, roomPcmClock: true })
    return new Response(new Uint8Array(clip.wav), { headers: {
      'content-type': 'audio/wav', 'x-kairos-device-id': 'board', 'x-kairos-source-event-id': clip.externalId,
      'x-kairos-captured-from': clip.capturedFrom, 'x-kairos-captured-to': clip.capturedTo,
      'x-kairos-pcm-epoch': '3', 'x-kairos-pcm-first-sample': '200', 'x-kairos-pcm-next-sample': '32199',
    } })
  })
  const capture = createRoomSpeakerCapture({ baseUrl, gatewayUrl: 'http://127.0.0.1:19101', gatewayToken: 'gateway-proof',
    captureToken: token, deviceId: 'board', seconds: 2, continuousAudio: true,
    source: { submit }, segmenter: { push, reset }, fetchImpl })
  await expect(capture.sample()).rejects.toThrow('Room audio capture failed')
  expect(push).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
  expect(reset).toHaveBeenCalledOnce()
})

it('reauthorizes after a busy room stream and rejects other 503 responses', async () => {
  const busyCancel = vi.fn()
  const busy = new Response(new ReadableStream({ cancel: busyCancel }), {
    status: 503, headers: { 'x-kairos-capture-busy': '1' },
  })
  const block = {
    type: 'block', externalId: 'next-block', continuityId: 'next-capture', capturedFrom, capturedTo,
    firstSample: '100', nextSample: '32100', wav: clip.wav.toString('base64'),
  }
  const stream = new Response(JSON.stringify(block) + '\n' + JSON.stringify({ type: 'done' }) + '\n', {
    headers: { 'content-type': 'application/x-ndjson', 'x-kairos-device-id': 'board' },
  })
  const gateway = vi.fn().mockReturnValueOnce(busy).mockReturnValueOnce(stream)
    .mockReturnValueOnce(new Response(null, { status: 503 }))
  const order: string[] = []
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    if (init?.method === 'GET') {
      expect(String(input)).toBe(baseUrl + '/kairos/api/memory-v2/room-audio')
      expect(new Headers(init.headers).get('x-kairos-source-token')).toBe(token)
      order.push('authorize')
      return Response.json({ endpointId: 'board' })
    }
    expect(String(input)).toBe('http://127.0.0.1:19101/sense/room-audio-stream')
    order.push('capture')
    return gateway()
  })
  const push = vi.fn(() => [{ ...clip, externalId: block.externalId, breakBefore: true }])
  const submit = vi.fn(async () => {
    order.push('submit')
    return { status: 'queued', speakerId: 'room-person' }
  })
  const capture = createRoomSpeakerCapture({ baseUrl, gatewayUrl: 'http://127.0.0.1:19101', gatewayToken: 'gateway-proof',
    captureToken: token, deviceId: 'board', seconds: 2, continuousAudio: true, streamAudio: true,
    source: { submit }, segmenter: { push, reset: vi.fn() }, fetchImpl })

  await expect(capture.sample()).resolves.toEqual({ status: 'busy' })
  expect(order).toEqual(['authorize', 'capture'])
  expect(busyCancel).toHaveBeenCalledOnce()
  expect(push).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()

  await expect(capture.sample()).resolves.toEqual({
    status: 'segmented', turns: [{ externalId: block.externalId, status: 'queued', speakerId: 'room-person' }],
  })
  expect(order.slice(2)).toEqual(['authorize', 'capture', 'authorize', 'authorize', 'submit'])
  await expect(capture.sample()).rejects.toThrow('Room audio stream failed')
  expect(order.slice(7)).toEqual(['authorize', 'capture'])
  expect(push).toHaveBeenCalledOnce()
  expect(submit).toHaveBeenCalledOnce()
})

it('continues reading the room stream while sending previous turns in order', async () => {
  const time = (offset: number) => new Date(Date.parse(capturedFrom) + offset).toISOString()
  const makeBlock = (index: number) => ({ type: 'block', externalId: 'block-' + index, continuityId: 'lease-1',
    capturedFrom: time(index * 2_000), capturedTo: time((index + 1) * 2_000),
    firstSample: String(100 + index * 32_000), nextSample: String(100 + (index + 1) * 32_000),
    wav: clip.wav.toString('base64') })
  const encode = (record: object) => new TextEncoder().encode(JSON.stringify(record) + '\n')
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    stream = controller
    stream.enqueue(encode(makeBlock(0)))
  } })
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    if (init?.method === 'GET') return Response.json({ endpointId: 'board' })
    expect(String(input)).toBe('http://127.0.0.1:19101/sense/room-audio-stream')
    expect(JSON.parse(String(init?.body))).toEqual({ deviceId: 'board', seconds: 4 })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'x-kairos-device-id': 'board' } })
  })
  const { promise: holdFirst, resolve: releaseFirst } = Promise.withResolvers<void>()
  const push = vi.fn((block: { externalId: string; capturedFrom: string; capturedTo: string; wav: Buffer }) =>
    [{ externalId: block.externalId, capturedFrom: block.capturedFrom, capturedTo: block.capturedTo, wav: block.wav,
      breakBefore: block.externalId === 'block-0' }])
  const submit = vi.fn(async (turn: { externalId: string; previousExternalId?: string }) => {
    if (turn.externalId === 'block-0') await holdFirst
    return { status: 'queued', speakerId: 'room-person' }
  })
  const capture = createRoomSpeakerCapture({ baseUrl, gatewayUrl: 'http://127.0.0.1:19101', gatewayToken: 'gateway-proof',
    captureToken: token, deviceId: 'board', seconds: 4, continuousAudio: true, streamAudio: true,
    source: { submit }, segmenter: { push, reset: vi.fn() }, fetchImpl })
  const pending = capture.sample()
  try {
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce())
    stream.enqueue(encode(makeBlock(1)))
    stream.enqueue(encode({ type: 'done' }))
    stream.close()
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2))
    expect(submit).toHaveBeenCalledOnce()
  } finally {
    releaseFirst()
    await pending
  }
  expect(submit.mock.calls[1]?.[0].previousExternalId).toBe('block-0')
})
