import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { RuntimeLike } from '../contracts.ts'
import type { DeviceApiHost } from '../device-api.ts'
import { createLocalNoticeTransport, createNoticeChannel, submitNotice } from './channel.ts'
import { registerMemoryControl, type MemoryControlOptions } from './control.ts'
import { MemoryRuntime } from './runtime.ts'
import { MemoryStore } from './store.ts'

interface MemoryHostOptions extends MemoryControlOptions {
  dataDir: string
  mode: 'shadow' | 'active'
  controlToken?: string
}

export function startMemoryHost(host: RuntimeLike, web: DeviceApiHost, options: MemoryHostOptions): () => void {
  const dir = join(options.dataDir, 'memory-v2')
  mkdirSync(dir, { recursive: true })
  const store = new MemoryStore(join(dir, 'kairos.sqlite'))
  const runtime = new MemoryRuntime(store, options.mode)
  if (options.mode === 'active') runtime.recover()
  const channel = createNoticeChannel(runtime, createLocalNoticeTransport(join(dir, 'deliveries')))
  const unregisterSource = host.sources.register(channel)
  const source = host.context(channel)
  const unregisterControl = options.controlToken ? registerMemoryControl(web, runtime, options.controlToken, options) : undefined
  const controller = new AbortController()
  let running = true
  void (async () => {
    await source.ready
    while (running) {
      try {
        runtime.evaluateDue(Date.now())
        for (let count = 0; count < 20 && running; count++) {
          const didWork = await runtime.dispatchNext(action => submitNotice(source, action), Date.now())
          if (!didWork) break
        }
      } catch (error) { console.error('Kairos Memory V2 tick failed', error) }
      await delay(500, undefined, { signal: controller.signal })
    }
  })().catch(error => {
    if (running) console.error('Kairos Memory V2 stopped', error)
  }).finally(() => {
    if (!running) store.close()
  })
  return () => {
    running = false
    unregisterControl?.()
    unregisterSource()
    controller.abort()
  }
}
