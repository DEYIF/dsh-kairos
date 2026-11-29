import { describe, expect, it, vi } from 'vitest'
import type { RuntimeLike, SourceContextLike } from '../src/contracts.ts'
import { FactStore } from '../src/facts.ts'
import { watchMemory } from '../src/source.ts'
import { tools } from '../src/tools.ts'

function state() {
  const values = new Map<string, unknown>()
  return {
    values,
    get<V>(key: string): V | undefined { return values.get(key) as V | undefined },
    set<V>(key: string, value: V | undefined): void {
      if (value === undefined) values.delete(key)
      else values.set(key, value)
    },
    keys(prefix: string): string[] { return [...values.keys()].filter(key => key.startsWith(prefix)) },
  }
}

function harness() {
  const values = state()
  const facts = new FactStore(values)
  const sent: { id: string; text: string; source: string }[] = []
  const ctx = {
    deployment: { stateDir: 'C:/nonexistent', configDir: 'C:/nonexistent' },
    ready: Promise.resolve(),
    configured: () => true,
    config: () => ({}),
    state: values,
    receive: vi.fn(),
    threads: { get: () => undefined, describe: () => {} },
    tickets: { get: () => undefined, open: () => [] },
    triggers: { get: () => undefined, latest: () => undefined },
    notify: (message: { id: string; text: string; channel: { source: string } }) => {
      sent.push({ id: message.id, text: message.text, source: message.channel.source })
    },
    report: () => {},
  } as unknown as SourceContextLike
  const prompts: { requestId: string; text: string; mode: string }[] = []
  const host = {
    masterId: 'master',
    sessions: {
      prompt: vi.fn(async (sessionId: string, requestId: string, text: string, mode: string) => {
        expect(sessionId).toBe('master')
        prompts.push({ requestId, text, mode })
      }),
    },
  } as unknown as Pick<RuntimeLike, 'masterId' | 'sessions'>
  return { facts, ctx, host, sent, prompts }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for condition')
}

describe('delivery decision gate', () => {
  it('pauses a sense reminder, prompts the Router once, and sends after the delivery choice', async () => {
    const h = harness()
    const fact = h.facts.record({
      subject: '评审会提醒',
      text: '下午三点评审，请准备材料',
      speech: '三点评审，记得带材料',
      delivery: 'notify',
      interruptionPolicy: 'sense',
      dueAt: new Date(Date.now() - 1_000).toISOString(),
      channel: { source: 'kairos-inbox', thread: 'oc_test', address: { chatId: 'oc_test' } },
    })
    const controller = new AbortController()
    const watching = watchMemory({
      ctx: h.ctx,
      facts: h.facts,
      host: h.host,
      signal: controller.signal,
      intervalMs: 20,
    })

    await waitFor(() => h.prompts.length === 1)
    expect(h.prompts[0]?.mode).toBe('queue')
    expect(h.prompts[0]?.text).toContain('kairos_device_sense')
    expect(h.prompts[0]?.text).toContain('kairos_fact_deliver')
    expect(h.sent).toHaveLength(0)
    expect(h.facts.get(fact.id)?.status).toBe('due')

    const deliver = tools(h.facts).find(tool => tool.name === 'kairos_fact_deliver')
    expect(deliver).toBeDefined()
    const result = await deliver!.execute({ factId: fact.id, mode: 'text', reason: '会议中，改用文字' })
    expect(result).toMatchObject({ ok: true, mode: 'text' })
    expect(h.facts.get(fact.id)).toMatchObject({ interruptionPolicy: 'direct' })

    await waitFor(() => h.sent.length === 1)
    controller.abort()
    await watching
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]?.source).toBe('kairos-inbox')
    expect(h.facts.get(fact.id)?.status).toBe('done')
  })

  it('rejects text delivery when no text channel exists', async () => {
    const h = harness()
    const fact = h.facts.record({
      subject: '只有语音渠道',
      text: '测试',
      delivery: 'notify',
      interruptionPolicy: 'sense',
      dueAt: new Date(Date.now() - 1_000).toISOString(),
      channels: [{ source: 'kairos-esp32', thread: 'esp32:kairos-szpi', address: { bridgeUrl: 'http://127.0.0.1:8790/say' } }],
    })
    const deliver = tools(h.facts).find(tool => tool.name === 'kairos_fact_deliver')
    const result = await deliver!.execute({ factId: fact.id, mode: 'text' })
    expect(result).toMatchObject({ ok: false })
    expect(h.facts.get(fact.id)?.interruptionPolicy).toBe('sense')
  })
})
