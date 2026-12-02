import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { WebSocket } from 'ws'

const endpoints = {
  beijing: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
  singapore: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
  qianwen: 'wss://maas.qianwenaiapi.com/api-ws/v1/realtime',
}
const idleTimeoutMs = 8000

export function qwenTtsUrl(region) {
  const endpoint = endpoints[region]
  if (typeof endpoint !== 'string') throw new Error('Qwen TTS endpoint must be beijing, singapore or qianwen')
  const url = new URL(endpoint)
  url.searchParams.set('model', 'qwen3-tts-flash-realtime')
  return url.href
}

export function qwenRealtimeTts(text, { url, apiKey, voice = 'Cherry' }, { signal, sampleRate, maxBytes, onComplete }) {
  if (!apiKey) throw new Error('KAIROS_TTS_API_KEY is missing')
  signal.throwIfAborted()
  const socket = new WebSocket(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
    handshakeTimeout: idleTimeoutMs, maxPayload: 128 * 1024, perMessageDeflate: false,
  })
  let timer
  let deadline
  let bytes = 0
  let phase = 'configuring'
  const audio = new Readable({
    signal,
    // Backpressure allows the gateway to consume audio at the board's playback rate.
    highWaterMark: sampleRate * 2,
    read() { socket.resume() },
    destroy(error, callback) {
      clearTimeout(timer)
      clearTimeout(deadline)
      if (phase === 'complete') {
        socket.resume()
        socket.close()
      }
      else socket.terminate()
      callback(error)
    },
  })
  // The consumer uses iteration and also checks .errored just before starting board playback.
  audio.on('error', () => {})

  const armTimeout = () => {
    clearTimeout(timer)
    timer = setTimeout(() => audio.destroy(new Error('Qwen TTS timed out')), idleTimeoutMs).unref()
  }
  const send = (type, fields) => socket.send(JSON.stringify({ event_id: randomUUID(), type, ...fields }), error => {
    if (error) audio.destroy(new Error('Qwen TTS request failed'))
  })

  armTimeout()
  deadline = setTimeout(() => audio.destroy(new Error('Qwen TTS synthesis deadline exceeded')), 35_000).unref()
  socket.once('open', () => send('session.update', {
    session: { voice, mode: 'commit', response_format: 'pcm', sample_rate: sampleRate },
  }))
  socket.on('error', () => audio.destroy(new Error('Qwen TTS connection failed')))
  socket.once('close', () => {
    if (phase !== 'complete') audio.destroy(new Error('Qwen TTS disconnected before synthesis completed'))
  })
  socket.on('message', (payload, isBinary) => {
    if (audio.destroyed || phase === 'complete') return
    try {
      if (isBinary) throw new Error('Qwen TTS sent an unexpected binary event')
      let event
      try { event = JSON.parse(payload.toString('utf8')) } catch { throw new Error('Qwen TTS sent invalid JSON') }
      if (!event || typeof event.type !== 'string') throw new Error('Qwen TTS sent an invalid event')
      switch (event.type) {
        case 'error':
          throw new Error('Qwen TTS rejected the request')
        case 'session.updated':
          if (phase !== 'configuring' || event.session?.response_format !== 'pcm'
            || event.session.sample_rate !== sampleRate) {
            throw new Error('Qwen TTS did not confirm the requested PCM format')
          }
          phase = 'synthesizing'
          send('input_text_buffer.append', { text })
          send('input_text_buffer.commit')
          armTimeout()
          break
        case 'response.audio.delta': {
          if (phase !== 'synthesizing' || typeof event.delta !== 'string'
            || !/^[A-Za-z0-9+/]+={0,2}$/.test(event.delta) || event.delta.length % 4 !== 0) {
            throw new Error('Qwen TTS sent invalid PCM')
          }
          const chunk = Buffer.from(event.delta, 'base64')
          bytes += chunk.length
          if (bytes > maxBytes) throw new Error('Qwen TTS audio exceeds the playback limit')
          if (!audio.push(chunk)) socket.pause()
          armTimeout()
          break
        }
        case 'response.done':
          if (phase !== 'synthesizing' || event.response?.status !== 'completed' || bytes === 0 || bytes % 2) {
            throw new Error('Qwen TTS synthesis did not complete with valid PCM')
          }
          phase = 'finishing'
          send('session.finish')
          armTimeout()
          break
        case 'session.finished':
          if (phase !== 'finishing') throw new Error('Qwen TTS session ended before the response completed')
          phase = 'complete'
          clearTimeout(timer)
          clearTimeout(deadline)
          onComplete()
          audio.push(null)
          socket.close()
          break
      }
    } catch (error) {
      audio.destroy(error)
    }
  })
  return audio
}
