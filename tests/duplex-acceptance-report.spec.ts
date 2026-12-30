import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { buildAcceptanceReport, formatTextReport } from '../scripts/duplex-acceptance-report.mjs'

let root: string
let usbLog: string
let gatewayLog: string

function fixtureLog(rows: Record<string, unknown>[]) {
  return rows.map((row, index) => JSON.stringify({ at: 1000 + index, ...row })).join('\n')
}

beforeEach(async () => {
  // The host database and the local Memo-RSI service are outside this fixture.
  vi.spyOn(net, 'createConnection').mockImplementation(() => {
    const socket = new net.Socket()
    queueMicrotask(() => socket.emit('timeout'))
    return socket
  })
  root = await mkdtemp(join(tmpdir(), 'duplex-acceptance-'))
  await mkdir(join(root, 'logs'))
  usbLog = join(root, 'logs', 'usb-previous.out')
  gatewayLog = join(root, 'logs', 'gateway-current.out')
  await writeFile(usbLog, fixtureLog([
    { event: 'board.hello' },
    { event: 'usb.metrics', discardedBytes: 4 },
    { event: 'usb.metrics', discardedBytes: 7 },
    { event: 'relay.offline', reason: 'test-only' },
  ]))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

test('a wireless acceptance run excludes the previous relay and reports valid Wi-Fi counters', async () => {
  await writeFile(gatewayLog, fixtureLog([
    { event: 'device.connected', transport: 'wifi', firmware: 'duplex-7-wifi', tls: true, autonomous: true },
    { event: 'device.metrics', wifiRssiDbm: -57, maxAudioSendMs: 29, playbackStalls: 1 },
    { event: 'device.metrics', wifiRssiDbm: -73, maxAudioSendMs: 35, playbackStalls: 2 },
    { event: 'device.metrics', wifiRssiDbm: -64, maxAudioSendMs: 35, playbackStalls: 2 },
    { event: 'device.metrics', wifiRssiDbm: -128, maxAudioSendMs: -1, playbackStalls: 7.5 },
  ]))
  for (const options of [{ root }, { root, usbLog }]) {
    const report = await buildAcceptanceReport(options)
    expect(report.hardwareAndLink).toMatchObject({
      transport: 'wifi', transportChanges: 0, tls: true, usbMetrics: null, metricsEvents: 4,
      wifiRssiDbm: { min: -73, max: -57, latest: -64 }, maxAudioSendMs: 35, playbackStalls: 2,
    })
    const text = formatTextReport(report)
    expect(text).toContain('usbMetrics: not applicable (Wi-Fi)')
    expect(text).toContain('wifiRssiDbm min=-73 max=-57 latest=-64')
    expect(text).toContain('maxAudioSendMs=35 playbackStallsMax=2')
    expect(text).not.toContain('usb-previous')
  }
})

test('WebRTC keeps peer and board counters separate and excludes historical Wi-Fi or USB evidence', async () => {
  await writeFile(gatewayLog, fixtureLog([
    { event: 'device.connected', transport: 'wifi', linkId: 'wss' },
    { event: 'device.metrics', wifiRssiDbm: -92, framesDropped: 70, rtcStats: { rtpIn: 1000 } },
    { event: 'device.connected', transport: 'webrtc', tls: true, build: 'rtc1', linkId: 'peer', autonomous: true },
    { event: 'device.disconnected', linkId: 'wss', reason: 'replaced' },
    { event: 'device.metrics', wifiRssiDbm: -48, framesDropped: 1, rtcRx: 63, rtcLost: 2, rtcLate: 1, rtcTxDropped: 0,
      rtcStats: { rtpIn: 72, rtpOut: 66, rtpLost: 3, rtpLate: 4, candidate: 'private-marker' } },
    { event: 'device.disconnected', linkId: 'peer', reason: 'transport_lost' },
    { event: 'device.connected', transport: 'webrtc', tls: true, build: 'rtc1', linkId: 'rejoined' },
    { event: 'device.metrics', wifiRssiDbm: -51, rtcRx: 80, rtcLost: -1, rtcLate: 1.5, rtcTxDropped: 2,
      rtcStats: { rtpIn: 32, rtpOut: 81, rtpLost: '5', rtpLate: -1 } },
  ]))
  const report = await buildAcceptanceReport({ root, usbLog })
  const hw = report.hardwareAndLink
  expect(hw).toMatchObject({
    transport: 'webrtc', transportChanges: 1, usbMetrics: null, tls: true, droppedDisconnects: 1,
    wifiRssiDbm: { min: -51, max: -48, latest: -51 }, framesDropped: 1, metricsEvents: 2,
  })
  expect(hw.rtcStats).toEqual({
    rtpIn: 72, rtpOut: 81, rtpLost: 3, rtpLate: 4, rtcRx: 80, rtcLost: 2, rtcLate: 1, rtcTxDropped: 2,
  })
  const text = formatTextReport(report)
  expect(text).toContain('signalingTls=true')
  expect(text).toContain('rtpIn=72 rtpOut=81 rtpLost=3 rtpLate=4')
  expect(text).toContain('rtcRx=80 rtcLost=2 rtcLate=1 rtcTxDropped=2')
  expect(text).toContain('not applicable (WebRTC)')
  expect(text).not.toMatch(/usb-previous|private-marker/)
})

test('the absence of WebRTC media counters is not interpreted as zero packet loss', async () => {
  await writeFile(gatewayLog, fixtureLog([
    { event: 'device.connected', transport: 'webrtc', tls: true },
    { event: 'device.metrics', rtcLost: -1, rtcStats: { rtpIn: 0, rtpLost: 1.5 } },
  ]))
  const report = await buildAcceptanceReport({ root })
  expect(report.hardwareAndLink.rtcStats).toMatchObject({ rtpIn: 0, rtpLost: null, rtcLost: null })
  expect(formatTextReport(report)).toContain('rtpIn=0 rtpOut=n/a rtpLost=n/a')
})

test('an offer or an RTC firmware name cannot turn a WSS session into WebRTC evidence', async () => {
  await writeFile(gatewayLog, fixtureLog([
    { event: 'device.connected', transport: 'webrtc', tls: true },
    { event: 'device.metrics', rtcStats: { rtpIn: 50 } },
    { event: 'device.connected', transport: 'wifi', firmware: 'duplex-8-webrtc', tls: true },
    { event: 'rtc.offer' },
    { event: 'device.metrics', wifiRssiDbm: -32 },
  ]))
  const report = await buildAcceptanceReport({ root })
  expect(report.hardwareAndLink).toMatchObject({ transport: 'wifi', transportChanges: 1, rtcStats: null })
  expect(formatTextReport(report)).not.toContain('rtpIn=')
})

test('switching to Wi-Fi excludes earlier USB turns while retaining wireless reconnects and real drops', async () => {
  await writeFile(gatewayLog, fixtureLog([
    { event: 'device.connected', transport: 'usb', autonomous: true, linkId: 'old' },
    { event: 'device.metrics', audioSendErrors: 80 },
    { event: 'duplex.done', status: 'failed' },
    { event: 'device.connected', transport: 'wifi', autonomous: true, linkId: 'first' },
    { event: 'device.disconnected', reason: 'replaced', linkId: 'old' },
    { event: 'device.metrics', audioSendErrors: 1 },
    { event: 'duplex.done', status: 'interrupted' },
    { event: 'device.disconnected', reason: 'transport_lost', linkId: 'first' },
    { event: 'device.connected', transport: 'wifi', autonomous: true, linkId: 'second' },
    { event: 'device.metrics', audioSendErrors: 0 },
    { event: 'duplex.done', status: 'played' },
    { event: 'device.disconnected', reason: 'gateway_shutdown', linkId: 'second' },
  ]))
  const report = await buildAcceptanceReport({ root })
  expect(report.hardwareAndLink).toMatchObject({
    transport: 'wifi', transportChanges: 1, usbMetrics: null, audioSendErrors: 1,
    metricsEvents: 2, droppedDisconnects: 1, wifiRssiDbm: null, playbackStalls: null,
  })
  expect(report.v1DuplexQa).toMatchObject({ played: 1, failed: 0, interrupted: 1 })
})

test('reflashing on the same transport starts a new measurement window', async () => {
  await writeFile(gatewayLog, fixtureLog([
    { event: 'device.connected', transport: 'wifi', build: 'old', linkId: 'before' },
    { event: 'device.metrics', framesSent: 155, framesDropped: 450, videoPreempted: 450 },
    { event: 'device.connected', transport: 'wifi', build: 'new', linkId: 'after', autonomous: true },
    { event: 'device.disconnected', linkId: 'before', reason: 'replaced' },
    { event: 'device.metrics', framesSent: 80, framesDropped: 1, videoPreempted: 0 },
  ]))
  const report = await buildAcceptanceReport({ root })
  expect(report.hardwareAndLink).toMatchObject({
    transport: 'wifi', build: 'new', transportChanges: 0, metricsEvents: 1,
    framesSent: 80, framesDropped: 1, videoPreempted: 0, droppedDisconnects: 0,
  })
})

test.each([{ transport: 'usb' }, { firmware: 'duplex-6-usb' }])('USB relay counters remain available for %o', async hello => {
  await writeFile(gatewayLog, fixtureLog([{ event: 'device.connected', ...hello }]))
  const report = await buildAcceptanceReport({ root })
  expect(report.hardwareAndLink).toMatchObject({
    transport: 'usb', wifiRssiDbm: null,
    usbMetrics: { usbLog: 'usb-previous.out', boardHelloCount: 1, discardedBytes: 7, relayOfflineCount: 1 },
  })
  expect(formatTextReport(report)).toContain('discardedBytes=7')
})

test('a missing handshake cannot auto-select old USB evidence but allows an explicit relay report', async () => {
  await writeFile(gatewayLog, fixtureLog([{ event: 'device.handshake_failed' }]))
  expect((await buildAcceptanceReport({ root })).hardwareAndLink).toMatchObject({ transport: null, usbMetrics: null })
  expect((await buildAcceptanceReport({ root, usbLog })).hardwareAndLink.usbMetrics).toMatchObject({ discardedBytes: 7 })
})
