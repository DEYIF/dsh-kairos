import { z } from 'zod'
import { readRoomAudioStream } from './room-audio-stream.mjs'

const wavHeaderBytes = 44
const pcmBytesPerSecond = 32_000
const maxClockedSeconds = 24
const clockBlockSeconds = 4
const maxApprovalBytes = 1024
const sourceToken = /^kairos-src-[A-Za-z0-9_-]{43}$/u
const deviceName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const eventId = /^[!-~]{1,200}$/u
const instant = z.iso.datetime({ offset: true })
const maxTurnGapMs = 2_500
const maxPendingTurns = 8

function endpoint(url, path) {
  let origin
  try { origin = new URL(url) } catch { throw new Error('Invalid room capture URL') }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname)
  if ((origin.protocol !== 'https:' && !(origin.protocol === 'http:' && loopback))
    || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Room capture requires an HTTPS or loopback HTTP origin')
  }
  return new URL(path, origin).href
}

function deadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function discard(response) {
  await response.body?.cancel().catch(() => {})
}

async function captureBusy(response) {
  if (response.status !== 503 || response.headers.get('x-kairos-capture-busy') !== '1') return false
  await discard(response)
  return true
}

async function boundedBody(response, maxBytes) {
  if (!response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await discard(response)
    throw new Error('Invalid room capture response size')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxBytes) throw new Error('Invalid room capture response size')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

function captureMetadata(headers, deviceId) {
  const externalId = headers.get('x-kairos-source-event-id')
  const capturedFrom = headers.get('x-kairos-captured-from')
  const capturedTo = headers.get('x-kairos-captured-to')
  if (headers.get('x-kairos-device-id') !== deviceId || !externalId || !eventId.test(externalId)
    || !instant.safeParse(capturedFrom).success || !instant.safeParse(capturedTo).success) return
  const start = Date.parse(capturedFrom)
  const end = Date.parse(capturedTo)
  if (!(start >= 0 && end > start && end - start <= 30_000 && end <= Date.now())) return
  return { externalId, capturedFrom, capturedTo }
}

function isGatewayWave(bytes, pcmBytes) {
  return bytes.length === wavHeaderBytes + pcmBytes
    && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) === bytes.length - 8
    && bytes.toString('ascii', 8, 16) === 'WAVEfmt ' && bytes.readUInt32LE(16) === 16
    && bytes.readUInt16LE(20) === 1 && bytes.readUInt16LE(22) === 1 && bytes.readUInt32LE(24) === 16_000
    && bytes.readUInt32LE(28) === pcmBytesPerSecond && bytes.readUInt16LE(32) === 2
    && bytes.readUInt16LE(34) === 16 && bytes.toString('ascii', 36, 40) === 'data'
    && bytes.readUInt32LE(40) === pcmBytes
}

function hasExactPcmClock(headers, metadata, seconds) {
  const epoch = headers.get('x-kairos-pcm-epoch')
  const start = headers.get('x-kairos-pcm-first-sample')
  const end = headers.get('x-kairos-pcm-next-sample')
  if (!epoch || !/^[1-9]\d{0,9}$/u.test(epoch) || Number(epoch) > 0xffffffff
    || !start || !/^\d{1,20}$/u.test(start) || !end || !/^\d{1,20}$/u.test(end)
    || Date.parse(metadata.capturedTo) - Date.parse(metadata.capturedFrom) !== seconds * 1_000) return false
  return BigInt(end) <= 0xffffffffffffffffn && BigInt(end) - BigInt(start) === BigInt(seconds * pcmBytesPerSecond / 2)
}

