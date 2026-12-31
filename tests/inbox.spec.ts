import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inboxDir, scanInbox, watchInbox, type InboxMessage } from '../src/inbox.ts'
import { INBOX_HEALTH, INBOX_KIND, inboxKind, type InboxConfig } from '../src/inbox-kind.ts'
import { writeInboxMessage } from '../scripts/inbox-file.mjs'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-inbox-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function message(overrides: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id: 'm1',
    source: 'feishu',
    conversation: '研发群',
    sender: '张三',
    at: '2026-11-26T01:00:00.000Z',
    text: '下周三要交季度报告，提前一天提醒我准备材料',
    ...overrides,
  }
}

function fakeContext(config: InboxConfig, dir: string, overrides: { configured?: boolean } = {}) {
  const values = new Map<string, unknown>()
  const reports: { entry: string; health: unknown }[] = []
  return {
    values,
    reports,
    ready: Promise.resolve(),
    deployment: { stateDir: dir },
    configured: () => overrides.configured ?? true,
    config: vi.fn(() => config),
    state: {
      get: vi.fn((key: string) => values.get(key)),
      set: vi.fn((key: string, value: unknown) => { values.set(key, value) }),
      keys: vi.fn((prefix: string) => [...values.keys()].filter(key => key.startsWith(prefix))),
    },
    report: vi.fn((entry: string, health: unknown) => { reports.push({ entry, health }) }),
  }
}

describe('chat inbox', () => {
  it('reads one JSON file per message and reports unparseable files', async () => {
    const root = temp()
    mkdirSync(join(root, 'feishu'))
    mkdirSync(join(root, 'wechat'))
    writeFileSync(join(root, 'feishu', 'b.json'), JSON.stringify(message({ id: 'b', at: '2026-11-26T02:00:00.000Z' })))
    writeFileSync(join(root, 'feishu', 'a.json'), `\uFEFF${JSON.stringify(message({ id: 'a', at: '2026-11-26T01:00:00.000Z' }))}`)
    writeFileSync(join(root, 'wechat', 'c.json'), JSON.stringify({ id: 'c', text: '周末想去看展', at: '2026-11-26T03:00:00.000Z' }))
    writeFileSync(join(root, 'feishu', 'broken.json'), '{not json')
    writeFileSync(join(root, 'feishu', 'note.txt'), 'ignore me')

    const scan = await scanInbox(root)
    expect(scan.messages.map(item => item.id)).toEqual(['a', 'b', 'c'])
    expect(scan.messages[2]).toMatchObject({ source: 'wechat', sender: '', conversation: '' })
    expect(scan.invalid).toBe(1)
  })
  it.each([undefined, '2026-12-02T03:04:05+08:00'])('preserves the first capture time %s through retries and restarts', async capturedAt => {
    const root = temp()
    const ctx = fakeContext(inboxKind.schema.parse({ dir: root }), root)
    await writeInboxMessage(root, 'feishu', message({ capturedAt }))
    const c = new AbortController()
    const handoff = vi.fn(async (_m: InboxMessage) => true).mockImplementationOnce(async () => {
      writeFileSync(join(root, 'feishu', 'm1.json'), JSON.stringify(message({ capturedAt: '2026-12-20T00:00:00Z' })))
      throw new Error('temporary')
    })
    const watch = (signal: AbortSignal) => watchInbox({ ctx: ctx as never, signal, intervalMs: 8, onRunInput: handoff })
    const pending = watch(c.signal)
    try {
      await vi.waitFor(() => expect(ctx.values.get('kairos-inbox:run:feishu:m1')).toBe('owned'))
      expect(handoff.mock.calls).toHaveLength(2)
      const expected = capturedAt ? new Date(capturedAt).toISOString() : undefined
      for (const [m] of handoff.mock.calls) {
        expect(m.capturedAt).toBe(expected)
        expect(m.at).toBe(expected ?? message().at)
      }
    } finally { c.abort(); await pending }
    ctx.reports.length = 0
    const next = new AbortController()
    const restarted = watch(next.signal)
    try {
      await vi.waitFor(() => expect(ctx.reports.length).toBeGreaterThan(0))
      expect(handoff).toHaveBeenCalledTimes(2)
    } finally { next.abort(); await restarted }
  })

  it('recovers a missing configured directory without falling back to a different inbox or processing other providers', async () => {
    const base = temp()
    const dir = join(base, 'selected')
    const ctx = fakeContext(inboxKind.schema.parse({ dir }), base)
    await writeInboxMessage(join(base, 'kairos-inbox'), 'feishu', message({ id: 'wrong-root' }))
    const c = new AbortController()
    const handoff = vi.fn(async (_message: InboxMessage) => true)
    const pending = watchInbox({ ctx: ctx as never, signal: c.signal, intervalMs: 10, onRunInput: handoff })
    try {
      await vi.waitFor(() => expect(ctx.report).toHaveBeenCalledWith(INBOX_HEALTH, expect.objectContaining({ state: 'error' })))
      await writeInboxMessage(dir, 'other', { id: 'foreign', text: 'ignored' })
      await writeInboxMessage(dir, 'feishu', message())
      await vi.waitFor(() => expect(handoff).toHaveBeenCalledTimes(1))
      expect(handoff.mock.calls[0]?.[0].id).toBe('m1')
    } finally { c.abort(); await pending }
  })

  it('does not read the inbox while disabled or unconfigured', async () => {
    const root = temp()
    mkdirSync(join(root, 'feishu'))
    writeFileSync(join(root, 'feishu', 'm1.json'), JSON.stringify(message()))
    const ctx = fakeContext({ dir: root, batchSize: 8 }, root, { configured: false })
    const prompt = vi.fn(async () => true)
    const controller = new AbortController()
    const watching = watchInbox({ ctx: ctx as never, onRunInput: prompt, signal: controller.signal, intervalMs: 5 })

    await vi.waitFor(() => expect(ctx.reports.length).toBeGreaterThan(0))
    expect(prompt).not.toHaveBeenCalled()
    expect(ctx.reports[0]?.health).toMatchObject({ state: 'starting' })
    controller.abort()
    await watching
  })
  it('resolves the configured directory or defaults to the state directory', () => {
    expect(inboxDir('/state', undefined)).toBe(join('/state', 'kairos-inbox'))
    expect(inboxDir('/state', { dir: '', batchSize: 8 })).toBe(join('/state', 'kairos-inbox'))
    expect(inboxDir('/state', { dir: '/custom', batchSize: 8 })).toBe(resolve('/custom'))
    expect(INBOX_KIND).toBe('kairos-inbox')
  })
})
