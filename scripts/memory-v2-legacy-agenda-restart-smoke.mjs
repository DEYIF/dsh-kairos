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

const args = process.argv.slice(2)
const baseline = args.length === 1 && args[0] === '--expect-legacy-duplicate'
assert(args.length === 0 || baseline, 'Usage: node scripts/memory-v2-legacy-agenda-restart-smoke.mjs [--expect-legacy-duplicate]')
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const runtime = 'legacy-agenda-restart-' + randomUUID().slice(0, 8)
const dir = join(repo, '.tmp-dsh', runtime)
const stateFile = join(dir, 'data', 'state.json')
const preload = join(dir, 'interrupt-reviewed-commit.cjs')
const marker = join(dir, 'interrupted.json')
const port = 3185
const pendingKey = 'kairos-agenda:pending'
const readState = async () => JSON.parse(await readFile(stateFile, 'utf8'))
const reviewed = fact => 'kairos-agenda:reviewed:' + fact.id + ':' + fact.updatedAt
const requestId = fact => 'kairos-agenda:' + createHash('sha1').update(fact.id + ':' + fact.updatedAt).digest('hex').slice(0, 16)

let externalRequests = 0
const transport = createServer((_request, response) => {
  externalRequests++
  response.writeHead(500).end()
})
transport.listen(0, '127.0.0.1')
await once(transport, 'listening')

