import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { writeInboxMessage } from './inbox-file.mjs'

const args = process.argv.slice(2)
const baseline = args.length === 1 && args[0] === '--expect-legacy-duplicate'
assert(args.length === 0 || baseline, 'Usage: node scripts/memory-v2-legacy-inbox-restart-smoke.mjs [--expect-legacy-duplicate]')
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const runtime = 'legacy-inbox-restart-' + randomUUID().slice(0, 8)
const dir = join(repo, '.tmp-dsh', runtime)
const stateFile = join(dir, 'data', 'state.json')
const inboxDir = join(dir, 'data', 'kairos-inbox')
const preload = join(dir, 'interrupt-seen-commit.cjs')
const marker = join(dir, 'interrupted.json')
const port = 3185
const userId = 'ou_fixture_restart'
const conversation = 'oc_restart_fixture'
const pendingKey = 'kairos-inbox:pending'
const source = 'feishu'
const capturedAt = Date.now() - 30_000
const first = { id: 'om_restart_first', text: '合成恢复测试 FirstSourceA', capturedAt: new Date(capturedAt).toISOString() }
const late = { id: 'om_restart_late', text: '合成恢复测试 LateSourceB', capturedAt: new Date(capturedAt - 20_000).toISOString() }
const messageKey = message => source + ':' + message.id
const seenKey = message => 'kairos-inbox:seen:' + messageKey(message)
const sourceKey = message => 'kairos-inbox:source-time:' + messageKey(message)
const requestId = messages => 'kairos-inbox:' + createHash('sha1').update(messages.map(messageKey).join('|')).digest('hex').slice(0, 16)
const state = async () => JSON.parse(await readFile(stateFile, 'utf8'))

let externalRequests = 0
const transport = createServer((_request, response) => {
  externalRequests++
  response.writeHead(500).end()
})
transport.listen(0, '127.0.0.1')
await once(transport, 'listening')

async function waitFor(read, label) {
  const deadline = Date.now() + 35_000
  do {
    const value = await read()
    if (value) return value
    await delay(120)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

async function launch(action, interrupt = false) {
  const arguments_ = ['-NoProfile', '-File', join(repo, 'scripts', 'kairos-dev.ps1'), '-Action', action, '-RuntimeName', runtime,
    '-Port', String(port)]
  if (action === 'Start') arguments_.push('-MemoryV2Mode', 'legacy',
    '-LegacyInboxFixturePort', String(transport.address().port), '-FixtureFeishuUserId', userId)
  const launcher = spawn('pwsh.exe', arguments_, { cwd: repo, windowsHide: true, stdio: 'inherit', env: {
    ...process.env, ...(interrupt && { NODE_OPTIONS: '--require="' + preload.replaceAll('\\', '/') + '"' }),
  } })
  assert.equal((await once(launcher, 'exit'))[0], 0, 'Isolated DSH ' + action)
}

async function spool(message) {
  const item = await writeInboxMessage(inboxDir, source, { ...message, conversation, sender: userId, chat_type: 'group' })
  assert(item.created)
}

async function relays() {
  const root = join(dir, 'home', 'sessions')
  const files = await readdir(root, { recursive: true, withFileTypes: true })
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
      const batch = text?.split(/\n## 待整理消息\r?\n/u)[1]?.split(/\n## /u)[0]
      if (!batch) continue
      const messages = [first, late].filter(message => batch.includes(message.text))
      if (messages.length) rows.push({ id: event.data.id, messages: messages.map(message => message.id), batch })
    }
  }
  return rows
}

let started = false
try {
  await mkdir(dir, { recursive: true })
  // Interrupt only the isolated host's final inbox write and stop once DSH persisted the user turn.
  const hook = [
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    "const syncBuiltinESMExports = require('node:module').syncBuiltinESMExports",
    'const rename = fs.renameSync',
    'const target = ' + JSON.stringify(stateFile),
    'const marker = ' + JSON.stringify(marker),
    'const seenKey = ' + JSON.stringify(seenKey(first)),
    'const pendingKey = ' + JSON.stringify(pendingKey),
    'fs.renameSync = function (oldPath, newPath) {',
    '  if (typeof newPath === "string" && path.resolve(newPath) === target) {',
    '    const next = JSON.parse(fs.readFileSync(oldPath, "utf8"))',
    '    if (next[seenKey] === true && next[pendingKey] === undefined) {',
    '      const prior = JSON.parse(fs.readFileSync(target, "utf8"))',
    '      if (!fs.existsSync(marker)) {',
    '        fs.writeFileSync(marker, JSON.stringify({ priorSeen: prior[seenKey], pending: prior[pendingKey] }))',
    '      }',
    '      throw new Error("Simulated interruption before committing the isolated inbox seen state")',
    '    }',
    '  }',
    '  return rename.apply(this, arguments)',
    '}',
    'syncBuiltinESMExports()',
  ].join('\n')
  await writeFile(preload, hook, { flag: 'wx' })
  await launch('Start', true)
  started = true
  await spool(first)
  const interrupted = await waitFor(async () => {
    try { return JSON.parse(await readFile(marker, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }, 'inbox seen commit interrupted by the isolated preloader')
  assert.equal(interrupted.priorSeen, undefined)
  assert.equal((await state())[seenKey(first)], undefined)
  assert.equal((await state())[sourceKey(first)], first.capturedAt)
  if (baseline) assert.equal(interrupted.pending, undefined)
  else assert.deepEqual(interrupted.pending, { requestId: requestId([first]), messageKeys: [messageKey(first)] })

  const initialRelays = await waitFor(async () => {
    const rows = await relays()
    return rows.length && rows
  }, 'first durable DSH Router user relay')
  assert.equal(initialRelays.length, 1)
  assert.deepEqual(initialRelays[0].messages, [first.id])
  assert(initialRelays[0].batch.includes(first.capturedAt), 'The original relay kept the actual capture time.')
  await launch('Stop')
  started = false
  assert.equal((await state())[seenKey(first)], undefined)
  await spool(late)
  await launch('Start')
  started = true

  await waitFor(async () => {
    const current = await state()
    return [first, late].every(message => current[seenKey(message)] === true)
  }, 'original and late source are durably seen after restart')
  const finalState = await state()
  assert.equal(finalState[pendingKey], undefined)
  for (const message of [first, late]) assert.equal(finalState[sourceKey(message)], message.capturedAt)
  await waitFor(async () => (await relays()).length >= 2, 'durable Router relay for the backfilled message')
  await launch('Stop')
  started = false

  const recovered = await relays()
  assert.equal(recovered.length, 2)
  assert.deepEqual(recovered[0], initialRelays[0])
  assert.notEqual(recovered[0].id, recovered[1].id)
  assert.deepEqual(recovered[1].messages, baseline ? [first.id, late.id] : [late.id])
  assert(recovered[1].batch.includes(late.capturedAt), 'The backfilled source kept its original capture time.')
  assert.equal(externalRequests, 0)
  console.log(JSON.stringify({ runtime, port, crashBoundary: 'before-seen-commit-after-real-router-relay',
    retainedPendingBatch: !baseline, firstRouterPasses: recovered.filter(entry => entry.messages.includes(first.id)).length,
    backfilledRouterPasses: recovered.filter(entry => entry.messages.includes(late.id)).length,
    durableRelayIds: recovered.map(entry => entry.id), sourceTimesPreserved: true, externalRequests }, null, 2))
} finally {
  if (started) await launch('Stop')
  transport.closeAllConnections()
  await new Promise(done => transport.close(done))
}
