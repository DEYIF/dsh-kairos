import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { startRuntime } from '../../dsh-superagent-prototype/tests/fixtures/host.ts'
import * as sourcePlugin from '../src/index.ts'
import { INBOX_KIND } from '../src/inbox-kind.ts'

const sourceDirectory = process.env.KAIROS_REHEARSAL_DATA_DIR
const sourceDb = process.env.KAIROS_REHEARSAL_HOST_DB
const now = '2026-12-07T03:45:00.000Z'
const event = {
  id: 'example-event', eventKey: 'meeting', title: '样例会议', participants: [], context: '', facts: [], cues: [], links: [],
  status: 'active', revision: 1, createdAt: now, updatedAt: now,
}
const prefix = 'kairos-memory:'

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 20)
}

function projection() {
  if (sourceDirectory === undefined) return { [prefix + 'event:example-event']: event }
  const state = JSON.parse(readFileSync(join(sourceDirectory, 'state.json'), 'utf8')) as Record<string, Record<string, unknown>>
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(state)) {
    if (typeof value?.id !== 'string') continue
    if (key.startsWith(prefix + 'event:')) {
      const source = value.source as { chatId?: string; messageId?: string } | undefined
      result[key] = { ...event, id: value.id, eventKey: digest(String(value.eventKey ?? value.id)), status: value.status,
        time: value.time, revision: value.revision, createdAt: value.createdAt, updatedAt: value.updatedAt,
        ...(source?.chatId && source.messageId ? { source: { chatId: 'oc_' + digest(source.chatId), messageId: 'om_' + digest(source.messageId) } } : {}),
      }
    } else if (key.startsWith(prefix + 'fact:')) {
      result[key] = { id: value.id, kind: value.kind, subject: '样例工作', text: '样例工作', status: value.status,
        delivery: value.delivery, dueAt: value.dueAt, serviceKey: value.serviceKey,
        eventId: value.eventId, unitId: value.unitId, generation: value.generation,
        createdAt: value.createdAt, updatedAt: value.updatedAt, attempts: value.attempts, emissions: value.emissions }
    } else if (key.startsWith(prefix + 'unit:')) {
      result[key] = { id: value.id, eventId: value.eventId, eventRevision: value.eventRevision, title: '样例会议',
        status: value.status, importance: value.importance, revision: value.revision, serviceKeys: value.serviceKeys,
        services: Array.isArray(value.services) ? value.services.map(({ serviceKey, kind, factId, status, generation }) =>
          ({ serviceKey, kind, factId, status, generation })) : [],
        createdAt: value.createdAt, updatedAt: value.updatedAt }
    }
  }
  return result
}

function receiptProjection() {
  if (sourceDb === undefined) return [{ id: 'example-shipment', status: 'sent' }]
  const database = new DatabaseSync(sourceDb, { readOnly: true })
  try {
    return database.prepare("SELECT id, value ->> '$.status' AS status FROM outbox").all() as { id: string; status: string }[]
  } finally {
    database.close()
  }
}

