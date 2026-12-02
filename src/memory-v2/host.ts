import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { RuntimeLike, SourceContextLike } from '../contracts.ts'
import type { DeviceApiHost } from '../device-api.ts'
import { createLocalNoticeTransport, createNoticeChannel, submitNotice } from './channel.ts'
import { registerMemoryControl, type MemoryControlOptions } from './control.ts'
import { NativeIngress, type NativeSignal } from './native.ts'
import { MemoryRuntime } from './runtime.ts'
import { MemoryStore } from './store.ts'
import { createWorkReplyKind, ScopedWorkTracker } from './work.ts'
import { ScopedReportDelivery } from './report-delivery.ts'
import { LegacyNoticeHandoff } from './legacy-notices.ts'
import type { FactStore } from '../facts.ts'
import type { LegacyReminderAttempt } from '../source.ts'
import type { ReportStore } from '../reports.ts'

interface MemoryHostOptions extends Pick<MemoryControlOptions, 'extractor' | 'legacy'> {
  dataDir: string
  mode: 'shadow' | 'active'
  controlToken?: string
  workSource?: SourceContextLike
  reports?: Pick<ReportStore, 'get' | 'byThread' | 'record'>
  facts?: Pick<FactStore, 'get'>
}

export function startMemoryHost(host: RuntimeLike, web: DeviceApiHost, options: MemoryHostOptions): {
  ingest(signal: NativeSignal): void
  handoffReminder(attempt: LegacyReminderAttempt): boolean
  dispose(): void
} {
  const dir = join(options.dataDir, 'memory-v2')
  mkdirSync(dir, { recursive: true })
  const store = new MemoryStore(join(dir, 'kairos.sqlite'))
  const workSource = options.workSource
  const tracker = workSource && new ScopedWorkTracker(store)
  const reportDelivery = tracker && workSource && options.reports && new ScopedReportDelivery(tracker, workSource, options.reports)
  const runtime = new MemoryRuntime(store, options.mode,
    (intent, now) => reportDelivery?.allowed(store, intent, now) === true)
  const handoff = options.mode === 'active' && host.outbox?.status && options.facts
    ? new LegacyNoticeHandoff(store, id => host.outbox?.status?.(id), id => host.outbox?.withdraw(id)) : undefined
  const native = options.extractor ? new NativeIngress(runtime, options.extractor) : undefined
  if (options.mode === 'active') runtime.recover()
  const channel = createNoticeChannel(runtime, createLocalNoticeTransport(join(dir, 'deliveries'),
    action => reportDelivery?.attachment(action)))
  const unregisterSource = host.sources.register(channel)
  const source = host.context(channel)
  const unregisterWork = workSource && host.sources.register(createWorkReplyKind())
  const work = tracker && workSource && { tracker, source: workSource, delivery: reportDelivery }
  const legacyNotices = handoff && options.facts && { tracker: handoff, facts: options.facts }
  const unregisterControl = options.controlToken
    ? registerMemoryControl(web, runtime, options.controlToken, { ...options, native, work, legacyNotices }) : undefined
  const controller = new AbortController()
  let running = true
  void (async () => {
    await source.ready
    while (running) {
      try {
        native?.tick()
        handoff?.reconcile()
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
  }).finally(async () => {
    await native?.idle()
    store.close()
  })
  return {
    ingest(signal) {
      if (running) native?.enqueue(signal)
    },
    handoffReminder(attempt) {
      return running && (handoff?.handle(attempt) ?? false)
    },
    dispose() {
      running = false
      unregisterControl?.()
      unregisterWork?.()
      unregisterSource()
      controller.abort()
    },
  }
}
