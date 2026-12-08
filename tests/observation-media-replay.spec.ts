import { WebSocketServer, type RawData } from 'ws'
import { expect, it } from 'vitest'
import * as replay from '../scripts/observation-media-replay.mjs'

it('uses the final ASR sentence and anchors it to the audio capture time', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>(resolve => server.once('listening', resolve))
  const address = server.address() as { port: number }
  let received = 0
  server.on('connection', socket => {
    socket.on('message', (wire: RawData, binary: boolean) => {
      if (binary) {
        received += Buffer.from(wire as Buffer).length
        return
      }
      const message = JSON.parse(wire.toString())
      const id = message.header.task_id
      const send = (event: string, payload: unknown = {}) => socket.send(JSON.stringify({ header: { event, task_id: id }, payload }))
      if (message.header.action === 'run-task') {
        send('task-started')
        return
      }
      send('result-generated', { output: { sentence: { sentence_id: 1, sentence_end: false, text: '换我' } } })
      send('result-generated', { output: { sentence: { sentence_id: 1, sentence_end: true,
        text: '换我来陪小宇', begin_time: 100, end_time: 400 } } })
      send('task-finished', { usage: { input_tokens: 42, output_tokens: 6 } })
    })
  })
  try {
    const result = await replay.transcribeReplayAudio({
      endpoint: 'ws://127.0.0.1:' + address.port, key: 'test-key', pcm: Buffer.alloc(16000),
      startedAt: '2026-12-08T10:00:00.000Z',
    })
    expect(received).toBe(16000)
    expect(result).toMatchObject({ sentences: [{ text: '换我来陪小宇', startedAt: '2026-12-08T10:00:00.100Z',
      endedAt: '2026-12-08T10:00:00.400Z' }], usage: { input_tokens: 42, output_tokens: 6 } })
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

it('sends one visual frame and buffered audio before explicitly requesting Omni judgment', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>(resolve => server.once('listening', resolve))
  const address = server.address() as { port: number }
  const events: string[] = []
  server.on('connection', socket => {
    const send = (type: string, value: Record<string, unknown> = {}) => socket.send(JSON.stringify({ type, ...value }))
    socket.on('message', (wire: RawData) => {
      const event = JSON.parse(wire.toString())
      events.push(event.type)
      if (event.type === 'session.update') send('session.updated')
      if (event.type === 'input_audio_buffer.commit') send('input_audio_buffer.committed')
      if (event.type === 'response.create') {
        send('response.text.delta', { delta: '{"handoff":' })
        send('response.text.delta', { delta: 'true}' })
        send('response.done', { response: { status: 'completed', usage: { input_tokens: 65, output_tokens: 7 } } })
      }
    })
    send('session.created')
  })
  try {
    const result = await replay.replayOmniObservation({
      endpoint: 'ws://127.0.0.1:' + address.port, key: 'test-key', pcm: Buffer.alloc(3200),
      startedAt: '2026-12-08T10:00:00.000Z', prompt: '判断是否发生了交接',
      frames: [{ time: '2026-12-08T10:00:00.050Z', jpeg: Buffer.from([255, 216, 255, 217]) }],
    })
    expect(events).toEqual(['session.update', 'input_audio_buffer.append', 'input_image_buffer.append',
      'input_audio_buffer.commit', 'response.create'])
    expect(result).toMatchObject({ text: '{"handoff":true}', usage: { input_tokens: 65, output_tokens: 7 } })
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
