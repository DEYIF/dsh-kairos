import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { startRuntime } from '@upstream-fixtures/host.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'

async function startFakeSidecar() {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = []
  const sources = new Map<string, Record<string, unknown>>()
  const decisions = new Map<string, Record<string, unknown>>()
  const reactions: Array<{ traceId?: string; body: Record<string, unknown> }> = []

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}
    const path = req.url ?? '/'
    requests.push({ path, body })

    res.setHeader('content-type', 'application/json')
    if (path === '/playbook/active') {
      res.end(JSON.stringify({
        version: 0, parentVersion: null, triggerType: 'init', changeSummary: 'init',
        createdAt: '2026-12-09T00:00:00Z', rules: [],
        rendered: { gate: '', agenda: '', arbitration: '', action: '', router: '' },
      }))
      return
    }
    if (path === '/sources/upsert') {
      sources.set(String(body.sourceId), body)
      res.end(JSON.stringify({ ok: true, sourceId: body.sourceId, revision: body.revision, cached: false, hotCount: sources.size, indexVersion: 1 }))
      return
    }
    if (path === '/observe') {
      const traceId = 'tr_flow_1'
      const isEsp32Trigger = String(body.observationId ?? '').startsWith('obs_esp32')
      const hasOld = sources.has('feishu:om_old') && isEsp32Trigger
      res.end(JSON.stringify({
        traceId,
        decision: hasOld ? 'CANDIDATE' : 'SILENT',
        memoryIndexVersion: 1,
        playbookVersion: 0,
        retrievedEvidence: hasOld ? [{ sourceId: 'feishu:om_old', score: 0.91, text: String(sources.get('feishu:om_old')!.text) }] : [],
        ...(hasOld ? {
          candidate: {
            intent: '准备评审材料',
            summary: '结合三周前飞书要求与当前现场触发，建议派 Worker 准备材料并私聊交付',
            urgency: 'medium',
            suggestedAction: 'prepare_material',
            evidenceIds: ['feishu:om_old'],
            rationale: 'Matched long-term history',
          },
        } : {}),
      }))
      return
    }
    if (path.startsWith('/traces/') && path.endsWith('/decision')) {
      const traceId = decodeURIComponent(path.split('/')[2]!)
      decisions.set(traceId, body)
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (path.startsWith('/traces/') && path.endsWith('/reaction')) {
      const traceId = decodeURIComponent(path.split('/')[2]!)
      reactions.push({ traceId, body })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (path === '/traces/reaction-by-delivery') {
      reactions.push({ body })
      res.end(JSON.stringify({ ok: true, matchedTraceId: 'tr_flow_1' }))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ detail: 'not found' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    decisions,
    reactions,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('Memo-RSI proactive end-to-end flow', () => {
  it('ingests Feishu history, recalls on ambient ESP32 trigger, wakes DSH Router, and correlates telemetry', async () => {
    const sidecar = await startFakeSidecar()
    cleanups.push(sidecar.close)
    const host = await startRuntime()
    cleanups.push(() => host.stop())

    const stateMap = new Map<string, unknown>()
    const state = {
      get: <V>(k: string) => stateMap.get(k) as V | undefined,
      set: <V>(k: string, v: V | undefined) => { if (v === undefined) stateMap.delete(k); else stateMap.set(k, v) },
      keys: (p: string) => [...stateMap.keys()].filter(k => k.startsWith(p)),
    }

    const client = new MemoRsiClient(sidecar.url)
    const bridge = new ProactiveBridge({
      host: host.runtime as never,
      client,
      state,
      events: new EventStore(state),
      facts: new FactStore(state),
      principal: { feishuUserId: 'ou_owner' },
    })
    const dispose = bridge.install()
    cleanups.push(async () => dispose())

    // 1. Ingest weeks-old Feishu message
    await bridge.ingestInboxBatch([{
      id: 'om_old',
      source: 'feishu',
      conversation: 'oc_team',
      sender: 'ou_lead',
      capturedAt: '2026-11-15T09:00:00Z',
      text: '下个月评审会记得准备架构对比材料并带上门禁卡。',
    }])

    // 2. Ambient ESP32 observation recalls history and wakes Router
    const obsRes = await bridge.observeAndRoute({
      observationId: 'obs_esp32_1',
      modality: 'vision',
      occurredAt: '2026-12-09T10:00:00Z',
      actor: 'board-1',
      text: '用户在桌前打开评审会PPT并拿起门禁卡',
      visualSummary: '用户在桌前打开评审会PPT并拿起门禁卡',
    })
    expect(obsRes?.decision).toBe('CANDIDATE')
    expect(obsRes?.candidate?.evidenceIds).toEqual(['feishu:om_old'])

    const masterPrompts = host.deliveries.mock.calls.filter(([d]) => d.sessionId === host.runtime.masterId)
    expect(masterPrompts.some(p => p[0].text.includes('traceId=tr_flow_1') && p[0].text.includes('feishu:om_old'))).toBe(true)
    expect(sidecar.decisions.get('tr_flow_1')).toMatchObject({ outcome: 'queued', requestId: 'kairos-proactive:tr_flow_1' })
    expect(sidecar.decisions.get('tr_flow_1')).not.toHaveProperty('outboxIds')

    // 3. Telemetry correlates an ignored outbox settlement back to the sidecar
    host.runtime.outbox.send({
      id: 'kairos-proactive:tr_flow_1',
      channel: { source: 'uninstalled-channel', thread: 't1', address: {} },
      text: 'ignored test',
      kind: 'notice',
    })
    // Trigger channelIgnored via unknown allowed channel or direct barge-in
    await bridge.recordBargeIn({ deviceId: 'board-1', playbackId: 'kairos-proactive:tr_flow_1', reason: 'user_voice' })
    expect(sidecar.reactions.some(r => r.body.kind === 'barge_in' && r.body.outboxId === 'kairos-proactive:tr_flow_1')).toBe(true)
  })
})
