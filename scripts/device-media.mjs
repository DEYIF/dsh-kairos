import jpeg from 'jpeg-js'

const freshAgeMs = 1000
const boundedUInt = n => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff

// Ordered WebSocket messages interleave Opus and small pieces of a JPEG.
// A new frame supersedes a partial one. Never splice different captures.
export function createVideoAssembler() {
  let current
  let lastSeq
  let dropped = 0
  function discard() {
    if (current) dropped++
    current = undefined
  }
  return {
    get dropped() { return dropped },
    reset() {
      current = undefined
      lastSeq = undefined
    },
    accept(packet) {
      if (packet.length <= 13 || packet.length > 1037 || packet[0] !== 10) return
      const sequence = packet.readUInt32BE(1)
      const clockMs = packet.readUInt32BE(5)
      const total = packet.readUInt16BE(9)
      const offset = packet.readUInt16BE(11)
      const length = packet.length - 13
      if (total < 4 || total > 24_576 || offset + length > total) return
      if (!offset) {
        if (lastSeq !== undefined && ((sequence - lastSeq) | 0) <= 0) return
        discard()
        lastSeq = sequence
        current = { sequence, clockMs, bytes: Buffer.alloc(total), used: 0 }
      }
      if (!current || current.sequence !== sequence) return
      if (current.clockMs !== clockMs || current.bytes.length !== total || offset !== current.used) {
        discard()
        return
      }
      packet.copy(current.bytes, offset, 13)
      current.used += length
      if (current.used !== total) return
      const complete = current
      current = undefined
      return complete
    },
  }
}

// Use device monotonic time (including the ~49-day uint32 wrap), not packet
// arrival time. Re-anchor on each low-latency clock pong, once per boot.
export function createDeviceMedia({ clockMs, now = Date.now } = {}) {
  let anchor
  let latest
  let lastSeq
  let ping
  const readers = new Set()

  function anchorClock(clock, at, uncertainty) {
    if (boundedUInt(clock)) anchor = { clock, at, uncertainty }
  }
  anchorClock(clockMs, now(), undefined)

  function stamp(clock, receivedAtMs = now()) {
    if (!anchor || !boundedUInt(clock)) return receivedAtMs
    return Math.min(receivedAtMs, anchor.at + ((clock - anchor.clock) | 0))
  }

  function usable(frame, after) {
    return frame && frame.time >= after && now() - frame.time <= freshAgeMs
  }

  return {
    stamp,
    get latest() { return latest },
    get uncertaintyMs() { return anchor?.uncertainty },
    ping(id) {
      ping = { id, sent: now() }
      return { type: 'clock.ping', id }
    },
    pong({ id, clockMs }) {
      if (!ping || ping.id !== id || !boundedUInt(clockMs)) return false
      const dt = now() - ping.sent
      if (dt >= 0 && dt <= 800) anchorClock(clockMs, ping.sent + Math.round(dt / 2), Math.ceil(dt / 2))
      ping = undefined
      return true
    },
    push(bytes, sequence, clock) {
      const receivedAtMs = now()
      if (lastSeq !== undefined && boundedUInt(clock) && ((sequence - lastSeq) | 0) <= 0) return
      const time = stamp(clock, receivedAtMs)
      if (receivedAtMs - time > freshAgeMs) return
      lastSeq = sequence
      const frame = {
        bytes, sequence, time, receivedAtMs, capturedAt: new Date(time).toISOString(),
        timestampSource: anchor && boundedUInt(clock) ? 'device' : 'gateway',
      }
      latest = frame
      for (const reader of readers) if (usable(frame, reader.after)) reader.finish(frame)
      return frame
    },
    read({ after = 0, timeoutMs = 1250, signal } = {}) {
      if (signal?.aborted) return Promise.resolve(undefined)
      if (usable(latest, after)) return Promise.resolve(latest)
      return new Promise(resolve => {
        const abort = () => reader.finish()
        const timer = setTimeout(abort, timeoutMs).unref()
        const reader = { after, finish(frame) {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          readers.delete(reader)
          resolve(frame)
        } }
        readers.add(reader)
        signal?.addEventListener('abort', abort, { once: true })
      })
    },
    reset() {
      latest = undefined
      lastSeq = undefined
      for (const reader of readers) reader.finish()
    },
  }
}

// Normalized corners in clockwise order, starting at the top left. Map a
// rectangle to the photographed quadrilateral; leave the original untouched.
export function rectifyJpeg(bytes, corners) {
  if (!Array.isArray(corners) || corners.length !== 8 ||
    !corners.every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return
  const [x0, y0, x1, y1, x2, y2, x3, y3] = corners
  const dx = x0 - x1 + x2 - x3
  const dy = y0 - y1 + y2 - y3
  const det = (x1 - x2) * (y3 - y2) - (x3 - x2) * (y1 - y2)
  if (Math.abs(det) < 0.001) return
  const g = (dx * (y3 - y2) - dy * (x3 - x2)) / det
  const h = (dy * (x1 - x2) - dx * (y1 - y2)) / det
  if (Math.min(1 + g, 1 + h, 1 + h + g) <= 0) return
  const img = jpeg.decode(bytes, { maxResolutionInMP: 4, maxMemoryUsageInMB: 64 })
  const distance = (a, b) => Math.hypot((corners[a] - corners[b]) * img.width, (corners[a + 1] - corners[b + 1]) * img.height)
  const width = Math.round(Math.max(distance(0, 2), distance(6, 4)))
  const height = Math.round(Math.max(distance(0, 6), distance(2, 4)))
  if (width < 16 || height < 16 || width * height > 2_100_000) return
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const u = x / (width - 1)
    const v = y / (height - 1)
    const w = g * u + h * v + 1
    const xx = Math.round(((x1 - x0 + g * x1) * u + (x3 - x0 + h * x3) * v + x0) / w * (img.width - 1))
    const yy = Math.round(((y1 - y0 + g * y1) * u + (y3 - y0 + h * y3) * v + y0) / w * (img.height - 1))
    if (xx < 0 || xx >= img.width || yy < 0 || yy >= img.height) return
    const offset = (yy * img.width + xx) * 4
    img.data.copy(data, (y * width + x) * 4, offset, offset + 4)
  }
  return jpeg.encode({ data, width, height }, 94).data
}

export function omniJpeg(bytes) {
  if (bytes.length <= 190_000) return bytes
  try {
    const img = jpeg.decode(bytes, { maxResolutionInMP: 4, maxMemoryUsageInMB: 64 })
    for (const quality of [78, 54, 36]) {
      const candidate = jpeg.encode(img, quality).data
      if (candidate.length <= 190_000) return candidate
    }
  } catch {}
}
