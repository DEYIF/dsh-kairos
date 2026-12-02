import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeLike, SourceContextLike } from '../src/contracts.ts'
import { JsonState } from '../src/data.ts'
import { registerEventDeleteApi, type EventDeleteApiHost } from '../src/event-delete-api.ts'
import { EventStore, relatedEvents } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { deleteEvent, listLegacyEventDeletions } from '../src/memory.ts'
import { ReportStore } from '../src/reports.ts'
import { emitFact, factThreadKey, retainPendingCompletion, watchMemory } from '../src/source.ts'
import { UnitStore } from '../src/units.ts'

const temporaryDirs = new Set<string>()
afterEach(() => {
  for (const directory of temporaryDirs) rmSync(directory, { recursive: true, force: true })
  temporaryDirs.clear()
})

function stores(file?: string) {
  if (file === undefined) {
    const directory = mkdtempSync(join(tmpdir(), 'kairos-event-delete-'))
    temporaryDirs.add(directory)
    file = join(directory, 'state.json')
  }
  const state = new JsonState(file)
  return { state, events: new EventStore(state), units: new UnitStore(state), facts: new FactStore(state), file }
}

describe('Event deletion', () => {
  it('removes the Event and its services durably and prunes inbound links without revising the other Event', () => {
    const db = stores()
    const first = db.events.upsert({ eventKey: 'one', title: '删除目标', status: 'resolved' })
    const second = db.events.upsert({ eventKey: 'two', title: '保留事件', links: [{ relation: 'mentions', toEventId: first.id }] })
    const removedUnit = db.units.ensure(first)
    const keptUnit = db.units.ensure(second)
    const due = db.facts.record({ subject: '待提醒', text: '待提醒', eventId: first.id, dueAt: '2026-11-01T02:00:00Z', delivery: 'notify' })
    const unlinked = db.facts.record({ subject: '旧记录', text: '旧记录', unitId: removedUnit.id })
    const kept = db.facts.record({ subject: '其他', text: '其他', eventId: second.id, unitId: keptUnit.id })
    db.facts.markEmitted(unlinked.id)
    const withdraw = vi.fn()

    expect(deleteEvent(db, first.id, { withdrawReminder: withdraw })).toBe(true)
    expect(deleteEvent(db, first.id, { withdrawReminder: withdraw })).toBe(false)
    expect(withdraw.mock.calls.flatMap(([fact]) => fact.id)).toEqual(expect.arrayContaining([due.id, unlinked.id]))
    expect(withdraw).toHaveBeenCalledTimes(2)

    const restored = stores(db.file)
    expect(restored.events.get(first.id)).toBeUndefined()
    expect(restored.events.findByKey(first.eventKey)).toBeUndefined()
    expect(relatedEvents(restored.events, [{ text: first.title }])).not.toContainEqual(first)
    expect(restored.events.get(second.id)).toEqual({ ...second, links: [] })
    expect(restored.units.list().map(unit => unit.id)).toEqual([keptUnit.id])
    expect(restored.facts.list().map(fact => fact.id)).toEqual([kept.id])
    expect(restored.facts.due()).toEqual([])
    expect(listLegacyEventDeletions(restored.state)).toEqual([{
      eventId: first.id, factIds: expect.arrayContaining([due.id, unlinked.id]), deletedAt: expect.any(Number),
    }])
  })

  it('rolls back staged removals if the operation interrupts before saving', () => {
    const db = stores()
    const event = db.events.upsert({ eventKey: 'one', title: '记忆' })
    const unit = db.units.ensure(event)
    const service = db.facts.record({ subject: '报告', text: '报告', eventId: event.id, unitId: unit.id })
    vi.spyOn(db.events, 'remove').mockImplementationOnce(() => { throw new Error('interrupted') })

    expect(() => deleteEvent(db, event.id)).toThrow('interrupted')
    for (const current of [db, stores(db.file)]) {
      expect(current.events.get(event.id)).toEqual(event)
      expect(current.units.get(unit.id)).toEqual(unit)
      expect(current.facts.get(service.id)).toEqual(service)
      expect(listLegacyEventDeletions(current.state)).toEqual([])
    }
  })

  it('leaves admitted work intact and skips emission and status updates from stale Fact snapshots', async () => {
    const db = stores()
    const event = db.events.upsert({ eventKey: 'one', title: '记忆' })
    const service = db.facts.record({ subject: '报告', text: '报告', eventId: event.id })
    let admitted: (result: 'stored') => void = () => undefined
    const receive = vi.fn(() => new Promise<'stored'>(resolve => { admitted = resolve }))
    const describe = vi.fn()
    const source = { receive, threads: { describe }, deployment: { stateDir: '' } } as unknown as SourceContextLike

    const pendingEmission = emitFact(source, db.facts, service)
    expect(receive).toHaveBeenCalledTimes(1)
    deleteEvent(db, event.id)
    admitted('stored')

    await expect(pendingEmission).resolves.toBe('stored')
    await expect(emitFact(source, db.facts, service)).resolves.toBe('filtered')
    expect(receive).toHaveBeenCalledTimes(1)
    expect(describe).not.toHaveBeenCalled()
    expect(db.facts.get(service.id)).toBeUndefined()
  })

  it('delivers a Ticket admitted before deletion even when its assignment and successful send arrive later', async () => {
    const db = stores()
    const event = db.events.upsert({ eventKey: 'one', title: '待删除的记忆' })
    const task = db.facts.record({ subject: '交付报告', text: '仅存在于原 Fact 的工作上下文', eventId: event.id, delivery: 'ticket', reportId: 'report' })
    const origin = { source: 'kairos-inbox', thread: 'feishu:chat:oc_group', address: { chatId: 'oc_group' } }
    const threadKey = factThreadKey(task)
    let thread: { pending: string[]; subscriptions: string[] } = { pending: ['trigger-1'], subscriptions: [] }
    let ticket: Record<string, unknown> = { id: 'ticket-1', assignments: [{ state: 'running' }] }
    const notify = vi.fn<SourceContextLike['notify']>()
    const receive = vi.fn()
    const source = {
      state: db.state, configured: () => true, config: () => ({}), ready: Promise.resolve(),
      deployment: { stateDir: dirname(db.file) },
      threads: { get: (key: string) => key === threadKey ? thread : undefined, describe: vi.fn() },
      triggers: { latest: () => ({ channel: origin }) }, tickets: { get: () => ticket }, receive, notify,
    } as unknown as SourceContextLike
    const prefix = 'kairos-memory:pending-completion:'
    expect(deleteEvent(db, event.id, { preserveCompletion: fact => retainPendingCompletion(source, fact) })).toBe(true)
    expect(readFileSync(db.file, 'utf8')).not.toContain(task.text)

    const restored = stores(db.file)
    const reports = new ReportStore(restored.state)
    async function pollOnce() {
      const controller = new AbortController()
      await watchMemory({
        ctx: { ...source, state: restored.state, report: () => controller.abort() },
        facts: restored.facts, reports, dataDir: dirname(db.file), principal: { feishuUserId: 'ou_owner' }, signal: controller.signal,
      })
    }

    await pollOnce()
    expect(restored.state.keys(prefix)).toHaveLength(1)
    thread = { pending: [], subscriptions: ['ticket-1'] }
    await pollOnce()
    expect(notify).not.toHaveBeenCalled()
    expect(restored.state.get(`${prefix}${task.id}`)).toMatchObject({ ticketIds: ['ticket-1'] })

    const artifact = join(dirname(db.file), 'report.md')
    writeFileSync(artifact, '已完成的报告')
    ticket = {
      id: 'ticket-1', ended: { outcome: 'completed' },
      assignments: [{ report: { summary: '报告完成' } }], execution: { directory: dirname(artifact) },
    }
    notify.mockImplementationOnce(() => { throw new Error('temporary failure') })
    await pollOnce()
    expect(restored.state.keys(prefix)).toHaveLength(1)

    await pollOnce()
    await pollOnce()
    expect(notify).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'kairos-result:ticket-1', text: '报告完成',
      channel: { source: 'kairos-inbox', thread: 'feishu:user:ou_owner', address: { userId: 'ou_owner' } },
      attachments: [{ name: 'report.md', path: join(dirname(db.file), 'work', 'kairos-results', 'ticket-1', '01-report.md') }],
    }))
    expect(reports.get('report')?.versions).toHaveLength(1)
    expect(restored.state.keys(prefix)).toEqual([])
    expect(restored.events.list()).toEqual([])
    expect(restored.facts.list()).toEqual([])
    expect(receive).not.toHaveBeenCalled()
  })

  it.each(['sense', 'plan'] as const)('rejects a pending %s prompt after deletion', async interruptionPolicy => {
    const db = stores()
    const event = db.events.upsert({ eventKey: 'one', title: '记忆' })
    db.facts.record({ subject: '到期服务', text: '到期服务', eventId: event.id, delivery: 'notify', interruptionPolicy, dueAt: '2026-11-01T02:00:00Z' })
    const accepted = vi.fn()
    const controller = new AbortController()
    const prompt = vi.fn<RuntimeLike['sessions']['prompt']>(async (_id, _request, _text, _mode, authorize) => {
      deleteEvent(db, event.id)
      controller.abort()
      authorize?.()
      accepted()
    })
    const source = {
      ready: Promise.resolve(), configured: () => true, config: () => ({}),
      state: db.state, deployment: { stateDir: '' }, report: vi.fn(),
    } as unknown as SourceContextLike

    await watchMemory({ ctx: source, facts: db.facts, host: { masterId: 'master', sessions: { prompt } }, signal: controller.signal })
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(accepted).not.toHaveBeenCalled()
    expect(db.state.keys('kairos-memory:delivery')).toEqual([])
  })
})

