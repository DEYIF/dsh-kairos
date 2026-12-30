import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import net from 'node:net'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const DEFAULT_ROOT = process.env.KAIROS_DUPLEX_ROOT || resolve(import.meta.dirname, '../../Kairos/duplex')
const SENSITIVE_PATTERN = /\b(?:ou_|oc_|cli_|om_)[A-Za-z0-9_-]{4,}|\bsk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+/i
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9_.:/-]{1,64}$/
const OM_ID_PATTERN = /^om_[a-zA-Z0-9_-]{1,116}$/
const SETTLED_RECEIPT = new Set(['sent', 'read', 'replied'])
const RTC_GATEWAY_COUNTERS = ['rtpIn', 'rtpOut', 'rtpLost', 'rtpLate']
const RTC_BOARD_COUNTERS = ['rtcRx', 'rtcLost', 'rtcLate', 'rtcTxDropped']

function isValidOmId(value) {
  return typeof value === 'string' && value.length >= 4 && value.length <= 119 && OM_ID_PATTERN.test(value)
}

function safeToken(value, fallback = 'unknown') {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (!trimmed || SENSITIVE_PATTERN.test(trimmed)) return fallback
  return SAFE_TOKEN_PATTERN.test(trimmed) ? trimmed : fallback
}

function safeShortLabel(value, maxLen = 64) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/\s+/g, ' ')
  if (!trimmed || SENSITIVE_PATTERN.test(trimmed)) return null
  return trimmed.slice(0, maxLen)
}

function increment(map, key) {
  map[key] = (map[key] ?? 0) + 1
}

function percentile(values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[idx]
}

function minMaxLatest(values) {
  if (!values.length) return null
  let min = values[0]
  let max = values[0]
  for (const v of values) {
    if (v < min) min = v
    if (v > max) max = v
  }
  return { min, max, latest: values[values.length - 1] }
}

function maxOrNull(values) {
  if (!values.length) return null
  let max = values[0]
  for (const v of values) if (v > max) max = v
  return max
}

function minOrNull(values) {
  if (!values.length) return null
  let min = values[0]
  for (const v of values) if (v < min) min = v
  return min
}

function findLatestLog(logsDir, pattern) {
  if (!existsSync(logsDir)) return null
  let entries
  try {
    entries = readdirSync(logsDir, { withFileTypes: true })
  } catch {
    return null
  }
  const matches = entries
    .filter(entry => entry.isFile() && pattern.test(entry.name))
    .map(entry => {
      const fullPath = join(logsDir, entry.name)
      let mtimeMs = 0
      try { mtimeMs = statSync(fullPath).mtimeMs } catch {}
      return { name: entry.name, fullPath, mtimeMs }
    })
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name))
  return matches[0]?.fullPath ?? null
}

export function parseLogEvents(raw) {
  const events = []
  for (const line of raw.split(/\r?\n/)) {
    const start = line.indexOf('{')
    if (start < 0) continue
    try {
      const row = JSON.parse(line.slice(start))
      if (!row || typeof row !== 'object' || typeof row.event !== 'string') continue
      const validAt = (typeof row.at === 'number' && Number.isFinite(row.at))
        || (typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)))
      if (validAt) events.push(row)
    } catch {}
  }
  return events
}

function analyzeUsbLog(usbPath) {
  if (!usbPath || !existsSync(usbPath)) return null
  const events = parseLogEvents(readFileSync(usbPath, 'utf8'))
  let boardHelloCount = 0
  let relayOfflineCount = 0
  const relayOfflineReasons = {}
  let discardedBytes = 0
  let prevDiscarded = null
  let metricsEvents = 0

  for (const row of events) {
    if (row.event === 'board.hello') {
      boardHelloCount++
      prevDiscarded = 0
    } else if (row.event === 'relay.offline') {
      relayOfflineCount++
      const reason = safeShortLabel(row.reason, 64) ?? 'unknown'
      increment(relayOfflineReasons, reason)
      prevDiscarded = null
    } else if (row.event === 'usb.metrics') {
      metricsEvents++
      if (typeof row.discardedBytes === 'number' && Number.isFinite(row.discardedBytes) && row.discardedBytes >= 0) {
        if (prevDiscarded === null || row.discardedBytes < prevDiscarded) {
          discardedBytes += row.discardedBytes
        } else {
          discardedBytes += row.discardedBytes - prevDiscarded
        }
        prevDiscarded = row.discardedBytes
      }
    }
  }

  return {
    usbLog: basename(usbPath),
    boardHelloCount,
    relayOfflineCount,
    relayOfflineReasons,
    discardedBytes,
    metricsEvents,
  }
}

