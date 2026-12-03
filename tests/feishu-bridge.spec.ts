import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { it, expect, vi } from 'vitest'

const bridge = fileURLToPath(new URL('../scripts/feishu-bridge.mjs', import.meta.url))
const sendToken = 'fixture-bridge-token'
const allowedChat = 'oc_fixture_group'
const allowedUser = 'ou_fixture_recipient'

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

async function fixture(flags: string[], settings: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-feishu-bridge-'))
  const entry = join(dir, 'mock-lark.mjs')
  const log = join(dir, 'argv.jsonl')
  const inbox = join(dir, 'inbox')
  const port = await freePort()
  await writeFile(entry, [
    "import { appendFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    'appendFileSync(process.env.KAIROS_FIXTURE_ARGV, JSON.stringify(args) + "\\n")',
    "if (args.includes('consume')) {",
    '  console.log(JSON.stringify({message_id:"om_fixture",sender_id:"ou_fixture_sender",chat_id:"oc_fixture_group",',
    '    chat_type:"group",content:"Synthetic group message",create_time:"2026-12-03T01:02:03Z"}))',
    '  process.stdin.resume()',
    '} else { console.log(JSON.stringify({message_id:"om_fixture_sent"})) }',
  ].join('\n'))
  const child = spawn(process.execPath, [bridge, '--inbox', inbox, '--send-port', String(port), ...flags], {
    env: { ...process.env, LARK_CLI_ENTRY: entry, KAIROS_FIXTURE_ARGV: log,
      KAIROS_FEISHU_LARK_PROFILE: undefined, KAIROS_FEISHU_USERS: undefined,
      KAIROS_FEISHU_SEND_TOKEN: sendToken, KAIROS_FEISHU_CHATS: undefined, ...settings },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  child.stdout.resume()
  child.stderr.resume()
  const base = 'http://127.0.0.1:' + port
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  return {
    exited, inbox, calls,
    async ready() {
      await vi.waitFor(async () => expect((await fetch(base + '/health')).status).toBe(200), { timeout: 3000 })
      await vi.waitFor(async () => expect((await calls()).length).toBeGreaterThan(0), { timeout: 3000 })
    },
    send(body: object, token = sendToken) {
      return fetch(base + '/send', { method: 'POST', headers: { 'x-kairos-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'fixture-message', text: 'Synthetic bridge reply', ...body }) })
    },
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
      await rm(dir, { recursive: true, force: true })
    },
  }
}

it('uses the explicit bot profile and keeps a group-only bridge inside its chat allowlist', async () => {
  const f = await fixture(['--lark-profile', 'fixture-dev', '--chats', allowedChat, '--group-only'],
    { KAIROS_FEISHU_LARK_PROFILE: 'ignored-env-profile' })
  try {
    await f.ready()
    await vi.waitFor(async () => {
      const message = JSON.parse(await readFile(join(f.inbox, 'feishu', 'om_fixture.json'), 'utf8'))
      expect(message).toMatchObject({ source: 'feishu', conversation: allowedChat, capturedAt: '2026-12-03T01:02:03Z' })
    })
    expect((await f.send({ chatId: allowedChat }, 'wrong')).status).toBe(401)
    expect((await f.send({ userId: allowedUser })).status).toBe(403)
    expect((await f.send({ chatId: allowedChat, userId: allowedUser })).status).toBe(403)
    expect((await f.send({ chatId: 'oc_other' })).status).toBe(403)
    expect(await f.calls()).toEqual([['--profile', 'fixture-dev', 'event', 'consume', 'im.message.receive_v1', '--as', 'bot']])
    expect((await f.send({ chatId: allowedChat })).status).toBe(200)
    const [, sent] = await f.calls()
    expect(sent.slice(0, 6)).toEqual(['--profile', 'fixture-dev', 'im', '+messages-send', '--chat-id', allowedChat])
  } finally { await f.close() }
})

it('selects the bot from the environment and applies an exact private recipient allowlist', async () => {
  const f = await fixture([], { KAIROS_FEISHU_LARK_PROFILE: 'fixture-env', KAIROS_FEISHU_USERS: allowedUser })
  try {
    await f.ready()
    expect((await f.send({ userId: allowedUser + '_extra' })).status).toBe(403)
    expect((await f.send({ userId: allowedUser })).status).toBe(200)
    const [received, sent] = await f.calls()
    expect(received.slice(0, 2)).toEqual(['--profile', 'fixture-env'])
    expect(sent.slice(0, 6)).toEqual(['--profile', 'fixture-env', 'im', '+messages-send', '--user-id', allowedUser])
  } finally { await f.close() }
})

it.each([
  ['--group-only', '--chats', allowedChat],
  ['--group-only', '--lark-profile', 'fixture-dev'],
  ['--group-only', '--chats', allowedChat, '--lark-profile'],
  ['--lark-profile', 'bad&profile'],
  ['--users', ''],
])('rejects invalid isolation options %s before spawning the CLI', async (...flags) => {
  const f = await fixture(flags)
  try {
    expect((await f.exited)[0]).toBe(2)
    await expect(f.calls()).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await f.close() }
})

it('keeps the original CLI arguments when no profile or recipient override is supplied', async () => {
  const f = await fixture(['--chats', allowedChat])
  try {
    await f.ready()
    expect((await f.send({ userId: allowedUser })).status).toBe(200)
    const [received, sent] = await f.calls()
    expect(received).toEqual(['event', 'consume', 'im.message.receive_v1', '--as', 'bot'])
    expect(sent.slice(0, 4)).toEqual(['im', '+messages-send', '--user-id', allowedUser])
  } finally { await f.close() }
})
