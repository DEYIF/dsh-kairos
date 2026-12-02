import { createHash } from 'node:crypto'

const waveHeaderBytes = 44
const sampleRate = 16_000
const bytesPerSecond = sampleRate * 2
const frameMs = 20
const samplesPerFrame = sampleRate * frameMs / 1_000
const frameBytes = samplesPerFrame * 2
const maximumBlockMs = 8_000
const maximumClockSlackMs = 1_000
const leadFrames = 10
const endSilenceFrames = 20
const tailFrames = 10
const minimumVoicedFrames = 33
const minimumTurnFrames = 1_500 / frameMs
const maximumTurnFrames = maximumBlockMs / frameMs
const quietMeanSquare = (0.003 * 32_768) ** 2
const activeMeanSquare = (0.008 * 32_768) ** 2
const token = /^[A-Za-z0-9_.:@-]{1,200}$/u
const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u

function wavPayload(wav) {
  if (!(wav instanceof Uint8Array) || wav.length < waveHeaderBytes + frameBytes
    || wav.length > waveHeaderBytes + maximumBlockMs * bytesPerSecond / 1_000) return
  const bytes = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength)
  const length = bytes.length - waveHeaderBytes
  if (length % frameBytes !== 0 || bytes.toString('ascii', 0, 4) !== 'RIFF'
    || bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString('ascii', 8, 16) !== 'WAVEfmt '
    || bytes.readUInt32LE(16) !== 16 || bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1
    || bytes.readUInt32LE(24) !== sampleRate || bytes.readUInt32LE(28) !== bytesPerSecond
    || bytes.readUInt16LE(32) !== 2 || bytes.readUInt16LE(34) !== 16
    || bytes.toString('ascii', 36, 40) !== 'data' || bytes.readUInt32LE(40) !== length) return
  return bytes.subarray(waveHeaderBytes)
}

function makeWave(frames) {
  const length = frames.length * frameBytes
  const bytes = Buffer.allocUnsafe(waveHeaderBytes + length)
  bytes.write('RIFF', 0)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(bytesPerSecond, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(length, 40)
  frames.forEach(({ pcm }, index) => pcm.copy(bytes, waveHeaderBytes + index * frameBytes))
  return bytes
}

function frameEnergy(pcm) {
  let sum = 0
  let squares = 0
  for (let offset = 0; offset < frameBytes; offset += 2) {
    const sample = pcm.readInt16LE(offset)
    sum += sample
    squares += sample * sample
  }
  return squares / samplesPerFrame - (sum / samplesPerFrame) ** 2
}

function readBlock({ wav, externalId, capturedFrom, capturedTo, continuityId } = {}) {
  if (typeof externalId !== 'string' || !token.test(externalId)
    || (continuityId !== undefined && (typeof continuityId !== 'string' || !token.test(continuityId)))
    || typeof capturedFrom !== 'string' || !instant.test(capturedFrom)
    || typeof capturedTo !== 'string' || !instant.test(capturedTo)) return
  const pcm = wavPayload(wav)
  if (!pcm) return
  const startsAt = Date.parse(capturedFrom)
  const endsAt = Date.parse(capturedTo)
  const duration = pcm.length / frameBytes * frameMs
  const slack = endsAt - startsAt - duration
  if (!Number.isSafeInteger(startsAt) || !Number.isSafeInteger(endsAt) || startsAt < 0
    || slack < 0 || slack > maximumClockSlackMs) return
  return { pcm, startsAt, endsAt, slack, externalId, continuityId }
}

/**
 * Cuts complete turns using observed low-energy boundaries in canonical 16 kHz PCM.
 * The energy gate measures an audible signal and cannot identify speech, speakers or overlap.
 * Only a producer with an exact sample clock can opt into cross-block continuity.
 */
export function createRoomTurnSegmenter() {
  let priorBlock
  let leading = []
  let pending
  let breakBefore = true
  let lastSignal
  let continued = false

  function reset() {
    priorBlock = undefined
    leading = []
    pending = undefined
    breakBefore = true
    lastSignal = undefined
    continued = false
  }

  function acceptFrame(frame, energy) {
    const quiet = energy < quietMeanSquare
    if (!pending) {
      if (quiet) {
        leading.push(frame)
        if (leading.length > leadFrames) leading.shift()
        return
      }
      if (leading.length !== leadFrames) {
        leading = []
        breakBefore = true
        return
      }
      pending = { frames: leading, voiced: 0, trailing: 0 }
      leading = []
    }

    pending.frames.push(frame)
    if (energy >= activeMeanSquare) pending.voiced++
    pending.trailing = quiet ? pending.trailing + 1 : 0
    if (pending.frames.length - pending.trailing > maximumTurnFrames - tailFrames) {
      pending = undefined
      breakBefore = true
      return
    }
    if (pending.trailing < endSilenceFrames) return

    const { frames, voiced } = pending
    pending = undefined
    leading = frames.slice(-leadFrames)
    const trimmed = frames.slice(0, frames.length - endSilenceFrames + tailFrames)
    const first = trimmed[0]
    const last = trimmed.at(-1)
    const signalStart = frames[leadFrames].lowerAt
    const signalEnd = frames.at(-endSilenceFrames - 1)
    if (voiced < minimumVoicedFrames || trimmed.length < minimumTurnFrames
      || (lastSignal && signalStart < lastSignal.upperAt)) {
      breakBefore = true
      return
    }
    const identifier = [first.externalId, first.offset, last.externalId, last.offset + frameMs]
    const externalId = 'room-turn:' + createHash('sha256').update(JSON.stringify(identifier)).digest('hex')
    const turn = {
      wav: makeWave(trimmed), externalId, breakBefore,
      capturedFrom: new Date(signalStart).toISOString(), capturedTo: new Date(signalEnd.upperAt).toISOString(),
      ...(!breakBefore && lastSignal && { precedingSilenceMs: signalStart - lastSignal.lowerAt - frameMs }),
    }
    lastSignal = { lowerAt: signalEnd.lowerAt, upperAt: signalEnd.upperAt }
    breakBefore = false
    return turn
  }

  return {
    /** Whether the last accepted push continued an exact sample clock from the previous block. */
    get continued() { return continued },
    reset,
    push(input) {
      const block = input && readBlock(input)
      if (!block) {
        reset()
        return []
      }
      const contiguous = block.continuityId !== undefined && block.slack === 0
        && priorBlock?.continuityId === block.continuityId && priorBlock.endsAt === block.startsAt
      if (!contiguous) reset()
      continued = contiguous
      const turns = []
      for (let offset = 0; offset < block.pcm.length; offset += frameBytes) {
        const milliseconds = offset / frameBytes * frameMs
        // Each frame keeps a bounded byte copy and a conservative interval within the gateway's reported bounds.
        const pcm = Buffer.from(block.pcm.subarray(offset, offset + frameBytes))
        const lowerAt = block.startsAt + milliseconds
        const turn = acceptFrame({ pcm, externalId: block.externalId, offset: milliseconds, lowerAt,
          upperAt: lowerAt + frameMs + block.slack }, frameEnergy(pcm))
        if (turn) turns.push(turn)
      }
      if (block.continuityId !== undefined && block.slack === 0) {
        priorBlock = { endsAt: block.endsAt, continuityId: block.continuityId }
      } else reset()
      return turns
    },
  }
}
