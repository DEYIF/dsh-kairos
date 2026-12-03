import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { capturedDuetRequestId } from './duet-capture-time.mjs'

const baseline = process.argv[2] === '--expect-stranded'
assert(process.argv.length === 2 || (process.argv.length === 3 && baseline),
  'Usage: node scripts/memory-v2-legacy-duet-restart-smoke.mjs [--expect-stranded]')
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const runtime = 'legacy-duet-restart-' + randomUUID().slice(0, 8)
const dir = join(repo, '.tmp-dsh', runtime)
const home = join(dir, 'home')
const stateFile = join(dir, 'data', 'state.json')
const fixture = join(dir, 'duet-protocol-fixture')
const port = 3185
const token = randomUUID()
const captureAt = '2026-12-01T15:55:00.000Z'
const expectedDueAt = '2026-12-02T01:00:00.000Z'
const requestId = capturedDuetRequestId(Date.parse(captureAt))
const text = '明天上午九点提醒我查看合成的交接清单。'
const seenKey = 'kairos-voice:seen:' + requestId
const protocol = 'duet_agent_v1'
const dshInstall = process.env.KAIROS_DSH_INSTALL_DIR ?? 'D:/deepseekharness'
const voiceFront = process.env.KAIROS_DUET_FIXTURE_ROOT ?? join(homedir(), '.dsh', 'work', 'voice-front')
const adapter = join(voiceFront, 'adapter', 'src', 'source.js')
const connection = join(voiceFront, 'dsh-duet', 'src', 'host', 'agent-connection.mjs')

async function run(executable, args, env = {}) {
  const child = spawn(executable, args, { cwd: repo, windowsHide: true, stdio: 'inherit',
    env: { ...process.env, ...env } })
  assert.equal((await once(child, 'exit'))[0], 0, executable + ' ' + args.at(-1))
}

async function launch(action, interrupt = false) {
  const args = ['-NoProfile', '-File', join(repo, 'scripts', 'kairos-dev.ps1'), '-Action', action,
    '-RuntimeName', runtime, '-Port', String(port), '-DshInstallDir', dshInstall]
  if (action === 'Start') args.push('-MemoryV2Mode', 'legacy')
  await run('pwsh.exe', args, { KAIROS_DUET_RESTART_INTERRUPT: interrupt ? '1' : '0' })
}

async function prepare() {
  await Promise.all([access(adapter), access(connection)])
  await mkdir(fixture, { recursive: true })
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name: 'kairos-duet-protocol-fixture', version: '0.0.0', type: 'module', main: './index.mjs',
  }))
  // This loopback-only test route drives the production AgentConnection and adapter with a synthetic transcript.
  const source = [
    'import { AgentConnection } from ' + JSON.stringify(pathToFileURL(connection).href),
    'import { DuetSource } from ' + JSON.stringify(pathToFileURL(adapter).href),
    'export const inject = ["orchestrator", "webServer", "agents"]',
    'export const name = "kairos-duet-protocol-fixture"',
    'export function apply(ctx) {',
    '  const runtime = ctx.orchestrator',
    '  if (process.env.KAIROS_DUET_RESTART_INTERRUPT === "1") {',
    '    const prompt = runtime.sessions.prompt.bind(runtime.sessions)',
    '    runtime.sessions.prompt = async (...args) => {',
    '      if (args[1] === ' + JSON.stringify(requestId) + ') throw Error("synthetic Router interruption")',
    '      return prompt(...args)',
    '    }',
    '  }',
    '  ctx.effect(() => ctx.webServer.register({ kind:"exact", path:"/kairos-duet-protocol-fixture", async handler(req, res) {',
    '    if (req.method !== "POST" || req.headers["x-fixture-token"] !== ' + JSON.stringify(token) + ') { res.writeHead(403).end(); return }',
    '    const chunks = []',
    '    for await (const chunk of req) chunks.push(chunk)',
    '    const input = JSON.parse(Buffer.concat(chunks).toString())',
    '    let response',
    '    try {',
    '      await runtime.ready',
    '      if (input.tool) {',
    '        const agent = ctx.agents.get(runtime.masterId)',
    '        const tool = agent.ctx.tools.get("kairos_memory_apply", agent)',
    '        if (!tool) throw Error("Kairos Router tool not registered")',
    '        response = await tool.execute(input.tool, { signal: new AbortController().signal })',
    '      } else {',
    '        const source = new DuetSource({runtime, workspaceId:"duet-fixture", voice:()=>ctx.get("kairosVoice")})',
    '        const front = new AgentConnection({open: async () => source}, frame => {',
    '          if (frame.type === "duet.agent.response") response = frame',
    '        })',
    '        try {',
    '          await front.prepare("duet-fixture")',
    '          front.offer({ session:{ config:{ agent_protocol:"duet_agent_v1" } } })',
    '          front.handle(input)',
    '        } finally { front.close(); source.close() }',
    '      }',
    '    } catch (error) { res.writeHead(500).end(String(error.stack ?? error)); return }',
    '    res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify(response))',
    '  } }))',
    '}',
  ].join('\n')
  await writeFile(join(fixture, 'index.mjs'), source)
  const electron = join(dshInstall, 'DeepSeek Harness.exe')
  const cli = join(dshInstall, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  const env = { ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }
  await run(electron, ['--expose-internals', cli, '--profile', 'kairos-dev', '--from-default-profile', 'web', '--dump-config'], env)
  await run(electron, ['--expose-internals', cli, 'plugin', '--profile', 'kairos-dev', 'add', 'link:' + fixture.replaceAll('\\', '/')], env)
  await writeFile(join(home, 'profiles', 'kairos-dev', 'cordis.patch.yml'),
    '- insert:\n    - id: kairos-duet-protocol-fixture\n      name: kairos-duet-protocol-fixture\n')
}

