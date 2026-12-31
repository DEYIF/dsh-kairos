import { createRequire } from 'node:module'
import { join } from 'node:path'
import { once } from 'node:events'
import { expect, it, onTestFinished } from 'vitest'
import { GlobalMemory, MemorySearch } from '../src/global-memory.ts'
import { MemoryDistiller } from '../src/memory-distiller.ts'
import { startRunPanel } from '../src/run-panel.ts'
import type { DuplexRuntime } from '../src/duplex-runtime.ts'
import { setup } from './run-fixture.ts'

function fixture() {
  const h = setup({}, true)
  const memory = new GlobalMemory(h.store, () => h.now)
  return { h, memory }
}

it('links notes by shared tags and invalidates stale search references after deletion', () => {
  const { h, memory } = fixture()
  const g = h.grant
  const first = memory.remember(g, '合唱团下周演出 #合唱团', [], h.now)
  const second = memory.remember(g, '蓝色文件夹里放着乐谱 #合唱团', [], h.now + 1)
  expect(memory.list(g).map(i => i.source)).toEqual(['note', 'note'])
  const search = new MemorySearch(memory, g)
  const direct = search.read({ query: '文件夹' })
  expect(direct.items).toMatchObject([{ ref: 'M1', source: 'note', text: '蓝色文件夹里放着乐谱 #合唱团' }])
  expect(search.read({}, 'M1').links).toEqual([{ from: 'M1', to: 'M2', entity: '合唱团', relation: 'entity' }])
  expect(search.read({}, 'M999').items).toEqual([])
  expect(search.valid()).toBe(true)
  expect(memory.forget(g, first, h.now)).toBe(true)
  expect(search.valid()).toBe(false)
  expect(search.read({}, 'M1')).toMatchObject({ items: [], prior: [], links: [] })
  expect(memory.list(g).map(row => row.id)).toEqual([second])
})

it('retains explicit notes beyond archive expiry and keeps removals and rebindings effective across restarts', () => {
  const { h, memory } = fixture()
  const g = h.grant
  const id = memory.remember(g, '记得准备演出服 #合唱团', [], h.now)
  expect(memory.remember(g, '记得准备演出服 #合唱团', [], h.now)).toBe(id)
  h.advance(15 * 86400_000)
  h.store.expire(h.now - 7 * 86400_000)
  h.restart()
  const next = new GlobalMemory(h.store, () => h.now)
  expect(next.list(g).map(m => m.id)).toEqual([id])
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
  const { h, memory } = fixture()
  const distiller = new MemoryDistiller(h.store, memory, () => h.now)
  memory.remember(h.grant, '合唱团下周演出', ['合唱团'], h.now)
  memory.remember(h.grant, '蓝色文件夹里放着乐谱', ['合唱团'], h.now + 1)
  h.store.recordEvent({
    id: 'feishu:m1:1', epoch: h.grant.epoch, at: h.now, source: 'feishu',
    actor: '家长', text: '孩子平时不喜欢晚上太晚提醒 #作息',
  })
  const server = startRunPanel({ control: h.control, store: h.store, memory, distiller,
    opts: { root: h.root, html: join(process.cwd(), 'config/duplex.html'), port: 0 } } as DuplexRuntime)
  await once(server, 'listening')
  onTestFinished(() => { server.close(); server.closeAllConnections() })
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  return { h, origin }
}

it('distills unified stream events into searchable memories and marks them distilled', async () => {
  const { h, memory } = fixture()
  const distiller = new MemoryDistiller(h.store, memory, () => h.now)
  h.store.recordEvent({ id: 'voice:dev:1', epoch: h.grant.epoch, at: h.now, source: 'voice', actor: 'dev', text: '好的' })
  h.store.recordEvent({ id: 'voice:dev:2', epoch: h.grant.epoch, at: h.now + 1, source: 'voice', actor: 'dev', text: '数学作业每天晚饭后开始 #数学' })
  h.store.recordEvent({ id: 'feishu:m2:1', epoch: h.grant.epoch, at: h.now + 2, source: 'feishu', actor: '家长', text: '孩子喜欢温和一点的提醒语气 #偏好' })
  // Enrichment on conflict preserves text and updates reply.
  h.store.recordEvent({ id: 'voice:dev:2', epoch: h.grant.epoch, at: h.now + 1, source: 'voice', actor: 'dev', text: 'ignored', reply: '好的，记住了' })
  expect(h.store.listEvents(h.grant.epoch).find(e => e.id === 'voice:dev:2')?.reply).toBe('好的，记住了')
  const first = await distiller.flush(h.grant)
  expect(first).toEqual({ processed: 3, saved: 2 })
  expect(await distiller.flush(h.grant)).toEqual({ processed: 0, saved: 0 })
  const items = memory.list(h.grant)
  expect(items).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'voice', category: 'agreement', entities: ['数学'] }),
    expect.objectContaining({ source: 'feishu', category: 'preference', entities: ['偏好'] }),
  ]))
  const search = new MemorySearch(memory, h.grant)
  expect(search.read({ query: '数学作业' }).items).toHaveLength(1)
  expect(h.store.pendingEvents(h.grant.epoch)).toEqual([])
})

it('requires same-origin JSON for local memory and checks the grant before any write', async () => {
  const { origin, h } = await panel()
  const post = (action: object, caller = origin) => fetch(origin + '/api/memory', {
    method: 'POST', headers: { origin: caller, 'content-type': 'application/json' }, body: JSON.stringify(action),
  })
  expect((await post({ action: 'view' }, 'https://invalid.example')).status).toBe(403)
  expect((await fetch(origin + '/api/memory')).status).toBe(404)
  expect((await post({ action: 'remember', text: 'note', epoch: h.grant.epoch + 1, tags: [] })).status).toBe(409)
  const view = await (await post({ action: 'view' })).json()
  expect(view.items).toHaveLength(2)
  expect(view.events).toHaveLength(1)
  const distilled = await (await post({ action: 'distill' })).json()
  expect(distilled.distilled).toEqual({ processed: 1, saved: 1 })
  expect(distilled.items).toHaveLength(3)
  expect(distilled.events[0].distilledAt).toBeTruthy()
})

it.skipIf(!process.env.KAIROS_STUDY_BROWSER)('saves, filters and forgets notes on a phone-width screen', async () => {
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
    expect(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true)
    expect(errors).toEqual([])
  } finally { await browser.close() }
}, 25_000)
