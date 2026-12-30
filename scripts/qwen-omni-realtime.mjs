import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { WebSocket } from 'ws'
import { promptText } from './prompt-text.mjs'

const DEFAULT_REALTIME_URL = 'wss://maas.qianwenaiapi.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime'
const CONNECT_TIMEOUT_MS = 10_000
const TURN_TIMEOUT_MS = 35_000
export const MAX_FOREGROUND_SECONDS = 90
const DEFAULT_MAX_PCM16K_BYTES = 16_000 * 2 * MAX_FOREGROUND_SECONDS

// Only external notifications need narration. Tool speech belongs to the live conversation.
export function createOmniNarrator({ url, apiKey, voice }) {
  const client = createOmniRealtimeClient({
    url, apiKey, voice,
    loadInstructions: () => promptText('omni-narrator-system'),
  })
  return {
    speak: (text, signal) => client.speakText(promptText('omni-narrator', { text }), signal),
    close: client.close,
  }
}

export function omniRealtimeUrl(baseOrModel, model = 'qwen3.8-omni-flash-realtime') {
  if (typeof baseOrModel === 'string' && baseOrModel.startsWith('ws')) {
    const u = new URL(baseOrModel)
    if (!u.searchParams.has('model') && model) u.searchParams.set('model', model)
    return u.href
  }
  const u = new URL(DEFAULT_REALTIME_URL)
  u.searchParams.set('model', baseOrModel || model)
  return u.href
}

/**
 * Stateful 3:2 linear downsampler from 24 kHz mono PCM16 to 16 kHz mono PCM16.
 * Preserves fractional phase and boundary sample across arbitrary streaming chunk boundaries.
 */
export function downsample24kTo16k(pcm24k, carry = { pos: 0, prevSample: 0, hasPrev: false }) {
  const usableBytes = pcm24k.length - (pcm24k.length % 2)
  const n = usableBytes / 2
  if (n <= 0) return Buffer.alloc(0)

  const readSample = idx => {
    if (idx < 0) return carry.hasPrev ? carry.prevSample : pcm24k.readInt16LE(0)
    return pcm24k.readInt16LE(idx * 2)
  }

  let pos = carry.pos
  const maxOut = Math.ceil((n + 2) / 1.5)
  const out = Buffer.allocUnsafe(maxOut * 2)
  let written = 0

  while (true) {
    const i0 = Math.floor(pos)
    if (i0 >= n) break
    const frac = pos - i0
    if (frac > 0 && i0 + 1 >= n) break

    const s0 = readSample(i0)
    const sample = frac === 0
      ? s0
      : Math.round(s0 * (1 - frac) + readSample(i0 + 1) * frac)
    out.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), written * 2)
    written += 1
    pos += 1.5
  }

  carry.prevSample = pcm24k.readInt16LE((n - 1) * 2)
  carry.hasPrev = true
  carry.pos = pos - n
  return out.subarray(0, written * 2)
}


const MAX_PENDING_PCM = 16_000 * 2 * 4
const ROTATE_MS = 110 * 60_000

function deferred() {
  const result = Promise.withResolvers()
  result.promise.catch(() => {})
  return result
}

function speechPart() {
  const stream = new Readable({ read() {} })
  stream.on('error', () => {})
  return { stream, bytes: 0 }
}

/**
 * One client per foreground device. A turn owns a transcript, a playback stream,
 * and potentially several response IDs (function call followed by an answer).
 * Every socket callback checks the connection it belongs to.
 */
