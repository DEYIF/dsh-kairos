import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

const chunkBytes = 3200
const pcmBytesPerSecond = 32000
const asrModel = 'qwen-audio-3.1-asr-flash-streaming'
const omniModel = 'qwen3.8-omni-flash-realtime'

function connect(endpoint, key, signal) {
  const socket = new WebSocket(endpoint, { headers: { Authorization: 'Bearer ' + key }, signal })
  const pending = []
  let waiter
  let failure
  const send = value => socket.send(JSON.stringify(value))
  socket.on('message', wire => {
    try {
      pending.push(JSON.parse(wire.toString()))
      waiter?.resolve()
    } catch {
      failure = new Error('Replay provider sent invalid JSON')
      waiter?.reject(failure)
    }
  })
  const fail = () => {
    failure ??= new Error('Replay provider closed the connection')
    waiter?.reject(failure)
  }
  socket.on('error', fail)
  socket.on('close', fail)
  async function next() {
    while (pending.length === 0) {
      if (failure !== undefined) throw failure
      waiter = Promise.withResolvers()
      await waiter.promise
      waiter = undefined
    }
    return pending.shift()
  }
  const opened = new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  return { send, binary: bytes => socket.send(bytes), opened, next, close: () => socket.close() }
}

function captureTime(startedAt, offset) {
  return new Date(Date.parse(startedAt) + offset).toISOString()
}

function validateCapture(pcm, startedAt) {
  if (!Buffer.isBuffer(pcm) || pcm.length === 0 || pcm.length % 2 !== 0 || !Number.isFinite(Date.parse(startedAt))) {
    throw new Error('Replay requires timestamped 16 kHz 16-bit mono PCM')
  }
}

export async function transcribeReplayAudio({ endpoint, key, pcm, startedAt, signal = AbortSignal.timeout(30_000), paced = false }) {
  validateCapture(pcm, startedAt)
  const connection = connect(endpoint, key, signal)
  const taskId = randomUUID()
  const header = action => ({ action, task_id: taskId, streaming: 'duplex' })
  const sentences = new Map()
  const started = performance.now()
  try {
    await connection.opened
    connection.send({ header: header('run-task'), payload: {
      task_group: 'audio', task: 'asr', function: 'recognition', model: asrModel, input: {},
      parameters: { format: 'pcm', sample_rate: 16000 },
    } })
    if ((await connection.next()).header?.event !== 'task-started') throw new Error('ASR did not start the replay task')
    for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
      signal.throwIfAborted()
      connection.binary(pcm.subarray(offset, offset + chunkBytes))
      if (paced) await delay(100, undefined, { signal })
    }
    connection.send({ header: header('finish-task'), payload: { input: {} } })
    for (;;) {
      const result = await connection.next()
      if (result.header?.task_id !== taskId) continue
      switch (result.header.event) {
        case 'task-failed':
          throw new Error('ASR did not complete the replay task')
        case 'task-finished':
          return { model: asrModel, sentences: [...sentences.values()], usage: result.payload?.usage,
            elapsedMs: Math.round(performance.now() - started) }
        case 'result-generated': {
          const sentence = result.payload?.output?.sentence
          if (sentence?.sentence_end === true && !sentence.heartbeat && typeof sentence.text === 'string'
            && Number.isFinite(sentence.begin_time) && Number.isFinite(sentence.end_time)) {
            sentences.set(sentence.sentence_id, {
              text: sentence.text, startedAt: captureTime(startedAt, sentence.begin_time),
              endedAt: captureTime(startedAt, sentence.end_time),
            })
          }
          break
        }
      }
    }
  } finally {
    connection.close()
  }
}

export async function replayOmniObservation({ endpoint, key, pcm, startedAt, prompt, frames,
  signal = AbortSignal.timeout(30_000), paced = false }) {
  validateCapture(pcm, startedAt)
  const startTime = Date.parse(startedAt)
  const timeline = frames.map(frame => ({ ...frame, offset: Date.parse(frame.time) - startTime }))
    .sort((a, b) => a.offset - b.offset)
  if (timeline.some(frame => !Number.isFinite(frame.offset) || !Buffer.isBuffer(frame.jpeg)
    || frame.jpeg[0] !== 255 || frame.jpeg[1] !== 216)) throw new Error('Replay requires timestamped JPEG frames')
  const url = new URL(endpoint)
  url.searchParams.set('model', omniModel)
  const connection = connect(url, key, signal)
  const started = performance.now()
  const send = (type, body = {}) => connection.send({ type, event_id: randomUUID(), ...body })
  async function next() {
    const event = await connection.next()
    if (event.type === 'error') {
      const code = event.error?.code
      throw new Error(typeof code === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(code) ? 'Omni replay failed: ' + code : 'Omni replay failed')
    }
    return event
  }
  async function waitFor(type) {
    while ((await next()).type !== type) continue
  }
  try {
    await connection.opened
    await waitFor('session.created')
    send('session.update', { session: { modalities: ['text'], input_audio_format: 'pcm', instructions: prompt, turn_detection: null } })
    await waitFor('session.updated')
    const sendFrame = frame => send('input_image_buffer.append', { image: frame.jpeg.toString('base64') })
    for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
      signal.throwIfAborted()
      send('input_audio_buffer.append', { audio: pcm.subarray(offset, offset + chunkBytes).toString('base64') })
      while (timeline.length > 0 && timeline[0].offset < (offset + chunkBytes) * 1000 / pcmBytesPerSecond) {
        sendFrame(timeline.shift())
      }
      if (paced) await delay(100, undefined, { signal })
    }
    for (const frame of timeline) sendFrame(frame)
    send('input_audio_buffer.commit')
    await waitFor('input_audio_buffer.committed')
    send('response.create')
    let text = ''
    for (;;) {
      const event = await next()
      if (event.type === 'response.text.delta' && typeof event.delta === 'string') text += event.delta
      if (event.type !== 'response.done') continue
      if (event.response?.status !== 'completed' || text.trim() === '') throw new Error('Omni returned no completed judgment')
      return { model: omniModel, text, usage: event.response.usage, elapsedMs: Math.round(performance.now() - started) }
    }
  } finally {
    connection.close()
  }
}
