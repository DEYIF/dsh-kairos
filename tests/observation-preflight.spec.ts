import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)

it('reconciles window message IDs and playback receipts through read-only release inventory', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kairos-preflight-'))
  const main = join(directory, 'main')
  const pilot = join(directory, 'pilot')
  const databasePath = join(directory, 'host.sqlite')
  const playbackId = 'kairos-observation-intervention:notice-1'
  const secret = 'private data excluded from inventory'
  const chatId = 'oc_test'
  const instant = '2026-12-07T03:30:00.000Z'
  for (const profile of [main, pilot]) {
    mkdirSync(join(profile, 'kairos-inbox', 'feishu'), { recursive: true })
    writeFileSync(join(profile, 'state.json'), JSON.stringify(profile === main ? {
      'kairos-inbox:seen:feishu:om_shared': true,
      'kairos-memory:event:e1': { id: 'e1', source: { chatId, messageId: 'om_shared' }, title: secret },
      'kairos-memory:observation-task:t1': { id: 't1', status: 'cancelled', terminalReason: 'device_revoked', goal: secret },
    } : {}))
    writeFileSync(join(profile, 'kairos-inbox', 'feishu', 'shared.json'), JSON.stringify({
      id: 'om_shared', source: 'feishu', conversation: chatId, capturedAt: instant, text: secret,
    }))
  }
  writeFileSync(join(pilot, 'kairos-inbox', 'feishu', 'gap.json'), JSON.stringify({
    id: 'om_gap', source: 'feishu', conversation: chatId, capturedAt: instant, text: secret,
  }))
  mkdirSync(join(main, 'esp32-delivery'))
  writeFileSync(join(main, 'esp32-delivery', createHash('sha256').update(playbackId).digest('hex') + '.json'),
    JSON.stringify({ status: 'uncertain', error: secret }))
  const db = new DatabaseSync(databasePath)
  db.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE outbox (id TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.prepare('INSERT INTO outbox VALUES (?, ?)').run(playbackId, JSON.stringify({ status: 'pending', text: secret }))
  db.prepare('INSERT INTO ticket VALUES (?, ?)').run('ticket-1', JSON.stringify({ title: secret }))
  db.close()
  let oldGateway = false
  const gateway = createServer((req, res) => {
    expect(req.method).toBe('GET')
    expect(req.url).toBe('/health')
    res.end(JSON.stringify(oldGateway ? { connected: true } : {
      connected: true, observationProtocol: 1, observationEpoch: 'epoch-test', observationIsolated: true, foregroundBusy: false,
    }))
  })
  try {
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
    const { port } = gateway.address() as { port: number }
    const invocation = ['scripts/observation-preflight.mjs',
      '--main-data-dir', main, '--pilot-data-dir', pilot, '--host-db', databasePath,
      '--gateway', `http://127.0.0.1:${port}`,
      '--group', chatId, '--from', '2026-12-07T03:00:00Z', '--to', '2026-12-07T04:00:00Z', '--include-ids']
    const { stdout } = await run(process.execPath, invocation)
    expect(stdout).not.toContain(secret)
    expect(JSON.parse(stdout)).toMatchObject({
      gateway: { connected: true, compatible: true, isolated: true },
      separateDataDirectories: true,
      messages: { missingFromMain: ['om_gap'], acceptedByMain: ['om_shared'] },
      events: [{ id: 'e1', chatId, messageId: 'om_shared' }],
      work: { openTickets: ['ticket-1'] },
      outbox: [{ id: playbackId, status: 'pending', playback: 'uncertain' }],
      tasks: [{ id: 't1', status: 'cancelled', terminalReason: 'device_revoked' }],
    })
    oldGateway = true
    const rejected = await run(process.execPath, invocation.slice(0, -1)).catch(error => error)
    expect(rejected.code).toBe(2)
    expect(rejected.stdout).not.toContain('om_shared')
    expect(rejected.stdout).not.toContain(playbackId)
    expect(JSON.parse(rejected.stdout)).toMatchObject({
      gateway: { reachable: true, connected: true, compatible: false },
      messages: { missingFromMain: 1, acceptedByMain: 1 },
      outbox: { total: 1, pending: 1, uncertainPlayback: 1 },
    })
  } finally {
    gateway.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