function collectRtcCounters(peaks, sample, fields) {
  for (const field of fields) {
    const value = sample?.[field]
    if (Number.isSafeInteger(value) && value >= 0) peaks[field] = Math.max(peaks[field] ?? 0, value)
  }
}

function analyzeGatewayLog(gatewayPath) {
  const events = gatewayPath && existsSync(gatewayPath)
    ? parseLogEvents(readFileSync(gatewayPath, 'utf8'))
    : []

  // A gateway can span a transport switch or an app reflash. Count reconnects
  // within the latest build without inheriting another build's boot counters.
  let transport = null
  let lastBuild = null
  let windowStart = 0
  let transportChanges = 0
  const links = new Set()
  for (const [index, row] of events.entries()) {
    if (row.event !== 'device.connected' || row.linkRole === 'video') continue
    const kind = row.transport ?? (typeof row.firmware === 'string' && row.firmware.match(/-(usb|wifi)$/)?.[1])
    // Only the gateway's admitted peer can establish WebRTC. A firmware
    // suffix, an offer or a WSS connection alone is insufficient evidence.
    const next = ['usb', 'wifi', 'webrtc'].includes(kind) ? kind : null
    const nextBuild = typeof row.build === 'string' && row.build ? row.build : null
    if (transport !== next || (nextBuild && lastBuild && nextBuild !== lastBuild)) {
      if (transport !== null && transport !== next) transportChanges++
      windowStart = index
      links.clear()
      transport = next
      lastBuild = null
    }
    if (nextBuild) lastBuild = nextBuild
    if (row.linkId) links.add(row.linkId)
  }

  // Hardware & link tracking (matches duplex-check.mjs semantics)
  let firmware = null
  let build = null
  let tls = null
  let display = null
  let displayBlocked = null
  let displayBlockedCount = 0
  let active = false
  let off = false
  let autonomousOnSeen = false
  let autonomousOffSeen = false
  let continuedAfterOff = 0
  let droppedDisconnects = 0
  let restartedBoots = 0
  let lastBoot

  const dmaLargestValues = []
  const internalFreeValues = []
  const wsStackLeftValues = []
  const audioOverrunsValues = []
  const audioSendErrorsValues = []
  const wifiRssiValues = []
  const maxAudioSendValues = []
  const playbackStallsValues = []
  const wireless = transport === 'wifi' || transport === 'webrtc'
  const rtcStats = transport === 'webrtc'
    ? Object.fromEntries([...RTC_GATEWAY_COUNTERS, ...RTC_BOARD_COUNTERS].map(field => [field, null]))
    : null
  let metricsEvents = 0
  const framesSentValues = []
  const framesDroppedValues = []
  const videoPreemptedValues = []
  const videoAcksValues = []
  const videoAckTimeoutsValues = []

  // V1
  let turnsStarted = 0
  let played = 0
  let interrupted = 0
  let silent = 0
  let failed = 0
  let uncertain = 0
  let unconfirmed = 0
  const firstMsValues = []
  let imagesAttached = 0
  let imageAgeMsMax = null
  let imageAgeOver1000msCount = 0

  // V2
  let bargeInStarts = 0
  let bargeInCloudConfirmed = 0
  let interruptedReceipts = 0
  let interruptedBeforeAudio = 0
  let interruptedAfterAudio = 0

  // V3
  let weatherCalls = 0
  let weatherOk = 0
  let weatherFailed = 0
  const weatherElapsedValues = []
  const weatherRequestIds = []
  const weatherRequestIdSet = new Set()
  const weatherPlacesSet = new Set()

  // V4
  let inspectCalls = 0
  let inspectOk = 0
  let inspectFailed = 0
  const imageSequences = new Set()
  let prevImageSeq
  let staleSequenceReuses = 0

  for (let i = windowStart; i < events.length; i++) {
    const row = events[i]
    if (row.linkRole === 'video') continue
    // A replaced connection can emit its final disconnect after the switch.
    if (row.event === 'device.disconnected' && row.linkId && !links.has(row.linkId)) continue

    if (row.event === 'device.connected') {
      if (typeof row.firmware === 'string' && row.firmware) firmware = safeToken(row.firmware, firmware)
      if (typeof row.build === 'string' && row.build) build = safeToken(row.build, build)
      if (typeof row.tls === 'boolean') tls = row.tls
      if (typeof row.display === 'boolean') display = row.display
      if (typeof row.displayBlocked === 'boolean') {
        displayBlocked = row.displayBlocked
        if (row.displayBlocked) displayBlockedCount++
      }
    }

    if (row.event === 'device.connected' || row.event === 'device.mode') {
      if (lastBoot && row.bootTag && row.bootTag !== lastBoot && active) restartedBoots++
      if (row.bootTag) lastBoot = row.bootTag
      if (row.autonomous === true) {
        active = true
        autonomousOnSeen = true
        off = false
      }
      if (row.autonomous === false && autonomousOnSeen) {
        active = false
        off = true
        autonomousOffSeen = true
      }
    }

    if (active && row.event === 'device.disconnected' && !['shutdown', 'gateway_shutdown'].includes(row.reason)) {
      droppedDisconnects++
    }
    if (off && (row.event === 'duplex.image' || row.event === 'duplex.start' || row.event === 'video.first')) {
      continuedAfterOff++
    }

    if (row.event === 'device.metrics') {
      metricsEvents++
      if (Number.isFinite(row.dmaLargest)) dmaLargestValues.push(row.dmaLargest)
      if (Number.isFinite(row.internalFree)) internalFreeValues.push(row.internalFree)
      if (Number.isFinite(row.wsStackLeft)) wsStackLeftValues.push(row.wsStackLeft)
      if (Number.isFinite(row.audioOverruns)) audioOverrunsValues.push(row.audioOverruns)
      if (Number.isFinite(row.audioSendErrors)) audioSendErrorsValues.push(row.audioSendErrors)
      if (wireless && Number.isInteger(row.wifiRssiDbm) && row.wifiRssiDbm >= -127 && row.wifiRssiDbm <= 0) {
        wifiRssiValues.push(row.wifiRssiDbm)
      }
      if (rtcStats) {
        collectRtcCounters(rtcStats, row.rtcStats, RTC_GATEWAY_COUNTERS)
        collectRtcCounters(rtcStats, row, RTC_BOARD_COUNTERS)
      }
      if (Number.isSafeInteger(row.maxAudioSendMs) && row.maxAudioSendMs >= 0) maxAudioSendValues.push(row.maxAudioSendMs)
      if (Number.isSafeInteger(row.playbackStalls) && row.playbackStalls >= 0) playbackStallsValues.push(row.playbackStalls)
      if (Number.isFinite(row.framesSent)) framesSentValues.push(row.framesSent)
      if (Number.isFinite(row.framesDropped)) framesDroppedValues.push(row.framesDropped)
      if (Number.isFinite(row.videoPreempted)) videoPreemptedValues.push(row.videoPreempted)
      if (Number.isFinite(row.videoAcks)) videoAcksValues.push(row.videoAcks)
      if (Number.isFinite(row.videoAckTimeouts)) videoAckTimeoutsValues.push(row.videoAckTimeouts)
    }

    if (row.event === 'duplex.start') {
      turnsStarted++
      if (row.duringPlayback === true) bargeInStarts++
    } else if (row.event === 'duplex.cloudSpeech') {
      if (row.duringPlayback === true) bargeInCloudConfirmed++
    } else if (row.event === 'duplex.unconfirmed') {
      unconfirmed++
    } else if (row.event === 'duplex.done') {
      if (row.status === 'played') played++
      else if (row.status === 'interrupted') {
        interrupted++
        if (row.bytes === 0) interruptedBeforeAudio++
        else interruptedAfterAudio++
      } else if (row.status === 'silent') silent++
      else if (row.status === 'failed') failed++
      else if (row.status === 'uncertain') uncertain++
    } else if (row.event === 'duplex.receipt') {
      if (row.status === 'interrupted') interruptedReceipts++
    } else if (row.event === 'play.started') {
      if (typeof row.firstMs === 'number' && Number.isFinite(row.firstMs) && row.firstMs >= 0) {
        firstMsValues.push(row.firstMs)
      }
    } else if (row.event === 'duplex.image') {
      imagesAttached++
      if (typeof row.ageMs === 'number' && Number.isFinite(row.ageMs)) {
        if (imageAgeMsMax === null || row.ageMs > imageAgeMsMax) imageAgeMsMax = row.ageMs
        if (row.ageMs > 1000) imageAgeOver1000msCount++
      }
      if (typeof row.sequence === 'number' && Number.isFinite(row.sequence)) {
        imageSequences.add(row.sequence)
        if (prevImageSeq !== undefined && row.sequence <= prevImageSeq) staleSequenceReuses++
        prevImageSeq = row.sequence
      }
    } else if (row.event === 'duplex.weather') {
      weatherCalls++
      if (row.ok === true) weatherOk++
      else weatherFailed++
      if (typeof row.requestId === 'string' && row.requestId && !SENSITIVE_PATTERN.test(row.requestId)) {
        if (!weatherRequestIdSet.has(row.requestId) && weatherRequestIds.length < 20) {
          weatherRequestIdSet.add(row.requestId)
          weatherRequestIds.push(row.requestId.slice(0, 64))
        }
      }
      const place = safeShortLabel(row.place, 64)
      if (place) weatherPlacesSet.add(place)
    } else if (row.event === 'omni.tool.done') {
      if (row.name === 'get_weather' && typeof row.elapsedMs === 'number' && Number.isFinite(row.elapsedMs)) {
        weatherElapsedValues.push(row.elapsedMs)
      }
    } else if (row.event === 'duplex.inspect') {
      inspectCalls++
      if (row.ok === true) inspectOk++
      else inspectFailed++
    }
  }

  return {
    hardwareAndLink: {
      gatewayLog: gatewayPath ? basename(gatewayPath) : null,
      firmware,
      build,
      transport,
      transportChanges,
      tls,
      display,
      displayBlocked,
      displayBlockedCount,
      autonomousOnSeen,
      autonomousOffSeen,
      continuedAfterOff,
      droppedDisconnects,
      restartedBoots,
      usbMetrics: null,
      rtcStats,
      metricsEvents,
      wifiRssiDbm: minMaxLatest(wifiRssiValues),
      maxAudioSendMs: maxOrNull(maxAudioSendValues),
      playbackStalls: maxOrNull(playbackStallsValues),
      dmaLargest: minMaxLatest(dmaLargestValues),
      internalFree: minMaxLatest(internalFreeValues),
      wsStackLeft: minOrNull(wsStackLeftValues),
      audioOverruns: maxOrNull(audioOverrunsValues),
      audioSendErrors: maxOrNull(audioSendErrorsValues),
      framesSent: maxOrNull(framesSentValues),
      framesDropped: maxOrNull(framesDroppedValues),
      videoPreempted: maxOrNull(videoPreemptedValues),
      videoAcks: maxOrNull(videoAcksValues),
      videoAckTimeouts: maxOrNull(videoAckTimeoutsValues),
    },
    v1DuplexQa: {
      turnsStarted,
      played,
      interrupted,
      silent,
      failed,
      uncertain,
      unconfirmed,
      firstMs: {
        count: firstMsValues.length,
        p50: percentile(firstMsValues, 0.5),
        p95: percentile(firstMsValues, 0.95),
        max: maxOrNull(firstMsValues),
      },
      imagesAttached,
      imageAgeMsMax,
      imageAgeOver1000msCount,
    },
    v2BargeIn: {
      bargeInStarts,
      bargeInCloudConfirmed,
      interruptedReceipts,
      interruptedBeforeAudio,
      interruptedAfterAudio,
    },
    v3Weather: {
      weatherCalls,
      weatherOk,
      weatherFailed,
      weatherElapsedP95: percentile(weatherElapsedValues, 0.95),
      weatherRequestIds,
      weatherPlaces: [...weatherPlacesSet],
    },
    v4VisionInspect: {
      inspectCalls,
      inspectOk,
      inspectFailed,
      uniqueImageSequences: imageSequences.size,
      staleSequenceReuses,
    },
  }
}

