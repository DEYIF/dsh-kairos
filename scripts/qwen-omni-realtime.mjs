import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { WebSocket } from 'ws'

const DEFAULT_REALTIME_URL = 'wss://maas.qianwenaiapi.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime'
const CONNECT_TIMEOUT_MS = 10_000
const TURN_TIMEOUT_MS = 35_000
const DEFAULT_MAX_PCM16K_BYTES = 16_000 * 2 * 90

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

/**
 * Lazy-connecting client for Qwen3.8-Omni-Flash-Realtime over WebSocket.
 * - Disconnects after `idleTimeoutMs` (default 45s) with zero idle cost.
 * - Supports full-duplex streaming input (`beginSpeech` / `appendAudio` / `commitSpeech`)
 *   and single-utterance playback synthesis (`speakText`) using the same voice.
 */
export function createOmniRealtimeClient({
  url = DEFAULT_REALTIME_URL,
  apiKey,
  voice = 'Tina',
  idleTimeoutMs = 45_000,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  turnTimeoutMs = TURN_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_PCM16K_BYTES,
  loadInstructions,
  onTrace,
}) {
  if (!apiKey) throw new Error('Omni Realtime API key is missing')

  let socket
  let connectingPromise
  let ready = false
  let closed = false
  let lastInstructions = ''
  let idleTimer
  let activeResponse
  let pendingAudioChunks = []
  let speechActive = false
  let hasSentAudioInTurn = false
  let pendingImageBase64

  function trace(event, data = {}) {
    onTrace?.(event, data)
  }

  function flushPendingImage() {
    if (!pendingImageBase64 || !speechActive || !hasSentAudioInTurn || !ready || socket?.readyState !== WebSocket.OPEN) return
    const image = pendingImageBase64
    pendingImageBase64 = undefined
    try {
      sendJson('input_image_buffer.append', { image })
      trace('omni.image.attached', { bytes: Math.floor(image.length * 3 / 4) })
    } catch {
      // ignore non-critical frame attach errors
    }
  }

  function armIdleTimer() {
    clearTimeout(idleTimer)
    if (closed || !socket) return
    idleTimer = setTimeout(() => {
      if (activeResponse || speechActive) {
        armIdleTimer()
        return
      }
      trace('omni.idle.sleep', { idleTimeoutMs })
      disconnect('idle timeout')
    }, idleTimeoutMs).unref()
  }

  function disconnect(reason = 'closed') {
    clearTimeout(idleTimer)
    idleTimer = undefined
    ready = false
    const current = socket
    socket = undefined
    connectingPromise = undefined
    if (activeResponse) {
      activeResponse.fail(new Error(`Omni connection ${reason}`))
      activeResponse = undefined
    }
    if (current) {
      try {
        if (current.readyState === WebSocket.OPEN) current.close()
        else current.terminate()
      } catch {
        // ignore close errors
      }
    }
  }

  function sendJson(type, fields = {}) {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('Omni WebSocket is not open')
    }
    socket.send(JSON.stringify({ event_id: randomUUID(), type, ...fields }))
  }

  function cancelActiveResponse(reason = 'interrupted') {
    const prev = activeResponse
    if (!prev) return
    activeResponse = undefined
    prev.cancel(reason)
    if (ready && socket?.readyState === WebSocket.OPEN) {
      try {
        sendJson('response.cancel')
      } catch {
        // ignore
      }
    }
  }

  function attachResponseHandlers(resp) {
    let responseDone = false
    let transcriptDone = !resp.expectsInputTranscript
    const timer = setTimeout(() => {
      resp.fail(new Error('Omni response timed out'))
    }, turnTimeoutMs).unref()

    const cleanup = () => {
      clearTimeout(timer)
      if (activeResponse === resp) activeResponse = undefined
      armIdleTimer()
    }

    const maybeFinishTranscript = () => {
      if (transcriptDone && !resp.transcriptSettled) {
        resp.transcriptSettled = true
        resp.resolveTranscript(resp.userTranscript)
      }
    }

    resp.onEvent = event => {
      armIdleTimer()
      switch (event.type) {
        case 'conversation.item.input_audio_transcription.completed':
          resp.userTranscript = typeof event.transcript === 'string' ? event.transcript.trim() : ''
          transcriptDone = true
          maybeFinishTranscript()
          break
        case 'conversation.item.input_audio_transcription.failed':
          transcriptDone = true
          maybeFinishTranscript()
          break
        case 'response.audio_transcript.delta':
        case 'response.text.delta':
          if (typeof event.delta === 'string') resp.frontText += event.delta
          break
        case 'response.audio_transcript.done':
          if (typeof event.transcript === 'string' && event.transcript.trim()) {
            resp.frontText = event.transcript
          }
          break
        case 'response.audio.delta': {
          if (typeof event.delta !== 'string' || !event.delta) break
          const pcm24k = Buffer.from(event.delta, 'base64')
          const pcm16k = downsample24kTo16k(pcm24k, resp.resampleCarry)
          if (pcm16k.length === 0) break
          resp.bytes += pcm16k.length
          if (resp.bytes > maxBytes) {
            resp.fail(new Error('Omni response audio exceeded maxBytes'))
            return
          }
          if (!resp.audioStream.destroyed) resp.audioStream.push(pcm16k)
          break
        }
        case 'response.done':
          responseDone = true
          transcriptDone = true
          maybeFinishTranscript()
          if (!resp.frontSettled) {
            resp.frontSettled = true
            resp.resolveFront(resp.frontText.trim())
          }
          if (event.response?.status && event.response.status !== 'completed' && event.response.status !== 'cancelled') {
            resp.fail(new Error(`Omni response ended with status=${event.response.status}`))
            return
          }
          cleanup()
          if (!resp.audioStream.destroyed) resp.audioStream.push(null)
          break
        case 'error': {
          const msg = event.error?.message || JSON.stringify(event.error || 'Omni error')
          // Ignore harmless cancellation errors when no response is in flight
          if (String(msg).toLowerCase().includes('no active response') || responseDone) break
          resp.fail(new Error(`Omni error: ${msg}`))
          break
        }
      }
    }

    resp.fail = err => {
      cleanup()
      if (!resp.transcriptSettled) {
        resp.transcriptSettled = true
        resp.rejectTranscript(err)
      }
      if (!resp.frontSettled) {
        resp.frontSettled = true
        resp.rejectFront(err)
      }
      if (!resp.audioStream.destroyed) resp.audioStream.destroy(err)
    }

    resp.cancel = () => {
      cleanup()
      if (!resp.transcriptSettled) {
        resp.transcriptSettled = true
        resp.resolveTranscript(resp.userTranscript)
      }
      if (!resp.frontSettled) {
        resp.frontSettled = true
        resp.resolveFront(resp.frontText.trim())
      }
      if (!resp.audioStream.destroyed) resp.audioStream.destroy()
    }
  }

  function createResponseHandle(expectsInputTranscript, signal) {
    let resolveTranscript, rejectTranscript
    let resolveFront, rejectFront
    const transcriptPromise = new Promise((res, rej) => { resolveTranscript = res; rejectTranscript = rej })
    const frontReplyPromise = new Promise((res, rej) => { resolveFront = res; rejectFront = rej })
    // Prevent unhandled rejection crashes when callers only await audioStream.
    transcriptPromise.catch(() => {})
    frontReplyPromise.catch(() => {})

    const audioStream = new Readable({
      signal,
      highWaterMark: 16_000 * 2,
      read() {},
      destroy(error, cb) {
        if (error && activeResponse === resp) {
          cancelActiveResponse(error.message)
        }
        cb(error)
      },
    })
    audioStream.on('error', () => {})

    const resp = {
      expectsInputTranscript,
      audioStream,
      transcriptPromise,
      frontReplyPromise,
      resolveTranscript,
      rejectTranscript,
      resolveFront,
      rejectFront,
      transcriptSettled: false,
      frontSettled: false,
      userTranscript: '',
      frontText: '',
      bytes: 0,
      resampleCarry: { pos: 0, prevSample: 0, hasPrev: false },
      onEvent() {},
      fail() {},
      cancel() {},
    }
    attachResponseHandlers(resp)
    return resp
  }

  async function ensureConnected() {
    if (closed) throw new Error('Omni client is closed')
    const instructions = (await loadInstructions?.().catch(() => '')) || ''
    if (ready && socket?.readyState === WebSocket.OPEN) {
      armIdleTimer()
      if (instructions !== lastInstructions && !speechActive && !activeResponse) {
        lastInstructions = instructions
        try {
          sendJson('session.update', { session: { instructions } })
        } catch {
          // ignore non-critical instruction refresh error
        }
      }
      return
    }
    if (connectingPromise) return connectingPromise

    connectingPromise = new Promise((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        handshakeTimeout: connectTimeoutMs,
        perMessageDeflate: false,
      })
      socket = ws
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        disconnect('connect timeout')
        reject(new Error('Omni Realtime connection timed out'))
      }, connectTimeoutMs).unref()

      const finishOk = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ready = true
        connectingPromise = undefined
        armIdleTimer()
        if (pendingAudioChunks.length > 0) {
          const queued = pendingAudioChunks.splice(0)
          for (const chunk of queued) {
            try {
              sendJson('input_audio_buffer.append', { audio: chunk.toString('base64') })
              hasSentAudioInTurn = true
            } catch {
              break
            }
          }
          flushPendingImage()
        }
        trace('omni.connected', { voice })
        resolve()
      }

      const finishErr = err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        disconnect('connect error')
        reject(err)
      }

      ws.on('open', () => {
        lastInstructions = instructions
        try {
          ws.send(JSON.stringify({
            event_id: randomUUID(),
            type: 'session.update',
            session: {
              modalities: ['text', 'audio'],
              voice,
              input_audio_format: 'pcm16',
              output_audio_format: 'pcm16',
              input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
              ...(instructions ? { instructions } : {}),
              turn_detection: null,
            },
          }))
        } catch (err) {
          finishErr(err instanceof Error ? err : new Error(String(err)))
        }
      })

      ws.on('message', payload => {
        let event
        try {
          event = JSON.parse(payload.toString('utf8'))
        } catch {
          return
        }
        if (!settled) {
          if (event.type === 'session.updated') {
            finishOk()
            return
          }
          if (event.type === 'error') {
            finishErr(new Error(event.error?.message || 'Omni session rejected'))
            return
          }
          return
        }
        if (activeResponse) {
          activeResponse.onEvent(event)
        }
      })

      ws.on('error', err => {
        if (!settled) finishErr(err instanceof Error ? err : new Error(String(err)))
        else disconnect('socket error')
      })

      ws.on('close', () => {
        if (!settled) finishErr(new Error('Omni socket closed before ready'))
        else if (socket === ws) disconnect('socket closed')
      })
    })
    return connectingPromise
  }

  return {
    get isConnected() {
      return ready && socket?.readyState === WebSocket.OPEN
    },

    beginSpeech() {
      speechActive = true
      hasSentAudioInTurn = false
      pendingImageBase64 = undefined
      pendingAudioChunks = []
      cancelActiveResponse('barge_in')
      if (ready && socket?.readyState === WebSocket.OPEN) {
        armIdleTimer()
        try {
          sendJson('input_audio_buffer.clear')
        } catch {
          // ignore
        }
      } else {
        void ensureConnected().catch(() => {})
      }
    },

    attachImage(jpegBuffer) {
      if (!speechActive || !Buffer.isBuffer(jpegBuffer) || jpegBuffer.length === 0 || jpegBuffer.length > 190_000) return
      pendingImageBase64 = jpegBuffer.toString('base64')
      flushPendingImage()
    },

    appendAudio(pcm16k) {
      if (!speechActive || !Buffer.isBuffer(pcm16k) || pcm16k.length === 0) return
      if (ready && socket?.readyState === WebSocket.OPEN) {
        armIdleTimer()
        try {
          sendJson('input_audio_buffer.append', { audio: pcm16k.toString('base64') })
          hasSentAudioInTurn = true
          flushPendingImage()
        } catch {
          // ignore; fallback WAV handles offline turn
        }
        return
      }
      if (pendingAudioChunks.length < 150) {
        pendingAudioChunks.push(Buffer.from(pcm16k))
      }
    },

    cancelSpeech() {
      speechActive = false
      hasSentAudioInTurn = false
      pendingImageBase64 = undefined
      pendingAudioChunks = []
      if (ready && socket?.readyState === WebSocket.OPEN) {
        try {
          sendJson('input_audio_buffer.clear')
        } catch {
          // ignore
        }
      }
    },

    async commitSpeech(signal) {
      await ensureConnected()
      flushPendingImage()
      speechActive = false
      hasSentAudioInTurn = false
      pendingImageBase64 = undefined
      cancelActiveResponse('superseded')
      const resp = createResponseHandle(true, signal)
      activeResponse = resp
      try {
        sendJson('input_audio_buffer.commit')
        sendJson('response.create', { response: { modalities: ['text', 'audio'] } })
        armIdleTimer()
      } catch (err) {
        resp.fail(err instanceof Error ? err : new Error(String(err)))
        throw err
      }
      return {
        audioStream: resp.audioStream,
        transcriptPromise: resp.transcriptPromise,
        frontReplyPromise: resp.frontReplyPromise,
        cancel: () => cancelActiveResponse('cancelled'),
      }
    },

    async speakText(text, signal) {
      await ensureConnected()
      cancelActiveResponse('proactive_speak')
      const resp = createResponseHandle(false, signal)
      activeResponse = resp
      try {
        sendJson('conversation.item.create', {
          item: {
            type: 'message',
            role: 'user',
            content: [{
              type: 'input_text',
              text: `请直接用自然简短的中文口语播报以下通知内容，不要添加多余寒暄或额外内容：\n${text}`,
            }],
          },
        })
        sendJson('response.create', { response: { modalities: ['text', 'audio'] } })
        armIdleTimer()
      } catch (err) {
        resp.fail(err instanceof Error ? err : new Error(String(err)))
        throw err
      }
      return {
        audioStream: resp.audioStream,
        cancel: () => cancelActiveResponse('cancelled'),
      }
    },

    close() {
      closed = true
      speechActive = false
      hasSentAudioInTurn = false
      pendingImageBase64 = undefined
      pendingAudioChunks = []
      disconnect('closed')
    },
  }
}
