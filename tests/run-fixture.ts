import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, onTestFinished } from 'vitest'
import { definitionSchema, planSchema, type Definition, type Grant, type Operation, type Source, type Vote } from '../src/agreements.ts'
import { RunControl } from '../src/run-control.ts'
import { RunStore } from '../src/run-store.ts'

export const base = Date.parse('2026-12-24T09:00:00+08:00')
export function definition(overrides: Partial<Definition> = {}) {
  return definitionSchema.parse({
    title: '排练', quote: '每次至少练习45分钟，注意左边的白板', subject: '排练者', startWhen: '宣布排练开始',
    durationSeconds: 2700, feedback: 'requester',
    goals: [{ label: '白板入镜', condition: '画面内可见白板', reminder: '请调整机位' }],
    ...overrides,
  })
}

// A controlled clock and actual SQLite queries. No real sensor, model or delivery is involved.
export function setup(options: Partial<Grant> = {}, persistent = false) {
  const root = persistent ? mkdtempSync(join(tmpdir(), 'kairos-runs-')) : ''
  const path = persistent ? join(root, 'runs.sqlite') : ':memory:'
  let now = base
  let serial = 0
  let store = new RunStore(path)
  onTestFinished(() => {
    store.close()
    if (root) rmSync(root, { recursive: true, force: true })
  })
  let control = new RunControl(store, () => now)
  const grant = control.setGrant({ owner: 'ou_owner', chat: 'oc_authorized', device: 'board',
    tenantKey: 'tenant', appId: 'app', active: true, observe: true, share: true, shareTopics: true, ...options })
  function source(channel: Source['channel'], text: string, extra: Partial<Source> = {}): Source {
    return { channel, actor: channel === 'voice' ? 'board' : 'ou_owner',
      ...(channel === 'feishu' && { chat: 'oc_authorized', tenantKey: 'tenant', appId: 'app', groupNickname: '排练者' }),
      id: channel + ':' + ++serial, at: now, received: now, epoch: control.grant.epoch, text, ...extra }
  }
  function create(d = definition(), channel: Source['channel'] = 'feishu', startNow = false) {
    return control.apply(source(channel, d.quote), planSchema.parse({ kind: 'create', definition: d, startNow }), false)
  }
  function command(operation: Operation, channel: Source['channel'] = 'voice', target?: string) {
    return control.apply(source(channel, operation), planSchema.parse({ kind: 'control', operation, target }), false)
  }
  function start(d = definition()) {
    const registered = create(d)
    expect(registered.ok).toBe(true)
    now += 1000
    const started = command('start', 'voice', registered.agreementId)
    expect(started.status).toBe('started')
    return started.runId!
  }
  return {
    root, grant, source, create, command, start,
    get store() { return store },
    get control() { return control },
    get now() { return now },
    at: (at: number) => { now = at },
    advance: (milliseconds: number) => { now += milliseconds },
    actions: (run: string) => store.related('action', run),
    run: (id: string) => store.get('run', id)!,
    restart() {
      if (!persistent) throw new Error('use a persistent test database')
      store.close()
      store = new RunStore(path)
      control = new RunControl(store, () => now)
    },
    observe(run: string, values: Record<string, Vote>, frame = 'frame-' + now, at = now) {
      // Simulate a Worker accepting the configured line. RunControl alone only records evidence.
      const events = control.observe(run, at, frame, Object.entries(values).map(([id, value]) => ({ id, value, reason: 'fixture' })))
      for (const event of events) {
        const goal = store.get('run', run)!.tracks.find(t => t.id === event.trackId)!.goal
        control.remind(run, event.trackId, event.confirmedAt, goal.reminder)
      }
    },
    close(run: string) {
      expect(command('finish', 'voice', run).status).toBe('finished')
      now += 2000
      control.clock()
      return store.get('run', run)!
    },
  }
}