function* clockedBlocks(clip) {
  const captureStart = Date.parse(clip.capturedFrom)
  let start = wavHeaderBytes
  while (start < clip.wav.length) {
    const end = Math.min(clip.wav.length, start + clockBlockSeconds * pcmBytesPerSecond)
    const offset = start - wavHeaderBytes
    const blockWav = Buffer.concat([clip.wav.subarray(0, wavHeaderBytes), clip.wav.subarray(start, end)])
    blockWav.writeUInt32LE(blockWav.length - 8, 4)
    blockWav.writeUInt32LE(end - start, 40)
    yield {
      wav: blockWav, externalId: clip.externalId + ':' + offset / 2, continuityId: clip.externalId,
      capturedFrom: new Date(captureStart + offset / (pcmBytesPerSecond / 1_000)).toISOString(),
      capturedTo: new Date(captureStart + (end - wavHeaderBytes) / (pcmBytesPerSecond / 1_000)).toISOString(),
    }
    start = end
  }
}

/** Samples one authorized room clip and gives it directly to the local speaker source. */
export function createRoomSpeakerCapture({ baseUrl, gatewayUrl, gatewayToken, captureToken, deviceId,
  seconds, source, segmenter, continuousAudio = false, streamAudio = false, fetchImpl = fetch }) {
  const approvalUrl = endpoint(baseUrl, '/kairos/api/memory-v2/room-audio')
  const captureUrl = endpoint(gatewayUrl, '/sense/room-audio')
  const streamUrl = endpoint(gatewayUrl, '/sense/room-audio-stream')
  if (typeof deviceId !== 'string' || !deviceName.test(deviceId) || !Number.isInteger(seconds) || seconds < 2
    || seconds > (continuousAudio ? maxClockedSeconds : 8) || typeof continuousAudio !== 'boolean'
    || typeof streamAudio !== 'boolean' || (streamAudio && !continuousAudio)
    || (continuousAudio && typeof segmenter?.reset !== 'function')
    || typeof captureToken !== 'string' || !sourceToken.test(captureToken)
    || typeof gatewayToken !== 'string' || !/^[!-~]{1,512}$/u.test(gatewayToken)
    || typeof source?.submit !== 'function' || (segmenter && typeof segmenter.push !== 'function')) {
    throw new Error('Invalid room capture configuration')
  }
  let pending = false

  async function authorize(signal) {
    try {
      const response = await fetchImpl(approvalUrl, { method: 'GET', redirect: 'error', cache: 'no-store',
        signal: deadline(signal, 5_000),
        headers: { accept: 'application/json', 'x-kairos-source-token': captureToken },
      })
      if (response.status !== 200) {
        await discard(response)
        throw new Error('Invalid room capture authorization')
      }
      const receipt = JSON.parse((await boundedBody(response, maxApprovalBytes)).toString('utf8'))
      if (!receipt || receipt.endpointId !== deviceId || Object.keys(receipt).length !== 1) {
        throw new Error('Invalid room capture authorization')
      }
    } catch {
      throw new Error('Room audio capture is not authorized')
    }
  }

  async function capture(signal) {
    try {
      const response = await fetchImpl(captureUrl, { method: 'POST', redirect: 'error',
        signal: deadline(signal, continuousAudio ? (seconds + 10) * 1_000 : 20_000),
        headers: { accept: 'audio/wav', 'content-type': 'application/json', authorization: `Bearer ${gatewayToken}` },
        body: JSON.stringify({ deviceId, seconds, ...(continuousAudio && { roomPcmClock: true }) }),
      })
      if (await captureBusy(response)) return
      const metadata = captureMetadata(response.headers, deviceId)
      const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (response.status !== 200 || contentType !== 'audio/wav' || !metadata
        || (continuousAudio && !hasExactPcmClock(response.headers, metadata, seconds))) {
        await discard(response)
        throw new Error('Invalid room audio capture response')
      }
      const pcmBytes = seconds * pcmBytesPerSecond
      const wav = await boundedBody(response, wavHeaderBytes + pcmBytes)
      if (!isGatewayWave(wav, pcmBytes)) throw new Error('Invalid WAV response')
      return { wav, ...metadata }
    } catch {
      throw new Error('Room audio capture failed')
    }
  }

  function turnSubmission(signal) {
    let predecessor
    const turns = []
    return {
      async submit({ breakBefore, precedingSilenceMs, ...turn }) {
        if (signal?.aborted) throw new Error('Room audio capture was canceled')
        await authorize(signal)
        if (signal?.aborted) throw new Error('Room audio capture was canceled')
        const gapMs = predecessor && Date.parse(turn.capturedFrom) - predecessor.capturedTo
        const linked = predecessor && !breakBefore && gapMs >= 0 && (precedingSilenceMs ?? gapMs) <= maxTurnGapMs
        const conversationId = linked ? predecessor.conversationId : turn.externalId
        let result
        try {
          result = await source.submit({ ...turn, conversationId,
            ...(linked && { previousExternalId: predecessor.externalId }) }, { signal, verifySubclips: true })
        } catch {
          throw new Error('Room audio submission failed')
        }
        turns.push({ externalId: turn.externalId, ...result })
        predecessor = result.status === 'queued'
          ? { conversationId, externalId: turn.externalId, capturedTo: Date.parse(turn.capturedTo) } : undefined
      },
      result: () => ({ status: 'segmented', turns }),
    }
  }

  async function submitTurns(clip, signal) {
    const submission = turnSubmission(signal)
    for (const block of (continuousAudio ? clockedBlocks(clip) : [clip])) {
      for (const turn of segmenter.push(block)) await submission.submit(turn)
    }
    return submission.result()
  }

  async function submitStream(signal) {
    const readerAbort = new AbortController()
    const readerSignal = signal ? AbortSignal.any([signal, readerAbort.signal]) : readerAbort.signal
    const submission = turnSubmission(signal)
    let queue = Promise.resolve()
    let queued = 0
    let submissionFailure
    let inputFailure
    try {
      const response = await fetchImpl(streamUrl, { method: 'POST', redirect: 'error',
        signal: deadline(readerSignal, (seconds + 10) * 1_000),
        headers: { accept: 'application/x-ndjson', 'content-type': 'application/json', authorization: `Bearer ${gatewayToken}` },
        body: JSON.stringify({ deviceId, seconds }),
      })
      if (await captureBusy(response)) return { status: 'busy' }
      for await (const block of readRoomAudioStream(response, { deviceId, seconds })) {
        await authorize(readerSignal)
        for (const turn of segmenter.push(block)) {
          if (submissionFailure) break
          if (queued >= maxPendingTurns) throw new Error('Room audio stream has too many pending turns')
          queued++
          queue = queue.then(async () => {
            if (!submissionFailure) await submission.submit(turn)
          }).catch(error => {
            submissionFailure = error
            readerAbort.abort()
          }).finally(() => { queued-- })
        }
      }
    } catch {
      readerAbort.abort()
      inputFailure = new Error('Room audio stream failed')
    }
    await queue
    if (submissionFailure) throw submissionFailure
    if (inputFailure) throw inputFailure
    return submission.result()
  }

  return {
    async sample({ signal } = {}) {
      if (pending) throw new Error('Room audio capture is already in progress')
      pending = true
      try {
        if (signal?.aborted) throw new Error('Room audio capture was canceled')
        await authorize(signal)
        if (signal?.aborted) throw new Error('Room audio capture was canceled')
        if (streamAudio) return await submitStream(signal)
        const clip = await capture(signal)
        if (!clip) return { status: 'busy' }
        if (signal?.aborted) throw new Error('Room audio capture was canceled')
        await authorize(signal)
        if (signal?.aborted) throw new Error('Room audio capture was canceled')
        if (segmenter) return await submitTurns(clip, signal)
        try { return await source.submit(clip, { signal }) } catch { throw new Error('Room audio submission failed') }
      } finally {
        segmenter?.reset?.()
        pending = false
      }
    },
  }
}