function elapsedMs(run, now) {
  const start = Number.isFinite(run.start) ? run.start : now
  const end = Math.min(now, Number.isFinite(run.end) ? run.end : now)
  const pauses = Array.isArray(run.pauses) ? run.pauses : []
  const paused = pauses.reduce((sum, p) => {
    if (!Number.isFinite(p?.start)) return sum
    const pEnd = Number.isFinite(p.end) ? p.end : end
    return sum + Math.max(0, Math.min(pEnd, end) - p.start)
  }, 0)
  return Math.max(0, end - start - paused)
}

function tickAt(run, at) {
  return Math.floor(elapsedMs(run, at) / 1000)
}

function trackCoverage(run, track, samples, now) {
  const from = tickAt(run, Number.isFinite(track.from) ? track.from : run.start)
  const endAt = Number.isFinite(track.until) ? track.until : (Number.isFinite(run.end) ? run.end : now)
  const to = Math.max(from, Math.floor(elapsedMs(run, endAt) / 1000))
  const elapsed = to - from
  let visible = 0
  let last = from - 1
  for (const s of samples) {
    if (s.tick < from || s.tick >= to || s.value === 'unknown' || s.tick <= last) continue
    last = s.tick
    visible++
  }
  return { visible, elapsed }
}

function tableExists(db, tableName) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(tableName)
  return Boolean(row)
}

