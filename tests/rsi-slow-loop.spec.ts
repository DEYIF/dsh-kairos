import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { startRuntime } from '@upstream-fixtures/host.ts'
import { registerDeviceApi, type DeviceApiHost } from '../src/device-api.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'
import { rsiTools } from '../src/rsi-tools.ts'

async function startSlowLoopSidecar() {
  let version = 0
  let bargeIns = 0
  let actionRule = ''

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}
    const path = req.url ?? '/'
    res.setHeader('content-type', 'application/json')

    if (path === '/playbook/active') {
      res.end(JSON.stringify({
        version, parentVersion: version > 0 ? version - 1 : null, triggerType: version > 0 ? 'slow_reflection' : 'init',
        changeSummary: actionRule || 'init', createdAt: '2026-12-09T00:00:00Z', rules: [],
        rendered: { gate: '', agenda: '', arbitration: '', action: actionRule, router: actionRule ? `### 行动与渠道 (Action)\n- ${actionRule}` : '' },
      }))
      return
    }
    if (path === '/observe') {
      res.end(JSON.stringify({
        traceId: 'tr_barge_1', decision: 'CANDIDATE', memoryIndexVersion: 1, playbookVersion: version,
        retrievedEvidence: [{ sourceId: 'feishu:om_1', text: '带钥匙' }],
        candidate: {
          intent: '出门提醒', summary: '出门带钥匙', urgency: 'medium',
          suggestedAction: 'notify', evidenceIds: ['feishu:om_1'], rationale: 'match',
        },
      }))
      return
    }
    if (path.startsWith('/traces/') && path.endsWith('/decision')) {
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (path === '/traces/reaction-by-delivery') {
      if (body.kind === 'barge_in') bargeIns++
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (path === '/rsi/reflect') {
      if (bargeIns > 0) {
        version += 1
        actionRule = '日常提醒只发飞书私聊，不触发 ESP32 语音播报。'
        res.end(JSON.stringify({
          promoted: true, fromVersion: version - 1, toVersion: version,
          diagnosedPatterns: ['ESP32 barge-in detected'],
          candidateScores: [{ summary: actionRule, regressions: 0, targetImprovement: bargeIns, accepted: true, reason: 'Passed' }],
          reason: 'Passed replay gate',
        }))
      } else {
        res.end(JSON.stringify({ promoted: false, fromVersion: version, toVersion: version, diagnosedPatterns: [], candidateScores: [], reason: 'No barge-ins' }))
      }
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}`,
    getBargeIns: () => bargeIns,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('Slow-loop implicit barge-in RSI', () => {
  it('captures ESP32 barge-in via device API, reflects, promotes Playbook, and updates Harness calibration', async () => {
    const sidecar = await startSlowLoopSidecar()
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
    })
    const dispose = bridge.install()
    cleanups.push(async () => dispose())

    // 1. Trigger a proactive observation
    await bridge.observeAndRoute({
      observationId: 'obs_1', modality: 'vision', occurredAt: '2026-12-09T10:00:00Z', text: '玄关出门',
    })

    // 2. Simulate ESP32 barge-in hitting /kairos/api/esp32/barge-in
    const routes: Parameters<DeviceApiHost['register']>[0][] = []
    registerDeviceApi({ register: route => { routes.push(route); return () => {} } }, host.runtime as never, {
      gatewayToken: 'gw-tok',
      bargeIn: input => bridge.recordBargeIn(input),
    })
    const bargeRoute = routes.find(r => r.path === '/kairos/api/esp32/barge-in')!
    const req = Object.assign(
      Readable.from([JSON.stringify({ deviceId: 'board-1', playbackId: 'test-playback-1', reason: 'user_interrupted_playback' })]),
      { method: 'POST', headers: { 'x-kairos-token': 'gw-tok' } },
    ) as unknown as IncomingMessage
    const res = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse
    await bargeRoute.handler(req, res)
    expect(sidecar.getBargeIns()).toBe(1)

    // 3. Run slow reflection via kairos_rsi_reflect tool
    const reflectTool = rsiTools({ client, onPlaybookUpdated: snap => bridge.updatePlaybook(snap) })
      .find(t => t.name === 'kairos_rsi_reflect')!
    const report = await reflectTool.execute({}, undefined) as { ok: boolean; promoted: boolean; toVersion: number }
    expect(report).toMatchObject({ ok: true, promoted: true, toVersion: 1 })

    // 4. Harness calibration now injects the promoted slow-loop rule into Router system prompt
    const masterPolicy = host.systemPrompts.get(host.runtime.masterId)!.find(s => s.name === 'dsh-superagent-policy')!
    expect(masterPolicy.text({ signal: new AbortController().signal })).toContain('日常提醒只发飞书私聊，不触发 ESP32 语音播报')
  })
})