export function createOmniRealtimeClient({
  url = DEFAULT_REALTIME_URL, apiKey, voice = 'Tina',
  idleTimeoutMs = 45_000, connectTimeoutMs = CONNECT_TIMEOUT_MS, turnTimeoutMs = TURN_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_PCM16K_BYTES, loadInstructions, onTrace, splitToolSpeech = false, onSessionUpdated,
  vad = 'manual', silenceDurationMs = 900, tools = [], executeTool, onSpeechStart, onSpeechStop, onVoiceTurn, onDisconnect,
}) {
  if (!apiKey) throw new Error('Omni Realtime API key is missing')
  if (!['manual', 'semantic_vad', 'semantic_vad_ec', 'server_vad'].includes(vad)) throw new Error('Unexpected Omni VAD mode')
  const automatic = vad !== 'manual'
  let closed = false
  let link
  let nextLink = 0
  let active
  let currentInput
  let idleTimer
  const pendingTranscripts = new Map()
  const trace = (event, data = {}) => onTrace?.(event, { connectionEpoch: link?.epoch, ...data })
  const connected = () => Boolean(link?.ready && link.ws.readyState === WebSocket.OPEN)

  function send(type, fields = {}) {
    if (!link || link.ws.readyState !== WebSocket.OPEN) throw new Error('Omni socket unavailable')
    if (link.ws.bufferedAmount > 600_000) throw new Error('Omni socket congested')
    link.ws.send(JSON.stringify({ event_id: randomUUID(), type, ...fields }))
  }

  function armIdleTimer() {
    if (!idleTimeoutMs || closed || !link) return
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (active || currentInput || pendingTranscripts.size) return armIdleTimer()
      trace('omni.idle.sleep', { idleTimeoutMs })
      disconnect('idle')
    }, idleTimeoutMs).unref()
  }

  function settleTranscript(turn, text = '') {
    if (!turn || turn.transcribed) return
    turn.transcribed = true
    clearTimeout(turn.transcriptTimer)
    if (turn.itemId) pendingTranscripts.delete(turn.itemId)
    turn.transcript.resolve(text)
  }

  function finish(turn, status, error) {
    if (!turn || turn.finished) return
    turn.finished = true
    turn.status = status
    if (turn === active) active = undefined
    clearTimeout(turn.timer)
    turn.unlinkAbort?.()
    turn.controller.abort()
    if (status === 'completed' || status === 'silent') {
      turn.front.resolve(turn.text.trim())
      if (!turn.audioStream.destroyed) turn.audioStream.push(null)
    } else {
      turn.front.resolve('')
      if (!turn.audioStream.destroyed) turn.audioStream.destroy(error)
    }
    if (!turn.transcribed) {
      if (turn.itemId && !error && !closed) {
        // A superseded answer can still receive a valid, ID-bound final ASR.
        turn.transcriptTimer = setTimeout(() => settleTranscript(turn), 1600).unref()
      } else settleTranscript(turn)
    }
    armIdleTimer()
  }

  function cancel(turn, why) {
    if (!turn || turn !== active) return
    trace('omni.response.cancel', { reason: why, responseId: turn.responseId })
    // If the server hasn't assigned IDs yet we cannot distinguish a delayed
    // commit / response.created from the next one. Reset just this socket.
    const ambiguous = turn.awaitingCommit || turn.waitingResponse
    if (turn.responseId && connected()) {
      try { send('response.cancel') } catch {}
    }
    finish(turn, 'cancelled')
    if (ambiguous && !automatic) disconnect('unmatched response')
  }

  function disconnect(reason, expected = link) {
    if (!expected || expected !== link) return
    trace('omni.disconnected', { reason })
    const err = new Error('Omni connection ' + reason)
    link = undefined
    clearTimeout(idleTimer)
    clearTimeout(expected.timeout)
    expected.opened.reject(err)
    if (active) finish(active, 'failed', err)
    for (const turn of pendingTranscripts.values()) settleTranscript(turn)
    if (currentInput) currentInput.invalid = true
    currentInput = undefined
    if (expected.ws.readyState === WebSocket.OPEN) expected.ws.close()
    else expected.ws.terminate()
    if (!closed) onDisconnect?.(reason)
  }

  function createTurn(context, signal, itemId, transcript = true) {
    cancel(active, 'next input')
    const turn = {
      context, itemId, transcript: deferred(), front: deferred(), bytes: 0, text: '',
      pendingCalls: [], calls: new Set(), controller: new AbortController(),
      status: 'pending', speech: speechPart(),
      get audioStream() { return this.speech.stream },
      cancel: () => cancel(turn, 'cancelled'),
    }
    active = turn
    turn.transcriptPromise = turn.transcript.promise
    turn.frontReplyPromise = turn.front.promise
    if (itemId) pendingTranscripts.set(itemId, turn)
    if (!transcript) settleTranscript(turn)
    turn.timer = setTimeout(() => {
      if (turn !== active) return
      finish(turn, 'failed', new Error('Omni response timed out'))
      disconnect('response timeout')
    }, turnTimeoutMs).unref()
    if (signal) {
      const abort = () => cancel(turn, 'abort')
      signal.addEventListener('abort', abort, { once: true })
      turn.unlinkAbort = () => signal.removeEventListener('abort', abort)
      if (signal.aborted) abort()
    }
    return turn
  }

  function requestResponse(turn) {
    if (active !== turn) return
    turn.waitingResponse = true
    send('response.create', { response: { modalities: ['text', 'audio'] } })
  }

  function collectCall(turn, call) {
    if (!call.call_id || turn.calls.has(call.call_id)) return
    if (turn.calls.size >= 5) throw new Error('Omni tool limit exceeded')
    turn.calls.add(call.call_id)
    turn.pendingCalls.push(call)
  }

  async function continueWithTools(turn) {
    const calls = turn.pendingCalls.splice(0)
    let silent = calls.some(call => call.name === 'stay_quiet')
    let acknowledgement
    // A spoken message and a function call can share one model response.
    // Drain the message without keeping the ESP32 in playback during a slow
    // request. The next response can already buffer while this one plays.
    if (splitToolSpeech && !silent && turn.speech.bytes) {
      const part = turn.speech
      part.toolName = calls[0].name
      part.receipt = deferred()
      acknowledgement = part.receipt.promise
      turn.speech = part.next = speechPart()
      turn.text = ''
      part.stream.push(null)
    }
    for (const call of calls) {
      if (active !== turn) return
      const started = performance.now()
      let result
      try {
        if (!link.tools.some(tool => tool.function?.name === call.name)) throw new Error('Unknown tool')
        const args = JSON.parse(call.arguments || '{}')
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid tool arguments')
        if (call.name === 'stay_quiet') {
          result = { ok: true }
        } else {
          result = await executeTool(call.name, args, {
            context: turn.context, transcriptPromise: turn.transcriptPromise,
            signal: turn.controller.signal, callId: call.call_id,
          })
        }
      } catch {
        result = { ok: false, error: promptText('omni-tools#tool-failed') }
      }
      if (active !== turn) return
      turn.timer.refresh()
      trace('omni.tool.done', { name: call.name, callId: call.call_id, turnId: turn.context?.turnId,
        spokenBeforeCall: Boolean(acknowledgement), ok: result?.ok === true, elapsedMs: Math.round(performance.now() - started) })
      send('conversation.item.create', {
        item: { type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(result) },
      })
      // A running job has its own completion announcement from HarnessBridge.
      // Suppress only the redundant "please wait" after confirmed playback.
      if (call.name === 'ask_harness' && turn.calls.size === 1 && result?.ok === true
        && result.status === 'running' && acknowledgement && await acknowledgement === 'played') silent = true
    }
    if (silent) finish(turn, 'silent')
    else requestResponse(turn)
  }

  function inputCommitted(event) {
    const itemId = event.item_id
    if (!itemId || link.items.has(itemId)) return
    link.items.add(itemId)
    let turn
    if (automatic) {
      const context = link.speaking?.context ?? onSpeechStart?.(event)
      if (!link.speaking?.stopped) onSpeechStop?.(context)
      link.speaking = undefined
      currentInput = { pending: [], bytes: 0 }
      turn = createTurn(context, undefined, itemId)
      turn.waitingResponse = true
      onVoiceTurn?.(turn)
    } else {
      turn = active
      if (!turn?.awaitingCommit) return
      turn.itemId = itemId
      pendingTranscripts.set(itemId, turn)
      turn.awaitingCommit = false
      requestResponse(turn)
    }
    trace('omni.input.committed', { itemId, turnId: turn.context?.turnId })
  }

  function onEvent(event) {
    armIdleTimer()
    if (event.type === 'session.updated') { onSessionUpdated?.(); return }
    if (event.type === 'input_audio_buffer.speech_started' && automatic) {
      if (link.speaking?.itemId === event.item_id && link.speaking) return
      cancel(active, 'server speech')
      link.speaking = { itemId: event.item_id, context: onSpeechStart?.(event) }
      return
    }
    if (event.type === 'input_audio_buffer.speech_stopped' && automatic) {
      if (link.speaking) {
        link.speaking.stopped = true
        onSpeechStop?.(link.speaking.context)
      }
      return
    }
    if (event.type === 'input_audio_buffer.committed') return inputCommitted(event)
    if (event.type === 'conversation.item.input_audio_transcription.completed'
      || event.type === 'conversation.item.input_audio_transcription.failed') {
      const target = pendingTranscripts.get(event.item_id)
      if (target) settleTranscript(target, typeof event.transcript === 'string' ? event.transcript.trim() : '')
      return
    }
    if (event.type === 'error') {
      if (/no active response|no response to cancel/i.test(String(event.error?.message))) return
      trace('omni.error', { code: String(event.error?.code || 'unknown').slice(0, 80) })
      return disconnect('provider error')
    }
    const turn = active
    const responseId = event.response_id ?? event.response?.id
    if (!turn || !responseId) return
    if (event.type === 'response.created') {
      if (!turn.waitingResponse || link.responses.has(responseId)) return
      link.responses.add(responseId)
      turn.waitingResponse = false
      turn.responseId = responseId
      turn.carry = { pos: 0, prevSample: 0, hasPrev: false }
      trace('omni.response.created', { responseId, itemId: turn.itemId, turnId: turn.context?.turnId })
      return
    }
    if (turn.responseId !== responseId) return
    switch (event.type) {
      case 'response.audio_transcript.delta':
      case 'response.text.delta':
        if (typeof event.delta === 'string') turn.text += event.delta
        break
      case 'response.audio_transcript.done':
        if (typeof event.transcript === 'string' && event.transcript.trim()) turn.text = event.transcript
        break
      case 'response.audio.delta': {
        if (!event.delta || turn.pendingCalls.length) return
        const pcm = downsample24kTo16k(Buffer.from(event.delta, 'base64'), turn.carry)
        if (!pcm.length) return
        // The watchdog bounds silence, not the length of a healthy audio stream.
        turn.timer.refresh()
        turn.bytes += pcm.length
        turn.speech.bytes += pcm.length
        if (turn.bytes > maxBytes) throw new Error('Omni response too long')
        if (!turn.audioStream.destroyed) turn.audioStream.push(pcm)
        break
      }
      case 'response.function_call_arguments.done':
        collectCall(turn, event)
        break
      case 'response.done': {
        turn.responseId = undefined
        const status = event.response?.status
        if (status === 'cancelled') return finish(turn, 'cancelled')
        if (status && status !== 'completed') return finish(turn, 'failed', new Error('Incomplete Omni response'))
        for (const item of event.response?.output ?? []) {
          if (item.type === 'function_call') collectCall(turn, item)
        }
        if (turn.pendingCalls.length) {
          void continueWithTools(turn).catch(error => {
            if (active === turn) finish(turn, 'failed', error)
          })
        } else finish(turn, turn.speech.bytes ? 'completed' : 'silent')
        break
      }
    }
  }

  function flushImage() {
    const input = currentInput
    if (!input?.image || !input.sent || !connected()) return
    const { jpeg, onSent } = input.image
    send('input_image_buffer.append', { image: jpeg.toString('base64') })
    trace('omni.image.attached', { bytes: jpeg.length })
    input.image = undefined
    onSent?.()
  }

  function upload(pcm) {
    send('input_audio_buffer.append', { audio: pcm.toString('base64') })
    currentInput.sent = true
    flushImage()
  }

  async function configure(owner) {
    const settings = await loadInstructions?.()
    if (link !== owner) return
    const instructions = (typeof settings === 'string' ? settings : settings?.instructions)?.trim()
    owner.tools = settings?.tools ?? tools
    send('session.update', {
      session: {
        modalities: ['text', 'audio'], voice,
        input_audio_format: 'pcm16', output_audio_format: 'pcm16',
        input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
        ...(instructions && { instructions }),
        ...(owner.tools.length && { tools: owner.tools }),
        turn_detection: automatic ? { type: vad, silence_duration_ms: silenceDurationMs } : null,
      },
    })
  }

  function ensureConnected() {
    if (closed) return Promise.reject(new Error('Omni client closed'))
    if (link?.ready && Date.now() - link.startedAt >= ROTATE_MS && !active && !link.speaking && (automatic || !currentInput)) {
      disconnect('session rotation')
    }
    if (link) return link.opened.promise
    const ws = new WebSocket(url, {
      headers: { Authorization: 'Bearer ' + apiKey }, handshakeTimeout: connectTimeoutMs, perMessageDeflate: false,
    })
    const owner = link = {
      ws, epoch: ++nextLink, opened: deferred(), startedAt: Date.now(), items: new Set(), responses: new Set(),
    }
    owner.timeout = setTimeout(() => disconnect('connect timeout', owner), connectTimeoutMs).unref()
    ws.on('error', () => disconnect('socket error', owner))
    ws.on('close', () => disconnect('closed', owner))
    ws.on('message', payload => {
      if (link !== owner) return
      try {
        const event = JSON.parse(payload.toString('utf8'))
        if (owner.ready) return onEvent(event)
        if (event.type === 'session.created') {
          owner.model = event.session?.model
          void configure(owner).catch(() => disconnect('configuration failed', owner))
        } else if (event.type === 'session.updated') {
          owner.ready = true
          onSessionUpdated?.()
          clearTimeout(owner.timeout)
          if (currentInput && !currentInput.invalid) {
            for (const pcm of currentInput.pending.splice(0)) upload(pcm)
            currentInput.bytes = 0
          }
          trace('omni.connected', { model: owner.model, vad, voice })
          armIdleTimer()
          owner.opened.resolve()
        } else if (event.type === 'error') {
          trace('omni.rejected', { code: String(event.error?.code || 'unknown').slice(0, 80) })
          disconnect('session rejected', owner)
        }
      } catch {
        disconnect('invalid response', owner)
      }
    })
    return owner.opened.promise
  }

  return {
    get isConnected() { return connected() },
    get model() { return link?.model },
    get automatic() { return automatic },
    get vad() { return vad },
    get speaking() { return Boolean(link?.speaking) },
    prewarm: ensureConnected,
    updateInstructions(instructions, nextTools) {
      if (!connected() || active || link.speaking || pendingTranscripts.size || (!automatic && currentInput)) return false
      send('session.update', { session: { instructions, ...(nextTools && { tools: nextTools }) } })
      if (nextTools) link.tools = nextTools
      return true
    },
    interrupt() { cancel(active, 'local barge in') },

    beginSpeech() {
      cancel(active, 'next speech')
      if (automatic) return
      if (currentInput) disconnect('superseded input')
      if (link && Date.now() - link.startedAt >= ROTATE_MS) disconnect('session rotation')
      currentInput = { pending: [], bytes: 0 }
      void ensureConnected().catch(() => {})
    },

    attachImage(jpeg, onSent) {
      if (!Buffer.isBuffer(jpeg) || !jpeg.length || jpeg.length > 190_000 || closed) return
      if (automatic) currentInput ??= { pending: [], bytes: 0 }
      if (!currentInput || currentInput.invalid) return
      currentInput.image = { jpeg, onSent }
      try { flushImage() } catch { disconnect('image upload failed') }
    },

    appendAudio(pcm) {
      if (!Buffer.isBuffer(pcm) || !pcm.length || closed) return
      if (automatic) currentInput ??= { pending: [], bytes: 0 }
      if (!currentInput || currentInput.invalid) return
      if (connected()) {
        try { upload(pcm) } catch { disconnect('audio upload failed') }
      } else if (link && currentInput.bytes + pcm.length <= MAX_PENDING_PCM) {
        currentInput.pending.push(Buffer.from(pcm))
        currentInput.bytes += pcm.length
      } else if (link) {
        disconnect('audio backlog')
      }
    },

    cancelSpeech() {
      if (automatic) return
      // Closing is the only documented way to also discard an uncommitted image.
      if (currentInput?.sent) disconnect('input discarded')
      currentInput = undefined
    },

    async commitSpeech(signal, context) {
      const input = currentInput
      if (automatic || !input) throw new Error('No manual input pending')
      await ensureConnected()
      signal?.throwIfAborted()
      if (currentInput !== input || input.invalid || !input.sent) throw new Error('Incomplete manual input')
      flushImage()
      currentInput = undefined
      const turn = createTurn(context, signal)
      turn.awaitingCommit = true
      try { send('input_audio_buffer.commit') } catch { disconnect('commit failed') }
      return turn
    },

    // Only used on an isolated, short-lived connection. Never inject notification text into the user session.
    async speakText(text, signal) {
      await ensureConnected()
      signal?.throwIfAborted()
      const turn = createTurn(undefined, signal, undefined, false)
      send('conversation.item.create', {
        item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      })
      requestResponse(turn)
      return turn
    },

    close() {
      closed = true
      disconnect('client closed')
      clearTimeout(idleTimer)
    },
  }
}
