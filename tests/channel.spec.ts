import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Fact } from '../src/facts.ts'
import { FactStore } from '../src/facts.ts'
import { factChannel } from '../src/source.ts'
import { INBOX_KIND, INBOX_SEND_URL, inboxKind } from '../src/inbox-kind.ts'
import { memoryPrompt } from '../src/inbox.ts'
import { channelFromEvidence } from '../src/tools.ts'

function fact(overrides: Partial<Fact> = {}): Fact {
  return {
    id: 'f1',
    kind: 'schedule',
    subject: '评审',
    text: '明天下午三点评审',
    status: 'waiting',
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    attempts: 0,
    emissions: 0,
    ...overrides,
  }
}

function context(stateDir = 'C:/state') {
  return { deployment: { stateDir } } as never
}

describe('fact channels', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })
  it('keeps a source conversation on the fact and uses it for delivery', () => {
    const channel = { source: INBOX_KIND, thread: 'oc_demo', address: { chatId: 'oc_demo', bridgeUrl: 'http://127.0.0.1:8788/send' } }
    const stored = fact({ channel })
    expect(factChannel(context(), stored)).toEqual(channel)
    expect(factChannel(context(), fact()).address.dir).toContain('kairos-outbox')
  })

  it('stores the channel through FactStore without changing old facts', () => {
    const values = new Map<string, unknown>()
    const store = new FactStore({
      get: key => values.get(key) as never,
      set: (key, value) => { values.set(key, value) },
      keys: prefix => [...values.keys()].filter(key => key.startsWith(prefix)),
    })
    const channel = { source: INBOX_KIND, thread: 'oc_demo', address: { chatId: 'oc_demo' } }
    const recorded = store.record({ subject: '评审', text: '明天评审', channel })
    expect(recorded.channel).toEqual(channel)
    const plain = store.record({ subject: '合同', text: '打印合同' })
    expect(plain.channel).toBeUndefined()
  })

  it('gives the Router the source channel in the extraction prompt', () => {
    const prompt = memoryPrompt([{
      id: 'om_1',
      source: 'feishu',
      conversation: 'oc_demo',
      sender: 'ou_1',
      at: '2026-11-26T00:00:00.000Z',
      text: '明天下午三点评审',
    }])
    expect(prompt).toContain('channel={"source":"kairos-inbox"')
    expect(prompt).toContain('"chatId":"oc_demo"')
    expect(prompt).toContain('原样作为 fallbackChannel')
  })

  it('recovers the channel from the evidence convention when the model omits it', () => {
    expect(channelFromEvidence('来源：Feishu 会话 oc_demo；原话：…')).toEqual({
      source: INBOX_KIND,
      thread: 'oc_demo',
      address: { chatId: 'oc_demo', bridgeUrl: INBOX_SEND_URL },
    })
    expect(channelFromEvidence('来源：本地会话')).toBeUndefined()
  })

  it('posts a private reply with a token, refuses group delivery and requires platform IDs', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: 'sent', messageId: 'om_test' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('KAIROS_FEISHU_SEND_TOKEN', 'fixture')
    vi.stubEnv('KAIROS_FEISHU_SEND_URL', INBOX_SEND_URL)
    const message = {
      id: 'kairos-reminder:f1',
      channel: { source: INBOX_KIND, thread: 'feishu:user:ou_demo', address: { userId: 'ou_demo', bridgeUrl: 'https://untrusted.invalid/send' } },
      text: '提醒：明天下午三点评审',
      kind: 'notice' as const,
    }
    await expect(inboxKind.channel?.send({ commands: {} } as never, message)).resolves.toBe('sent')
    expect(fetchMock).toHaveBeenCalledWith(INBOX_SEND_URL, expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ 'x-kairos-token': 'fixture' }),
    }))
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toMatchObject({ userId: 'ou_demo' })
    await expect(inboxKind.channel?.send({ commands: {} }, {
      ...message, channel: { ...message.channel, address: { chatId: 'oc_demo' } },
    })).resolves.toBe('gone')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fetchMock.mockResolvedValueOnce(new Response('{"status":"sent","messageId":null}', { status: 200 }))
    await expect(inboxKind.channel?.send({ commands: {} }, message)).rejects.toThrow('incomplete')

    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 400 }))
    await expect(inboxKind.channel?.send({ commands: {} } as never, message)).resolves.toBe('gone')
    vi.unstubAllGlobals()
  })

  it('forwards deliverable paths to the bridge with the result', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      status: 'sent', messageId: 'om_body', files: [{ messageId: 'om_attachment' }],
    }), { status: 200 }))
    vi.stubEnv('KAIROS_FEISHU_SEND_TOKEN', 'fixture')
    vi.stubGlobal('fetch', fetchMock)
    const message = {
      id: 'kairos-result:t1',
      channel: { source: INBOX_KIND, thread: 'feishu:user:ou_demo', address: { userId: 'ou_demo' } },
      text: '完成了',
      kind: 'reply' as const,
      ticketId: 't1',
      attachments: [{ path: 'C:/kairos-test/state/work/t1/report.md', name: 'report.md' }],
    }
    await expect(inboxKind.channel?.send({ commands: {} } as never, message)).resolves.toBe('sent')
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toMatchObject({
      files: ['C:/kairos-test/state/work/t1/report.md'],
    })
    vi.unstubAllGlobals()
  })
})
