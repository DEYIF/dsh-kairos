import { describe, expect, it } from 'vitest'
import { createRoomTurnSegmenter } from '../scripts/room-audio-turns.mjs'

const epoch = Date.UTC(2026, 11, 3)
const at = (offset: number) => new Date(epoch + offset).toISOString()
const speech = 2_000
const silence = 0
type Segment = [durationMs: number, amplitude: number]

function wave(...segments: Segment[]) {
  const pcmBytes = segments.reduce((total, [milliseconds]) => total + milliseconds * 32, 0)
  const data = Buffer.alloc(44 + pcmBytes)
  data.write('RIFF', 0)
  data.writeUInt32LE(data.length - 8, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(16_000, 24)
  data.writeUInt32LE(32_000, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(pcmBytes, 40)
  let offset = 44
  for (const [milliseconds, amplitude] of segments) {
    for (let sample = 0; sample < milliseconds * 16; sample++, offset += 2) {
      data.writeInt16LE(sample % 40 >= 20 ? amplitude : -amplitude, offset)
    }
  }
  return data
}

function capture(wav: Buffer, externalId = 'first', start = 0, slack = 0, continuityId?: string) {
  const duration = (wav.length - 44) / 32
  return { wav, externalId, capturedFrom: at(start), capturedTo: at(start + duration + slack), continuityId }
}

describe('room audio turn segmentation', () => {
  it('returns separated complete turns with reusable WAV bytes and stable identities', () => {
    const input = capture(wave([300, silence], [1_400, speech], [600, silence], [1_400, speech], [400, silence]))
    const segmenter = createRoomTurnSegmenter()
    const turns = segmenter.push(input)
    expect(turns).toMatchObject([
      { capturedFrom: at(300), capturedTo: at(1_700), breakBefore: true, externalId: /^room-turn:[0-9a-f]{64}$/ },
      { capturedFrom: at(2_300), capturedTo: at(3_700), breakBefore: false, precedingSilenceMs: 600,
        externalId: /^room-turn:[0-9a-f]{64}$/ },
    ])
    expect(turns[0]).not.toHaveProperty('precedingSilenceMs')
    expect(turns.map(turn => turn.wav)).toEqual(Array(2).fill(wave([200, silence], [1_400, speech], [200, silence])))
    expect(turns[0]!.externalId).not.toBe(turns[1]!.externalId)
    expect(segmenter.push(input)).toEqual(turns)
  })

  it('joins a speech boundary only across an exactly contiguous explicitly identified sample clock', () => {
    const first = capture(wave([300, silence], [680, speech]), 'first', 0, 0, 'clock')
    const continuation = wave([720, speech], [500, silence])
    const segmenter = createRoomTurnSegmenter()
    expect(segmenter.continued).toBe(false)
    expect(segmenter.push(first)).toEqual([])
    expect(segmenter.continued).toBe(false)
    expect(segmenter.push(capture(continuation, 'second', 980, 0, 'clock'))).toMatchObject([
      { capturedFrom: at(300), capturedTo: at(1_700), breakBefore: true, wav: wave([200, silence], [1_400, speech], [200, silence]) },
    ])
    expect(segmenter.continued).toBe(true)

    for (const next of [
      capture(continuation, 'second', 981, 0, 'clock'),
      capture(continuation, 'second', 979, 0, 'clock'),
      capture(continuation, 'second', 980, 0, 'different-clock'),
      capture(continuation, 'second', 980, 1, 'clock'),
      capture(continuation, 'second', 980),
    ]) {
      const local = createRoomTurnSegmenter()
      expect(local.push(first)).toEqual([])
      expect(local.push(next)).toEqual([])
      expect(local.continued).toBe(false)
    }
    const local = createRoomTurnSegmenter()
    expect(local.push(first)).toEqual([])
    local.reset()
    expect(local.push(capture(continuation, 'second', 980, 0, 'clock'))).toEqual([])
    expect(local.continued).toBe(false)
  })

  it('reports continuity for quiet blocks and clears it on invalid input and explicit reset', () => {
    const segmenter = createRoomTurnSegmenter()
    const quiet = wave([600, silence])
    expect(segmenter.push(capture(quiet, 'initial', 0, 0, 'room-clock'))).toEqual([])
    expect(segmenter.continued).toBe(false)
    expect(segmenter.push(capture(quiet, 'contiguous', 600, 0, 'room-clock'))).toEqual([])
    expect(segmenter.continued).toBe(true)
    expect(segmenter.push(capture(quiet, 'invalid', 1_200, -1, 'room-clock'))).toEqual([])
    expect(segmenter.continued).toBe(false)
    expect(segmenter.push(capture(quiet, 'after-invalid', 1_200, 0, 'room-clock'))).toEqual([])
    expect(segmenter.continued).toBe(false)
    expect(segmenter.push(capture(quiet, 'next-valid', 1_800, 0, 'room-clock'))).toEqual([])
    expect(segmenter.continued).toBe(true)
    segmenter.reset()
    expect(segmenter.continued).toBe(false)
  })

  it('marks a gap in usable turns for clipped or short voiced islands', () => {
    const segmenter = createRoomTurnSegmenter()
    const segments: Segment[] = [[300, silence], [1_400, speech], [400, silence],
      [200, speech], [600, silence], [1_400, speech], [400, silence]]
    const withDroppedSpeech = segmenter.push(capture(wave(...segments)))
    expect(withDroppedSpeech.map(turn => turn.breakBefore)).toEqual([true, true])
    expect(withDroppedSpeech[1]).not.toHaveProperty('precedingSilenceMs')
    const clipped = wave([900, speech], [400, silence], [1_400, speech], [400, silence], [900, speech])
    expect(segmenter.push(capture(clipped))).toMatchObject([{ capturedFrom: at(1_300), breakBefore: true }])
    const uncertainSignal = wave([300, silence], [1_400, 140], [400, silence])
    expect(segmenter.push(capture(uncertainSignal))).toEqual([])
  })

  it('uses the non-quiet signal interval for conservative overlap checks while retaining stable WAV identities', () => {
    const segmenter = createRoomTurnSegmenter()
    const input = wave([300, silence], [1_400, speech], [400, silence], [1_400, speech], [400, silence])
    const precise = segmenter.push(capture(input, 'time'))
    const close = segmenter.push(capture(input, 'time', 0, 300))
    expect(close).toMatchObject([
      { externalId: precise[0]!.externalId, wav: precise[0]!.wav, capturedFrom: at(300), capturedTo: at(2_000) },
      { externalId: precise[1]!.externalId, wav: precise[1]!.wav, capturedFrom: at(2_100), capturedTo: at(3_800),
        precedingSilenceMs: 400 },
    ])
    expect(segmenter.push(capture(input, 'time', 0, 401))).toMatchObject([
      { externalId: precise[0]!.externalId, capturedFrom: at(300), capturedTo: at(2_101) },
    ])
  })

  it('rejects malformed, impossible, and oversized inputs and drops incomplete overlong turns', () => {
    const segmenter = createRoomTurnSegmenter()
    expect(segmenter.push(capture(wave([2_000, silence])))).toEqual([])
    const tone = wave([300, silence], [1_400, speech], [400, silence])
    const malformed = Buffer.from(tone)
    malformed.writeUInt32LE(8_000, 24)
    expect(segmenter.push(capture(malformed))).toEqual([])
    expect(segmenter.push(capture(tone, 'short-time', 0, -1))).toEqual([])
    expect(segmenter.push(capture(tone, 'long-time', 0, 1_001))).toEqual([])
    expect(segmenter.push(capture(wave([8_020, speech])))).toEqual([])

    const long = capture(wave([200, silence], [7_800, speech]), 'long', 0, 0, 'clock')
    const recovery = capture(wave([600, speech], [400, silence], [1_400, speech], [400, silence]), 'recovery', 8_000, 0, 'clock')
    expect(segmenter.push(long)).toEqual([])
    expect(segmenter.push(recovery)).toMatchObject([{ capturedFrom: at(9_000), breakBefore: true }])
  })
})
