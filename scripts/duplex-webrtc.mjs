import { randomBytes } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, SessionDescription, useOPUS } from 'werift'

const OPUS_PT = 111
const FRAME_TICKS = 960 // Opus RTP always runs at 48 kHz, including 16 kHz mono input.
const MIN_RTP_SPACING_MS = 6
const MAX_OPUS_BYTES = 1275
const SENSE_PCM = 0x02
const SENSE_JPEG = 0x03
const PLAY_OPUS = 0x05
const STREAM_OPUS = 0x09
const VIDEO_FRAGMENT = 0x0a
const MAX_SDP_BYTES = 8191

function localIPv4(address) {
  const ip = String(address).replace(/^::ffff:/i, '')
  if (!isIPv4(ip) || !/^(?:10\.|127\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip)) {
    throw new Error('WebRTC requires a local IPv4 address')
  }
  return ip
}

// Validate the complete offer before passing it to an ICE agent. The WSS connection
// authenticates the device and pins the only permitted peer IP for this session.
function validateDescription(sdp, address) {
  try {
    if (typeof sdp !== 'string' || Buffer.byteLength(sdp) > MAX_SDP_BYTES) throw new Error()
    const { group, media } = SessionDescription.parse(sdp)
    const [audio, data] = media
    const [codec] = audio.rtp.codecs
    if (media.length !== 2 || audio.kind !== 'audio' || data.kind !== 'application'
      || !group.some(g => g.semantic === 'BUNDLE' && g.items.length === 2
        && g.items[0] === audio.rtp.muxId && g.items[1] === data.rtp.muxId)
      || audio.profile !== 'UDP/TLS/RTP/SAVPF' || audio.direction !== 'sendrecv' || !audio.rtcpMux
      || audio.rtp.codecs.length !== 1 || codec.payloadType !== OPUS_PT
      || codec.mimeType.toLowerCase() !== 'audio/opus' || codec.clockRate !== 48000 || codec.channels !== 2
      || data.profile !== 'UDP/DTLS/SCTP' || !data.sctpPort
      || !audio.iceCandidates.length || !audio.iceParams?.password
      || !audio.dtlsParams?.fingerprints.some(f => f.algorithm === 'sha-256')) throw new Error()

    for (const m of media) {
      if (!m.port || m.iceCandidates.some(c => c.type !== 'host' || c.ip !== address
        || c.protocol.toLowerCase() !== 'udp' || c.component !== 1 || !c.port)) throw new Error()
    }
  } catch {
    // Never expose SDP parsing errors (ICE credentials) through status or logs.
    throw new Error('Invalid WebRTC device SDP or ICE candidate')
  }
}

// Extend the 16-bit RTP sequence to the gateway's uint32 stream counter. Forward
// contiguous frames immediately. Only gaps cost latency, at most two frame times.
function createUplink(deliver, counters) {
  const queue = new Map()
  let expected, timer
  let sequence = 0

  function drain(skipGap = false) {
    if (skipGap && queue.size) {
      const nearest = Math.min(...queue.keys())
      counters.rtpLost += nearest - expected
      sequence += nearest - expected
      expected = nearest
    }
    while (queue.has(expected)) {
      const payload = queue.get(expected)
      queue.delete(expected++)
      const frame = Buffer.allocUnsafe(payload.length + 5)
      frame[0] = STREAM_OPUS
      frame.writeUInt32BE(++sequence >>> 0, 1)
      payload.copy(frame, 5)
      counters.rtpIn++
      deliver(frame, true)
    }
    if (!queue.size || skipGap) {
      clearTimeout(timer)
      timer = undefined
    }
    if (queue.size && !timer) timer = setTimeout(() => drain(true), 40)
  }

  return {
    receive({ header, payload }) {
      if (header.payloadType !== OPUS_PT || !payload.length || payload.length > MAX_OPUS_BYTES) return
      expected ??= header.sequenceNumber
      const delta = ((header.sequenceNumber - expected) << 16) >> 16
      if (delta < 0 || queue.has(expected + delta)) {
        counters.rtpLate++
        return
      }
      queue.set(expected + delta, payload)
      drain(queue.size >= 8)
    },
    close() {
      clearTimeout(timer)
      queue.clear()
    },
  }
}

