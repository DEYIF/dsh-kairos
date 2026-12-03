import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import WebSocket from 'ws'
import { createRoomAudioFixture, roomAudioModel } from './memory-v2-room-audio-smoke.mjs'

const args = process.argv.slice(2)
const baseline = args.length === 1 && args[0] === '--expect-stranded'
assert(args.length === 0 || baseline, 'Usage: node scripts/memory-v2-legacy-voice-restart-smoke.mjs [--expect-stranded]')
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const runtime = 'legacy-voice-restart-' + randomUUID().slice(0, 8)
const dir = join(repo, '.tmp-dsh', runtime)
const stateFile = join(dir, 'data', 'state.json')
const preload = join(dir, 'interrupt-voice.cjs')
const marker = join(dir, 'interrupted.json')
const port = 3185
const gatewayPort = 19175
const wssPort = 19176
const deviceId = 'esp32-fixture-restart'
const transcript = '合成测试语音：请记住工位旁的交接清单。'
const asr = createRoomAudioFixture(transcript)
const state = async () => JSON.parse(await readFile(stateFile, 'utf8'))
let providerError
const provider = createServer(async (request, response) => {
  try {
    assert(await asr.handle(request, response), 'Unexpected provider route')
  } catch (error) {
    providerError = error
    response.writeHead(500).end()
  }
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')

async function waitFor(read, label) {
  const deadline = Date.now() + 35_000
  do {
    if (providerError) throw providerError
    const value = await read()
    if (value) return value
    await delay(140)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

async function launch(action, interrupt = false) {
  const args = ['-NoProfile', '-File', join(repo, 'scripts', 'kairos-dev.ps1'), '-Action', action,
    '-RuntimeName', runtime, '-Port', String(port)]
  if (action === 'Start') args.push('-MemoryV2Mode', 'legacy', '-DeviceGateway', '-DevicePerception',
    '-GatewayHttpPort', String(gatewayPort), '-GatewayWssPort', String(wssPort))
  const child = spawn('pwsh.exe', args, { cwd: repo, windowsHide: true, stdio: 'inherit', env: {
    ...process.env, KAIROS_DEV_ASR_URL: 'http://127.0.0.1:' + provider.address().port + '/v1',
    KAIROS_DEV_ASR_NAME: roomAudioModel, KAIROS_DEV_ASR_API_KEY: '',
    KAIROS_DEV_VLM_URL: '', KAIROS_DEV_VLM_NAME: '', KAIROS_DEV_VLM_API_KEY: '',
    ...(interrupt && { NODE_OPTIONS: '--require="' + preload.replaceAll('\\', '/') + '"' }),
  } })
  assert.equal((await once(child, 'exit'))[0], 0, 'Isolated DSH ' + action)
}

async function voiceRelays() {
  const files = await readdir(join(dir, 'home', 'sessions'), { recursive: true, withFileTypes: true })
  const rows = []
  for (const file of files) {
    if (!file.isFile() || !/\.jsonl(?:\.zstd)?$/u.test(file.name)) continue
    const bytes = await readFile(join(file.parentPath, file.name))
    const frames = []
    if (file.name.endsWith('.zstd')) {
      for (let offset = 0; offset < bytes.length;) {
        const { buffer, engine } = zstdDecompressSync(bytes.subarray(offset), { info: true })
        assert(engine.bytesWritten > 0, 'Empty DSH archive frame')
        frames.push(buffer)
        offset += engine.bytesWritten
      }
    } else frames.push(bytes)
    for (const line of Buffer.concat(frames).toString().split(/\r?\n/u)) {
      if (!line) continue
      const event = JSON.parse(line)
      if (event.type !== 'user/message' || event.data.source?.kind !== 'dsh-superagent' || event.data.source.form !== 'relay') continue
      const text = event.data.content.find(item => item.type === 'text')?.text
      if (text?.includes('【ESP32 语音转写】') && text.includes(transcript)) rows.push({ id: event.data.id, text })
    }
  }
  return rows
}

let started = false
let board
try {
  await mkdir(dir, { recursive: true })
  // Exit the temporary Kairos process after its original observation and pending voice state are committed.
  const hook = [
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    "const syncBuiltinESMExports = require('node:module').syncBuiltinESMExports",
    'const rename = fs.renameSync',
    'const target = ' + JSON.stringify(stateFile),
    'const marker = ' + JSON.stringify(marker),
    'fs.renameSync = function (oldPath, newPath) {',
    '  if (typeof newPath === "string" && path.resolve(newPath) === target) {',
    '    const next = JSON.parse(fs.readFileSync(oldPath, "utf8"))',
    '    const queued = Object.entries(next).find(([key, row]) => key.startsWith("kairos-esp32-voice:seen:") && row.queued === false)',
    '    if (queued) {',
    '      rename.apply(this, arguments)',
    '      fs.writeFileSync(marker, JSON.stringify({ key: queued[0], observationId: queued[1].observationId }))',
    '      process.exit(86)',
    '    }',
    '  }',
    '  return rename.apply(this, arguments)',
    '}',
    'syncBuiltinESMExports()',
  ].join('\n')
  await writeFile(preload, hook, { flag: 'wx' })
  await launch('Start', true)
  started = true
  const pairing = join(dir, 'data', 'device-gateway', '127.0.0.1')
  const [tokenFile, ca] = await Promise.all([readFile(join(pairing, 'device.token'), 'utf8'), readFile(join(pairing, 'server.cert.pem'))])
  board = new WebSocket('wss://127.0.0.1:' + wssPort + '/device', { ca, headers: { authorization: 'Bearer ' + tokenFile.trim() } })
  await once(board, 'open')
  const hello = once(board, 'message')
  board.send(JSON.stringify({ type: 'hello', version: 2, deviceId, bootId: runtime, autonomous: true, audio: true, opus: false }))
  const ack = JSON.parse((await hello)[0].toString())
  assert.equal(ack.type, 'hello.ack')
  const turn = 42
  const playedFrom = Date.now()
  board.send(JSON.stringify({ type: 'speech.start', id: turn }))
  const header = Buffer.alloc(5)
  header[0] = 4
  header.writeUInt32BE(turn, 1)
  for (let at = 44; at < asr.wav.length; at += 640) board.send(Buffer.concat([header, asr.wav.subarray(at, at + 640)]))
  board.send(JSON.stringify({ type: 'speech.end', id: turn, status: 'ok' }))
  const interrupted = await waitFor(async () => {
    try { return JSON.parse(await readFile(marker, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }, 'completed hardware voice turn interrupted before Router submission')
  await launch('Stop')
  started = false
  board.terminate()
  const before = await state()
  const observationKey = 'kairos-memory:observation:' + interrupted.observationId
  const stored = before[observationKey]
  assert.equal(before[interrupted.key].queued, false)
  assert.equal(stored.device, deviceId)
  assert.equal(stored.transcript, transcript)
  assert(Date.parse(stored.capturedAt) >= playedFrom)
  assert.equal(stored.sessionId, ack.epoch + '-' + turn)
  assert.equal(asr.requests, 1)
  assert.deepEqual(await voiceRelays(), [])

  await launch('Start')
  started = true
  if (baseline) await delay(5_500)
  else {
    await waitFor(async () => (await state())[interrupted.key].queued === true, 'persisted speech forwarded without a second device request')
    await waitFor(async () => (await voiceRelays()).length === 1, 'durable Router turn for recovered speech')
  }
  await launch('Stop')
  started = false
  const final = await state()
  const relays = await voiceRelays()
  assert.equal(final[interrupted.key].queued, !baseline)
  assert.deepEqual(final[observationKey], stored)
  assert.equal(asr.requests, 1)
  assert.equal(relays.length, baseline ? 0 : 1)
  for (const relay of relays) {
    assert(relay.text.includes(stored.capturedAt))
    assert(relay.text.includes(interrupted.observationId))
  }
  console.log(JSON.stringify({ runtime, port, observationId: interrupted.observationId,
    beforeRestart: 'stored-pending', afterRestart: baseline ? 'stranded' : 'queued',
    durableRouterRelays: relays.length, asrCalls: asr.requests, originalCaptureTimePreserved: true }, null, 2))
} finally {
  board?.terminate()
  if (started) await launch('Stop')
  provider.closeAllConnections()
  await new Promise(done => provider.close(done))
}
