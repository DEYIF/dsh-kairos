import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionDescription } from 'werift'
import { answerDevicePeer } from '../scripts/duplex-webrtc.mjs'
import { createDeviceOffer } from './helpers/device-peer.ts'

const local = { localAddress: '::ffff:127.0.0.1', remoteAddress: '127.0.0.1' }
const silence = Buffer.from([0xf8, 0xff, 0xfe])
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

async function connect() {
  const device = await createDeviceOffer()
  cleanup.push(device.close)
  const onReady = vi.fn()
  const onClose = vi.fn()
  const onMessage = vi.fn()
  const peer = await answerDevicePeer({ ...local, sdp: device.sdp, onReady, onClose, onMessage })
  cleanup.push(peer.close)
  await device.accept(peer.sdp)
  await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(1))
  const control = device.channels.get('kairos-control')!
  const video = device.channels.get('kairos-video')!
  const commands: { type: string, id: number, rtpTimestamp?: number }[] = []
  control.onMessage.subscribe(data => commands.push(JSON.parse(String(data))))
  const send = (type: string, id: number) => peer.send(JSON.stringify({ type, id }))
  const ack = (id: number) => control.send(JSON.stringify({ type: 'play.ready', id }))
  const playAudio = (id: number) => peer.send(Buffer.from([5, 0, 0, 0, id, ...silence]))
  return { device, peer, control, video, commands, send, ack, playAudio, onMessage, onClose }
}

