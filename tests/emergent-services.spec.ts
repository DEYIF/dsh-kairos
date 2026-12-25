import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JsonState } from '../src/data.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { UnitStore } from '../src/units.ts'
import { EmergentServices } from '../src/emergent-services.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'
import { notifyFact } from '../src/source.ts'
import { bindOutbox, withReceipts } from '../src/service-delivery.ts'
import { esp32Kind } from '../src/esp32-kind.ts'
import { inboxKind } from '../src/inbox-kind.ts'
import { MemoRsiClient, type ObserveInput } from '../src/memo-rsi-client.ts'

const cleanup: string[] = []
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const definition = {
  goal: '提醒换卷', actor: '小毛', subject: '小毛', condition: '准备出门且纸量不足', action: 'voice',
  success: '带上备用卷', content: '小毛，纸不多了。', origin: 'agreement', recurring: true,
  evidenceIds: ['feishu:start'], spec: { mode: 'once', threshold: 1, maxGapSeconds: 90, windowSeconds: 0 },
}
const first = { kind: 'create', value: 'yes', definition, reason: '主动机会' }
const t = (n: number) => new Date(Date.UTC(2026, 11, 15, 5, 0, n)).toISOString()

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-auto-'))
  cleanup.push(dir)
  const principal = { feishuUserId: 'ou_mom' }
  const client = new MemoRsiClient('http://unused.invalid')
  const decision = vi.spyOn(client, 'recordAgentDecision')
  vi.spyOn(client, 'recordTraceDecision').mockResolvedValue({ ok: true })
  vi.spyOn(client, 'recordTraceReaction').mockResolvedValue({ ok: true })
  vi.spyOn(client, 'delivery').mockResolvedValue({})
  vi.spyOn(client, 'upsertSource').mockResolvedValue({ ok: true } as never)
  const host = { outbox: { withdraw: vi.fn() } }
  function start() {
    const state = new JsonState(join(dir, 'state.json'))
    const facts = new FactStore(state)
    const events = new EventStore(state)
    const units = new UnitStore(state)
    const services = new EmergentServices({ state, client, facts, events, units, principal, host, enabled: true })
    const bridge = new ProactiveBridge({ client, state, events, facts, host: host as never, services })
    const notify = vi.fn()
    const ctx = { state, notify, threads: { describe: vi.fn() }, deployment: { stateDir: dir } }
    async function observe(n: number, changes: object[], actor = '小毛') {
      const obs: ObserveInput = { observationId: 'obs' + n, occurredAt: t(n), modality: 'voice', text: '测试' }
      decision.mockResolvedValueOnce({ traceId: 'trace' + n, speaker: actor, changes })
      await services.observe(obs, '')
    }
    // Receipt tests begin with an Agent action grounded in a separate scene, never in a rule utterance.
    async function scene(n: number, changes: object[]) {
      decision.mockResolvedValueOnce({ traceId: 'scene' + n, changes })
      await services.observe({ observationId: 'scene' + n, modality: 'vision', text: '出门前纸量不足', occurredAt: t(n) }, '')
    }
    function deliver(index: number) {
      const fact = facts.get(services.actions()[index]!.factId)!
      notifyFact(ctx as never, facts, fact, 200, principal)
      return notify.mock.calls.at(-1)![0]
    }
    return { client, decision, services, bridge, events, facts, state, notify, host, observe, scene, deliver, restart: start }
  }
  return start()
}

