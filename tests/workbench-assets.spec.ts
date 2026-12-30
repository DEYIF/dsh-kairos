import { once } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { DuplexRuntime } from '../src/duplex-runtime.ts'
import { startRunPanel } from '../src/run-panel.ts'

it('serves the workbench and linked architecture page with only public config assets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kairos-workbench-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const config = join(root, 'config')
  mkdirSync(config)
  for (const name of ['duplex.html', 'architecture.html']) {
    copyFileSync(new URL('../config/' + name, import.meta.url), join(config, name))
  }
  const html = join(config, 'duplex.html')
  const panel = startRunPanel({ opts: { html, port: 0 } } as DuplexRuntime)
  onTestFinished(() => { panel.close(); panel.closeAllConnections() })
  await once(panel, 'listening')
  const base = 'http://127.0.0.1:' + (panel.address() as { port: number }).port
  const home = await fetch(base + '/')
  expect(home.status).toBe(200)
  expect(await home.text()).toContain('href="/architecture"')
  const page = await fetch(base + '/architecture')
  expect(page.status).toBe(200)
  expect(page.headers.get('content-type')).toContain('text/html')
  expect(Buffer.from(await page.arrayBuffer()).equals(readFileSync(join(config, 'architecture.html')))).toBe(true)
})