function analyzeRunsSqlite(dbPath, now = Date.now()) {
  if (!existsSync(dbPath)) return { present: false }
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
  try {
    if (!tableExists(db, 'records')) {
      return {
        present: true,
        grant: null,
        origins: { total: 0, byChannel: { voice: 0, feishu: 0 }, feishuNicknameSources: {} },
        agreements: { count: 0, states: {}, totalRevisions: 0, maxRevision: 0, revisions: [] },
        runs: {
          count: 0, states: {}, elapsedSeconds: 0, observedSeconds: 0,
          pausesCount: 0, totalEpisodes: 0,
          trackSamples: { total: 0, yes: 0, no: 0, unknown: 0 },
          visibleCoverageRate: null,
        },
        actions: {
          total: 0, byChannel: { voice: 0, private: 0 },
          byPhase: {}, byResult: {}, privateWithValidOmMessageId: 0,
        },
      }
    }

    const grantRow = db.prepare("SELECT body FROM records WHERE kind='grant' AND id='current'").get()
    let grant = null
    if (grantRow) {
      const g = JSON.parse(String(grantRow.body))
      grant = {
        epoch: Number.isInteger(g.epoch) ? g.epoch : null,
        active: Boolean(g.active),
        observe: Boolean(g.observe),
        share: Boolean(g.share),
        shareTopics: Boolean(g.shareTopics),
        hasOwner: Boolean(g.owner),
        hasChat: Boolean(g.chat),
      }
    }

    // Origins
    const originRows = db.prepare("SELECT body FROM records WHERE kind='origin'").all()
    const originsByChannel = { voice: 0, feishu: 0 }
    const feishuNicknameSources = {}
    for (const row of originRows) {
      const s = JSON.parse(String(row.body))
      const channel = safeToken(s.channel, 'other')
      increment(originsByChannel, channel)
      if (s.channel === 'feishu') {
        const nickSrc = typeof s.nicknameSource === 'string' && s.nicknameSource
          ? safeToken(s.nicknameSource, 'other')
          : 'unspecified'
        increment(feishuNicknameSources, nickSrc)
      }
    }

    // Agreements
    const agreementRows = db.prepare("SELECT body FROM records WHERE kind='agreement'").all()
    const agreementStates = {}
    const agreementRevisions = []
    let totalRevisions = 0
    let maxRevision = 0
    for (const row of agreementRows) {
      const a = JSON.parse(String(row.body))
      increment(agreementStates, safeToken(a.state, 'unknown'))
      const rev = Number.isInteger(a.revision) ? a.revision : 0
      agreementRevisions.push(rev)
      totalRevisions += rev
      if (rev > maxRevision) maxRevision = rev
    }

    // Samples grouped by run+track
    const hasSamples = tableExists(db, 'samples')
    const sampleRows = hasSamples
      ? db.prepare('SELECT run, track, tick, value FROM samples ORDER BY tick ASC').all()
      : []
    const samplesByRunTrack = new Map()
    const trackSamples = { total: 0, yes: 0, no: 0, unknown: 0 }
    for (const s of sampleRows) {
      trackSamples.total++
      if (s.value === 'yes') trackSamples.yes++
      else if (s.value === 'no') trackSamples.no++
      else trackSamples.unknown++
      const key = `${s.run}\u0000${s.track}`
      let list = samplesByRunTrack.get(key)
      if (!list) {
        list = []
        samplesByRunTrack.set(key, list)
      }
      list.push(s)
    }

    // Runs
    const runRows = db.prepare("SELECT body FROM records WHERE kind='run'").all()
    const runStates = {}
    let elapsedSeconds = 0
    let observedSeconds = 0
    let pausesCount = 0
    let totalEpisodes = 0
    let totalTrackVisible = 0
    let totalTrackElapsed = 0
    let tracksCount = 0

    for (const row of runRows) {
      const r = JSON.parse(String(row.body))
      increment(runStates, safeToken(r.state, 'unknown'))
      elapsedSeconds += Math.floor(elapsedMs(r, now) / 1000)
      if (Number.isFinite(r.observedSeconds)) observedSeconds += r.observedSeconds
      if (Array.isArray(r.pauses)) pausesCount += r.pauses.length
      if (Array.isArray(r.tracks)) {
        for (const t of r.tracks) {
          tracksCount++
          if (Array.isArray(t.episodes)) totalEpisodes += t.episodes.length
          const samples = samplesByRunTrack.get(`${r.id}\u0000${t.id}`) ?? []
          const cov = trackCoverage(r, t, samples, now)
          totalTrackVisible += cov.visible
          totalTrackElapsed += cov.elapsed
        }
      }
    }

    const visibleCoverageRate = totalTrackElapsed > 0
      ? Number((totalTrackVisible / totalTrackElapsed).toFixed(4))
      : null

    // Actions
    const actionRows = db.prepare("SELECT body FROM records WHERE kind='action'").all()
    const actionsByChannel = { voice: 0, private: 0 }
    const actionsByPhase = {}
    const actionsByResult = {}
    let privateWithValidOmMessageId = 0

    for (const row of actionRows) {
      const a = JSON.parse(String(row.body))
      const channel = safeToken(a.channel, 'other')
      increment(actionsByChannel, channel)
      increment(actionsByPhase, safeToken(a.phase, 'unknown'))
      if (typeof a.result === 'string' && a.result) {
        increment(actionsByResult, safeToken(a.result, 'other'))
      }
      if (a.channel === 'private' && isValidOmId(a.messageId)) {
        privateWithValidOmMessageId++
      }
    }

    return {
      present: true,
      grant,
      origins: {
        total: originRows.length,
        byChannel: originsByChannel,
        feishuNicknameSources,
      },
      agreements: {
        count: agreementRows.length,
        states: agreementStates,
        totalRevisions,
        maxRevision,
        revisions: agreementRevisions,
      },
      runs: {
        count: runRows.length,
        states: runStates,
        elapsedSeconds,
        observedSeconds,
        pausesCount,
        tracksCount,
        totalEpisodes,
        trackSamples,
        visibleSeconds: totalTrackVisible,
        trackElapsedSeconds: totalTrackElapsed,
        visibleCoverageRate,
      },
      actions: {
        total: actionRows.length,
        byChannel: actionsByChannel,
        byPhase: actionsByPhase,
        byResult: actionsByResult,
        privateWithValidOmMessageId,
      },
    }
  } finally {
    db.close()
  }
}

