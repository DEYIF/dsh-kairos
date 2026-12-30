import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import OpusScript from 'opusscript'
import { expect, test, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { narrationParts } from '../scripts/device-narration.mjs'
import { createDeviceGateway } from '../scripts/esp32-device-gateway.mjs'

const host = '127.0.0.1'
const text = '从这里开始讲起。'.repeat(9) + '“这是下一句。”'.repeat(8)
type Item = Record<string, any>

test('narration keeps exact words, closing quotes, numbers and Unicode clusters at boundaries', () => {
  const quoted = '开场。' + '“下一段' + '音'.repeat(71) + '。”'
  const mixed = quoted + '天气 12.5 度，' + '🌿'.repeat(105) + '。最后一句。'
  const parts = narrationParts(mixed)
  expect(parts.join('')).toBe(mixed)
  expect(parts[0]).toBe(quoted)
  expect(parts.some((part: string) => part.includes('12.5 度，'))).toBe(true)
  expect(parts.every((part: string) => part.isWellFormed())).toBe(true)
  expect(narrationParts('短句，原样播报。')).toEqual(['短句，原样播报。'])
})

function emit(peer: WebSocket, type: string, fields: Item = {}) {
  peer.send(JSON.stringify({ type, ...fields }))
}

function reply(peer: WebSocket, id: string, seconds: number) {
  emit(peer, 'response.created', { response: { id } })
  emit(peer, 'response.audio.delta', { response_id: id, delta: Buffer.alloc(seconds * 48_000, 1).toString('base64') })
  emit(peer, 'response.done', { response: { id, status: 'completed' } })
}

async function setup(complete: (peer: WebSocket, index: number) => void, vad = 'semantic_vad_ec') {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-long-playback-'))
  const provider = new WebSocketServer({ host, port: 0 })
  await once(provider, 'listening')
  const port = (provider.address() as { port: number }).port
  const foreground = Promise.withResolvers<WebSocket>()
  const prompts: string[] = []
  const micTargets: WebSocket[] = []
  const traces: Item[] = []
  provider.on('connection', peer => {
    emit(peer, 'session.created', { session: { model: 'test' } })
    peer.on('message', bytes => {
      const message = JSON.parse(bytes.toString())
      if (message.type === 'input_audio_buffer.append') micTargets.push(peer)
      if (message.type === 'session.update') {
        emit(peer, 'session.updated')
        if (message.session.turn_detection) foreground.resolve(peer)
      }
      if (message.type === 'conversation.item.create') prompts.push(message.item.content[0].text)
      if (message.type === 'response.create') complete(peer, prompts.length)
    })
  })
  const token = 'test-only-gateway-credential'
  const fallback = vi.fn(async () => Buffer.alloc(640))
  const gateway = await createDeviceGateway({
    host, token, dataDir: dir, port: 0, wsPort: 0, log: (_: string, data: string) => traces.push(JSON.parse(data)), tts: fallback,
    utteranceUrl: 'http://127.0.0.1:' + port + '/mock',
    omniRealtime: { url: 'ws://127.0.0.1:' + port, apiKey: 'test-only', vad },
  })
  const board = new WebSocket('ws://127.0.0.1:' + gateway.deviceAddress.port + '/device',
    { headers: { authorization: 'Bearer ' + token } })
  await once(board, 'open')
  const commands: Item[] = []
  const started = Promise.withResolvers<number>()
  let frames = 0
  board.on('message', (bytes, binary) => {
    if (binary) { frames++; return }
    const message = JSON.parse(bytes.toString())
    commands.push(message)
    if (message.type === 'play') started.resolve(message.id)
    if (message.type === 'play.end') emit(board, 'play.done', { id: message.id, status: 'played', samples: message.samples })
  })
  emit(board, 'hello', { version: 2, deviceId: 'lab', bootId: 'lab-boot', autonomous: true, opus: true,
    display: true, audioStream: true, privacy: true })
  const live = await foreground.promise
  const codec = new OpusScript(16_000, 1, OpusScript.Application.VOIP)
  let seq = 0
  return {
    board, commands, prompts, fallback, live, micTargets, traces, started: started.promise, frames: () => frames,
    mic() {
      const header = Buffer.alloc(5)
      header[0] = 9
      header.writeUInt32BE(++seq, 1)
      board.send(Buffer.concat([header, codec.encode(Buffer.alloc(640, 1), 320)]))
    },
    async say() {
      const res = await fetch('http://127.0.0.1:' + gateway.localAddress.port + '/say', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'long-message', text, isProactive: false }),
      })
      return res.json() as Promise<Item>
    },
    async close() {
      codec.delete()
      board.terminate()
      await gateway.close()
      for (const peer of provider.clients) peer.terminate()
      await new Promise<void>(resolve => provider.close(() => resolve()))
      await rm(dir, { force: true, recursive: true })
    },
  }
}