function createPlayback(control, sender, counters) {
  const random = randomBytes(6)
  let timestamp = random.readUInt32BE(0)
  let number = random.readUInt16BE(4)
  let current

  function cancel(message = 'Playback cancelled') {
    if (!current) return
    clearTimeout(current.timer)
    current.ready.reject(new Error(message))
    current = undefined
  }

  async function sendAudio(data) {
    if (data.length <= 5 || data.length > 5 + MAX_OPUS_BYTES) throw new Error('Invalid Opus frame')
    const play = current
    if (!play || play.id !== data.readUInt32BE(1)) throw new Error('Stale playback frame')
    await play.ready.promise
    // The gateway keeps 120 ms ahead of I2S and can supply six frames at once
    // on start or after a stall. Spread these over 30 ms. Regular 20 ms pacing
    // stays on the gateway clock. A cancel during this wait wins.
    const remaining = play.nextSendAt - performance.now()
    if (remaining > 0) await delay(Math.ceil(remaining))
    if (play !== current) throw new Error('Playback cancelled')
    const header = new RtpHeader({
      ssrc: sender.ssrc, payloadType: OPUS_PT, sequenceNumber: number++ & 0xffff,
      timestamp, marker: play.first,
    })
    play.first = false
    timestamp = (timestamp + FRAME_TICKS) >>> 0
    await sender.sendRtp(new RtpPacket(header, data.subarray(5)))
    play.nextSendAt = performance.now() + MIN_RTP_SPACING_MS
    counters.rtpOut++
  }

  return {
    cancel,
    receipt({ type, id }) {
      if (!current || id !== current.id) return
      if (type === 'play.done') cancel('Playback stopped')
      if (type === 'play.ready') {
        clearTimeout(current.timer)
        current.ready.resolve()
      }
    },
    async send(data) {
      if (Buffer.isBuffer(data)) {
        if (data[0] === PLAY_OPUS) return sendAudio(data)
        throw new Error('Unsupported WebRTC downlink frame')
      }
      const message = JSON.parse(data)
      if (message.type === 'play') {
        cancel()
        // RTP and SCTP have independent ordering. Reserve a fresh timestamp,
        // then start the gateway's pacing clock only after the board is ready.
        timestamp = (timestamp + FRAME_TICKS) >>> 0
        control.send(JSON.stringify({ ...message, rtpTimestamp: timestamp }))
        const ready = Promise.withResolvers()
        const timer = setTimeout(() => cancel('WebRTC play.ready timeout'), 1000)
        current = { id: message.id, ready, timer, first: true, nextSendAt: 0 }
        return ready.promise
      }
      if ((message.type === 'cancel' || message.type === 'play.end') && message.id === current?.id) cancel()
      control.send(data)
    },
  }
}

/** Answer one authenticated ESP32 offer. Signaling and device policy stay in the gateway. */
export async function answerDevicePeer({
  sdp, localAddress, remoteAddress, udpPortRange, onReady, onMessage, onClose,
}) {
  const local = localIPv4(localAddress)
  const remote = localIPv4(remoteAddress)
  validateDescription(sdp, remote)
  const pc = new RTCPeerConnection({
    codecs: { audio: [useOPUS({ payloadType: OPUS_PT })], video: [] },
    bundlePolicy: 'max-bundle',
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceUseIpv4: true,
    iceUseIpv6: false,
    iceUseTcp: false,
    iceTcpPassive: false,
    iceInterfaceAddresses: { udp4: local },
    icePortRange: udpPortRange,
    iceFilterStunResponse: (_, addr) => addr[0] === remote,
    iceFilterCandidatePair: ({ remoteCandidate }) => remoteCandidate.host === remote
      && remoteCandidate.transport.toLowerCase() === 'udp',
    iceGatheringCompletion: 'blocking',
    dtlsHandshakeValidation: 'standard',
    maxMessageSize: 65536,
  })
  const counters = { rtpIn: 0, rtpOut: 0, rtpLost: 0, rtpLate: 0 }
  const { sender } = pc.addTransceiver(new MediaStreamTrack({ kind: 'audio' }), { direction: 'sendrecv' })
  const control = pc.createDataChannel('kairos-control', { ordered: true })
  const video = pc.createDataChannel('kairos-video', { ordered: true })
  const playback = createPlayback(control, sender, counters)
  const uplink = createUplink(onMessage, counters)
  let ready = false
  let closing

  function close(reason = 'closed') {
    if (!closing) {
      closing = Promise.resolve().then(() => pc.close())
      playback.cancel('WebRTC closed')
      uplink.close()
      onClose(reason)
    }
    return closing
  }

  pc.connectionStateChange.subscribe(state => {
    if (state === 'failed' || state === 'closed') void close('connection closed')
  })
  pc.onTrack.subscribe(track => track.onReceiveRtp.subscribe(packet => {
    if (ready && !closing) uplink.receive(packet)
  }))
  for (const channel of [control, video]) {
    channel.error.subscribe(() => void close('channel error'))
    channel.stateChanged.subscribe(state => {
      if (state === 'closed') void close('channel closed')
      if (!closing && !ready && control.readyState === 'open' && video.readyState === 'open') {
        ready = true
        onReady()
      }
    })
    channel.onMessage.subscribe(data => {
      if (closing) return
      const binary = Buffer.isBuffer(data)
      // Never let a second copy of the microphone stream bypass SRTP ordering.
      if (channel === video) {
        if (!binary || data[0] !== VIDEO_FRAGMENT) return
      } else if (binary) {
        if (data[0] !== SENSE_PCM && data[0] !== SENSE_JPEG) return
      } else {
        let message
        try { message = JSON.parse(data) } catch { return onMessage(data, false) }
        if (message) playback.receipt(message)
        if (message?.type === 'play.ready') return
      }
      onMessage(data, binary)
    })
  }

  try {
    await pc.setRemoteDescription({ type: 'offer', sdp })
    await pc.setLocalDescription(await pc.createAnswer())
    const answer = pc.localDescription.sdp
    validateDescription(answer, local)
    return {
      sdp: answer, close, stats: () => ({ ...counters }),
      async send(data) {
        if (!ready || closing) throw new Error('WebRTC channels unavailable')
        await playback.send(data)
      },
    }
  } catch {
    await close('negotiation failed')
    throw new Error('WebRTC negotiation failed')
  }
}
