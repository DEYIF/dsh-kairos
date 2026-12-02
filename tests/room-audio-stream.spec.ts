import { describe, expect, it, vi } from 'vitest'
import { readRoomAudioStream } from '../scripts/room-audio-stream.mjs'

const deviceId = 'test-board'
const captureStart = Date.UTC(2026, 11, 3)
const instant = (seconds: number) => new Date(captureStart + seconds * 1_000).toISOString()
const line = (record: object) => JSON.stringify(record) + '\n'
const done = line({ type: 'done' })
const headers = { 'content-type': 'application/x-ndjson', 'x-kairos-device-id': deviceId }

function wave(seconds: number) {
  const bytes = Buffer.alloc(44 + seconds * 32_000)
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
  bytes.writeUInt32LE(bytes.length - 44, 40)
  return bytes
}

function block(start: number, duration: number) {
  const initialSample = 9007199254740997n
  return {
    type: 'block',
    externalId: 'gateway-event:' + start,
    continuityId: 'gateway-stream:sample-epoch',
    capturedFrom: instant(start),
    capturedTo: instant(start + duration),
    firstSample: (initialSample + BigInt(start * 16_000)).toString(),
    nextSample: (initialSample + BigInt((start + duration) * 16_000)).toString(),
    wav: wave(duration).toString('base64'),
  }
}

async function collect(response: Response, seconds = 2) {
  const records = []
  for await (const record of readRoomAudioStream(response, { deviceId, seconds })) records.push(record)
  return records
}

describe('room audio stream reader', () => {
  it('yields complete adjacent blocks before the remaining bytes arrive and waits for final EOF', async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const response = new Response(new ReadableStream({
      start(controller) { stream = controller },
    }), { headers })
    const generator = readRoomAudioStream(response, { deviceId, seconds: 5 })
    const firstLine = Buffer.from(line(block(0, 4)))
    const secondLine = Buffer.from(line(block(4, 1)))

    stream.enqueue(firstLine.subarray(0, 11))
    let firstResolved = false
    const first = generator.next().then(value => {
      firstResolved = true
      return value
    })
    await new Promise(resolve => setImmediate(resolve))
    expect(firstResolved).toBe(false)

    stream.enqueue(firstLine.subarray(11, -1))
    stream.enqueue(Buffer.concat([firstLine.subarray(-1), secondLine.subarray(0, 15)]))
    expect(await first).toEqual({ done: false, value: {
      externalId: 'gateway-event:0', continuityId: 'gateway-stream:sample-epoch',
      capturedFrom: instant(0), capturedTo: instant(4), wav: wave(4),
    } })
    stream.enqueue(Buffer.concat([secondLine.subarray(15), Buffer.from(done)]))
    expect(await generator.next()).toEqual({ done: false, value: {
      externalId: 'gateway-event:4', continuityId: 'gateway-stream:sample-epoch',
      capturedFrom: instant(4), capturedTo: instant(5), wav: wave(1),
    } })

    let finished = false
    const eof = generator.next().then(value => {
      finished = true
      return value
    })
    await new Promise(resolve => setImmediate(resolve))
    expect(finished).toBe(false)
    stream.close()
    expect(await eof).toEqual({ done: true, value: undefined })
    expect(response.body!.locked).toBe(false)
  })

  it('accepts the bounded 24-second stream with all lines in one transport chunk', async () => {
    const records = Array.from({ length: 6 }, (_, index) => line(block(index * 4, 4)))
    const decoded = await collect(new Response(records.join('') + done, { headers }), 24)
    expect(decoded.map(record => record.capturedTo)).toEqual([4, 8, 12, 16, 20, 24].map(instant))
  })

  it.each([
    { 'content-type': 'audio/wav', 'x-kairos-device-id': deviceId },
    { 'content-type': 'application/x-ndjson', 'x-kairos-device-id': 'another-board' },
    { ...headers, 'content-length': '10000000' },
  ])('cancels on invalid response headers %#', async invalidHeaders => {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ cancel }), { headers: invalidHeaders })
    await expect(collect(response)).rejects.toThrow('Invalid room audio stream')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([
    ['changed continuity', { continuityId: 'different-epoch' }],
    ['replayed event', { externalId: 'gateway-event:0' }],
    ['moved forward sample offset', {
      firstSample: '9007199254756998', nextSample: '9007199254772998',
    }],
    ['moved backwards sample offset', {
      firstSample: '9007199254756996', nextSample: '9007199254772996',
    }],
    ['nondecimal sample index', { nextSample: '0x20000000000000' }],
    ['out-of-range sample index', { nextSample: '18446744073709551616' }],
    ['missing timestamp interval', { capturedFrom: instant(2), capturedTo: instant(3) }],
    ['invalid calendar instant', { capturedFrom: '2026-02-30T00:00:01Z' }],
    ['subsecond clock mismatch', { capturedTo: instant(2.02) }],
    ['extra metadata', { somebody: 'else' }],
    ['noncanonical base64', { wav: ' ' + block(1, 1).wav.slice(1) }],
    ['invalid WAV header', {
      wav: Buffer.concat([Buffer.from([0xd2]), wave(1).subarray(1)]).toString('base64'),
    }],
  ])('rejects %s following a valid block', async (_, changes) => {
    const response = new Response(line(block(0, 1)) + line({ ...block(1, 1), ...changes }) + done, { headers })
    const generator = readRoomAudioStream(response, { deviceId, seconds: 2 })
    expect((await generator.next()).done).toBe(false)
    await expect(generator.next()).rejects.toThrow('Invalid room audio stream')
  })

  it.each([
    ['missing final marker', line(block(0, 2))],
    ['unterminated final marker', line(block(0, 2)) + done.trimEnd()],
    ['early final marker', line(block(0, 1)) + done],
    ['repeated final marker', line(block(0, 2)) + done + done],
    ['trailing empty line', line(block(0, 2)) + done + '\n'],
    ['extra field on final marker', line(block(0, 2)) + line({ type: 'done', success: true })],
    ['excess audio', line(block(0, 2)) + line(block(2, 1)) + done],
    ['oversized block', line(block(0, 5)) + done],
    ['oversized record', ' '.repeat(88_000) + '\n'],
    ['bad UTF-8 in a JSON string', Buffer.from([123, 34, 0xef, 34, 58, 48, 125, 10])],
  ])('rejects %s', async (_, body) => {
    const input = typeof body === 'string' ? body : Uint8Array.from(body)
    await expect(collect(new Response(input, { headers }))).rejects.toThrow('Invalid room audio stream')
  })

  it('sanitizes body failures and cancels when the consumer exits early', async () => {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(line(block(0, 2)))) },
      cancel,
    }), { headers })
    for await (const record of readRoomAudioStream(response, { deviceId, seconds: 2 })) {
      expect(record.externalId).toBe('gateway-event:0')
      break
    }
    expect(cancel).toHaveBeenCalledOnce()
    expect(response.body!.locked).toBe(false)

    const failed = new Response(new ReadableStream({
      start(controller) { controller.error(new Error('raw transport detail')) },
    }), { headers })
    await expect(collect(failed)).rejects.toThrow(/^Invalid room audio stream$/u)
    expect(failed.body!.locked).toBe(false)
  })
})
