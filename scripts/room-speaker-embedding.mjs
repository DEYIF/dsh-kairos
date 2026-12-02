import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'

const sampleRate = 16_000
const maxWaveBytes = 2 * 1024 * 1024
const minSamples = 24_000
const minAudibleSamples = 10_400
const minWindowMeanSquare = 0.003 ** 2
const minVerifiedTurnSamples = 2.4 * sampleRate
const verificationClipSamples = 1.8 * sampleRate
const maxVerificationStepSamples = 1.4 * sampleRate
const pcmSubFormat = Buffer.from('0100000000001000800000aa00389b71', 'hex')
const require = createRequire(import.meta.url)

function isPcm16Mono(bytes, offset, length) {
  if (length < 16) return false
  const format = bytes.readUInt16LE(offset)
  const pcm = format === 1 || (format === 0xfffe && length >= 40
    && bytes.readUInt16LE(offset + 18) === 16
    && bytes.subarray(offset + 24, offset + 40).equals(pcmSubFormat))
  return pcm && bytes.readUInt16LE(offset + 2) === 1
    && bytes.readUInt32LE(offset + 4) === sampleRate
    && bytes.readUInt32LE(offset + 8) === sampleRate * 2
    && bytes.readUInt16LE(offset + 12) === 2
    && bytes.readUInt16LE(offset + 14) === 16
}

function readSamples(wav) {
  if (!(wav instanceof Uint8Array) || wav.byteLength < 44 || wav.byteLength > maxWaveBytes) return
  const bytes = Buffer.from(wav)
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE'
    || bytes.readUInt32LE(4) !== bytes.length - 8) return

  let offset = 12
  let formatSeen = false
  let audio
  while (offset + 8 <= bytes.length) {
    const name = bytes.toString('ascii', offset, offset + 4)
    const length = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    offset = start + length + (length % 2)
    if (offset > bytes.length) return
    if (name === 'fmt ') {
      if (formatSeen || !isPcm16Mono(bytes, start, length)) return
      formatSeen = true
    } else if (name === 'data') {
      if (audio || !formatSeen || length % 2 !== 0) return
      audio = bytes.subarray(start, start + length)
    }
  }
  if (!audio || offset !== bytes.length || audio.length < minSamples * 2) return
  const samples = new Float32Array(audio.length / 2)
  for (let i = 0; i < samples.length; i++) samples[i] = audio.readInt16LE(i * 2) / 32_768
  return samples
}

function hasAudibleSpeech(samples) {
  if (!samples || samples.length < minSamples) return false
  let audible = 0
  const windowSize = 320
  for (let start = 0; start < samples.length; start += windowSize) {
    const end = Math.min(start + windowSize, samples.length)
    let energy = 0
    let total = 0
    for (let i = start; i < end; i++) {
      const sample = samples[i]
      total += sample
      energy += sample * sample
    }
    const length = end - start
    // Remove DC offset so a stuck sample or silence does not pass the level gate.
    if (energy / length - (total / length) ** 2 >= minWindowMeanSquare) audible += length
  }
  return audible >= minAudibleSamples
}

function normalized(values) {
  let sum = 0
  for (const value of values) sum += value * value
  const length = Math.sqrt(sum)
  if (!Number.isFinite(length) || length === 0) return
  return Float32Array.from(values, value => value / length)
}

function dot(left, right) {
  let cosine = 0
  for (let i = 0; i < left.length; i++) cosine += left[i] * right[i]
  return Math.max(-1, Math.min(1, cosine))
}

/**
 * Builds a local, synchronous matcher from explicitly configured Sherpa-ONNX files.
 * Enrollments contain speaker IDs and at least two reviewed WAV clips per speaker.
 * Unusable inputs and uncertain comparisons return undefined.
 */
export function createRoomSpeakerMatcher({
  runtimePath, modelPath, enrollments, minScore = 0.60, minMargin = 0.10, numThreads = 2,
} = {}) {
  if (typeof runtimePath !== 'string' || !isAbsolute(runtimePath)
    || typeof modelPath !== 'string' || !isAbsolute(modelPath)) {
    throw new TypeError('Supply absolute Sherpa-ONNX runtime and model paths')
  }
  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1
    || !Number.isFinite(minMargin) || minMargin < 0 || minMargin > 2
    || !Number.isSafeInteger(numThreads) || numThreads < 1) throw new RangeError('Invalid speaker matcher settings')
  if (!Array.isArray(enrollments) || !enrollments.length) throw new TypeError('Supply reviewed speaker enrollments')

  const { SpeakerEmbeddingExtractor } = require(runtimePath)
  if (typeof SpeakerEmbeddingExtractor !== 'function') throw new TypeError('Sherpa-ONNX Node speaker embedding API is unavailable')
  const extractor = new SpeakerEmbeddingExtractor({ model: modelPath, provider: 'cpu', numThreads, debug: false })

  function embed(samples) {
    if (!hasAudibleSpeech(samples)) return
    const stream = extractor.createStream()
    stream.acceptWaveform({ samples, sampleRate })
    stream.inputFinished()
    if (!extractor.isReady(stream)) return
    const embedding = extractor.compute(stream)
    return embedding?.length === extractor.dim ? normalized(embedding) : undefined
  }

  const ids = new Set()
  const profiles = enrollments.map(({ speakerId, clips }) => {
    if (typeof speakerId !== 'string' || !speakerId.trim() || ids.has(speakerId)
      || !Array.isArray(clips) || clips.length < 2) throw new TypeError('Invalid speaker enrollment')
    ids.add(speakerId)
    const sum = new Float64Array(extractor.dim)
    for (const [index, clip] of clips.entries()) {
      const embedding = embed(readSamples(clip))
      if (!embedding) throw new Error(`Unusable speaker enrollment clip at index ${index}`)
      for (let i = 0; i < sum.length; i++) sum[i] += embedding[i]
    }
    const centroid = normalized(sum)
    if (!centroid) throw new Error('Speaker enrollment did not produce a usable centroid')
    return { speakerId, centroid }
  })

  function match(samples) {
    const embedding = embed(samples)
    if (!embedding) return
    const ranked = profiles.map(({ speakerId, centroid }) => ({ speakerId, score: dot(centroid, embedding) }))
      .sort((a, b) => b.score - a.score)
    const first = ranked[0]
    const margin = ranked.length > 1 ? first.score - ranked[1].score : null
    if (first.score >= minScore && (margin === null || (margin > 0 && margin >= minMargin))) return { ...first, margin }
  }

  return (wav, { verifySubclips = false } = {}) => {
    try {
      const samples = readSamples(wav)
      const full = match(samples)
      if (!full || !verifySubclips || samples.length < minVerifiedTurnSamples) return full
      const lastStart = samples.length - verificationClipSamples
      const steps = Math.ceil(lastStart / maxVerificationStepSamples)
      // Check both ends and keep windows overlapping even for longer turns.
      for (let index = 0; index <= steps; index++) {
        const start = Math.round(index * lastStart / steps)
        const part = match(samples.subarray(start, start + verificationClipSamples))
        if (part?.speakerId !== full.speakerId) return
      }
      return full
    } catch {
      return
    }
  }
}