it('starts the disabled candidate on copied business state and preserves DSH receipts', async () => {
  const records = projection()
  const receipts = receiptProjection()
  const plugin = sourceDirectory === undefined ? sourcePlugin : await import('../lib/index.js')
  const host = await startRuntime(store => {
    const insert = store.db.prepare('INSERT INTO outbox VALUES (?, ?)')
    for (const { id, status } of receipts) {
      insert.run(id, JSON.stringify({ id, status, text: '样例回执', channel: { source: INBOX_KIND, thread: 'test', address: {} }, kind: 'notice' }))
    }
  })
  const dataDir = join(host.directory, 'rehearsal')
  const providerDir = join(dataDir, 'kairos-inbox', 'feishu')
  mkdirSync(providerDir, { recursive: true })
  writeFileSync(join(dataDir, 'state.json'), JSON.stringify(records))
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({
    ...settings, sources: { ...settings.sources, [INBOX_KIND]: { enabled: true, config: { batchSize: 1, intervalSeconds: 2 } } },
  })
  const routes = new Map<string, (request: Request) => Response | Promise<Response>>()
  const disposers: (() => void)[] = []
  const requests: string[] = []
  vi.stubGlobal('fetch', async url => {
    requests.push(String(url))
    return Response.json({ connected: true, autonomous: true, observationProtocol: 1, observationEpoch: 'rehearsal',
      observationIsolated: true, foregroundBusy: false, deviceId: 'rehearsal' })
  })

  const boot = () => {
    plugin.apply({
      orchestrator: host.runtime, agents: host.agents, on: host.ctx.on.bind(host.ctx),
      webServer: {
        host: '127.0.0.1',
        register: (route: { path: string; resource: (request: Request) => Response | Promise<Response> }) =>
          (routes.set(route.path, route.resource), () => routes.delete(route.path)),
      },
      effect(work: () => void | (() => void)) {
        const dispose = work()
        if (dispose !== undefined) disposers.push(dispose)
      },
    } as never, plugin.Config.parse({ dataDir, configDir: join(host.directory, 'config') }))
  }
  const halt = () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }
  async function relay(chatId: string, messageId: string, text: string) {
    writeFileSync(join(providerDir, messageId + '.json'), JSON.stringify({
      id: messageId, conversation: chatId, sender: 'ou_rehearsal', capturedAt: now, text,
      source: 'feishu', chat_type: 'group',
    }))
    const sessionId = host.runtime.masterId
    const deliveryForId = () => host.deliveries.mock.calls.map(([call]) => call).find(call =>
      call.sessionId === sessionId && call.text.includes(`id=${messageId})`))
    await vi.waitFor(() => expect(deliveryForId()).toBeDefined(), { timeout: 3_000 })
    const agent = host.agents.get(sessionId)! as ReturnType<typeof host.agents.get> & { session: object }
    const message = agent.inbox.nextTurn.find(item => item.id === deliveryForId()!.id)!
    host.ctx.emit('session/event', agent.session as never, { type: 'turn/start' } as never)
    host.ctx.emit('session/event', agent.session as never, { type: 'user/message', data: message } as never)
    return { kind: 'message', id: `feishu:${messageId}` }
  }
  const finish = () => {
    const agent = host.agents.get(host.runtime.masterId)!
    agent.status = 'idle'
    host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  }

  try {
    boot()
    const overview = await routes.get('/kairos/api/overview')!(new Request('http://localhost/kairos/api/overview'))
    expect(overview.status).toBe(200)
    const panel = await overview.json() as { events: { id: string }[]; counts: { total: number } }
    for (const [key, value] of Object.entries(records)) {
      if (key.startsWith(prefix + 'event:')) expect(panel.events.map(event => event.id).includes((value as { id: string }).id)).toBe(true)
    }
    expect(panel.counts.total).toBe(Object.keys(records).filter(key => key.startsWith(prefix + 'fact:')).length)
    expect(receipts.every(receipt => host.runtime.outbox.status(receipt.id) === receipt.status)).toBe(true)
    expect(host.tools.get(host.runtime.masterId)?.has('kairos_conversation_observe')).toBe(false)
    expect(host.tools.get(host.runtime.masterId)?.has('kairos_memory_apply')).toBe(true)
    const tool = (name: string, input: unknown) => host.runTool(host.runtime.masterId, name, input)
    const ids: string[] = []
    for (const group of ['oc_rehearsal_a', 'oc_rehearsal_b']) {
      const origin = await relay(group, `om_${group}`, '安排发布演练例会')
      const result = await tool('kairos_memory_apply', {
        origin, event: { eventKey: 'release-rehearsal', title: '发布演练例会', time: '2026-12-07T04:00:00Z' },
      })
      expect(result).toMatchObject({ ok: true, event: { source: { chatId: group } } })
      ids.push((result.event as { id: string }).id)
      finish()
    }
    expect(new Set(ids).size).toBe(2)
    halt()
    boot()
    await relay('oc_rehearsal_a', 'om_after_rollback', '找出发布演练例会')
    const found = await tool('kairos_event_list', { query: '发布演练例会' })
    expect((found.events as { id: string }[]).map(event => event.id)).toEqual([ids[0]])
    expect(receipts.every(receipt => host.runtime.outbox.status(receipt.id) === receipt.status)).toBe(true)
    expect(requests.every(url => url.endsWith('/health'))).toBe(true)
    await host.runtime.idle()
    if (sourceDirectory !== undefined) console.log(JSON.stringify({ events: panel.events.length, facts: panel.counts.total, receipts: receipts.length }))
  } finally {
    halt()
    try { await host.stop() } finally { vi.unstubAllGlobals() }
  }
}, 15_000)
