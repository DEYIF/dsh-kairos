import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { buildArchitectureSnapshot } from '../scripts/status/architecture/introspect.mjs'
import { buildMemoryGraph } from '../scripts/status/architecture/graph.mjs'
import type { EventDeleteApiHost } from '../src/event-delete-api.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { registerRsiPanelApi } from '../src/rsi-panel-api.ts'
import type { ServiceAction } from '../src/service-delivery.ts'

function localPanel() {
  type Route = Parameters<EventDeleteApiHost['register']>[0]
  const handlers = new Map<string, Route['handler']>()
  const command = vi.fn()
  const respondToOffer = vi.fn().mockReturnValue(true)
  const rateAction = vi.fn().mockReturnValue(true)
  const offers = [{
    id: 'proposal', title: '检查清单', text: '整理待办材料', status: 'open' as const, channel: 'report' as const,
    createdAt: '2026-12-23T08:00:00Z', expiresAt: '2026-12-23T09:00:00Z',
  }]
  const actions: ServiceAction[] = []
  const host = '127.0.0.1:4000'
  const dispose = registerRsiPanelApi({
    host: '127.0.0.1', port: 4000,
    register(route) {
      handlers.set(route.path, route.handler)
      return () => handlers.delete(route.path)
    },
  }, new MemoRsiClient(''), undefined, undefined, {
    overview: () => ({ enabled: true, services: [], offers, actions, tools: [], workflows: [], audit: [] }),
    command, respondToOffer, rateAction,
  })
  async function request(method: string, data?: unknown, origin = 'http://' + host) {
    const req = Object.assign(Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []), {
      method, headers: { host, origin, 'x-kairos-request': '1' }, socket: { remoteAddress: '127.0.0.1' },
    })
    let status = 0
    let body: unknown
    const res = {
      writeHead(code: number) { status = code },
      end(value: string) { body = JSON.parse(value) },
    }
    await handlers.get('/kairos/api/rsi/services')!(req as unknown as IncomingMessage, res as unknown as ServerResponse)
    return { status, body }
  }
  return { command, dispose, request, handlers, actions, respondToOffer, rateAction, offers }
}

