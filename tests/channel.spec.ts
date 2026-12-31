import { afterEach, describe, expect, it, vi } from 'vitest'
import { INBOX_KIND, INBOX_SEND_URL, inboxKind } from '../src/inbox-kind.ts'

describe('Feishu private channel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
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
