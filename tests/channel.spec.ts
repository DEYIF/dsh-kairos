import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import type { Fact } from '../src/facts.ts'
import { FactStore } from '../src/facts.ts'
import { factChannel } from '../src/source.ts'
import { createInboxKind, INBOX_KIND, INBOX_SEND_URL, inboxKind } from '../src/inbox-kind.ts'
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

  it('posts a reply to the bridge and treats a missing chat as gone', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const message = {
      id: 'kairos-reminder:f1',
      channel: { source: INBOX_KIND, thread: 'oc_demo', address: { chatId: 'oc_demo', bridgeUrl: INBOX_SEND_URL } },
      text: '提醒：明天下午三点评审',
      kind: 'notice' as const,
    }
    await expect(inboxKind.channel?.send({ commands: {} } as never, message)).resolves.toBe('sent')
    expect(fetchMock).toHaveBeenCalledWith(INBOX_SEND_URL, expect.objectContaining({ method: 'POST' }))
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toMatchObject({ chatId: 'oc_demo' })

    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 400 }))
    await expect(inboxKind.channel?.send({ commands: {} } as never, message)).resolves.toBe('gone')
    vi.unstubAllGlobals()
  })

  it('forwards deliverable paths to the bridge with the result', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const message = {
      id: 'kairos-result:t1',
      channel: { source: INBOX_KIND, thread: 'oc_demo', address: { chatId: 'oc_demo' } },
      text: '完成了',
      kind: 'reply' as const,
      ticketId: 't1',
      attachments: [{ path: 'E:/state/work/t1/report.md', name: 'report.md' }],
    }
    await expect(inboxKind.channel?.send({ commands: {} } as never, message)).resolves.toBe('sent')
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toMatchObject({
      files: ['E:/state/work/t1/report.md'],
    })
    vi.unstubAllGlobals()
  })

  it('sends guarded legacy private replies to the configured loopback bridge without following redirects', async () => {
    const requests: Array<{ path?: string; method?: string; token?: string | string[]; body: unknown }> = []
    const sendToken = 'test-legacy-bridge-token'
    const server = createServer(async (req, res) => {
      const body = Buffer.concat(await Array.fromAsync(req)).toString()
      requests.push({ path: req.url, method: req.method, token: req.headers['x-kairos-token'], body: body && JSON.parse(body) })
      if (req.headers['x-kairos-token'] !== sendToken) res.writeHead(401).end()
      else if (requests.length === 1) res.writeHead(200).end()
      else if (requests.length === 2) res.writeHead(302, { location: '/unexpected' }).end()
      else res.writeHead(403).end('Private bridge diagnostics')
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const sendUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/send'
      const guarded = createInboxKind(message => message.id !== 'blocked', { sendUrl, sendToken, requireBridge: true })
      const message = {
        id: 'kairos-result:isolated',
        kind: 'reply' as const,
        text: '回滚演练',
        channel: { source: INBOX_KIND, thread: 'oc_fixture', address: { userId: 'ou_fixture', bridgeUrl: INBOX_SEND_URL } },
        attachments: [{ path: 'E:/isolated/report.md', name: 'report.md' }],
      }
      const host = { commands: {} } as never
      await expect(guarded.channel!.send(host, { ...message, id: 'blocked' })).resolves.toBe('gone')
      expect(requests).toEqual([])
      await expect(guarded.channel!.send(host, message)).resolves.toBe('sent')
      expect(requests).toEqual([{
        path: '/send', method: 'POST', token: sendToken, body: {
          id: message.id, userId: 'ou_fixture', text: message.text, files: ['E:/isolated/report.md'],
        },
      }])
      await expect(guarded.channel!.send(host, message)).rejects.toThrow()
      await expect(guarded.channel!.send(host, message)).rejects.toThrow(/^Feishu bridge send failed: 403$/u)
      expect(requests.map(request => request.path)).toEqual(['/send', '/send', '/send'])
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })

  it('denies legacy output when an isolated profile has no explicit bridge', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const kind = createInboxKind(undefined, { requireBridge: true })
      const message = {
        id: 'isolated-legacy-reminder', kind: 'notice' as const, text: '隔离提醒',
        channel: { source: INBOX_KIND, thread: 'oc_fixture',
          address: { chatId: 'oc_fixture', bridgeUrl: INBOX_SEND_URL } },
      }
      await expect(kind.channel!.send({ commands: {} } as never, message)).resolves.toBe('gone')
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects a token without an isolated URL and rejects malformed token headers', () => {
    expect(() => createInboxKind(undefined, { sendToken: 'test-token' }))
      .toThrow('KAIROS_LEGACY_INBOX_BRIDGE_TOKEN')
    expect(() => createInboxKind(undefined, { sendUrl: 'http://127.0.0.1:9812/send', sendToken: 'line\nbreak' }))
      .toThrow('KAIROS_LEGACY_INBOX_BRIDGE_TOKEN')
    expect(() => createInboxKind(undefined, { sendUrl: 'http://127.0.0.1:9812/send', sendToken: 'trailing\n' }))
      .toThrow('KAIROS_LEGACY_INBOX_BRIDGE_TOKEN')
  })

  it.each([
    '', 'http://127.0.0.1/send', 'http://127.0.0.1:65536/send', 'http://localhost:9812/send',
    'http://127.0.0.1:9812/send?target=real', 'http://127.0.0.1:9812/send#x',
    'http://token@127.0.0.1:9812/send', 'https://127.0.0.1:9812/send', 'http://127.0.0.1:9812/not-send',
    'http://127.0.0.1:9812/send\n',
  ])('rejects invalid legacy bridge override %s', sendUrl => {
    expect(() => createInboxKind(undefined, { sendUrl })).toThrow('KAIROS_LEGACY_INBOX_BRIDGE_URL')
  })
})