describe('emergent services panel', () => {
  it('accepts only explicit local responses to open suggestions and rejects stale state', async () => {
    const { request, respondToOffer, command, offers } = localPanel()
    expect((await request('GET')).body).toMatchObject({ offers })
    const accept = { kind: 'offer', offerId: 'proposal', accept: true }
    expect((await request('POST', accept, 'https://elsewhere.invalid')).status).toBe(403)
    expect((await request('POST', { ...accept, accept: 'yes' })).status).toBe(400)
    expect((await request('POST', { ...accept, actor: 'someone-else' })).status).toBe(400)
    expect(respondToOffer).not.toHaveBeenCalled()
    expect((await request('POST', accept)).status).toBe(200)
    expect(respondToOffer).toHaveBeenCalledWith('proposal', true)
    respondToOffer.mockReturnValueOnce(false)
    expect((await request('POST', { ...accept, accept: false })).status).toBe(409)
    expect(respondToOffer).toHaveBeenCalledWith('proposal', false)
    expect(command).not.toHaveBeenCalled()
  })

  it('only rates delivered actions and reports duplicate or unavailable feedback', async () => {
    const { request, rateAction, actions } = localPanel()
    const rating = { kind: 'rate', actionId: 'delivery', positive: false }
    const action = { actionId: 'delivery' } as ServiceAction
    actions.push(action)
    expect((await request('POST', rating)).status).toBe(409)
    action.deliveredAt = '2026-12-23T08:00:00Z'
    action.cancelled = true
    expect((await request('POST', rating)).status).toBe(409)
    action.cancelled = false
    expect((await request('POST', { ...rating, positive: null })).status).toBe(400)
    expect((await request('POST', rating, 'https://elsewhere.invalid')).status).toBe(403)
    expect(rateAction).not.toHaveBeenCalled()
    expect((await request('POST', rating)).status).toBe(200)
    expect(rateAction).toHaveBeenCalledWith('delivery', false)
    rateAction.mockReturnValueOnce(false)
    expect((await request('POST', { ...rating, positive: true })).status).toBe(409)
    expect(rateAction).toHaveBeenCalledWith('delivery', true)
  })

  it('works independently of sidecar availability and limits operations to the local panel', async () => {
    const { request, dispose, command, handlers } = localPanel()
    expect((await request('GET')).body).toMatchObject({ enabled: true, services: [], tools: [], audit: [] })
    expect((await request('PUT')).status).toBe(405)
    expect((await request('GET', undefined, 'https://elsewhere.invalid')).status).toBe(403)
    expect((await request('POST', { serviceId: 'a', kind: 'stop' }, 'https://elsewhere.invalid')).status).toBe(403)
    expect((await request('POST', { serviceId: 'a', kind: 'create' })).status).toBe(400)
    expect((await request('POST', { serviceId: 'a', kind: 'adopt' })).status).toBe(400)
    expect(command).not.toHaveBeenCalled()
    for (const kind of ['skip', 'stop', 'resume', 'crystallize']) {
      expect((await request('POST', { serviceId: 'a', kind })).status).toBe(200)
      expect(command).toHaveBeenLastCalledWith('a', kind, undefined)
    }
    dispose()
    expect(handlers.size).toBe(0)
  })

  it('requires a matching successful delivery before accepting adoption', async () => {
    const { request, actions, command } = localPanel()
    const payload = { serviceId: 'a', kind: 'adopt', actionId: 'one' }
    const action = { serviceId: 'a', actionId: 'one' } as ServiceAction
    actions.push(action)
    expect((await request('POST', payload)).status).toBe(409)
    action.deliveredAt = '2026-12-15T08:00:00Z'
    expect((await request('POST', { ...payload, serviceId: 'b' })).status).toBe(409)
    expect(command).not.toHaveBeenCalled()
    expect((await request('POST', payload)).status).toBe(200)
    expect(command).toHaveBeenCalledWith('a', 'adopt', 'one')
  })

  it('projects local service progress, receipts and tool verification without exporting executable source', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'kairos-service-panel-'))
    try {
      await writeFile(join(dataDir, 'state.json'), JSON.stringify({
        'kairos-service:definition:s': { serviceId: 's', goal: '汇总', progress: { progress: 1 }, evidenceIds: ['x'], content: 'hidden-field' },
        'kairos-service:action:a': { actionId: 'a', serviceId: 's', status: 'played', outboxIds: ['out1'], adopted: true },
        'kairos-service:audit': [{ serviceId: 's', kind: 'create', reason: '反复追问' }],
        'kairos-workflow:definition:t': { workflowId: 't', steps: ['match', 'once', 'voice'] },
        'kairos-workflow:tool:t': { toolId: 't', version: 1, testsPassed: 4, source: 'hidden-field' },
        'kairos-service:history': [{ text: 'hidden-field' }],
      }))
      const { live } = await buildArchitectureSnapshot({
        dataDir, serverPort: 59991, bridgePort: 59992, esp32BridgePort: 59993, memoRsiPort: 59994,
      })
      expect(live.emergent).toMatchObject({
        services: [{ goal: '汇总', evidenceIds: ['x'], progress: { progress: 1 } }],
        actions: [{ status: 'played', outboxIds: ['out1'], adopted: true }],
        audit: [{ serviceId: 's', reason: '反复追问' }],
        workflows: [{ workflowId: 't', steps: ['match', 'once', 'voice'] }],
        tools: [{ version: 1, testsPassed: 4 }],
      })
      expect(JSON.stringify(live.emergent)).not.toContain('hidden-field')
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('keeps revised and revoked dependencies out of the graph before the next index swap', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'kairos-service-graph-'))
    try {
      const memory = join(dataDir, 'memo-rsi', 'memory')
      const index = join(memory, 'indexes', 'index-v1')
      await mkdir(index, { recursive: true })
      await writeFile(join(memory, 'ledger.json'), JSON.stringify({
        formationVersion: 2, indexVersion: 1, activeIndexDir: 'index-v1',
        sources: { primary: { revision: '2' }, dependent: { revision: '1' } },
        hotIds: ['primary'], coldSourceIds: ['dependent'], revoked: { retired: {} },
        cache: {
          'primary@2': { decision: 'write', rewrite: '新记录', entities: ['新成员'] },
          'dependent@1': { decision: 'write', contextRevisions: { retired: '1' } },
        },
      }))
      const old = ['旧成员', '认识', '旧同事']
      await writeFile(join(index, 'kairos_owner.entity_list.json'), JSON.stringify(['旧成员', '旧同事']))
      await writeFile(join(index, 'kairos_owner.semantic.json'), JSON.stringify({ triples: [old] }))
      await writeFile(join(index, 'kairos_owner.episodic.json'), JSON.stringify({
        events: ['primary', 'dependent'].map(episode_id => ({
          episode_id, rewrite: '旧记录', entities: ['旧成员'], triples: [old], semantic: [old],
        })),
      }))
      const graph = await buildMemoryGraph({ dataDir })
      expect(graph.nodes.map(n => n.id).sort()).toEqual(['e:新成员', 'p:primary'])
      expect(JSON.stringify(graph.nodes)).not.toContain('旧')
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })
})