describe('automatic services', () => {
  it('boundary K01 · both quoted group speech and questions reach DSH without a second planner', async () => {
    const h = harness()
    const group = { source: 'feishu', sender: 'ou_mom', conversation: 'oc_team' }
    await h.bridge.ingestInboxBatch([
      { ...group, id: 'line', at: t(0), text: '这句是排练的台词，小明，等会儿出门要带伞。' },
      { ...group, id: 'question', at: t(2), text: '凯洛斯，今天下雨吗？' },
    ])
    expect(h.services.overview().timeline).toEqual([])
    expect(h.decision).not.toHaveBeenCalled()
    expect(h.client.upsertSource).toHaveBeenCalledTimes(2)
    expect(h.services.services()).toHaveLength(0)
    expect(h.services.actions()).toHaveLength(0)
  })

  it.each([
    [2999, 0], [3000, 1], [90000, 1], [90001, 0],
  ])('boundary K02 · a follow-up at +%i ms is at most one neutral observation', async (ms, expected) => {
    const h = harness()
    await h.scene(0, [first])
    h.services.receipt(h.deliver(0).id, 'played')
    const action = h.services.actions()[0]!
    const occurredAt = new Date(Date.parse(action.deliveredAt!) + ms).toISOString()
    const post = { observationId: 'after', occurredAt, modality: 'vision' as const, text: '带上了备用卷' }
    h.services.postObservation(post, 3000, 90000)
    h.services.postObservation(post, 3000, 90000)
    expect(h.client.recordTraceReaction).toHaveBeenCalledTimes(expected)
    if (expected) expect(h.client.recordTraceReaction).toHaveBeenCalledWith(action.traceId, expect.objectContaining({
      actionId: action.actionId, kind: 'post_intervention_observation', polarity: 'neutral',
    }))
    expect(h.services.actions()[0]?.adopted).toBeFalsy()
  })

  it('boundary K02 · two overlapping voice reminders cannot both claim a later action', async () => {
    const h = harness()
    const second = { ...first, definition: { ...definition, goal: '收书', condition: '出门前书还在桌上', content: '把书收好' } }
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(t(0))
      await h.scene(0, [first])
      h.services.receipt(h.deliver(0).id, 'played')
      vi.setSystemTime(t(15))
      await h.scene(15, [second])
      h.services.receipt(h.deliver(1).id, 'played')
      expect(h.services.actions().map(a => a.deliveredAt)).toEqual([t(0), t(15)])
      h.services.postObservation({ observationId: 'both', occurredAt: t(20), modality: 'vision', text: '带上了备用卷' }, 3000, 90000)
      expect(h.client.recordTraceReaction).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['interrupted', 'cancelled'] as const)('boundary K03 · repeated %s receipts change only the intended opportunities', async status => {
    let h = harness()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(t(0))
      await h.scene(0, [first])
      const serviceId = h.services.services()[0]!.serviceId
      async function enter(n: number) {
        const sample = { serviceId, kind: 'sample', reason: '再次出门' }
        vi.setSystemTime(t(n - 1))
        await h.observe(n - 1, [{ ...sample, value: 'no' }])
        vi.setSystemTime(t(n))
        await h.observe(n, [{ ...sample, value: 'yes' }])
      }
      const id = h.deliver(0).id
      h.services.receipt(id, status)
      h.services.receipt(id, status)
      expect(h.services.services()[0]?.state).toBe('completed')
      expect(h.client.recordTraceReaction).not.toHaveBeenCalled()
      expect(h.services.actions()[0]?.status).toBe(status)
      await enter(10)
      expect(h.services.actions()).toHaveLength(2)
      h.services.receipt(h.deliver(1).id, status)
      h = h.restart()
      await enter(1809)
      expect(h.services.actions()).toHaveLength(3)
      expect(h.services.overview().audit.filter(a => a.serviceId === serviceId && a.kind === 'paused')).toHaveLength(0)
      h.services.receipt(h.deliver(2).id, status)
      await enter(1811)
      expect(h.services.actions()).toHaveLength(4)
      h.services.receipt(h.deliver(3).id, status)
      await enter(4000)
      expect(h.services.actions()).toHaveLength(5)
      expect(h.services.services()[0]?.state).toBe('completed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a recorder out of speaker identity, feedback and service recipients', async () => {
    const h = harness()
    const device = 'desk-board-7'
    const route = await h.bridge.routeUtterance({
      id: 'turn', device, modality: 'audio', createdAt: t(1), capturedAt: t(1), trigger: 'esp32-voice',
      summary: '能听见吗', transcript: '能听见吗', artifactPath: '', artifactBytes: 0, contentType: 'audio/wav',
    })
    expect(h.client.upsertSource).toHaveBeenCalledWith(expect.objectContaining({ actor: '未知说话者' }), undefined)
    expect(route).toEqual({ directed: 'defer' })
    expect(h.decision).not.toHaveBeenCalled()
    expect(h.state.get('kairos-memo:source:voice:turn')).toMatchObject({ actor: '未知说话者' })
    h.state.set('kairos-memory:observation:turn', { device })
    h.state.set('kairos-memory:observation:old', { device: 'legacy-station' })
    for (const actor of [device, 'lckfb-szpi', '未知说话者', 'legacy-station']) {
      await h.observe(h.decision.mock.calls.length + 1, [{ ...first,
        definition: { ...definition, actor, evidenceIds: [actor === device ? 'voice:turn' : 'voice:old'] } }])
    }
    expect(h.decision.mock.calls[0]![0].history).toEqual([])
    expect(h.services.services()).toHaveLength(0)
    expect(h.services.actions()).toHaveLength(0)
    await h.scene(9, [first])
    expect(h.services.actions()[0]).toMatchObject({ actor: '小毛' })
  })

  it('passes the inbox to DSH and records an Agent decision once, links receipt before learning, then reuses the generated tool after restart', async () => {
    const h = harness()
    h.decision.mockResolvedValueOnce({ traceId: 'tr', changes: [first] })
    const batch = [{ id: 'start', source: 'feishu', sender: 'ou_mom', capturedAt: t(0), conversation: 'oc_team', text: '约定' }]
    expect(await h.bridge.ingestInboxBatch(batch)).toEqual([])
    expect(await h.bridge.ingestInboxBatch(batch)).toEqual([])
    expect(h.decision).not.toHaveBeenCalled()
    const origin = { observationId: 'feishu:start', modality: 'feishu' as const, actor: 'ou_mom',
      conversationId: 'oc_team', occurredAt: t(0), text: '约定' }
    await h.services.observe(origin, '')
    await h.services.observe(origin, '')
    expect(h.decision).toHaveBeenCalledTimes(1)
    expect(h.services.actions()).toHaveLength(0)
    h.decision.mockResolvedValueOnce({ traceId: 'observed', changes: [{
      kind: 'sample', serviceId: h.services.services()[0]!.serviceId, value: 'yes', reason: '独立的现场证据',
    }] })
    await h.bridge.observeAndRoute({ observationId: 'ready', occurredAt: new Date(Date.parse(t(0)) + 500).toISOString(),
      modality: 'vision', text: '出门时看见只剩一小段纸' })
    expect(h.services.actions()).toHaveLength(1)
    expect(h.services.services()[0]?.progress?.engine).toBe('interpreted')
    const msg = h.deliver(0)
    expect(msg.id).toContain('kairos-reminder:')
    expect(h.services.actions()[0]?.deliveredAt).toBeUndefined()
    const fetch = vi.fn().mockResolvedValue(Response.json({ status: 'played' }))
    vi.stubGlobal('fetch', fetch)
    const channel = withReceipts(esp32Kind, h.state, h.services.receipt.bind(h.services)).channel!
    const sent = await channel.send({ commands: {} }, msg)
    expect(sent).toBe('sent')
    expect(h.services.actions()[0]?.status).toBe('played')
    await channel.send({ commands: {} }, msg)
    expect(fetch).toHaveBeenCalledTimes(1)
    const a = h.services.actions()[0]!
    const post = { observationId: 'post', occurredAt: new Date(Date.parse(a.deliveredAt!) + 4000).toISOString(), text: '新观察', modality: 'vision' as const }
    h.services.postObservation(post, 3000, 90000)
    h.services.postObservation(post, 3000, 90000)
    expect(h.client.recordTraceReaction).toHaveBeenCalledTimes(1)
    const sample = { kind: 'sample', serviceId: a.serviceId, reason: '再次观察' }
    await h.observe(1, [{ ...sample, kind: 'adopt', actionId: a.actionId }])
    await h.observe(2, [{ ...sample, value: 'no' }])
    await h.observe(3, [{ ...sample, value: 'yes' }])
    const second = h.deliver(1)
    h.services.receipt(second.id, 'played')
    await h.observe(4, [{ ...sample, kind: 'adopt', actionId: h.services.actions()[1]!.actionId }])
    expect(h.services.workflows.list()[0]!.testsPassed).toBeGreaterThan(0)
    const restarted = h.restart()
    await restarted.observe(5, [{ ...sample, value: 'no' }])
    await restarted.observe(6, [{ ...sample, value: 'yes' }])
    expect(restarted.services.services()[0]?.progress?.engine).toBe('generated')
    expect(restarted.services.actions()).toHaveLength(3)
  })

  it('isolates stop by actor and action, withdraws pending messages, and rejects late worker results', async () => {
    const h = harness()
    await h.scene(0, [first, { ...first, definition: { ...definition, actor: 'ou_mom', action: 'report' } }])
    const [voice, report] = h.services.actions()
    expect(voice!.actor).toBe('小毛')
    const stop = { kind: 'stop', serviceId: voice!.serviceId, reason: '不再需要' }
    await h.observe(1, [stop], 'ou_mom')
    expect(h.services.services()[0]?.state).toBe('completed')
    const msg = h.deliver(0)
    await h.observe(2, [stop])
    expect(h.host.outbox.withdraw).toHaveBeenCalledWith(msg.id)
    expect(await withReceipts(esp32Kind, h.state, vi.fn()).channel!.send({ commands: {} }, msg)).toBe('gone')
    expect(h.services.actions()[1]?.cancelled).toBeUndefined()
    await h.observe(3, [{ ...stop, serviceId: report!.serviceId }], 'ou_mom')
    expect(bindOutbox(h.state, report!.factId, 'kairos-result:late', 'late')).toBe(false)
    const restarted = h.restart()
    await restarted.observe(4, [first])
    expect(restarted.services.actions()).toHaveLength(2)
  })

  it('does not count unplugged minutes, recovers continuous time and cancels on source withdrawal', async () => {
    let h = harness()
    const spec = { mode: 'continuous', threshold: 2700, maxGapSeconds: 60, windowSeconds: 0 }
    await h.observe(0, [{ ...first, definition: { ...definition, spec } }])
    const sample = { kind: 'sample', serviceId: h.services.services()[0]!.serviceId, value: 'yes', reason: '观测' }
    await h.observe(2700, [sample])
    expect(h.services.actions()).toHaveLength(0)
    for (let i = 1; i <= 45; i++) {
      if (i === 25) h = h.restart()
      await h.observe(2700 + i * 60, [sample])
    }
    expect(h.services.actions()).toHaveLength(1)
    h.services.revoke('feishu:start')
    expect(h.services.actions()[0]?.cancelled).toBe(true)
    h.services.command(sample.serviceId, 'resume')
    expect(h.services.services()[0]?.state).toBe('stopped')
  })

  it('attaches real Feishu message IDs and never attributes unknown interruptions to another service', async () => {
    const h = harness()
    await h.observe(0, [{ ...first, definition: { ...definition, actor: 'ou_mom', action: 'message' } }])
    const msg = h.deliver(0)
    expect(msg.channel.address.userId).toBe('ou_mom')
    vi.stubEnv('KAIROS_FEISHU_SEND_TOKEN', 'local-only')
    msg.attachments = [{ name: 'example.md', path: '/example.md' }]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ status: 'sent', messageId: 'om_A', files: [{ messageId: 'om_B' }] })))
    await withReceipts(inboxKind, h.state, h.services.receipt.bind(h.services)).channel!.send({ commands: {} }, msg)
    vi.unstubAllEnvs()
    expect(h.services.actions()[0]?.messageIds).toEqual(['om_A', 'om_B'])
    expect(h.services.receipt('unknown', 'interrupted')).toBe(false)
    expect(h.client.recordTraceReaction).not.toHaveBeenCalled()
    const a = h.services.actions()[0]!
    for (const replyTo of ['om_unknown', 'om_B']) {
      h.decision.mockResolvedValueOnce({ traceId: 'tr-' + replyTo, changes: [
        { kind: 'adopt', reason: '引用结果继续使用', actionId: a.actionId, serviceId: a.serviceId },
      ] })
      await h.bridge.ingestInboxBatch([{ source: 'feishu', id: replyTo, sender: 'ou_mom',
        conversation: 'dm', text: '按这个版本继续', replyTo, capturedAt: t(1) }])
      await h.services.observe({ observationId: 'feishu:' + replyTo, modality: 'feishu', actor: 'ou_mom',
        conversationId: 'dm', text: '按这个版本继续', replyTo, occurredAt: t(1) }, '')
      expect(h.services.actions()[0]?.adopted ?? false).toBe(replyTo === 'om_B')
    }
  })

  it('does not use a future condition as proof of its own occurrence', async () => {
    const h = harness()
    h.decision.mockResolvedValueOnce({ traceId: 'tr', changes: [first] })
    await h.services.observe({ observationId: 'feishu:start', modality: 'feishu', text: '以后出门前检查余纸', occurredAt: t(0) }, '')
    expect(h.services.services()).toHaveLength(1)
    expect(h.services.actions()).toHaveLength(0)
  })

  it('separates a latent decision from its evidence and withdraws an unplayed action on correction', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(t(8))
    const h = harness()
    await h.observe(0, [])
    const def = { ...definition, visualWatch: '物品之间的相对位置', recurring: false, origin: 'latent',
      evidenceIds: ['obs0', 'older', 'update'] }
    h.decision.mockResolvedValueOnce({ traceId: 'decision', changes: [{ ...first, definition: def }],
      memoryEvidence: [
        { sourceId: 'older', kind: 'cold_graph', text: '上次约定的用途', occurredAt: t(-20), modality: 'voice' },
        { sourceId: 'unrelated', kind: 'hot_buffer', text: '无关记忆' },
      ] })
    await h.services.observe({ observationId: 'update', occurredAt: t(1), modality: 'feishu', text: '计划变了' }, '')
    expect(h.services.actions()).toHaveLength(0)
    expect(h.bridge.visualWatchActive()).toBe(true)
    expect(h.bridge.visualFocusHint()).toContain(def.visualWatch)
    const { serviceId } = h.services.services()[0]!
    const sample = { kind: 'sample', serviceId, value: 'yes', reason: '条件成立' }
    await h.observe(2, [sample])
    async function see(n: number, value = 'yes') {
      h.decision.mockResolvedValueOnce({ traceId: 'vision' + n, changes: [{ ...sample, value }] })
      await h.bridge.observeAndRoute({ observationId: 'img' + n, modality: 'vision', text: '位置变化',
        occurredAt: t(n), frameTimes: [t(n-1), t(n)] })
    }
    await see(1)
    expect(h.services.actions()).toHaveLength(0)
    await see(4)
    const entries = h.services.overview().timeline
    expect(entries.map(e => e.decision)).toEqual(['ignore', 'wait', 'ignore', 'ignore', 'schedule'])
    expect(entries[1]).toMatchObject({ modelValue: 'yes', evidence: [{ kind: 'history' }, { kind: 'cold_graph' }] })
    expect(entries.at(-1)).toMatchObject({ traceId: 'vision4', frameTimes: [t(3), t(4)],
      actionId: h.services.actions()[0]?.actionId })
    const msg = h.deliver(0)
    expect(h.bridge.visualWatchActive()).toBe(true)
    await see(6, 'no')
    expect(h.host.outbox.withdraw).toHaveBeenCalledWith(msg.id)
    expect(h.services.actions()[0]?.cancelled).toBe(true)
    expect(h.services.overview().timeline.at(-1)?.decision).toBe('control')
    await see(7)
    expect(h.services.actions()).toHaveLength(2)
    h.services.revoke('older')
    expect(h.bridge.visualWatchActive()).toBe(false)
    expect(h.restart().services.overview().timeline.some(e => e.serviceId === serviceId)).toBe(false)
  })

  it('rejects stale or reordered visual evidence and blocks late dispatch even after restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(t(40))
    const h = harness()
    const def = { ...definition, visualWatch: '纸卷余量', recurring: false }
    await h.observe(0, [{ ...first, definition: def }])
    const serviceId = h.services.services()[0]!.serviceId
    for (const [n, times] of [[10, [10]], [25, [26,25]], [35, [34,35]]] as const) {
      h.decision.mockResolvedValueOnce({ traceId: 't' + n, changes: [{ kind: 'sample', serviceId, reason: '已观察', value: 'yes' }] })
      await h.bridge.observeAndRoute({ observationId: 'image' + n, occurredAt: t(n), modality: 'vision',
        text: '余量很少', frameTimes: times.map(t) })
      expect(h.services.actions()).toHaveLength(n === 35 ? 1 : 0)
    }
    const msg = h.deliver(0)
    vi.setSystemTime(t(65))
    const restarted = h.restart()
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const channel = withReceipts(esp32Kind, restarted.state, restarted.services.receipt.bind(restarted.services)).channel!
    expect(await channel.send({ commands: {} }, msg)).toBe('gone')
    expect(fetch).not.toHaveBeenCalled()
    expect(restarted.services.actions()[0]?.cancelled).toBe(true)
  })

  it.each(['voice', 'feishu'] as const)('boundary K01 · waits for new visual evidence after a %s rule even when the agent says yes', async modality => {
    const h = harness()
    const observationId = modality + ':rule'
    h.decision.mockResolvedValueOnce({ traceId: 'speech', changes: [{ ...first, definition: { ...definition,
      actor: '小明', subject: '小明', goal: '放下手机', condition: '拿起手机', conditionActor: '小明', evidenceIds: [observationId],
      content: '把手机放回桌上' } }] })
    await h.services.observe({ observationId, modality,
      text: '小明，等会儿，只要你拿起手机，就得马上把它放回桌上。', occurredAt: t(0) }, '')
    expect(h.services.actions()).toHaveLength(0)
    expect(h.services.services()[0]?.conditionActor).toBe('小明')
    const { serviceId } = h.services.services()[0]!
    for (const [i, value] of ['no', 'yes', 'yes'].entries()) {
      h.decision.mockResolvedValueOnce({ traceId: 'cam' + i, changes: [{ kind: 'sample', serviceId, value, reason: '现场' }] })
      await h.services.observe({ observationId: 'cam' + i, modality: 'vision', occurredAt: t(16 * (i + 1)),
        text: i === 0 ? '手机静置' : '小明拿起手机' }, '')
      expect(h.services.actions()).toHaveLength(i === 0 ? 0 : 1)
    }
  })
})