async function waitFor(read, label) {
  const deadline = Date.now() + 39_000
  do {
    const value = await read()
    if (value) return value
    await delay(140)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

async function launch(action, mode, interrupt = false) {
  const args = ['-NoProfile', '-File', join(repo, 'scripts', 'kairos-dev.ps1'), '-Action', action, '-RuntimeName', runtime,
    '-Port', String(port)]
  if (action === 'Start') args.push('-MemoryV2Mode', mode, '-LegacyInboxFixturePort', String(transport.address().port),
    '-FixtureFeishuUserId', 'ou_fixture_agenda')
  const launcher = spawn('pwsh.exe', args, { cwd: repo, windowsHide: true, stdio: 'inherit', env: {
    ...process.env, ...(interrupt && { NODE_OPTIONS: '--require="' + preload.replaceAll('\\', '/') + '"' }),
  } })
  assert.equal((await once(launcher, 'exit'))[0], 0, 'Isolated DSH ' + action)
}

async function seed(inputs) {
  const seedFixture = [
    "import { JsonState } from './src/data.ts'",
    "import { FactStore } from './src/facts.ts'",
    "import { EventStore } from './src/events.ts'",
    "import { UnitStore } from './src/units.ts'",
    "import { migrateMemoryInvariants } from './src/memory.ts'",
    'const [stateFile, inputs] = process.argv.slice(1)',
    'const state = new JsonState(stateFile)',
    'const facts = new FactStore(state)',
    'console.log(JSON.stringify(state.transaction(() => {',
    '  const added = JSON.parse(inputs).map(input => facts.record(input))',
    '  migrateMemoryInvariants(new EventStore(state), new UnitStore(state), facts)',
    '  return added.map(fact => facts.get(fact.id))',
    '})))',
  ].join('\n')
  const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e',
    seedFixture, '--', stateFile, JSON.stringify(inputs)], { cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = once(child, 'close')
  const output = Buffer.concat(await Array.fromAsync(child.stdout)).toString('utf8')
  assert.equal((await closed)[0], 0, 'Populate the stopped fixture using the legacy FactStore')
  return JSON.parse(output)
}

async function relays(facts) {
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
      const batch = text?.split(/\n## 长期记忆\r?\n/u)[1]?.split(/\n## /u)[0]
      if (!batch) continue
      rows.push({ id: event.data.id, ids: facts.filter(fact => batch.includes('id=' + fact.id)).map(fact => fact.id) })
    }
  }
  return rows
}

let started = false
try {
  await mkdir(join(dir, 'data'), { recursive: true })
  await writeFile(stateFile, '{}\n', { flag: 'wx' })
  const [first, scheduled, reminder] = await seed([
    { subject: '合成办公长期笔记 A', text: '评审清单需要补全验收项。', kind: 'note', delivery: 'ticket' },
    { subject: '已安排的合成任务', text: '完成评审稿。', kind: 'schedule', delivery: 'ticket', dueAt: new Date(Date.now() + 3_600_000).toISOString() },
    { subject: '不进入议程的提醒', text: '检查会议室。', kind: 'note', delivery: 'notify' },
  ])
  const hook = [
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    "const syncBuiltinESMExports = require('node:module').syncBuiltinESMExports",
    'const rename = fs.renameSync',
    'const target = ' + JSON.stringify(stateFile),
    'const marker = ' + JSON.stringify(marker),
    'const reviewed = ' + JSON.stringify(reviewed(first)),
    'const pendingKey = ' + JSON.stringify(pendingKey),
    'fs.renameSync = function (oldPath, newPath) {',
    '  if (typeof newPath === "string" && path.resolve(newPath) === target) {',
    '    const next = JSON.parse(fs.readFileSync(oldPath, "utf8"))',
    '    if (next[reviewed] === true && next[pendingKey] === undefined) {',
    '      const prior = JSON.parse(fs.readFileSync(target, "utf8"))',
    '      if (!fs.existsSync(marker)) fs.writeFileSync(marker, JSON.stringify({ review: prior[reviewed], pending: prior[pendingKey] }))',
    '      throw new Error("Simulated interruption before committing the isolated agenda review")',
    '    }',
    '  }',
    '  return rename.apply(this, arguments)',
    '}',
    'syncBuiltinESMExports()',
  ].join('\n')
  await writeFile(preload, hook, { flag: 'wx' })
  await launch('Start', 'active', true)
  started = true
  const interrupted = await waitFor(async () => {
    try { return JSON.parse(await readFile(marker, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }, 'interrupted reviewed write from the active agenda')
  assert.equal(interrupted.review, undefined)
  if (baseline) assert.equal(interrupted.pending, undefined)
  else assert.deepEqual(interrupted.pending, { requestId: requestId(first), reviewKeys: [reviewed(first)] })
  const initialRelays = await waitFor(async () => {
    const rows = await relays([first, scheduled, reminder])
    return rows.length > 0 && rows
  }, 'real DSH Router user relay for active agenda')
  assert.equal(initialRelays.length, 1)
  assert.deepEqual(initialRelays[0].ids, [first.id])
  await launch('Stop')
  started = false
  assert.equal((await readState())[reviewed(first)], undefined)

  const [late] = await seed([{ subject: '合成办公长期笔记 B', text: '交付清单需要补全模板。', kind: 'note', delivery: 'ticket' }])
  await launch('Start', 'legacy')
  started = true
  await waitFor(async () => (await readState())[reviewed(first)] === true, 'legacy agenda recorded the recovered first note')
  // Legacy agenda may wait its configured interval for the next independent review. A clean restart triggers its normal first sweep.
  if ((await readState())[reviewed(late)] !== true && !baseline) {
    await launch('Stop')
    started = false
    await launch('Start', 'legacy')
    started = true
  }
  await waitFor(async () => (await readState())[reviewed(late)] === true, 'legacy agenda recorded the newly added note')
  const allFacts = [first, late, scheduled, reminder]
  await waitFor(async () => (await relays(allFacts)).length >= 2, 'second durable DSH Router user relay')
  await launch('Stop')
  started = false

  const state = await readState()
  assert.equal(state[pendingKey], undefined)
  assert.equal(state[reviewed(scheduled)], undefined)
  assert.equal(state[reviewed(reminder)], undefined)
  const recovered = await relays(allFacts)
  assert.equal(recovered.length, 2)
  assert.deepEqual(recovered[0], initialRelays[0])
  assert.notEqual(recovered[0].id, recovered[1].id)
  assert.deepEqual(recovered[1].ids, baseline ? [first.id, late.id] : [late.id])
  assert.equal(externalRequests, 0)
  console.log(JSON.stringify({ runtime, modes: ['active', 'legacy'], firstNoteReviewPasses: recovered.filter(row => row.ids.includes(first.id)).length,
    newNoteReviewPasses: recovered.filter(row => row.ids.includes(late.id)).length, reviewedScheduledItems: 0,
    retainedPendingBatch: !baseline, durableRelayIds: recovered.map(row => row.id), externalRequests }, null, 2))
} finally {
  if (started) await launch('Stop')
  transport.closeAllConnections()
  await new Promise(done => transport.close(done))
}
