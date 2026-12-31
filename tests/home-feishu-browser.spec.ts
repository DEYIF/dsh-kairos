import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import { startHome } from '../scripts/home/server.mjs'
import { setup } from './run-fixture.ts'

// Real loopback Home and a disposable archive. No request leaves the test panel stub.
it.skipIf(!process.env.KAIROS_STUDY_BROWSER)('browses only the selected Feishu group on a narrow phone', async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.KAIROS_STUDY_BROWSER!)
  const { root, now } = setup({}, true)
  const first = 'a'.repeat(32), second = 'b'.repeat(32)
  const groups = [{ id: first, name: '排练小组'.repeat(12), count: 51 }, { id: second, name: '出行群', count: 1 }]
  const literal = '<b>清单 & 记录</b>\n' + 'abc123'.repeat(80)
  const rows = Array.from({ length: 51 }, (_, i) => ({
    id: i.toString(16).padStart(32, '0'), at: now + i * 1000, sender: '<i>组员</i>',
    text: i === 50 ? literal : '排练记录 ' + i,
  }))
  const cursor = rows[1]!.at + '-' + rows[1]!.id
  const release = Promise.withResolvers<void>()
  let delay = false
  const methods: string[] = []
  const fetcher = async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname === '/api/state') return Response.json({ health: {}, vision: {} })
    if (pathname === '/api/home/chat') return Response.json({ messages: [] })
    if (pathname === '/api/home/study') return Response.json({ installed: false, runs: [] })
    if (pathname !== '/api/home/feishu') return Response.json({}, { status: 404 })
    methods.push(init.method ?? 'GET')
    const group = searchParams.get('group') ?? first
    const older = group === first && searchParams.get('before') === cursor
    if (delay && group === first) await release.promise
    const messages = group === second ? [{ id: 'c'.repeat(32), at: now, sender: '组员', text: '行程确认' }]
      : older ? rows.slice(0, 1) : rows.slice(1)
    return Response.json({ groups, group, messages, days: 7, since: now,
      nextBefore: group === first && !older ? cursor : undefined })
  }
  const server = await startHome({ root, port: 0, panel: 0, auth: 'x'.repeat(32), fetcher })
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 690 }, isMobile: true, hasTouch: true,
      locale: 'zh-CN', serviceWorkers: 'block' })
    page.setDefaultTimeout(4000)
    const errors: string[] = []
    page.on('pageerror', (e: Error) => errors.push(e.message))
    const url = 'http://127.0.0.1:' + server.port
    await page.goto(url)
    const nav = page.locator('nav')
    await nav.locator('[data-act=family]').waitFor()
    expect(await nav.locator('button').allTextContents()).toEqual(['Kairos', '主动服务', '家庭动态'])
    expect(await nav.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.locator('#message').fill('还没写完')
    await nav.locator('[data-act=family]').click()
    const groupTab = page.locator('[data-act=tab][data-value=feishu]')
    await groupTab.click()
    await page.locator('.feishu-message').first().waitFor()
    expect(await nav.locator('.active').textContent()).toBe('家庭动态')
    expect(await page.locator('header strong').textContent()).toBe('家庭动态')
    expect(await page.locator('.tabs .selected').textContent()).toBe('飞书群聊')
    await page.locator('[data-act=tab][data-value=runs]').click()
    expect(await page.locator('.feishu-message').count()).toBe(0)
    await nav.locator('[data-act=chat]').click()
    expect(await page.locator('#message').inputValue()).toBe('还没写完')
    await page.locator('nav [data-act=family]').click()
    await groupTab.click()
    const select = page.getByLabel('飞书授权群')
    const texts = page.locator('.feishu-message p')
    const older = page.locator('[data-act=feishu-older]')
    await texts.nth(49).waitFor()
    expect(await texts.allTextContents()).toEqual(rows.slice(1).map(m => m.text))
    expect(await page.locator('.feishu-message strong').first().textContent()).toBe(rows[0]!.sender)
    expect(await page.locator('.feishu-message b, .feishu-message i').count()).toBe(0)
    expect(await page.locator('#composer').isVisible()).toBe(false)
    expect(await page.locator('main textarea, main [contenteditable=true]').count()).toBe(0)
    expect(await page.locator('main').evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await older.click()
    await texts.nth(50).waitFor()
    expect(await texts.allTextContents()).toEqual(rows.map(m => m.text))
    expect(await older.count()).toBe(0)
    await select.selectOption(second)
    await page.getByText('行程确认').waitFor()
    expect(await texts.allTextContents()).toEqual(['行程确认'])

    // A previous group's response can arrive after a fast switch back.
    delay = true
    const late = page.waitForResponse('**/api/feishu?group=' + first)
    await select.selectOption(first)
    await select.selectOption(second)
    await page.getByText('行程确认').waitFor()
    release.resolve()
    await (await late).finished()
    await page.evaluate(() => new Promise(requestAnimationFrame))
    expect(await select.inputValue()).toBe(second)
    expect(await texts.allTextContents()).toEqual(['行程确认'])
    await page.getByRole('button', { name: '设置', exact: true }).click()
    expect(await page.locator('[data-act=open-feishu]').count()).toBe(0)
    await page.getByRole('button', { name: '返回', exact: true }).click()
    await texts.nth(49).waitFor()
    expect(await select.inputValue()).toBe(first)
    await page.goto(url + '/?home=14#feishu')
    await texts.nth(49).waitFor()
    expect(await nav.locator('.active').textContent()).toBe('家庭动态')
    expect(await page.locator('.tabs .selected').textContent()).toBe('飞书群聊')
    expect(new Set(methods)).toEqual(new Set(['GET']))
    expect(errors).toEqual([])
  } finally {
    release.resolve()
    await browser.close()
    server.close()
  }
}, 15000)
