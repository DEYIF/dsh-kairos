import { randomUUID } from 'node:crypto'
import { createOmniRealtimeClient, MAX_FOREGROUND_SECONDS } from './qwen-omni-realtime.mjs'
import { MAX_NARRATION_SECONDS, MAX_NARRATION_TEXT, narrateOmni, narrationStream } from './device-narration.mjs'
import { createDuplexToolRunner, duplexTools, studyManagement } from './duplex-tools.mjs'
import { omniJpeg } from './device-media.mjs'
import { promptText } from './prompt-text.mjs'

/**
 * The playback stream and its playback receipt have a different lifetime from
 * the model response. Link them using the device turn, including on barge-in.
 */
export function createDuplexSession({
  session, config, token, runUrl, harnessUrl, setDisplayStatus, standalone, isCurrent, observationEpoch,
  preempt, play, finishTurn, sendUtterance, trace, archive, readProfile,
}) {
  const vad = session.audioStream ? config.vad ?? 'semantic_vad_ec' : 'manual'
  let closed = false
  let retries = 0
  let reconnect
  let pending
  let local
  let lastFrameMs
  const history = []
  const enabled = () => !closed && isCurrent() && session.autonomous
  const share = context => enabled() && !standalone && observationEpoch() === context.observationEpoch
  const assertActive = context => Boolean(context) && enabled() && session.turnId === context.turnId

  function record(context, fields) {
    if (!archive || !share(context)) return
    try {
      archive(context.observationEpoch, { turnId: context.turnId, at: context.at, ...fields })
    } catch { trace('home.archive.failed') }
  }

  function attach(frame) {
    if (!frame || !assertActive(pending) || frame.time < pending.startedAt || pending.stopped
      || Date.now() - frame.time > 1000 || frame.sequence === pending.frameSequence) return
    // A local noise marker which never became a cloud turn must not leave
    // an image queued against a later, unrelated user question.
    if (client.automatic && !pending.claimed) return
    if (lastFrameMs && frame.time - lastFrameMs < 950 && pending.frameSequence !== undefined) return
    const bytes = omniJpeg(frame.bytes)
    if (!bytes) return
    pending.frameSequence = frame.sequence
    lastFrameMs = frame.time
    const context = pending
    client.attachImage(bytes, archive && (() => record(context, {
      kind: 'question', capturedAt: frame.capturedAt, sequence: frame.sequence, bytes,
    })))
    trace('duplex.image', { turnId: pending.turnId, sequence: frame.sequence,
      capturedAt: frame.capturedAt, ageMs: Date.now() - frame.time, source: frame.timestampSource })
  }

  function start(marker) {
    const duringPlayback = Boolean(marker?.playbackId ||
      [...session.pending.values()].some(entry => entry.kind === 'play' && entry.started))
    setDisplayStatus?.('')
    preempt()
    const stamp = session.media.stamp(marker?.clockMs)
    const startedAt = Math.max(Date.now() - 2000, stamp)
    const turnId = session.epoch + '-' + (marker?.id ?? randomUUID())
    pending = {
      deviceId: session.deviceId, turnId, startedAt, duringPlayback, studyState: activeStudyState,
      at: new Date(startedAt).toISOString(), observationEpoch: observationEpoch(),
    }
    session.turnId = turnId
    session.turnExpiresAt = Date.now() + 75_000
    trace('duplex.start', { turnId, duringPlayback, source: marker ? 'device' : 'cloud', sampleSeq: marker?.sampleSeq,
      streamSeq: marker?.streamSeq, clockMs: marker?.clockMs, preRoll: marker?.preRoll })
    return pending
  }

  function cloudStart() {
    const context = local && !local.claimed && !local.invalid && assertActive(local) ? local : start()
    context.claimed = true
    trace('duplex.cloudSpeech', { turnId: context.turnId, duringPlayback: context.duringPlayback,
      local: Boolean(context.id), delayMs: Date.now() - context.startedAt })
    attach(session.media.latest)
    return context
  }

  function markStopped(context) {
    if (!context) return
    context.stopped = true
    context.endedAt ??= new Date().toISOString()
    setDisplayStatus?.('THINKING...')
  }

  function post(context, text, fields) {
    if (!share(context) || !text) return
    return sendUtterance({
      text: text.slice(0, 1400), requestId: context.turnId, turnId: context.turnId, deviceId: session.deviceId,
      at: context.at, endedAt: context.endedAt, duringPlayback: context.duringPlayback,
      observationEpoch: context.observationEpoch, frontHandled: true, ...fields,
    }, 5000).catch(() => trace('duplex.host.unavailable', { turnId: context.turnId, status: fields.frontStatus }))
  }

  async function consume(turn) {
    const context = turn.context
    if (!assertActive(context)) {
      turn.cancel()
      return
    }
    if (context === pending) pending = undefined
    const { turnId } = context
    // The Host records the real ASR as feedback even if a student requests
    // a forbidden change. Never forward a replacement instruction to it.
    const notified = turn.transcriptPromise.then(text => {
      if (text) record(context, { kind: 'voice', text, playback: 'uncertain' })
      return post(context, text, { frontPending: true })
    })
    let lateStatus
    const abort = new AbortController()
    const foreground = { abort, deliveryId: turnId, realtime: true, requireAutonomous: false }
    session.play = foreground
    abort.signal.addEventListener('abort', () => turn.cancel(), { once: true })
    const spokenUntil = Date.parse(context.endedAt)
    let afterAck = false
    async function playPart(part, index) {
      // Each play finishes its own sender. Barge-in still cancels the entire
      // turn, including any tool request or buffered follow-up.
      const child = new AbortController()
      const cancel = () => child.abort()
      abort.signal.addEventListener('abort', cancel, { once: true })
      try {
        return await play(part.stream, {
          deliveryId: index ? turnId + '-part' + index : turnId, timeoutMs: (MAX_FOREGROUND_SECONDS + 20) * 1000,
          abort: child, isProactive: false, spokenUntil, afterAck, part,
          onLateReceipt: archive && (playback => {
            if (part.next) return
            lateStatus = playback
            record(context, { kind: 'voice', playback })
          }),
        })
      } catch {
        return { status: 'failed' }
      } finally {
        abort.signal.removeEventListener('abort', cancel)
      }
    }
    let result = { status: 'interrupted' }
    let speech = turn.speech
    let boundary
    setDisplayStatus?.('')
    try {
      // Omni may send audio before the ASR or tool call. Hold it for the
      // transcript on a protected turn so even the opening acknowledgment
      // cannot promise a change. Use the same voice and one playback receipt.
      if (profile && !context.studyState) context.studyState = (await profile()).study?.state
      if (context.studyState && studyManagement(await turn.transcriptPromise) && assertActive(context) && !abort.signal.aborted) {
        turn.cancel()
        boundary = promptText('omni-session#student-boundary')
        speech = { stream: narrationStream(boundary, abort.signal, (text, signal) => narrateOmni(config, text, signal)) }
        trace('duplex.studyBoundary', { turnId })
      }
      let index = 0
      for (let part = speech; part; part = part.next) {
        if (!assertActive(context) || abort.signal.aborted) break
        result = await playPart(part, index++)
        if (!part.next) break
        const status = result.status
        if (status === 'interrupted') abort.abort()
        part.receipt.resolve(status)
        trace('duplex.toolAck', { turnId, name: part.toolName, source: 'omni', status, samples: result.samples })
        afterAck ||= status === 'played'
        result = { status: 'interrupted' }
      }
    } finally {
      if (session.play === foreground) session.play = undefined
      if (assertActive(context)) setDisplayStatus?.('')
    }
    let status = result.status
    if (status === 'uncertain' || status === 'timeout' || status === 'offline') status = 'uncertain'
    else if (status !== 'played' && ((!boundary && turn.status === 'cancelled') || !assertActive(context))) status = 'interrupted'
    else if (!boundary && turn.status === 'silent') status = 'silent'
    else if (!['played', 'interrupted', 'uncertain'].includes(status)) status = 'failed'
    if (status !== 'played') turn.cancel()
    finishTurn(turnId, afterAck || status === 'played' || status === 'uncertain')
    trace('duplex.done', { turnId, status, samples: result.samples, bytes: turn.bytes, elapsedMs: Date.now() - context.startedAt })
    const [text, front] = await Promise.all([turn.transcriptPromise, boundary || turn.frontReplyPromise])
    // Partial model output belongs to the archive with its delivery status only.
    // Never promote it into the acknowledged reply or the next turn's context.
    record(context, { kind: 'voice', text, answer: (front || turn.text || '').trim(), playback: lateStatus || status })
    const frontReply = status === 'played' && front ? front.trim().slice(0, 1000) : ''
    if (enabled() && text && frontReply && !context.studyState) {
      history.push({ user: text.slice(0, 240), assistant: frontReply.slice(0, 240) })
      if (history.length > 4) history.shift()
    }
    await notified
    await post(context, text, { frontStatus: status, ...(frontReply && { frontReply }) })
  }

  const toolsFor = studyState => duplexTools({
    inspectEnabled: !config.videoDisabled && Boolean(config.vision),
    harnessEnabled: !standalone && Boolean(harnessUrl),
    controls: !standalone && Boolean(runUrl),
    studyState,
  })
  const normalTools = toolsFor()
  const hasTool = name => normalTools.some(tool => tool.function.name === name)
  let baseInstructions
  let activeInstructions
  let studyVersion, sentStudy, activeStudyState, waitingForUpdate = false, loadEpoch = 0
  const profile = !standalone && readProfile && (async () => {
    try {
      const settings = await readProfile()
      // Older profile readers returned only active guides.
      if (settings?.study && !settings.study.state) return { ...settings, study: { ...settings.study, state: 'live' } }
      if (settings) return settings
    } catch { trace('home.preference.failed') }
    return { study: { state: 'unknown' } }
  })
  function withProfile(settings) {
    const study = settings?.study
    if (study) {
      const mode = study.state === 'waiting' ? 'omni-session#waiting'
        : study.state === 'unknown' ? 'omni-session#unavailable' : 'study#live'
      return [baseInstructions.student, promptText(mode, study)].join('\n')
    }
    if (!settings?.persona && !settings?.text) return baseInstructions.normal
    const data = JSON.stringify({ persona: settings.persona || undefined, style: settings.text || undefined })
    return [baseInstructions.normal, promptText('omni-session#profile', { profile: data })].join('\n')
  }
  const client = createOmniRealtimeClient({
    url: config.url, apiKey: config.apiKey, voice: config.voice, vad,
    silenceDurationMs: config.silenceDurationMs,
    loadInstructions: async () => {
      const epoch = ++loadEpoch
      const [prompt, settings] = await Promise.all([config.loadInstructions?.(), profile && profile()])
      if (epoch !== loadEpoch || closed) return
      const shared = [
        promptText('omni-session#capabilities', { foregroundSeconds: MAX_FOREGROUND_SECONDS, now: new Date().toISOString() }),
        promptText(config.videoDisabled ? 'omni-session#camera-off' : 'omni-session#camera'),
        hasTool('inspect_view') && promptText('omni-session#inspect'),
      ].filter(Boolean).join('\n')
      baseInstructions = {
        normal: [
          prompt || promptText('voice-front'), shared,
          hasTool('ask_harness')
            ? promptText('omni-session#connected', { narrationText: MAX_NARRATION_TEXT, narrationSeconds: MAX_NARRATION_SECONDS })
            : promptText('omni-session#standalone'),
          promptText(hasTool('control_run') ? 'omni-session#controls' : 'omni-session#no-controls'),
          history.length && promptText('omni-session#history', { history: JSON.stringify(history) }),
        ].filter(Boolean).join('\n'),
        student: [promptText('omni-session#student'), shared].join('\n'),
      }
      activeInstructions = withProfile(settings)
      activeStudyState = settings?.study?.state
      sentStudy = settings?.study?.version
      waitingForUpdate = true
      return { instructions: activeInstructions, tools: activeStudyState ? toolsFor(activeStudyState) : normalTools }
    },
    onSessionUpdated: () => {
      studyVersion = sentStudy
      waitingForUpdate = false
    },
    onTrace: trace, idleTimeoutMs: 0, splitToolSpeech: true,
    onSpeechStart: cloudStart, onSpeechStop: markStopped,
    onVoiceTurn: turn => { void consume(turn).catch(() => trace('duplex.consume.failed', { turnId: turn.context?.turnId })) },
    executeTool: (() => {
      const runner = createDuplexToolRunner({
        vision: config.vision, token, runUrl, harnessUrl, trace,
        onInspect: (context, frame) => record(context, {
          kind: 'inspect', capturedAt: frame.capturedAt, sequence: frame.sequence, bytes: frame.bytes,
        }),
        readFrame: async (context, signal) => {
          if (!assertActive(context)) return
          const frame = await session.media.read({ after: context.startedAt, signal })
          if (assertActive(context)) return frame
        },
        canControl: context => share(context) && assertActive(context),
        readStudy: profile && (async () => (await profile()).study),
      })
      return async (name, args, meta) => {
        if (name === 'ask_harness' && !meta.context?.studyState) setDisplayStatus?.('WORKING...')
        else if (name !== 'stay_quiet') setDisplayStatus?.('THINKING...')
        return runner(name, args, meta)
      }
    })(),
    onDisconnect: reason => {
      loadEpoch++
      studyVersion = sentStudy = undefined
      waitingForUpdate = false
      if (!enabled()) return
      if (pending) {
        pending.invalid = true
        finishTurn(pending.turnId)
        pending = undefined
      }
      clearTimeout(reconnect)
      reconnect = setTimeout(prewarm, reason === 'session rotation' ? 0 : Math.min(8000, 250 * 2 ** Math.min(5, retries++))).unref()
    },
  })

  function prewarm() {
    if (enabled()) void client.prewarm().then(() => { retries = 0 }).catch(() => {})
  }

  // Reconnect before the 120-minute provider limit, at a turn boundary.
  const rotate = setInterval(prewarm, 60_000).unref()
  const idle = () => enabled() && client.isConnected && !client.speaking && !session.play && !session.turnId
  const refresh = profile && setInterval(async () => {
    if (!idle() || waitingForUpdate) return
    const base = baseInstructions
    try {
      const settings = await profile()
      if (base !== baseInstructions || !idle()) return
      const next = withProfile(settings)
      const state = settings.study?.state
      const tools = state !== activeStudyState ? toolsFor(state) : undefined
      if ((tools || activeInstructions !== next || studyVersion !== settings.study?.version) && !waitingForUpdate && client.updateInstructions(next, tools)) {
        activeInstructions = next
        activeStudyState = state
        sentStudy = settings?.study?.version
        waitingForUpdate = true
      }
    } catch { trace('home.preference.failed') }
  }, 1000).unref()
  prewarm()
  return {
    client,
    get studyVersion() { return studyVersion },
    attach,
    accepts: id => local?.id === id && local === pending && !local.invalid && !local.stopped,
    start(marker) {
      if (!enabled() || local?.id === marker.id) return
      if (client.automatic && pending?.claimed && !pending.stopped) {
        // A local VAD may split one cloud turn into several markers.
        // Keep the original context which owns the server's item ID.
        local = pending
      } else {
        client.beginSpeech()
        local = start(marker)
      }
      local.id = marker.id
      attach(session.media.latest)
    },
    async end(marker) {
      const context = local
      if (!context || !enabled() || marker.id !== context.id) return
      context.endedAt = new Date().toISOString()
      const cancelled = marker.type === 'speech.cancel' || (marker.status && marker.status !== 'ok')
      if (client.automatic) {
        // Local activity detection controls immediate interruption, the server
        // controls commits. Never create a second reply for the same audio.
        if (!context.claimed) {
          setTimeout(() => {
            if (!context.claimed && context === pending) {
              trace('duplex.unconfirmed', { turnId: context.turnId, duringPlayback: context.duringPlayback })
              context.invalid = true
              pending = undefined
              finishTurn(context.turnId)
            }
          }, 2500).unref()
        }
        return
      }
      if (cancelled || context.invalid) {
        client.cancelSpeech()
        finishTurn(context.turnId)
        return
      }
      if (!config.videoDisabled && context.frameSequence === undefined && session.capabilities.videoStream) {
        attach(await session.media.read({ after: context.startedAt, timeoutMs: 180 }))
      }
      if (!assertActive(context)) return
      markStopped(context)
      try {
        const turn = await client.commitSpeech(undefined, context)
        await consume(turn)
      } catch {
        finishTurn(context.turnId)
        trace('duplex.input.failed', { turnId: context.turnId })
      }
    },
    close() {
      closed = true
      clearTimeout(reconnect)
      clearInterval(rotate)
      clearInterval(refresh)
      history.length = 0
      client.close()
      local = pending = undefined
    },
  }
}