test('a cloud-only interruption stops the second narration segment and the foreground hears the next words', async () => {
  const second = Promise.withResolvers<WebSocket>()
  const lab = await setup((peer, index) => {
    if (index === 1) reply(peer, 'first', 1)
    else second.resolve(peer)
  })
  try {
    const playing = lab.say()
    const [id, narrator] = await Promise.all([lab.started, second.promise])
    const closed = once(narrator, 'close')
    emit(lab.board, 'play.started', { id })
    lab.mic()
    await expect.poll(() => lab.micTargets.length).toBe(1)
    emit(lab.live, 'input_audio_buffer.speech_started', { item_id: 'new' })
    await expect.poll(() => lab.commands.some(c => c.type === 'cancel' && c.id === id)).toBe(true)
    lab.mic()
    await expect.poll(() => lab.micTargets.length).toBe(2)
    expect(lab.micTargets.every(peer => peer === lab.live)).toBe(true)
    emit(lab.board, 'play.done', { id, status: 'interrupted', samples: 320 })
    expect(await playing).toMatchObject({ status: 'interrupted' })
    await closed
    expect(lab.commands.some(c => c.type === 'play.end' && c.id === id)).toBe(false)
    expect(lab.traces.find(t => t.event === 'play.receipt')).toMatchObject({ omniInputFrames: 2 })
    expect(lab.fallback).not.toHaveBeenCalled()
  } finally { await lab.close() }
})

test('without EC, local speech opens the mic immediately even when the device stop receipt is still pending', async () => {
  const lab = await setup((peer, index) => { if (index === 1) reply(peer, 'first', 2) }, 'server_vad')
  try {
    const playing = lab.say()
    const id = await lab.started
    emit(lab.board, 'play.started', { id })
    lab.mic()
    emit(lab.board, 'speech.start', { id: 91, playbackId: id })
    lab.mic()
    await expect.poll(() => lab.commands.some(c => c.type === 'cancel' && c.id === id)).toBe(true)
    await expect.poll(() => lab.micTargets.length).toBe(1)
    expect(lab.micTargets[0]).toBe(lab.live)
    emit(lab.board, 'play.done', { id, status: 'interrupted', samples: 320 })
    expect(await playing).toMatchObject({ status: 'interrupted' })
    expect(lab.traces.find(t => t.event === 'play.receipt')).toMatchObject({ uplinkFrames: 2, omniInputFrames: 1 })
  } finally { await lab.close() }
})

test('26 seconds of narration and a 26-second foreground turn both reach the last device sample', async () => {
  const lab = await setup((peer, index) => reply(peer, 'part-' + index, 13))
  // Advance only the frame pacer. The codecs, sockets, ledger and receipts run normally.
  let tick = performance.now()
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => tick += 21)
  try {
    const result = await lab.say()
    expect(result).toMatchObject({ status: 'played', samples: 26 * 16_000 })
    expect(await lab.say()).toEqual(result)
    expect(lab.prompts).toHaveLength(2)
    expect(lab.prompts.map(p => p.match(/<tts>([^<]*)<\/tts>/u)?.[1]).join('')).toBe(text)
    expect(lab.commands.filter(c => c.type === 'play')).toHaveLength(1)
    expect(lab.frames()).toBe(1300)
    emit(lab.live, 'input_audio_buffer.speech_started', { item_id: 'question' })
    emit(lab.live, 'input_audio_buffer.speech_stopped', { item_id: 'question' })
    emit(lab.live, 'input_audio_buffer.committed', { item_id: 'question' })
    emit(lab.live, 'conversation.item.input_audio_transcription.failed', { item_id: 'question' })
    reply(lab.live, 'answer', 26)
    await expect.poll(() => lab.commands.filter(c => c.type === 'play.end')).toHaveLength(2)
    expect(lab.frames()).toBe(2600)
    expect(lab.fallback).not.toHaveBeenCalled()
  } finally {
    clock.mockRestore()
    await lab.close()
  }
})

test.each(['interrupt', 'error'])('a second narration segment cannot complete or replay after %s', async stop => {
  const second = Promise.withResolvers<WebSocket>()
  const lab = await setup((peer, index) => {
    if (index === 1) reply(peer, 'first', 1)
    else second.resolve(peer)
  })
  try {
    const playing = lab.say()
    const [id, peer] = await Promise.all([lab.started, second.promise])
    const closed = once(peer, 'close')
    if (stop === 'interrupt') emit(lab.board, 'play.done', { id, status: 'interrupted', samples: 320 })
    else emit(peer, 'error', { error: { code: 'mock_error' } })
    const result = await playing
    await closed
    expect(result.status).toBe(stop === 'interrupt' ? 'interrupted' : 'failed')
    expect(await lab.say()).toEqual(result)
    expect(lab.commands.filter(c => c.type === 'play')).toHaveLength(1)
    expect(lab.commands.some(c => c.type === 'play.end')).toBe(false)
    expect(lab.fallback).not.toHaveBeenCalled()
  } finally { await lab.close() }
})
