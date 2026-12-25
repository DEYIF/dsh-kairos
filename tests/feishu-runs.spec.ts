import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { memoryPrompt, scanInbox, watchInbox, type InboxMessage } from '../src/inbox.ts'
import { enrichMessage, feishuPolicy, normalize } from '../scripts/feishu-input.mjs'
import { createDeliveries } from '../scripts/feishu-delivery.mjs'
import { writeInboxMessage } from '../scripts/inbox-file.mjs'

const cleanups: (() => void)[] = []
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn() })
function dir() {
  const result = mkdtempSync(join(tmpdir(), 'feishu-test-'))
  cleanups.push(() => rmSync(result, { recursive: true, force: true }))
  return result
}
const appId = 'fixture_app'
const source = { type: 'im.message.receive_v1', message_id: 'om_a', sender_type: 'user',
  sender_id: 'ou_parent', chat_id: 'oc_one', content: 'No @ needed', create_time: '1782609600000',
  chat_type: 'group', message_type: 'text' }
const message = normalize(source, appId)
const reply = { id: 'result:v1', userId: 'ou_parent', text: 'Result' }
const success = (id: string) => ({ data: { message_id: id } })
const userProfile = { appId, identities: { user: { available: true, openId: 'ou_parent' } } }

function fixture(cli: (...args: any[]) => any, path = ':memory:') {
  const env = { KAIROS_FEISHU_ALLOWED_USERS: 'ou_parent' }
  const delivery = createDeliveries({ path, cli, policy: feishuPolicy(env, new Set()), appId,
    attachment: (name: string) => ({ name, hash: 'sample' }), privateChat: 'oc_p2p', privateUser: 'ou_parent' })
  cleanups.push(() => delivery.close())
  return { ...delivery, env }
}

describe('Feishu source attribution', () => {
  it('reads flat events by ID, preserves exact text, ignores bots and checks the live selection', async () => {
    const selected = join(dir(), 'selected')
    const allowed = join(dir(), 'users')
    const policy = feishuPolicy({ KAIROS_FEISHU_SELECTED_CHAT_FILE: selected,
      KAIROS_FEISHU_ALLOWED_USERS_FILE: allowed }, new Set(['oc_one']))
    expect(policy.accepts(message)).toBe(false)
    writeFileSync(selected, 'oc_one')
    expect(policy.accepts(message)).toBe(true)
    writeFileSync(selected, 'oc_other')
    expect(policy.accepts({ ...message, conversation: 'oc_other' })).toBe(false)
    expect(policy.accepts(message)).toBe(false)
    expect(normalize({ ...source, sender_type: 'bot' }, appId)).toBeUndefined()
    writeFileSync(allowed, 'ou_parent')
    expect(policy.maySend('ou_parent')).toBe(false)
    writeFileSync(selected, 'oc_one')
    expect(policy.accepts({ ...message, chat_type: 'p2p' })).toBe(true)
    writeFileSync(allowed, 'ou_parent\nou_other')
    expect(policy.maySend('ou_parent')).toBe(false)
    writeFileSync(allowed, '')
    expect(policy.accepts({ ...message, chat_type: 'p2p' })).toBe(false)
    const item = { sender: { tenant_key: 'T', id_type: 'open_id', id: 'ou_parent' }, msg_type: 'text',
      chat_id: 'oc_one', message_id: 'om_a', body: { content: JSON.stringify({ text: '  Original words' }) } }
    const cli = vi.fn(async ([cmd]) => cmd === 'api' ? { data: { items: [item] } } : {})
    await expect(enrichMessage({ ...message }, { cli })).resolves.toMatchObject({
      sender: 'ou_parent', tenantKey: 'T', text: '  Original words', groupNicknameSource: 'unavailable',
    })
    item.sender.id = 'ou_other'
    await expect(enrichMessage({ ...message }, { cli })).rejects.toThrow('unverified')
  })

  it('retains per-message nicknames only from self-authorized profiles and isolates history', async () => {
    const raw = { header: { app_id: appId }, event: { sender: { sender_id: { open_id: 'ou_parent' },
      tenant_key: 'T', sender_type: 'user' }, message: { ...source, mentions: [{ id: { open_id: 'ou_other' }, name: 'Other' }],
      content: JSON.stringify({ text: 'First words' }) } } }
    const cli = vi.fn(async ([cmd]) => cmd === 'auth' ? userProfile : { data: { nickname: 'Initial alias' } })
    const root = dir()
    const original = await enrichMessage(normalize(raw, appId), { cli })
    expect(original).toMatchObject({ groupNickname: 'Initial alias', groupNicknameSource: 'chat.nickname.get',
      appId, tenantKey: 'T', mentions: [{ id: 'ou_other', name: 'Other' }] })
    await writeInboxMessage(root, 'feishu', original)
    await writeInboxMessage(root, 'feishu', { ...original, groupNickname: 'edited history' })
    const [previous] = (await scanInbox(root)).messages
    const current = { ...previous!, id: 'om_later', groupNickname: 'New alias', text: 'Second words' }
    const prompt = memoryPrompt([current], undefined, {
      recent: [previous!, { ...current, conversation: 'oc_elsewhere', text: 'forbidden chat' },
        { ...current, appId: 'another', text: 'forbidden app' }, { ...current, tenantKey: 'other', text: 'forbidden tenant' }],
    })
    expect(prompt).toContain('Initial alias')
    expect(prompt).toContain('New alias')
    expect(prompt).not.toMatch(/forbidden|edited history/)
    const other = await enrichMessage({ ...original, groupNickname: undefined, sender: 'ou_other' }, { cli })
    expect(other.groupNickname).toBeUndefined()
    expect(other.groupNicknameSource).toBe('unavailable')
  })

  it('retries run ownership and keeps all claimed messages out of the legacy prompt, history and callbacks', async () => {
    const root = dir()
    for (const [suffix, text] of [['a', 'private-one'], ['b', 'ordinary'], ['c', 'private-two']]) {
      await writeInboxMessage(root, 'feishu', { ...message, id: 'om_' + suffix, text })
    }
    const values = new Map()
    const ctx = { ready: Promise.resolve(), deployment: { stateDir: root }, configured: () => true,
      config: () => ({ dir: root, batchSize: 3 }), report: vi.fn(), state: {
        get: (key: string) => values.get(key), set: (key: string, v: unknown) => values.set(key, v), keys: () => [],
      } }
    const prompt = vi.fn()
    const onInboundBatch = vi.fn()
    const onRunInput = vi.fn(async (m: InboxMessage) => m.id !== 'om_b')
    onRunInput.mockRejectedValueOnce(new Error('temporary'))
    const c = new AbortController()
    const work = watchInbox({ ctx: ctx as never, host: { sessions: { prompt } } as never,
      signal: c.signal, intervalMs: 10, onRunInput, onInboundBatch })
    try {
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1), { timeout: 4000 })
      await writeInboxMessage(root, 'feishu', { ...message, id: 'om_d', text: 'next' })
      onRunInput.mockResolvedValueOnce(false)
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2), { timeout: 4000 })
      expect(JSON.stringify(prompt.mock.calls)).not.toContain('private-')
      expect(JSON.stringify(onInboundBatch.mock.calls)).not.toContain('private-')
      expect(prompt.mock.calls[1]![2]).toContain('ordinary')
      expect(onRunInput.mock.calls.map(([m]) => m.id)).toEqual(['om_a', 'om_a', 'om_b', 'om_c', 'om_d'])
    } finally { c.abort(); await work }
  })
})

