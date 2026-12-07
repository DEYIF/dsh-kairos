import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'

const string = { type: 'string' }

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function jsonFiles(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true }).filter(file => file.isFile() && file.name.endsWith('.json'))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

function scanMessages(directory, group, from, to) {
  const provider = join(directory, 'kairos-inbox', 'feishu')
  const messages = new Set()
  let invalid = 0
  for (const file of jsonFiles(provider)) {
    try {
      const item = readJson(join(provider, file.name))
      if (item.source !== undefined && item.source !== 'feishu') continue
      if (item.conversation !== group) continue
      const timestamp = Date.parse(item.capturedAt ?? item.at ?? '')
      if (!Number.isFinite(timestamp) || typeof item.id !== 'string') invalid++
      else if (timestamp >= from && timestamp < to) messages.add(item.id)
    } catch {
      invalid++
    }
  }
  return { messages: [...messages].sort(), invalid }
}

function stateRecords(state, prefix) {
  return Object.entries(state).filter(([key]) => key.startsWith(prefix)).map(([, value]) => value)
}

function playbackReceipts(directory) {
  const ledger = join(directory, 'esp32-delivery')
  const receipts = new Map()
  for (const file of jsonFiles(ledger)) {
    if (!/^[0-9a-f]{64}\.json$/.test(file.name)) continue
    try {
      const { status } = readJson(join(ledger, file.name))
      receipts.set(file.name.slice(0, -5), ['played', 'interrupted', 'uncertain'].includes(status) ? status : 'unknown')
    } catch {
      receipts.set(file.name.slice(0, -5), 'unreadable')
    }
  }
  return receipts
}

function hostSnapshot(database) {
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    db.exec('BEGIN')
    const work = db.prepare("SELECT id FROM ticket WHERE value ->> '$.ended.outcome' IS NULL ORDER BY id").all()
    const outbox = db.prepare("SELECT id, value ->> '$.status' AS status FROM outbox ORDER BY id").all()
    return { openTickets: work.map(row => row.id), outbox }
  } finally {
    db.close()
  }
}

async function gatewayHealth(gateway) {
  const url = new URL('/health', gateway)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Gateway URL must use loopback HTTP')
  }
  try {
    const result = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3_000) })
    if (!result.ok) return { reachable: false, compatible: false }
    const value = await result.json()
    return {
      reachable: true,
      connected: value.connected === true,
      compatible: value.observationProtocol === 1 && typeof value.observationEpoch === 'string'
        && value.observationEpoch.length > 0 && typeof value.observationIsolated === 'boolean' && typeof value.foregroundBusy === 'boolean',
      ...(typeof value.observationIsolated === 'boolean' ? { isolated: value.observationIsolated } : {}),
    }
  } catch {
    return { reachable: false, compatible: false }
  }
}

function inventory(values, gateway) {
  const main = realpathSync(values['main-data-dir'])
  const pilot = values['pilot-data-dir'] === undefined ? undefined : realpathSync(values['pilot-data-dir'])
  const state = readJson(join(main, 'state.json'))
  const events = stateRecords(state, 'kairos-memory:event:').filter(event => event?.id !== undefined).map(event => ({
    id: event.id, chatId: event.source?.chatId, messageId: event.source?.messageId,
  })).filter(event => values.group === undefined || event.chatId === values.group)
  const tasks = stateRecords(state, 'kairos-memory:observation-task:').filter(task => task?.id !== undefined).map(task => ({
    id: task.id, status: task.status, terminalReason: task.terminalReason, deliveryId: task.incident?.id,
  }))
  const { openTickets, outbox: hostOutbox } = hostSnapshot(values['host-db'])
  const ledger = playbackReceipts(main)
  const outbox = hostOutbox.map(row => {
    const deliveryHash = createHash('sha256').update(row.id).digest('hex')
    const playback = ledger.get(deliveryHash)
    ledger.delete(deliveryHash)
    return { id: row.id, status: row.status ?? 'unknown', ...(playback === undefined ? {} : { playback }) }
  })
  const { group, from, to } = values
  let messages
  if (group !== undefined) {
    const mainInbox = scanMessages(main, group, Date.parse(from), Date.parse(to))
    const pilotInbox = scanMessages(pilot, group, Date.parse(from), Date.parse(to))
    const mainMessages = new Set(mainInbox.messages)
    const acceptedByMain = mainInbox.messages.filter(id => state['kairos-inbox:seen:feishu:' + id] === true)
    messages = {
      acceptedByMain,
      waitingInMain: mainInbox.messages.filter(id => !acceptedByMain.includes(id)),
      missingFromMain: pilotInbox.messages.filter(id => !mainMessages.has(id)),
      invalid: { main: mainInbox.invalid, pilot: pilotInbox.invalid },
    }
  }
  const includeIds = values['include-ids']
  const countOrList = items => includeIds ? items : items.length
  return {
    gateway,
    ...(pilot === undefined ? {} : { separateDataDirectories: main !== pilot }),
    ...(messages === undefined ? {} : { messages: {
      acceptedByMain: countOrList(messages.acceptedByMain),
      waitingInMain: countOrList(messages.waitingInMain),
      missingFromMain: countOrList(messages.missingFromMain),
      invalid: messages.invalid,
    } }),
    events: countOrList(events),
    work: { openTickets: countOrList(openTickets) },
    outbox: includeIds ? outbox : {
      total: outbox.length,
      pending: outbox.filter(row => row.status === 'pending').length,
      uncertainPlayback: outbox.filter(row => ['uncertain', 'unreadable', 'unknown'].includes(row.playback)).length,
    },
    playbackOnly: countOrList([...ledger].map(([deliveryHash, status]) => ({ deliveryHash, status }))),
    tasks: countOrList(tasks),
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    'main-data-dir': string, 'pilot-data-dir': string, 'host-db': string, gateway: string,
    group: string, from: string, to: string, 'include-ids': { type: 'boolean' },
  } })
  if (values['main-data-dir'] === undefined || values['host-db'] === undefined || values.gateway === undefined) {
    throw new Error('Provide --main-data-dir, --host-db and --gateway')
  }
  if ([values.group, values.from, values.to].some(value => value !== undefined)
      && (values.group === undefined || values['pilot-data-dir'] === undefined || !(Date.parse(values.from) < Date.parse(values.to)))) {
    throw new Error('Window inventory requires --group, --pilot-data-dir and increasing --from/--to')
  }
  const result = inventory(values, await gatewayHealth(values.gateway))
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  if (!result.gateway.compatible || result.separateDataDirectories === false) process.exitCode = 2
}

main().catch(error => {
  process.stderr.write((error instanceof SyntaxError ? 'Inventory could not parse its state input' : error.message) + '\n')
  process.exitCode = 1
})
