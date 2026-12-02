import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, relative, sep } from 'node:path'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { INBOX_SEND_URL } from '../src/inbox-kind.ts'
import { createFeishuNoticeTransport, FEISHU_NOTICE_CHANNEL } from '../src/memory-v2/terminal-feishu.ts'
import type { NoticeAction } from '../src/memory-v2/runtime.ts'

let workDir: string
beforeEach(() => { workDir = mkdtempSync(join(tmpdir(), 'kairos-feishu-private-')) })
afterEach(() => { rmSync(workDir, { recursive: true, force: true }) })

const action: NoticeAction = {
  id: 'kairos-v2:' + 'a'.repeat(64), scopeId: 'org', intentId: 'notice', revision: 1,
  recipientId: 'alice', channel: FEISHU_NOTICE_CHANNEL, text: '会议即将开始',
}
const recipient = 'ou_alice'
const knownRecipient = (pending: NoticeAction) => pending.scopeId === action.scopeId && pending.recipientId === action.recipientId ? recipient : undefined
const textReceipt = () => Response.json({ ok: true, messageId: 'om_text', files: [] })

it('sends only the bound private user with the original action ID and bridge token', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => textReceipt())
  const options = { workDir, resolveUserId: knownRecipient, fetchImpl, token: 'fixture-token' }
  const transport = createFeishuNoticeTransport(options)
  await expect(transport({ ...action, recipientId: 'unbound' })).resolves.toBe('gone')
  await expect(transport({ ...action, scopeId: 'other' })).resolves.toBe('gone')
  await expect(transport({ ...action, channel: 'local-file' })).resolves.toBe('gone')
  expect(fetchImpl).not.toHaveBeenCalled()

  await expect(transport(action)).resolves.toBe('sent')
  const [url, init] = fetchImpl.mock.calls[0]!
  expect(String(url)).toBe(INBOX_SEND_URL)
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'x-kairos-token': 'fixture-token' } })
  expect(JSON.parse(init?.body as string)).toEqual({ id: action.id, userId: recipient, text: action.text })
  await expect(createFeishuNoticeTransport(options)(action)).resolves.toBe('sent')
  await expect(createFeishuNoticeTransport({ ...options, resolveUserId: () => 'ou_different' })(action)).resolves.toBe('gone')
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('verifies and stages the approved attachment inside the configured bridge work root', async () => {
  const content = Buffer.from('本周评审纪要')
  const digest = createHash('sha256').update(content).digest('hex')
  const report: NoticeAction = { ...action, report: { workId: 'w', id: 'r', version: 1, digest, grantId: 'g' } }
  const fetchImpl = vi.fn<typeof fetch>(async (_endpoint, init) => {
    const body = JSON.parse(init?.body as string) as { id: string; files: string[] }
    expect(body.id).toBe(report.id)
    expect(body.files).toHaveLength(1)
    const path = body.files[0]!
    expect(isAbsolute(path)).toBe(true)
    expect(relative(realpathSync(workDir), realpathSync(path))).toMatch(new RegExp(`^kairos-feishu${sep === '\\' ? '\\\\' : '/'}[^.]+`))
    expect(readFileSync(path)).toEqual(content)
    return Response.json({ ok: true, messageId: 'om_text', files: [{ messageId: 'om_file' }] })
  })
  const options = { workDir, resolveUserId: knownRecipient, fetchImpl }
  await expect(createFeishuNoticeTransport({ ...options,
    readAttachment: () => ({ name: '评审.md', content: Buffer.from('wrong version') }),
  })(report)).resolves.toBe('gone')
  await expect(createFeishuNoticeTransport({ ...options,
    readAttachment: () => ({ name: '../评审.md', content }),
  })(report)).resolves.toBe('gone')
  expect(fetchImpl).not.toHaveBeenCalled()
  await expect(createFeishuNoticeTransport({ ...options, readAttachment: () => ({ name: '评审.md', content }) })(report)).resolves.toBe('sent')
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it.each([
  ['incomplete receipt', () => Response.json({ ok: true, messageId: null, files: [] })],
  ['malformed receipt', () => new Response('invalid', { status: 200 })],
  ['possible partial delivery', () => new Response(null, { status: 502 })],
  ['timeout', () => { throw new Error('fixture timeout') }],
])('retains unknown state through a restart after %s, without a second bridge request', async (_case, reply) => {
  const fetchImpl = vi.fn<typeof fetch>(async () => reply())
  const options = { workDir, resolveUserId: knownRecipient, fetchImpl }
  await expect(createFeishuNoticeTransport(options)(action)).resolves.toMatchObject({ status: 'unknown' })
  await expect(createFeishuNoticeTransport(options)(action)).resolves.toMatchObject({ status: 'unknown' })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('settles definitive bridge rejection once and blocks a nonlocal send endpoint', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }))
  const options = { workDir, resolveUserId: knownRecipient, fetchImpl }
  expect(() => createFeishuNoticeTransport({ ...options, endpoint: 'https://example.com/send' })).toThrow('Invalid local Feishu')
  expect(() => createFeishuNoticeTransport({ ...options, endpoint: 'http://127.0.0.1:8788/send?redirect=1' })).toThrow('Invalid local Feishu')
  await expect(createFeishuNoticeTransport(options)(action)).resolves.toBe('gone')
  await expect(createFeishuNoticeTransport(options)(action)).resolves.toBe('gone')
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})
