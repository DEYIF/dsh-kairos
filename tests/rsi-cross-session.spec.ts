import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { startRuntime } from '@upstream-fixtures/host.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'
import { rsiTools } from '../src/rsi-tools.ts'

async function startRsiServer() {
  let version = 0
  const history = new Map<number, {
    version: number
    parentVersion: number | null
    triggerType: string
    changeSummary: string
    createdAt: string
    rules: Array<Record<string, unknown>>
    rendered: { gate: string; agenda: string; arbitration: string; action: string; router: string }
  }>()
  history.set(0, {
    version: 0, parentVersion: null, triggerType: 'init', changeSummary: 'baseline',
    createdAt: '2026-12-09T00:00:00Z', rules: [],
    rendered: { gate: '', agenda: '', arbitration: '', action: '', router: '' },
  })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}
    const path = req.url ?? '/'
    res.setHeader('content-type', 'application/json')

    if (path === '/playbook/active') {
      res.end(JSON.stringify(history.get(version)))
      return
    }
    if (path === '/rsi/feedback') {
      const nextVer = version + 1
      const ruleText = String(body.text)
      const routerText = `### 行动与渠道 (Action)\n- [strategic/r1] ${ruleText}`
      history.set(nextVer, {
        version: nextVer,
        parentVersion: version,
        triggerType: 'fast_explicit',
        changeSummary: ruleText,
        createdAt: '2026-12-09T00:01:00Z',
        rules: [{
          id: 'r1', slot: 'action', scope: 'owner', kind: 'strategic', text: ruleText,
          source: 'explicit_feedback', confidence: 0.95, helpfulCount: 0, harmfulCount: 0,
          status: 'active', createdAt: '2026-12-09T00:01:00Z', updatedAt: '2026-12-09T00:01:00Z',
        }],
        rendered: { gate: '准备出门才提醒', agenda: '', arbitration: '', action: ruleText, router: routerText },
      })
      version = nextVer
      res.end(JSON.stringify({
        ok: true,
        playbookVersion: version,
        changedSlots: ['gate', 'action'],
        diffSummary: ruleText,
        rendered: history.get(version)!.rendered,
      }))
      return
    }
    if (path === '/playbook/rollback') {
      const target = Number(body.targetVersion)
      const snap = history.get(target)!
      const nextVer = version + 1
      history.set(nextVer, {
        ...snap,
        version: nextVer,
        parentVersion: version,
        triggerType: 'rollback',
        changeSummary: `Rollback to v${target}`,
      })
      version = nextVer
      res.end(JSON.stringify(history.get(version)))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('Cross-session RSI calibration via DSH Harness', () => {
  it('propagates feedback from Router tool into brand-new DSH session system prompts and supports rollback', async () => {
    const server = await startRsiServer()
    cleanups.push(server.close)
    const host = await startRuntime()
    cleanups.push(() => host.stop())

    const stateMap = new Map<string, unknown>()
    const state = {
      get: <V>(k: string) => stateMap.get(k) as V | undefined,
      set: <V>(k: string, v: V | undefined) => { if (v === undefined) stateMap.delete(k); else stateMap.set(k, v) },
      keys: (p: string) => [...stateMap.keys()].filter(k => k.startsWith(p)),
    }
    const client = new MemoRsiClient(server.url)
    const bridge = new ProactiveBridge({
      host: host.runtime as never,
      client,
      state,
      events: new EventStore(state),
      facts: new FactStore(state),
    })
    const dispose = bridge.install()
    cleanups.push(async () => dispose())

    const tools = rsiTools({
      client,
      onPlaybookUpdated: snap => bridge.updatePlaybook(snap),
    })
    const feedbackTool = tools.find(t => t.name === 'kairos_feedback_record')!
    const rollbackTool = tools.find(t => t.name === 'kairos_playbook_rollback')!

    // 1. User gives explicit feedback in current session
    const fbRes = await feedbackTool.execute(
      feedbackTool.schema.parse({ text: '以后这类提醒只发我的飞书私聊，别用音箱播' }),
      undefined,
    ) as { ok: boolean; playbookVersion: number }
    expect(fbRes).toMatchObject({ ok: true, playbookVersion: 1 })

    // 2. Spin up a completely fresh DSH Runtime & ProactiveBridge (brand-new Session, zero prior chat history)
    const host2 = await startRuntime()
    cleanups.push(() => host2.stop())
    const stateMap2 = new Map<string, unknown>()
    const state2 = {
      get: <V>(k: string) => stateMap2.get(k) as V | undefined,
      set: <V>(k: string, v: V | undefined) => { if (v === undefined) stateMap2.delete(k); else stateMap2.set(k, v) },
      keys: (p: string) => [...stateMap2.keys()].filter(k => k.startsWith(p)),
    }
    const bridge2 = new ProactiveBridge({
      host: host2.runtime as never,
      client,
      state: state2,
      events: new EventStore(state2),
      facts: new FactStore(state2),
    })
    const dispose2 = bridge2.install()
    cleanups.push(async () => dispose2())
    await bridge2.syncPlaybook()

    const freshMasterPolicy = host2.systemPrompts.get(host2.runtime.masterId)!.find(s => s.name === 'dsh-superagent-policy')!
    const promptInFreshSession = freshMasterPolicy.text({ signal: new AbortController().signal })
    expect(promptInFreshSession).toContain('## Personal Calibration [kairos-playbook v1]')
    expect(promptInFreshSession).toContain('只发我的飞书私聊，别用音箱播')
    expect(bridge2.currentPlaybook()?.rendered.gate).toContain('准备出门才提醒')

    // 3. Rollback on host1 restores baseline empty calibration across sessions
    const rbRes = await rollbackTool.execute(
      rollbackTool.schema.parse({ targetVersion: 0, reason: '恢复默认策略' }),
      undefined,
    ) as { ok: boolean; playbookVersion: number }
    expect(rbRes).toMatchObject({ ok: true, playbookVersion: 2 })
    const masterPolicy = host.systemPrompts.get(host.runtime.masterId)!.find(s => s.name === 'dsh-superagent-policy')!
    const promptAfterRollback = masterPolicy.text({ signal: new AbortController().signal })
    expect(promptAfterRollback).not.toContain('只发我的飞书私聊')
  })
})
