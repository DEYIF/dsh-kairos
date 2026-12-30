import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, useOPUS, type RTCDataChannel } from 'werift'

/** Local ESP32 stand-in. Reserve SCTP without opening an in-band channel from the device. */
export async function createDeviceOffer() {
  const pc = new RTCPeerConnection({
    codecs: { audio: [useOPUS({ payloadType: 111 })], video: [] },
    bundlePolicy: 'max-bundle',
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceInterfaceAddresses: { udp4: '127.0.0.1' },
    iceUseIpv6: false,
    dtlsHandshakeValidation: 'standard',
  })
  const { sender } = pc.addTransceiver(new MediaStreamTrack({ kind: 'audio' }), { direction: 'sendrecv' })
  pc.createDataChannel('reserve-sctp', { negotiated: true, id: 12 })
  const channels = new Map<string, RTCDataChannel>()
  const packets: RtpPacket[] = []
  let nextFrame = 0
  pc.onTrack.subscribe(track => track.onReceiveRtp.subscribe(packet => packets.push(packet)))
  const opened = Promise.withResolvers<void>()
  pc.onDataChannel.subscribe(channel => {
    channels.set(channel.label, channel)
    function check() {
      if (channels.size === 2 && [...channels.values()].every(c => c.readyState === 'open')) opened.resolve()
    }
    channel.stateChanged.subscribe(check)
    check()
  })
  try {
    await pc.setLocalDescription(await pc.createOffer())
    return {
      pc, sdp: pc.localDescription!.sdp, sender, channels, packets,
      sendOpus(payload: Buffer, frame = nextFrame++) {
        return sender.sendRtp(new RtpPacket(new RtpHeader({
          payloadType: 111, ssrc: sender.ssrc, sequenceNumber: (65534 + frame) & 0xffff,
          timestamp: (0xffff_ffff - 960 + frame * 960) >>> 0,
        }), payload))
      },
      async accept(sdp: string) {
        await pc.setRemoteDescription({ type: 'answer', sdp })
        await opened.promise
      },
      close: () => pc.close(),
    }
  } catch (error) {
    await pc.close()
    throw error
  }
}