describe('Event deletion route', () => {
  it('requires a loopback same-origin JSON POST and withdraws queued reminders before an idempotent delete', async () => {
    const db = stores()
    const event = db.events.upsert({ eventKey: 'one', title: '待删除' })
    const reminder = db.facts.record({ subject: '提醒', text: '提醒', eventId: event.id, delivery: 'notify' })
    const source = { state: db.state, threads: { get: () => undefined } } as unknown as SourceContextLike
    const withdraw = vi.fn()
    const onDeleted = vi.fn(() => {
      const reopened = stores(db.file)
      expect(reopened.events.get(event.id)).toBeUndefined()
      expect(listLegacyEventDeletions(reopened.state)).toEqual([{
        eventId: event.id, factIds: [reminder.id], deletedAt: expect.any(Number),
      }])
      return true
    })
    let route: Parameters<EventDeleteApiHost['register']>[0] | undefined
    const server = createServer((req, res) => { void route?.handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Test server is not listening')
      registerEventDeleteApi({ host: '127.0.0.1', port: address.port, register: definition => {
        route = definition
        return () => undefined
      } }, { ...db, source, outbox: { withdraw }, onDeleted })
      const origin = `http://127.0.0.1:${address.port}`
      const url = origin + '/kairos/api/events/delete'
      expect(route).toMatchObject({ kind: 'exact', path: '/kairos/api/events/delete' })
      const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Kairos-Request': '1' }
      const body = JSON.stringify({ eventId: event.id })
      const post = { method: 'POST', headers, body }

      expect((await fetch(url)).status).toBe(405)
      expect((await fetch(url, { ...post, headers: { ...headers, Origin: 'https://external.invalid' } })).status).toBe(403)
      expect((await fetch(url, { ...post, headers: { Origin: origin, 'Content-Type': 'application/json' } })).status).toBe(403)
      expect((await fetch(url, { ...post, headers: { ...headers, 'Content-Type': 'text/plain' } })).status).toBe(415)
      expect((await fetch(url, { ...post, body: 'x'.repeat(1025) })).status).toBe(413)
      expect((await fetch(url, { ...post, body: '{}' })).status).toBe(400)
      expect(db.events.get(event.id)).toEqual(event)
      expect(withdraw).not.toHaveBeenCalled()
      expect(onDeleted).not.toHaveBeenCalled()

      const accepted = await fetch(url, post)
      expect(accepted.status).toBe(200)
      expect(await accepted.json()).toEqual({ ok: true, deleted: true })
      expect(withdraw).toHaveBeenCalledWith(`kairos-reminder:${reminder.id}`)
      expect(await (await fetch(url, post)).json()).toEqual({ ok: true, deleted: false })
      expect(withdraw).toHaveBeenCalledTimes(1)
      expect(onDeleted).toHaveBeenCalledTimes(1)
      expect(onDeleted).toHaveReturnedWith(true)
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })
})
