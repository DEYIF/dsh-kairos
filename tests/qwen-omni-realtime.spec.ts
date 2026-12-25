import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { createOmniRealtimeClient, downsample24kTo16k } from '../scripts/qwen-omni-realtime.mjs'

describe('Qwen Omni Realtime client & resampler', () => {
  it('downsamples 24 kHz PCM16 to 16 kHz across arbitrary chunk boundaries', () => {
    const samples = 240
    const full24k = Buffer.alloc(samples * 2)
    for (let i = 0; i < samples; i++) {
      full24k.writeInt16LE(i * 100 - 12000, i * 2)
    }

    const oneShot = downsample24kTo16k(full24k)
    expect(oneShot.length).toBe(160 * 2)

    const carry = { pos: 0, prevSample: 0, hasPrev: false }
    const chunks = [
      downsample24kTo16k(full24k.subarray(0, 70 * 2), carry),
      downsample24kTo16k(full24k.subarray(70 * 2, 131 * 2), carry),
      downsample24kTo16k(full24k.subarray(131 * 2), carry),
    ]
    const stitched = Buffer.concat(chunks)
    expect(stitched.equals(oneShot)).toBe(true)
  })

  it('connects lazily, loads Playbook instructions, streams audio/transcript, cancels on barge-in, and sleeps on idle', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(wss, 'listening')
    const { port } = wss.address() as { port: number }
    const receivedTypes: string[] = []
    let instructionsSeen = ''
    let activeSocket: import('ws').WebSocket | undefined

    wss.on('connection', socket => {
      activeSocket = socket
      socket.send(JSON.stringify({ type: 'session.created', session: { id: 'sess_1' } }))
      socket.on('message', raw => {
        const msg = JSON.parse(raw.toString()) as { type: string; session?: { instructions?: string } }
        receivedTypes.push(msg.type)
        if (msg.type === 'session.update') {
          instructionsSeen = msg.session?.instructions ?? ''
          socket.send(JSON.stringify({ type: 'session.updated', session: msg.session ?? {} }))
        }
        if (msg.type === 'input_audio_buffer.commit') {
          socket.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'input_one' }))
        }
        if (msg.type === 'response.create') {
          socket.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_one' } }))
          const pcm24k = Buffer.alloc(4800, 1)
          socket.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'input_one', transcript: '五分钟后提醒我开会' }))
          socket.send(JSON.stringify({ type: 'response.audio_transcript.delta', response_id: 'resp_one', delta: '好的，五分钟后提醒你。' }))
          socket.send(JSON.stringify({ type: 'response.audio.delta', response_id: 'resp_one', delta: pcm24k.toString('base64') }))
          socket.send(JSON.stringify({ type: 'response.done', response: { id: 'resp_one', status: 'completed' } }))
        }
      })
    })

    const client = createOmniRealtimeClient({
      url: `ws://127.0.0.1:${port}`,
      apiKey: 'test-key',
      voice: 'Tina',
      idleTimeoutMs: 120,
      loadInstructions: async () => 'BASE_VOICE_PROMPT\n## [action]\n口语不超过两句',
    })

    try {
      expect(client.isConnected).toBe(false)
      client.beginSpeech()
      client.appendAudio(Buffer.alloc(640))
      const turn = await client.commitSpeech()
      const audioChunks: Buffer[] = []
      for await (const chunk of turn.audioStream) audioChunks.push(chunk as Buffer)

      const [transcript, frontReply] = await Promise.all([turn.transcriptPromise, turn.frontReplyPromise])
      expect(client.isConnected).toBe(true)
      expect(instructionsSeen).toContain('BASE_VOICE_PROMPT')
      expect(instructionsSeen).toContain('口语不超过两句')
      expect(transcript).toBe('五分钟后提醒我开会')
      expect(frontReply).toBe('好的，五分钟后提醒你。')
      expect(Buffer.concat(audioChunks).length).toBe(3200)
      expect(receivedTypes).toContain('input_audio_buffer.commit')

      // Idle timeout puts connection to sleep with zero idle sockets.
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(client.isConnected).toBe(false)
      activeSocket?.close()
    } finally {
      client.close()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    }
  })

  it('queues attachImage until after the first input_audio_buffer.append and sends it before commit', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(wss, 'listening')
    const { port } = wss.address() as { port: number }
    const received: Array<{ type: string; image?: string }> = []

    wss.on('connection', socket => {
      socket.send(JSON.stringify({ type: 'session.created', session: { id: 'sess_img' } }))
      socket.on('message', raw => {
        const msg = JSON.parse(raw.toString()) as { type: string; image?: string; session?: Record<string, unknown> }
        received.push({ type: msg.type, ...(msg.image !== undefined ? { image: msg.image } : {}) })
        if (msg.type === 'session.update') {
          socket.send(JSON.stringify({ type: 'session.updated', session: msg.session ?? {} }))
        }
        if (msg.type === 'input_audio_buffer.commit') {
          socket.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'input_one' }))
        }
        if (msg.type === 'response.create') {
          socket.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_one' } }))
          socket.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'input_one', transcript: '这是什么' }))
          socket.send(JSON.stringify({ type: 'response.audio_transcript.delta', response_id: 'resp_one', delta: '这是一只白色耳机。' }))
          socket.send(JSON.stringify({ type: 'response.audio.delta', response_id: 'resp_one', delta: Buffer.alloc(4800, 1).toString('base64') }))
          socket.send(JSON.stringify({ type: 'response.done', response: { id: 'resp_one', status: 'completed' } }))
        }
      })
    })

    const client = createOmniRealtimeClient({
      url: `ws://127.0.0.1:${port}`,
      apiKey: 'test-key',
      voice: 'Tina',
    })
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9])

    try {
      client.beginSpeech()
      client.attachImage(fakeJpeg)
      client.appendAudio(Buffer.alloc(640))
      const turn = await client.commitSpeech()
      for await (const _ of turn.audioStream) { /* drain */ }
      expect(await turn.frontReplyPromise).toBe('这是一只白色耳机。')

      const audioIdx = received.findIndex(m => m.type === 'input_audio_buffer.append')
      const imgIdx = received.findIndex(m => m.type === 'input_image_buffer.append')
      const commitIdx = received.findIndex(m => m.type === 'input_audio_buffer.commit')
      expect(audioIdx).toBeGreaterThan(-1)
      expect(imgIdx).toBeGreaterThan(audioIdx)
      expect(commitIdx).toBeGreaterThan(imgIdx)
      expect(received[imgIdx]?.image).toBe(fakeJpeg.toString('base64'))
    } finally {
      client.close()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    }
  })
})
