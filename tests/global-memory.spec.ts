import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { once } from 'node:events'
import { expect, it, onTestFinished, vi } from 'vitest'
import { GlobalMemory, MemorySearch } from '../src/global-memory.ts'
import { memoItems } from '../src/memo-ledger.ts'
import { startRunPanel } from '../src/run-panel.ts'
import type { DuplexRuntime } from '../src/duplex-runtime.ts'
import { setup } from './run-fixture.ts'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, statSync: vi.fn(fs.statSync) }
})

function fixture() {
  const h = setup({}, true)
  const memoDir = join(h.root, 'memo-rsi')
  const path = join(memoDir, 'memory', 'ledger.json')
  mkdirSync(join(memoDir, 'memory'), { recursive: true })
  const source = (sourceId: string, actor: string, modality = 'feishu') => ({
    sourceId, actor, modality, revision: '1', text: '原始记录不应直接进入对话', occurredAt: new Date(h.now).toISOString(),
    metadata: { kairosEpoch: h.grant.epoch, appId: h.grant.appId, tenantKey: h.grant.tenantKey },
    conversationId: h.grant.chat,
  })
  const entry = (sourceId: string, rewrite: string, contextRevisions: Record<string, string> = {}, decision = 'write') => ({
    sourceId, revision: '1', rewrite, entities: ['合唱团'], contextRevisions, decision, embedding: [0.8, 0.6],
  })
  const data = {
    formationVersion: 2, revoked: {} as Record<string, object>, hotIds: ['one', 'two'], coldSourceIds: [],
    sources: { one: source('one', h.grant.owner!), two: source('two', h.grant.device, 'voice'),
      other: source('other', 'unrelated'), retry: source('retry', h.grant.owner!), foreign: source('foreign', h.grant.owner!) },
    cache: { 'one@1': entry('one', '合唱团下周演出'), 'two@1': entry('two', '蓝色文件夹里放着乐谱', { one: '1' }),
      'other@1': entry('other', '其他成员'), 'retry@1': entry('retry', '未确认', {}, 'retry'),
      'foreign@1': entry('foreign', '混入其他成员', { other: '1' }) },
  }
  const save = () => writeFileSync(path, JSON.stringify(data))
  save()
  const memory = new GlobalMemory(h.store, memoDir, () => h.now)
  return { h, memory, data, save, path, memoDir }
}

it('links current owner/device revisions and invalidates stale references and broken snapshots', () => {
  const { h, memory, data, save, path } = fixture()
  const g = h.grant
  expect(memory.list(g).map(i => i.source)).toEqual(['feishu', 'voice'])
  const search = new MemorySearch(memory, g)
  const direct = search.read({ query: '文件夹' })
  expect(direct.items).toMatchObject([{ ref: 'M1', source: 'voice' }])
  expect(JSON.stringify(direct)).not.toMatch(/原始|embedding|actor|sourceId|其他成员/)
  expect(search.read({}, 'M1').links).toEqual([{ from: 'M1', to: 'M2', entity: '合唱团', relation: 'entity' }])
  expect(search.read({}, 'M999').items).toEqual([])
  expect(search.valid()).toBe(true)
  data.revoked.one = {}
  save()
  expect(search.valid()).toBe(false)
  expect(memory.list(g)).toEqual([])
  data.revoked = {}
  const prior = new MemorySearch(memory, g)
  save()
  expect(prior.read({ query: '文件夹' }).items).toHaveLength(1)
  data.cache['one@1'].rewrite = '相同版本号的替换内容'
  save()
  expect(prior.valid()).toBe(false)
  data.sources.one.revision = '2'
  save()
  expect(memory.list(g)).toEqual([])
  writeFileSync(path, '{')
  expect(memory.list(g)).toEqual([])
})

it('drops a superseded revision and all its dependants even when file metadata stays identical', () => {
  const { h, memory, data, save, path } = fixture()
  const initial = statSync(path)
  const search = new MemorySearch(memory, h.grant)
  const stat = vi.mocked(statSync)
  onTestFinished(() => { stat.mockReset() })
  // Two writes within one filesystem clock tick can have the same size and timestamps.
  stat.mockReturnValue(initial)
  expect(search.read({ query: '文件夹' }).items).toHaveLength(1)
  data.sources.one.revision = '2'
  save()
  expect(readFileSync(path).length).toBe(initial.size)
  expect(search.valid()).toBe(false)
  expect(search.read({ query: '文件夹' })).toMatchObject({ items: [], prior: [], links: [] })
  expect(memory.list(h.grant)).toEqual([])
})

it('unlinks dependent rewrites and prior evidence without modifying Memo-RSI or unrelated notes', () => {
  const { h, memory, memoDir, path } = fixture()
  const before = readFileSync(path)
  const g = h.grant
  const note = memory.remember(g, '准备乐谱架', [], h.now)
  const source = memory.list(g).find(m => m.source === 'feishu')!
  const search = new MemorySearch(memory, g)
  expect(search.read({ query: '文件夹' }).items).toHaveLength(1)
  expect(memory.forget(g, source.id, h.now)).toBe(true)
  expect(search.valid()).toBe(false)
  expect(search.read({}, 'M1')).toMatchObject({ items: [], prior: [], links: [] })
  expect(memory.list(g).map(row => row.id)).toEqual([note])
  h.restart()
  const resumed = new GlobalMemory(h.store, memoDir, () => h.now)
  expect(resumed.list(g).map(row => row.id)).toEqual([note])
  expect(readFileSync(path).equals(before)).toBe(true)
})