function describeReceiptStatus(entry) {
  const parts = Array.isArray(entry?.parts) ? entry.parts : []
  if (!parts.length) return 'failed'
  const body = parts.find(p => p?.kind === 'text')
  const complete = parts.every(p => SETTLED_RECEIPT.has(p?.status))
  if (complete) return (body ?? parts[0]).status
  if (parts.some(p => SETTLED_RECEIPT.has(p?.status))) return 'partial'
  if (parts.some(p => p?.status === 'unknown')) return 'unknown'
  return 'failed'
}

function analyzeFeishuReceiptsSqlite(dbPath) {
  if (!existsSync(dbPath)) return { present: false }
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
  try {
    const statusCounts = { sent: 0, read: 0, replied: 0, unknown: 0, partial: 0, failed: 0 }
    let receiptsTotal = 0
    if (tableExists(db, 'receipts')) {
      const rows = db.prepare('SELECT entry FROM receipts').all()
      receiptsTotal = rows.length
      for (const row of rows) {
        try {
          const entry = JSON.parse(String(row.entry))
          const status = describeReceiptStatus(entry)
          increment(statusCounts, status)
        } catch {
          increment(statusCounts, 'failed')
        }
      }
    }

    let storedPlatformOmIdsCount = 0
    if (tableExists(db, 'platform_ids')) {
      const idRows = db.prepare('SELECT message_id FROM platform_ids').all()
      for (const row of idRows) {
        if (isValidOmId(row.message_id)) storedPlatformOmIdsCount++
      }
    }

    return {
      present: true,
      receiptsTotal,
      statusCounts,
      storedPlatformOmIdsCount,
    }
  } finally {
    db.close()
  }
}