describe('Feishu private delivery and reconciliation', () => {
  it('serializes duplicates, fails closed on mismatch, never sends to groups, correlates matching recipient reads and replies', async () => {
    const cli = vi.fn(async (args: string[]) => args.includes('+messages-send') ? success('om_message') :
      { data: { items: [{ user_id: 'ou_parent', timestamp: String(Date.now()) }] } })
    const d = fixture(cli)
    expect((await d.deliver({ ...reply, chatId: 'oc_group' })).status).toBe('revoked')
    expect((await d.deliver({ ...reply, userId: 'ou_else' })).status).toBe('revoked')
    const result = await Promise.all([d.deliver(reply), d.deliver(reply)])
    expect(cli).toHaveBeenCalledTimes(1)
    expect(result.map(r => r.status)).toEqual(['sent', 'sent'])
    expect((await d.deliver({ ...reply, text: 'changed' })).status).toBe('conflict')
    expect((await d.status(reply.id)).status).toBe('read')
    await d.recordInbound({ ...message, chat_type: 'p2p', conversation: 'oc_p2p', capturedAt: new Date().toISOString(), reply_to: 'om_message' })
    expect((await d.status(reply.id)).status).toBe('replied')
  })

  it('persists an unclear result across restarts, never resends, and reconciles only one matching bot-originated body', async () => {
    const path = join(dir(), 'receipts.sqlite')
    let history: object[] = []
    const cli = vi.fn(async (args: string[]) => {
      if (args.includes('+messages-send')) return success('')
      if (args.includes('read_users')) return { data: { items: [] } }
      return { data: { items: history } }
    })
    const first = fixture(cli, path)
    expect((await first.deliver(reply)).status).toBe('unknown')
    cleanups.pop()!()
    const restarted = fixture(cli, path)
    expect((await restarted.deliver(reply)).status).toBe('unknown')
    const row = { chat_id: 'oc_p2p', sender: { id: appId, sender_type: 'app' }, message_id: 'om_found',
      msg_type: 'text', create_time: String(Date.now()), body: { content: JSON.stringify({ text: reply.text }) } }
    history = [row, row]
    expect((await restarted.status(reply.id)).status).toBe('unknown')
    history = [row]
    expect(await restarted.status(reply.id)).toMatchObject({ status: 'sent', messageId: 'om_found' })
    expect(cli.mock.calls.filter(([args]) => args.includes('+messages-send'))).toHaveLength(1)
  })

  it('retries only a rejected attachment and rechecks permissions before retry', async () => {
    const cli = vi.fn().mockResolvedValueOnce(success('om_body')).mockRejectedValueOnce({ rejected: true }).mockResolvedValueOnce(success('om_file'))
    const d = fixture(cli)
    const input = { ...reply, files: ['one.md'] }
    expect((await d.deliver(input)).status).toBe('partial')
    d.env.KAIROS_FEISHU_ALLOWED_USERS = ''
    expect((await d.deliver(input)).status).toBe('revoked')
    expect(cli).toHaveBeenCalledTimes(2)
    d.env.KAIROS_FEISHU_ALLOWED_USERS = 'ou_parent'
    expect(await d.deliver(input)).toMatchObject({ status: 'sent', messageId: 'om_body', files: [{ messageId: 'om_file' }] })
    expect(cli.mock.calls.filter(([args]) => args.includes('--text'))).toHaveLength(1)
  })
})