it('excludes pre-binding records and all dependent rewrites even if the actor still matches', () => {
  const { h, memory, data, save } = fixture()
  const binding = data.sources.one.metadata
  const now = data.sources.one.occurredAt
  for (const invalid of [
    { occurredAt: new Date(h.grant.since - 1).toISOString() },
    { occurredAt: new Date(h.now + 1).toISOString() },
    { occurredAt: now.slice(0, -1) },
    { metadata: undefined },
    { metadata: { ...binding, kairosEpoch: h.grant.epoch - 1 } },
    { metadata: { ...binding, tenantKey: 'another' } },
    { metadata: { ...binding, appId: 'another' } },
    { conversationId: 'another' },
  ]) {
    const original = data.sources.one
    data.sources.one = Object.assign({ ...original }, invalid)
    save()
    expect(memory.list(h.grant)).toEqual([])
    data.sources.one = original
  }
  save()
  expect(memory.list(h.grant)).toHaveLength(2)
  const { epoch: _, since: __, ...same } = h.grant
  const next = h.control.setGrant(same)
  expect(next.since).toEqual(h.grant.since)
  expect(memory.list(next)).toEqual([])
})

it('rejects cycles, unattributed voices, unknown ledger schemas, invalid bindings and ignored entries', () => {
  const { h, data } = fixture()
  expect(memoItems(data, { ...h.grant, observe: false })).toHaveLength(1)
  expect(memoItems(data, { ...h.grant, active: false })).toEqual([])
  expect(memoItems({ ...data, formationVersion: 3 }, h.grant)).toEqual([])
  data.sources.two.actor = ''
  expect(memoItems(data, h.grant)).toHaveLength(1)
  data.sources.two.actor = h.grant.device
  data.cache['one@1'].contextRevisions.two = '1'
  expect(memoItems(data, h.grant)).toEqual([])
})

it('retains only explicit notes beyond archive expiry and keeps removals and rebindings effective across restarts', () => {
  const { h, memory, memoDir, path } = fixture()
  const ledger = readFileSync(path)
  const g = h.grant
  const id = memory.remember(g, '记得准备演出服 #合唱团', [], h.now)
  expect(memory.remember(g, '记得准备演出服 #合唱团', [], h.now)).toBe(id)
  const linked = memory.list(g).find(row => row.source === 'voice')!
  expect(memory.forget(g, linked.id, h.now)).toBe(true)
  expect(readFileSync(path).equals(ledger)).toBe(true)
  h.advance(15 * 86400_000)
  h.store.expire(h.now - 7 * 86400_000)
  h.restart()
  const next = new GlobalMemory(h.store, memoDir, () => h.now)
  expect(next.list(g).map(m => m.source)).toEqual(['note', 'feishu'])
  expect(next.forget(g, id, h.now)).toBe(true)
  expect(h.store.get('memory', id)).toBeUndefined()
  next.remember(g, '旧家庭笔记', [], h.now)
  const { epoch: _, since: __, ...same } = g
  const rebind = h.control.setGrant(same)
  expect(next.list(g)).toEqual([])
  expect(next.list(rebind)).toEqual([])
  expect(() => next.remember(g, '绕过重新绑定', [], h.now)).toThrow()
})

async function panel() {
  const { h, memory, memoDir } = fixture()
  const server = startRunPanel({ control: h.control, store: h.store, memory,
    opts: { root: h.root, html: join(process.cwd(), 'config/duplex.html'), port: 0, memoDir } } as DuplexRuntime)
  await once(server, 'listening')
  onTestFinished(() => { server.close(); server.closeAllConnections() })
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  return { h, origin }
}

it('requires same-origin JSON for local memory and checks the grant before any write', async () => {
  const { origin, h } = await panel()
  const post = (action: object, caller = origin) => fetch(origin + '/api/memory', {
    method: 'POST', headers: { origin: caller, 'content-type': 'application/json' }, body: JSON.stringify(action),
  })
  expect((await post({ action: 'view' }, 'https://invalid.example')).status).toBe(403)
  expect((await post({ action: 'graph' }, 'http://localhost')).status).toBe(403)
  expect((await fetch(origin + '/api/memory')).status).toBe(404)
  expect((await post({ action: 'remember', text: 'note', epoch: h.grant.epoch + 1, tags: [] })).status).toBe(409)
  expect((await (await post({ action: 'view' })).json()).items).toHaveLength(2)
  expect((await (await post({ action: 'graph' })).json()).nodes).toHaveLength(3)
})

it.skipIf(!process.env.KAIROS_STUDY_BROWSER)('browses the local graph and saves, filters and forgets notes on a phone-width screen', async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.KAIROS_STUDY_BROWSER!)
  const { origin } = await panel()
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 760 } })
    const errors: Error[] = []
    page.on('pageerror', (err: Error) => errors.push(err))
    page.setDefaultTimeout(5000)
    await page.goto(origin + '/memory')
    await page.locator('#fields:enabled').waitFor()
    await page.fill('#note', '<b>海报</b>带去现场')
    await page.fill('#tags', '合唱团，演出')
    await page.click('.primary')
    await page.getByText('<b>海报</b>带去现场', { exact: true }).waitFor()
    expect(await page.locator('article b').count()).toBe(0)
    await page.fill('#search', '海报')
    expect(await page.locator('article').count()).toBe(1)
    await page.click('.tags button')
    expect(await page.locator('article').count()).toBe(3)
    page.once('dialog', (d: { accept(): void }) => d.accept())
    await page.getByText('删除', { exact: true }).click()
    await page.getByText('<b>海报</b>带去现场', { exact: true }).waitFor({ state: 'hidden' })
    await page.click('#showGraph')
    await page.getByText('3 个节点', { exact: false }).waitFor()
    await page.click('#cloud')
    await page.fill('#filter', '合唱团')
    expect(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true)
    expect(errors).toEqual([])
  } finally { await browser.close() }
}, 25_000)
