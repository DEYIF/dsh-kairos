const sampleRate = 16_000
const pcmBytesPerSecond = sampleRate * 2
const wavHeaderBytes = 44
const maxBlockSeconds = 4
const maxCaptureSeconds = 24
const maxMetadataBytes = 1_024
const maxSample = 0xffffffffffffffffn
const deviceName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const token = /^[A-Za-z0-9_.:@-]{1,200}$/u
const sampleIndex = /^(?:0|[1-9][0-9]{0,19})$/u
const utcInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u

function invalidStream() {
  return new Error('Invalid room audio stream')
}

function timestamp(value) {
  if (typeof value !== 'string' || !utcInstant.test(value)) throw invalidStream()
  const instant = Date.parse(value)
  if (!Number.isFinite(instant) || instant < 0 || new Date(instant).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw invalidStream()
  }
  return instant
}

function offset(value) {
  if (typeof value !== 'string' || !sampleIndex.test(value)) throw invalidStream()
  const sample = BigInt(value)
  if (sample > maxSample) throw invalidStream()
  return sample
}

function base64Length(bytes) {
  return Math.ceil(bytes / 3) * 4
}

function waveBytes(base64, seconds) {
  const pcmBytes = seconds * pcmBytesPerSecond
  const expectedBytes = wavHeaderBytes + pcmBytes
  if (typeof base64 !== 'string' || base64.length !== base64Length(expectedBytes)) throw invalidStream()
  const wav = Buffer.from(base64, 'base64')
  if (wav.length !== expectedBytes || wav.toString('base64') !== base64
    || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== expectedBytes - 8
    || wav.toString('latin1', 8, 16) !== 'WAVEfmt ' || wav.readUInt32LE(16) !== 16
    || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== sampleRate
    || wav.readUInt32LE(28) !== pcmBytesPerSecond || wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16
    || wav.toString('latin1', 36, 40) !== 'data' || wav.readUInt32LE(40) !== pcmBytes) throw invalidStream()
  return wav
}

/**
 * Yields verified WAV blocks as their records arrive. Iteration succeeds only after
 * receiving the final marker and EOF. The caller supplies the fetch deadline and
 * handles any failure following a verified prefix.
 * @param {Response} response
 * @param {{deviceId: string, seconds: number}} capture
 */
export async function* readRoomAudioStream(response, { deviceId, seconds }) {
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (typeof deviceId !== 'string' || !deviceName.test(deviceId) || !Number.isInteger(seconds)
    || seconds < 2 || seconds > maxCaptureSeconds
    || response.status !== 200 || !response.body || mediaType !== 'application/x-ndjson'
    || response.headers.get('x-kairos-device-id') !== deviceId) {
    await response.body?.cancel().catch(() => {})
    throw invalidStream()
  }

  const maxLineBytes = base64Length(wavHeaderBytes + Math.min(seconds, maxBlockSeconds) * pcmBytesPerSecond)
    + maxMetadataBytes
  const maxWireBytes = seconds * (base64Length(wavHeaderBytes + pcmBytesPerSecond) + maxMetadataBytes + 1)
    + maxMetadataBytes
  if (Number(response.headers.get('content-length')) > maxWireBytes) {
    await response.body.cancel().catch(() => {})
    throw invalidStream()
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const line = Buffer.allocUnsafe(maxLineBytes)
  let lineBytes = 0
  let wireBytes = 0
  let totalSeconds = 0
  const eventIds = new Set()
  let prior
  let finalSeen = false
  let ended = false

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) {
        ended = true
        if (!finalSeen || lineBytes !== 0) throw invalidStream()
        return
      }

      wireBytes += value.byteLength
      if (wireBytes > maxWireBytes) throw invalidStream()
      let position = 0
      while (position < value.byteLength) {
        if (finalSeen) throw invalidStream()
        const newline = value.indexOf(10, position)
        const end = newline === -1 ? value.byteLength : newline
        if (lineBytes + end - position > maxLineBytes) throw invalidStream()
        line.set(value.subarray(position, end), lineBytes)
        lineBytes += end - position
        if (newline === -1) break
        position = newline + 1
        const record = JSON.parse(decoder.decode(line.subarray(0, lineBytes)))
        lineBytes = 0

        if (record?.type === 'done' && Object.keys(record).length === 1) {
          if (totalSeconds !== seconds) throw invalidStream()
          finalSeen = true
          continue
        }
        if (record?.type !== 'block' || Object.keys(record).length !== 8
          || typeof record.externalId !== 'string' || !token.test(record.externalId) || eventIds.has(record.externalId)
          || typeof record.continuityId !== 'string' || !token.test(record.continuityId)) throw invalidStream()
        const { externalId, continuityId, capturedFrom, capturedTo } = record
        const startsAt = timestamp(capturedFrom)
        const endsAt = timestamp(capturedTo)
        const firstSample = offset(record.firstSample)
        const nextSample = offset(record.nextSample)
        const durationSeconds = (endsAt - startsAt) / 1_000
        if (!Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > maxBlockSeconds
          || totalSeconds + durationSeconds > seconds
          || nextSample - firstSample !== BigInt(durationSeconds * sampleRate)
          || (prior && (prior.continuityId !== continuityId || prior.endsAt !== startsAt || prior.nextSample !== firstSample))) {
          throw invalidStream()
        }
        const wav = waveBytes(record.wav, durationSeconds)
        totalSeconds += durationSeconds
        prior = { continuityId, endsAt, nextSample }
        eventIds.add(externalId)
        yield { wav, externalId, continuityId, capturedFrom, capturedTo }
      }
    }
  } catch {
    throw invalidStream()
  } finally {
    if (!ended) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