describe('ESP32 LAN WebRTC peer', () => {
  it('exchanges Opus over SRTP, keeps control and video separate and filters injected audio', async () => {
    const { peer, device, control, video, commands, onMessage, send, ack, playAudio } = await connect()
    const answer = SessionDescription.parse(peer.sdp)
    expect(peer.sdp.length).toBeLessThan(8192)
    expect(peer.sdp.endsWith('\r\n')).toBe(true)
    expect(answer.media.map(m => m.kind)).toEqual(['audio', 'application'])
    expect(answer.media.flatMap(m => m.iceCandidates).every(c =>
      c.ip === '127.0.0.1' && c.protocol === 'udp' && c.type === 'host')).toBe(true)
    for (const channel of [control, video]) {
      expect(channel.ordered).toBe(true)
      expect(channel.maxRetransmits).toBeNull()
      expect(channel.maxPacketLifeTime).toBeNull()
    }

    const start = send('play', 23)
    await vi.waitFor(() => expect(commands).toHaveLength(1))
    const first = commands[0]!.rtpTimestamp!
    expect(first >>> 0).toBe(first)
    const audio = playAudio(23)
    ack(22)
    await device.sendOpus(silence)
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1))
    expect(device.packets).toHaveLength(0)
    expect(onMessage).toHaveBeenCalledWith(Buffer.from([9, 0, 0, 0, 1, ...silence]), true)
    ack(23)
    await Promise.all([start, audio])
    await playAudio(23)
    await send('play.end', 23)
    await expect(playAudio(23)).rejects.toThrow(/Stale/)
    const next = send('play', 24)
    await vi.waitFor(() => expect(commands).toHaveLength(3))
    ack(24)
    await next
    await playAudio(24)
    await vi.waitFor(() => expect(device.packets).toHaveLength(3))
    const headers = device.packets.map(packet => packet.header)
    expect(headers.map(h => h.timestamp)).toEqual([first, (first + 960) >>> 0, (first + 2880) >>> 0])
    expect(headers.map(h => h.marker)).toEqual([true, false, true])
    expect(headers.every(h => h.payloadType === 111 && h.ssrc === headers[0]!.ssrc)).toBe(true)
    expect(device.packets.every(p => p.payload.equals(silence))).toBe(true)

    const picture = Buffer.from([3, 0, 0, 0, 77, 0xff, 0xd8, 0xff, 0xd9])
    const chunk = Buffer.from([10, 0, 0, 0, 1, 2, 3])
    const fakeMic = Buffer.from([9, 0, 0, 0, 2, ...silence])
    control.send(fakeMic)
    video.send(fakeMic)
    control.send(chunk)
    video.send(picture)
    video.send('{"type":"hello"}')
    control.send(picture)
    video.send(chunk)
    control.send('{"type":"state","autonomous":false}')
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(4))
    expect(onMessage).toHaveBeenCalledWith(chunk, true)
    expect(onMessage).toHaveBeenCalledWith(picture, true)
    expect(onMessage).toHaveBeenCalledWith('{"type":"state","autonomous":false}', false)
    expect(peer.stats()).toMatchObject({ rtpIn: 1, rtpOut: 3, rtpLost: 0, rtpLate: 0 })
  })

  it('spreads a six-frame startup burst and stops queued audio on cancellation', async () => {
    const { peer, send, commands, ack, playAudio } = await connect()
    const start = send('play', 7)
    await vi.waitFor(() => expect(commands).toHaveLength(1))
    ack(7)
    await start
    const before = performance.now()
    for (let i = 0; i < 6; i++) await playAudio(7)
    expect(performance.now() - before).toBeGreaterThanOrEqual(24)
    const pending = expect(playAudio(7)).rejects.toThrow(/cancelled/)
    await send('cancel', 7)
    await pending
    expect(peer.stats().rtpOut).toBe(6)
  })

  it('reorders across sequence wrap and skips missing frames after a bounded delay', async () => {
    const { device, peer, onMessage } = await connect()
    const transmit = (index: number) => device.sendOpus(Buffer.from([0xf8, 0xff, index]), index)
    for (const index of [0, 2, 1, 4]) await transmit(index)
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(4))
    await transmit(3)
    await transmit(5)
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(5))
    expect(onMessage.mock.calls.map(([packet]) => [packet.readUInt32BE(1), packet[7]]))
      .toEqual([[1, 0], [2, 1], [3, 2], [5, 4], [6, 5]])
    expect(peer.stats()).toMatchObject({ rtpIn: 5, rtpLost: 1, rtpLate: 1 })
  })

  it('invalidates pending media on cancel, timeout, device rejection and repeated close', async () => {
    const { device, peer, send, ack, playAudio, control, onClose, onMessage } = await connect()
    const start = expect(send('play', 4)).rejects.toThrow(/cancelled/)
    const queued = expect(playAudio(4)).rejects.toThrow(/cancelled/)
    await send('cancel', 4)
    await Promise.all([start, queued])
    ack(4)
    await expect(send('play', 5)).rejects.toThrow(/timeout/)
    await expect(playAudio(5)).rejects.toThrow(/Stale/)
    const rejected = expect(send('play', 6)).rejects.toThrow(/stopped/)
    const failed = '{"type":"play.done","id":6,"status":"failed"}'
    control.send(failed)
    await rejected
    expect(onMessage).toHaveBeenCalledWith(failed, false)
    const final = expect(send('play', 7)).rejects.toThrow(/closed/)
    await Promise.all([peer.close(), peer.close(), final])
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(device.packets).toHaveLength(0)
    await expect(send('play', 8)).rejects.toThrow(/unavailable/)
  })

  it('rejects unpinned ICE, altered audio and malformed SDP before negotiation', async () => {
    const device = await createDeviceOffer()
    cleanup.push(device.close)
    const options = { ...local, onReady: vi.fn(), onMessage: vi.fn(), onClose: vi.fn() }
    for (const sdp of [
      device.sdp.replace('127.0.0.1', '192.168.0.1'),
      device.sdp.replace(/ udp /i, ' tcp '),
      device.sdp.replace('typ host', 'typ relay'),
      device.sdp.replace('a=sendrecv', 'a=recvonly'),
      device.sdp.replace(/opus\/48000/i, 'opus/16000'),
      device.sdp.replace('a=group:BUNDLE', 'a=group:LS'),
      'v=0\r\n' + 'x'.repeat(8192),
    ]) {
      await expect(answerDevicePeer({ ...options, sdp })).rejects.toThrow(/Invalid WebRTC device SDP/)
    }
    await expect(answerDevicePeer({ ...options, sdp: device.sdp, remoteAddress: '203.0.113.2' }))
      .rejects.toThrow(/local IPv4/)
    expect(options.onReady).not.toHaveBeenCalled()
    expect(options.onClose).not.toHaveBeenCalled()
  })
})