const state = async () => JSON.parse(await readFile(stateFile, 'utf8'))

async function waitFor(read, label) {
  const deadline = Date.now() + 28_000
  do {
    const value = await read()
    if (value) return value
    await delay(160)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

async function send(frame) {
  const response = await fetch('http://127.0.0.1:' + port + '/kairos-duet-protocol-fixture', {
    method: 'POST', headers: { 'x-fixture-token': token, 'content-type': 'application/json' },
    body: JSON.stringify(frame), signal: AbortSignal.timeout(12_000),
  })
  const body = await response.text()
  assert.equal(response.status, 200, body)
  return JSON.parse(body)
}

async function relays() {
  const files = await readdir(join(home, 'sessions'), { recursive: true, withFileTypes: true })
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
      const prompt = event.data.content.find(item => item.type === 'text')?.text
      if (prompt?.includes('【语音前台转述】') && prompt.includes(text)) rows.push(prompt)
    }
  }
  return rows
}

let started = false
try {
  await prepare()
  await launch('Start', true)
  started = true
  const frame = { type: 'duet.agent.request', protocol, request_id: requestId, message: { text } }
  assert.deepEqual(await send(frame), { type: 'duet.agent.response', protocol, request_id: requestId, status: 200,
    body: { protocol, request_id: requestId, received: true, duplicate: false } })
  const before = await state()
  const pending = before[seenKey]
  assert.equal(pending.queued, false)
  const observationKey = 'kairos-memory:observation:' + pending.observationId
  assert.equal(before[observationKey].capturedAt, captureAt)
  assert.deepEqual(await relays(), [])
  await launch('Stop')
  started = false

  await launch('Start')
  started = true
  if (baseline) await delay(5_500)
  else {
    await waitFor(async () => (await state())[seenKey]?.queued, 'the acknowledged Duet turn to resume')
    await waitFor(async () => (await relays()).length === 1, 'one Router archive entry for the recovered Duet turn')
    const origin = { kind: 'observation', id: pending.observationId }
    const result = await send({ tool: {
      event: { eventKey: 'fixture-duet-handover', title: '合成交接清单',
        observationIds: [pending.observationId],
        timeIntent: { kind: 'source_calendar', days: 1, localTime: '09:00', origin } },
      services: [{ serviceKey: 'fixture-duet-notice', subject: '检查交接清单', text: '查看合成交接清单',
        delivery: 'notify', dueIntent: { kind: 'before_event', minutes: 0 }, channels: [{ source: 'duet', thread: 'duet:local', address: {} }] }],
    } })
    assert.equal(result.ok, true, JSON.stringify(result))
    const facts = Object.entries(await state()).filter(([key, fact]) => key.startsWith('kairos-memory:fact:') && fact.subject === '检查交接清单')
    assert.equal(facts.length, 1)
    assert.equal(facts[0][1].dueAt, expectedDueAt)
  }
  await launch('Stop')
  started = false
  const after = await state()
  assert.equal(after[seenKey].queued, !baseline)
  assert.deepEqual(after[observationKey], before[observationKey])
  const archived = await relays()
  assert.equal(archived.length, baseline ? 0 : 1)
  for (const prompt of archived) {
    assert(prompt.includes(captureAt))
    assert(prompt.includes(pending.observationId))
  }
  console.log(JSON.stringify({ runtime, port, duetAccepted: true, routerRelays: archived.length,
    captureAt, dueAt: baseline ? null : expectedDueAt, result: baseline ? 'stranded' : 'recovered' }, null, 2))
} finally {
  if (started) await launch('Stop')
}
