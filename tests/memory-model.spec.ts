import { describe, expect, it } from 'vitest'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { MemoryGateway, migrateMemoryInvariants } from '../src/memory.ts'
import { tools } from '../src/tools.ts'
import { UnitStore } from '../src/units.ts'

function state() {
  const values = new Map<string, unknown>()
  return {
    get<V>(key: string): V | undefined { return values.get(key) as V | undefined },
    set<V>(key: string, value: V | undefined): void {
      if (value === undefined) values.delete(key)
      else values.set(key, value)
    },
    keys(prefix: string): string[] { return [...values.keys()].filter(key => key.startsWith(prefix)) },
  }
}

function harness() {
  const values = state()
  const events = new EventStore(values)
  const units = new UnitStore(values)
  const facts = new FactStore(values)
  const memory = new MemoryGateway(events, units, facts)
  return { events, units, facts, memory }
}

describe('unified memory model', () => {
  it('creates an active empty Unit for an Event with no services', () => {
    const h = harness()
    const result = h.memory.apply({
      event: { eventKey: 'meeting:empty', title: '还没有具体动作的会' },
      services: [],
    })
    expect(result.unit.status).toBe('active')
    expect(result.unit.services).toHaveLength(0)
    expect(result.facts).toHaveLength(0)
  })

  it('writes every service Fact through the Event Unit', () => {
    const h = harness()
    const result = h.memory.apply({
      event: { eventKey: 'meeting:with-services', title: '评审会', time: '2026-12-01T10:00:00.000Z' },
      services: [{
        serviceKey: 'reminder',
        subject: '会前提醒',
        text: '提前十分钟提醒',
        delivery: 'notify',
        interruptionPolicy: 'sense',
        dueAt: '2026-12-01T09:50:00.000Z',
      }],
    })
    expect(result.unit.status).toBe('active')
    expect(result.facts).toHaveLength(1)
    expect(result.facts[0]).toMatchObject({
      eventId: result.event.id,
      unitId: result.unit.id,
      serviceKey: 'reminder',
      interruptionPolicy: 'sense',
    })
  })

  it('migrates a bare Fact into a synthetic Event and Unit', () => {
    const h = harness()
    const bare = h.facts.record({ subject: '旧任务', text: '没有根的事实', delivery: 'notify' })
    const migrated = migrateMemoryInvariants(h.events, h.units, h.facts)
    expect(migrated.factsLinked).toBe(1)
    const linked = h.facts.get(bare.id)
    expect(linked?.eventId).toBeDefined()
    expect(linked?.unitId).toBeDefined()
    expect(h.events.get(linked!.eventId!)).toBeDefined()
    expect(h.units.get(linked!.unitId!)?.services.some(service => service.factId === bare.id)).toBe(true)
  })

  it('does not expose the old bare Fact write tools to the Router', () => {
    const h = harness()
    const names = tools(h.facts, h.events, h.units).map(tool => tool.name)
    expect(names).toContain('kairos_memory_apply')
    expect(names).not.toContain('kairos_fact_record')
    expect(names).not.toContain('kairos_fact_update')
  })
})