function probeTcpPort(host, port, timeoutMs = 200) {
  return new Promise(resolveProbe => {
    let done = false
    const socket = net.createConnection({ host, port })
    const finish = listening => {
      if (done) return
      done = true
      socket.destroy()
      resolveProbe(listening)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export async function buildAcceptanceReport({
  root = DEFAULT_ROOT,
  gatewayLog,
  usbLog,
} = {}) {
  const resolvedRoot = resolve(root)
  const logsDir = join(resolvedRoot, 'logs')

  const gatewayPath = gatewayLog
    ? resolve(gatewayLog)
    : findLatestLog(logsDir, /^gateway-.*\.out$/i)
  if (gatewayLog && !existsSync(gatewayPath)) {
    throw new Error(`Gateway log not found: ${basename(gatewayPath)}`)
  }

  const logReport = analyzeGatewayLog(gatewayPath)
  const hw = logReport.hardwareAndLink
  // A previous USB relay's log can outlive many Wi-Fi gateway restarts.
  // Only auto-discover it for a known USB session. Explicit relay-only
  // reports are still supported when there is no gateway handshake.
  if (hw.transport === 'usb' || (usbLog && hw.transport === null)) {
    const usbPath = usbLog ? resolve(usbLog) : findLatestLog(logsDir, /^usb-.*\.out$/i)
    if (usbLog && !existsSync(usbPath)) throw new Error(`USB log not found: ${basename(usbPath)}`)
    hw.usbMetrics = analyzeUsbLog(usbPath)
  }

  const runsSqlite = analyzeRunsSqlite(join(resolvedRoot, 'runs.sqlite'))
  const feishuReceiptsSqlite = analyzeFeishuReceiptsSqlite(join(resolvedRoot, 'data', 'feishu-receipts.sqlite'))
  const memoRsiPort8795Listening = await probeTcpPort('127.0.0.1', 8795, 200)

  return {
    generatedAt: new Date().toISOString(),
    ...logReport,
    v5ToV9HostAndFeishu: {
      runsSqlite,
      feishuReceiptsSqlite,
    },
    r10ZeroRsi: {
      memoRsiPort8795Listening,
    },
  }
}

function fmtStat(obj) {
  if (!obj) return 'n/a'
  return `min=${obj.min} max=${obj.max} latest=${obj.latest}`
}

function fmtMap(obj) {
  const entries = Object.entries(obj ?? {})
  return entries.length ? entries.map(([k, v]) => `${k}=${v}`).join(', ') : 'none'
}

export function formatTextReport(r) {
  const hw = r.hardwareAndLink
  const v1 = r.v1DuplexQa
  const v2 = r.v2BargeIn
  const v3 = r.v3Weather
  const v4 = r.v4VisionInspect
  const runsDb = r.v5ToV9HostAndFeishu.runsSqlite
  const feishuDb = r.v5ToV9HostAndFeishu.feishuReceiptsSqlite

  const lines = [
    `Kairos Duplex Acceptance Evidence Report (${r.generatedAt})`,
    '',
    '1. Hardware & Link',
    `  gatewayLog=${hw.gatewayLog ?? 'none'} firmware=${hw.firmware ?? 'n/a'} build=${hw.build ?? 'n/a'} transport=${hw.transport ?? 'n/a'}`,
    `  ${hw.transport === 'webrtc' ? 'signalingTls' : 'tls'}=${hw.tls ?? 'n/a'} transportChanges=${hw.transportChanges} (latest transport and build only)`,
    `  display=${hw.display ?? 'n/a'} displayBlocked=${hw.displayBlocked ?? 'n/a'} (count=${hw.displayBlockedCount})`,
    `  autonomousOnSeen=${hw.autonomousOnSeen} autonomousOffSeen=${hw.autonomousOffSeen} continuedAfterOff=${hw.continuedAfterOff}`,
    `  droppedDisconnects=${hw.droppedDisconnects} restartedBoots=${hw.restartedBoots}`,
    `  dmaLargest: ${fmtStat(hw.dmaLargest)} | internalFree: ${fmtStat(hw.internalFree)}`,
    `  wsStackLeftMin=${hw.wsStackLeft ?? 'n/a'} audioOverrunsMax=${hw.audioOverruns ?? 'n/a'} audioSendErrorsMax=${hw.audioSendErrors ?? 'n/a'}`,
    ...(hw.transport === 'wifi' || hw.transport === 'webrtc' ? [
      `  wifiRssiDbm ${fmtStat(hw.wifiRssiDbm)} | maxAudioSendMs=${hw.maxAudioSendMs ?? 'n/a'} playbackStallsMax=${hw.playbackStalls ?? 'n/a'}`,
    ] : []),
    ...(hw.rtcStats ? [
      `  WebRTC gateway peaks: ${RTC_GATEWAY_COUNTERS.map(key => `${key}=${hw.rtcStats[key] ?? 'n/a'}`).join(' ')}`,
      `  WebRTC device peaks: ${RTC_BOARD_COUNTERS.map(key => `${key}=${hw.rtcStats[key] ?? 'n/a'}`).join(' ')}`,
    ] : []),
    `  framesSentMax=${hw.framesSent ?? 'n/a'} framesDroppedMax=${hw.framesDropped ?? 'n/a'} videoPreemptedMax=${hw.videoPreempted ?? 'n/a'}`,
    `  videoAcksMax=${hw.videoAcks ?? 'n/a'} videoAckTimeoutsMax=${hw.videoAckTimeouts ?? 'n/a'}`,
    hw.usbMetrics
      ? `  usbMetrics (${hw.usbMetrics.usbLog}): boardHello=${hw.usbMetrics.boardHelloCount} relayOffline=${hw.usbMetrics.relayOfflineCount} (${fmtMap(hw.usbMetrics.relayOfflineReasons)}) discardedBytes=${hw.usbMetrics.discardedBytes}`
      : hw.transport === 'webrtc' ? '  usbMetrics: not applicable (WebRTC)'
        : hw.transport === 'wifi' ? '  usbMetrics: not applicable (Wi-Fi)' : '  usbMetrics: none',
    '',
    '2. V1 (Duplex Q&A Latency & Continuity)',
    `  turnsStarted=${v1.turnsStarted} played=${v1.played} interrupted=${v1.interrupted} silent=${v1.silent} failed=${v1.failed} uncertain=${v1.uncertain} unconfirmed=${v1.unconfirmed}`,
    `  firstMs: count=${v1.firstMs.count} p50=${v1.firstMs.p50 ?? 'n/a'} p95=${v1.firstMs.p95 ?? 'n/a'} max=${v1.firstMs.max ?? 'n/a'}`,
    `  imagesAttached=${v1.imagesAttached} imageAgeMsMax=${v1.imageAgeMsMax ?? 'n/a'} imageAgeOver1000msCount=${v1.imageAgeOver1000msCount}`,
    '',
    '3. V2 (Barge-In)',
    `  bargeInStarts=${v2.bargeInStarts} bargeInCloudConfirmed=${v2.bargeInCloudConfirmed} interruptedReceipts=${v2.interruptedReceipts}`,
    `  interruptedBeforeAudio=${v2.interruptedBeforeAudio} interruptedAfterAudio=${v2.interruptedAfterAudio}`,
    '',
    '4. V3 (Weather Tool)',
    `  weatherCalls=${v3.weatherCalls} weatherOk=${v3.weatherOk} weatherFailed=${v3.weatherFailed} weatherElapsedP95=${v3.weatherElapsedP95 ?? 'n/a'}`,
    `  weatherRequestIds(${v3.weatherRequestIds.length}): ${v3.weatherRequestIds.length ? v3.weatherRequestIds.join(', ') : 'none'}`,
    `  weatherPlaces(${v3.weatherPlaces.length}): ${v3.weatherPlaces.length ? v3.weatherPlaces.join(', ') : 'none'}`,
    '',
    '5. V4 (Vision / Inspect)',
    `  inspectCalls=${v4.inspectCalls} inspectOk=${v4.inspectOk} inspectFailed=${v4.inspectFailed}`,
    `  uniqueImageSequences=${v4.uniqueImageSequences} staleSequenceReuses=${v4.staleSequenceReuses}`,
    '',
    '6. V5-V9 (Host SQLite & Feishu Receipts)',
  ]

  if (!runsDb.present) {
    lines.push('  runs.sqlite: absent')
  } else {
    const g = runsDb.grant
    lines.push(g
      ? `  grant: epoch=${g.epoch} active=${g.active} observe=${g.observe} share=${g.share} shareTopics=${g.shareTopics} hasOwner=${g.hasOwner} hasChat=${g.hasChat}`
      : '  grant: none')
    lines.push(`  origins: total=${runsDb.origins.total} byChannel=(${fmtMap(runsDb.origins.byChannel)}) feishuNicknameSources=(${fmtMap(runsDb.origins.feishuNicknameSources)})`)
    lines.push(`  agreements: count=${runsDb.agreements.count} states=(${fmtMap(runsDb.agreements.states)}) totalRevisions=${runsDb.agreements.totalRevisions} maxRevision=${runsDb.agreements.maxRevision}`)
    lines.push(`  runs: count=${runsDb.runs.count} states=(${fmtMap(runsDb.runs.states)}) elapsedSeconds=${runsDb.runs.elapsedSeconds} observedSeconds=${runsDb.runs.observedSeconds} pauses=${runsDb.runs.pausesCount} episodes=${runsDb.runs.totalEpisodes}`)
    lines.push(`  trackSamples: total=${runsDb.runs.trackSamples.total} yes=${runsDb.runs.trackSamples.yes} no=${runsDb.runs.trackSamples.no} unknown=${runsDb.runs.trackSamples.unknown} visibleCoverageRate=${runsDb.runs.visibleCoverageRate ?? 'n/a'}`)
    lines.push(`  actions: total=${runsDb.actions.total} byChannel=(${fmtMap(runsDb.actions.byChannel)}) byPhase=(${fmtMap(runsDb.actions.byPhase)}) byResult=(${fmtMap(runsDb.actions.byResult)}) privateWithValidOmMessageId=${runsDb.actions.privateWithValidOmMessageId}`)
  }

  if (!feishuDb.present) {
    lines.push('  feishu-receipts.sqlite: absent')
  } else {
    lines.push(`  feishuReceipts: total=${feishuDb.receiptsTotal} status=(${fmtMap(feishuDb.statusCounts)}) storedPlatformOmIds=${feishuDb.storedPlatformOmIdsCount}`)
  }

  lines.push('')
  lines.push('7. R10 (Zero RSI)')
  lines.push(`  memoRsiPort8795Listening=${r.r10ZeroRsi.memoRsiPort8795Listening}`)

  return lines.join('\n')
}

async function main() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string', default: DEFAULT_ROOT },
      'gateway-log': { type: 'string' },
      'usb-log': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  })

  const report = await buildAcceptanceReport({
    root: values.root,
    gatewayLog: values['gateway-log'],
    usbLog: values['usb-log'],
  })

  if (values.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatTextReport(report))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
