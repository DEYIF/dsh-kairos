import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JsonState, type KeyValueState } from '../src/data.ts'
import { WorkflowRegistry, type WorkflowSample, type WorkflowSpec, type WorkflowTool } from '../src/workflow.ts'

function memory(): KeyValueState {
  const data = new Map<string, unknown>()
  return {
    get<V>(key: string) { return data.get(key) as V | undefined },
    set(key, value) { if (value === undefined) data.delete(key); else data.set(key, value) },
    keys(prefix) { return [...data.keys()].filter(k => k.startsWith(prefix)) },
  }
}

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function temporaryFile() {
  const path = mkdtempSync(join(tmpdir(), 'kairos-workflow-'))
  dirs.push(path)
  return join(path, 'state.json')
}

const start = Date.parse('2026-12-15T10:00:00+08:00')
function sample(seconds: number, value: WorkflowSample['value'] = 'yes', id = 's' + seconds): WorkflowSample {
  return { at: new Date(start + seconds * 1_000).toISOString(), value, id }
}

const continuous: WorkflowSpec = { mode: 'continuous', threshold: 10, maxGapSeconds: 5, windowSeconds: 0 }
const cumulative: WorkflowSpec = { ...continuous, mode: 'cumulative' }
const once: WorkflowSpec = { mode: 'once', threshold: 1, maxGapSeconds: 0, windowSeconds: 0 }
const count: WorkflowSpec = { mode: 'count', threshold: 3, maxGapSeconds: 0, windowSeconds: 30 }

describe.each(['interpreted', 'generated'] as const)('%s workflow', engine => {
  function registry(spec: WorkflowSpec) {
    const reg = new WorkflowRegistry(memory())
    if (engine === 'generated') reg.crystallize(spec)
    return reg
  }

  it.each(['continuous', 'cumulative'] as const)('boundary K04 · %s at 45 minutes with a 1 ms sampling gap', mode => {
    const spec = { ...continuous, mode, threshold: 2700, maxGapSeconds: 60 }
    const shape = { action: 'voice', recurring: true } as const
    const file = temporaryFile()
    let reg = new WorkflowRegistry(new JsonState(file))
    if (engine === 'generated') reg.crystallize(spec, shape)
    for (let minute = 0; minute <= 45; minute++) {
      if (minute === 25) reg = new WorkflowRegistry(new JsonState(file))
      const point = sample(minute * 60)
      const delayed = minute === 20 ? { ...point, at: new Date(Date.parse(point.at) + 1).toISOString() } : point
      const exact = reg.step('exact', spec, point, shape)
      const gap = reg.step('gap', spec, delayed, shape)
      expect(exact).toMatchObject({ engine, fire: minute === 45, progress: minute * 60 })
      expect(gap).toMatchObject({ engine, fire: false })
      if (minute === 45) expect(gap.progress).toBeCloseTo(mode === 'continuous' ? 1499.999 : 2639.999, 3)
    }
    expect(reg.step('gap', spec, sample(1200), shape)).toMatchObject({ status: 'duplicate', fire: false })
    expect(reg.step('gap', spec, sample(1200, 'yes', 'late'), shape)).toMatchObject({ status: 'stale', fire: false })
  })

  it('fires on the first matching event and keeps each run independent', () => {
    const reg = registry(once)
    expect(reg.step('a', once, sample(0, 'unknown'))).toMatchObject({ status: 'waiting', progress: 0, engine })
    expect(reg.step('a', once, sample(1, 'no')).fire).toBe(false)
    expect(reg.step('a', once, sample(2))).toMatchObject({ fire: true, status: 'fired', progress: 1, engine })
    expect(reg.step('a', once, sample(2))).toMatchObject({ fire: false, status: 'complete' })
    expect(reg.step('a', once, sample(3)).fire).toBe(false)
    expect(reg.step('b', once, sample(2)).fire).toBe(true)
  })

  it('uses source time and preserves only a continuous sequence of confirmed pairs', () => {
    const reg = registry(continuous)
    const step = (at: number, value?: WorkflowSample['value']) => reg.step('a', continuous, sample(at, value))
    expect(reg.step('a', continuous, { ...sample(0), at: '2026-12-15T10:00:00+08:00' }).progress).toBe(0)
    expect(step(5).progress).toBe(5)
    expect(step(5).status).toBe('duplicate')
    expect(step(10.001).progress).toBe(0)
    expect(step(15).progress).toBe(4.999)
    expect(step(16, 'unknown').progress).toBe(0)
    expect(step(17).progress).toBe(0)
    expect(step(19, 'no').progress).toBe(0)
    expect(step(21).progress).toBe(0)
    expect(step(26).progress).toBe(5)
    expect(step(31)).toMatchObject({ fire: true, progress: 10, engine })
  })

  it('admits delayed interruptions without retroactively triggering on late positives', () => {
    const reg = registry(continuous)
    reg.step('a', continuous, sample(0))
    reg.step('a', continuous, sample(5))
    expect(reg.step('a', continuous, sample(2, 'no'))).toMatchObject({ status: 'stale', progress: 0 })
    expect(reg.step('a', continuous, sample(3))).toMatchObject({ status: 'stale', progress: 0 })
    expect(reg.step('a', continuous, sample(10))).toMatchObject({ progress: 5, fire: false })
    expect(reg.step('a', continuous, sample(15)).fire).toBe(true)
  })

  it('adds verified durations across interruptions but excludes uncovered gaps', () => {
    const reg = registry(cumulative)
    const timeline = [sample(0), sample(4), sample(5, 'no'), sample(6), sample(9),
      sample(10, 'unknown'), sample(11), sample(100), sample(103)]
    expect(timeline.map(event => reg.step('a', cumulative, event).progress)).toEqual([0, 4, 4, 4, 7, 7, 7, 7, 10])
  })

  it('clips covered time at a sliding window edge', () => {
    const spec = { ...cumulative, windowSeconds: 12 }
    const reg = registry(spec)
    const timeline = [sample(0), sample(5), sample(6, 'no'), sample(10), sample(14), sample(16), sample(20)]
    expect(timeline.map(e => reg.step('a', spec, e).progress)).toEqual([0, 5, 5, 5, 7, 7, 10])
  })

  it('counts distinct source IDs, excludes expired observations, and includes the boundary', () => {
    const reg = registry(count)
    expect(reg.step('a', count, sample(0)).progress).toBe(1)
    expect(reg.step('a', count, sample(10)).progress).toBe(2)
    expect(reg.step('a', count, sample(15, 'yes', 's0')).status).toBe('duplicate')
    expect(reg.step('a', count, sample(20, 'unknown')).progress).toBe(2)
    expect(reg.step('a', count, sample(31)).progress).toBe(2)
    expect(reg.step('a', count, sample(40))).toMatchObject({ fire: true, progress: 3 })
  })
})

describe('workflow tool registration and persistence', () => {
  it('reuses a parameterized tool across actors, durations, windows and restarts without sharing progress', () => {
    const file = temporaryFile()
    const original = new WorkflowRegistry(new JsonState(file))
    const a = { action: 'voice' as const, recurring: true, actor: 'source-person', goal: 'original-activity' }
    const b = { ...a, actor: 'another-person', goal: 'new-activity' }
    const first = original.bind(continuous, a)
    expect(first.reused).toBe(false)
    expect(original.step('a', continuous, sample(0), a).engine).toBe('interpreted')
    original.step('a', continuous, sample(5), a)
    const tool = original.crystallize(continuous, a)
    expect(tool.workflowId).toBe(first.workflowId)
    const reg = new WorkflowRegistry(new JsonState(file))
    const changed = { ...continuous, threshold: 3, maxGapSeconds: 2, windowSeconds: 4 }
    expect(reg.bind(changed, b)).toEqual({ workflowId: first.workflowId, reused: true, toolId: tool.toolId })
    expect(reg.step('b', changed, sample(5), b)).toMatchObject({ engine: 'generated', progress: 0 })
    expect(reg.step('b', changed, sample(8), b).progress).toBe(0)
    expect(reg.step('b', changed, sample(10), b).progress).toBe(2)
    expect(reg.step('b', changed, sample(11), b)).toMatchObject({
      action: 'voice', fire: true, progress: 3, engine: 'generated', toolId: tool.toolId,
    })
    expect(reg.step('a', continuous, sample(10), a)).toMatchObject({ fire: true, progress: 10 })
    expect(reg.list()).toEqual([tool])
    expect(reg.definitions()).toHaveLength(1)
    expect(JSON.stringify([reg.definitions(), reg.list()])).not.toMatch(/person|activity/)
    reg.rollback(changed, b)
    expect(reg.step('c', continuous, sample(0), a).engine).toBe('interpreted')
  })

  it('distinguishes once-only operator sequences and refuses to switch shape in an active run', () => {
    const reg = new WorkflowRegistry(memory())
    const message = { action: 'message' as const, recurring: false }
    const report = { action: 'report' as const, recurring: false }
    const recurring = { action: 'message' as const, recurring: true }
    const tool = reg.crystallize(once, message)
    expect(reg.step('a', once, sample(0), message)).toMatchObject({ engine: 'generated', action: 'message' })
    expect(reg.step('b', once, sample(0), report)).toMatchObject({ engine: 'interpreted', action: 'report' })
    expect(reg.step('c', once, sample(0), recurring)).toMatchObject({ engine: 'interpreted' })
    expect(() => reg.step('c', once, sample(1), report)).toThrow(/reset/)
    expect(reg.definitions().map(d => d.steps)).toContainEqual(['match', 'once', 'threshold', 'worker', 'report', 'end'])
    expect(new Set(reg.definitions().map(d => d.workflowId)).size).toBe(3)
    expect(reg.crystallize(once, report).source).not.toEqual(tool.source)
    expect(reg.step('d', once, sample(0)).engine).toBe('interpreted')
    expect(() => reg.crystallize(once, { ...message, action: 'not-an-op' as 'voice' })).toThrow()
  })

  it('reuses the count kernel with a new sliding window', () => {
    const reg = new WorkflowRegistry(memory())
    const shape = { action: 'report' as const, recurring: true }
    const tool = reg.crystallize(count, shape)
    const changed = { ...count, threshold: 2, windowSeconds: 4 }
    reg.step('b', changed, sample(0), shape)
    expect(reg.step('b', changed, sample(5), shape)).toMatchObject({ fire: false, progress: 1 })
    expect(reg.step('b', changed, sample(9), shape)).toMatchObject({ fire: true, action: 'report', toolId: tool.toolId })
  })

  it('switches from composition to verified code and back while preserving in-flight state', () => {
    const file = temporaryFile()
    const spec = { ...continuous, threshold: 2_700, maxGapSeconds: 60 }
    let reg = new WorkflowRegistry(new JsonState(file))
    expect(reg.list()).toEqual([])
    expect(reg.step('a', spec, sample(0)).engine).toBe('interpreted')
    for (let t = 60; t < 900; t += 60) reg.step('a', spec, sample(t))
    const tool = reg.crystallize(spec)
    expect(tool.testsPassed).toBeGreaterThan(0)
    expect(tool.source).toContain('60000')
    expect(reg.crystallize(spec)).toEqual(tool)
    expect(reg.list()).toHaveLength(1)
    reg = new WorkflowRegistry(new JsonState(file))
    expect(reg.step('a', spec, sample(900))).toMatchObject({ engine: 'generated', progress: 900, toolId: tool.toolId })
    for (let t = 960; t < 1_800; t += 60) reg.step('a', spec, sample(t))
    reg.rollback(spec)
    expect(reg.step('a', spec, sample(1_800))).toMatchObject({ engine: 'interpreted', progress: 1_800 })
    reg.crystallize(spec)
    for (let t = 1_860; t < 2_700; t += 60) expect(reg.step('a', spec, sample(t)).fire).toBe(false)
    expect(reg.step('a', spec, sample(2_700))).toMatchObject({ fire: true, progress: 2_700, engine: 'generated' })
    reg = new WorkflowRegistry(new JsonState(file))
    expect(reg.step('a', spec, sample(2_760))).toMatchObject({ status: 'complete', fire: false })
    expect(reg.step('b', spec, sample(2_760))).toMatchObject({ engine: 'generated', progress: 0 })
  })

  it('rejects untrusted definitions and invalid timestamps before mutating state', () => {
    const reg = new WorkflowRegistry(memory())
    for (const bad of [
      { mode: 'return 1' }, { threshold: -1 }, { threshold: Infinity }, { maxGapSeconds: 0 },
      { windowSeconds: 3 }, { maxGapSeconds: '5' }, { source: 'return 1' },
    ]) expect(() => reg.crystallize({ ...continuous, ...bad } as WorkflowSpec)).toThrow()
    expect(reg.list()).toEqual([])
    expect(() => reg.step('bad', count, { ...sample(0), at: '2026-12-01T10:00:00' })).toThrow()
    expect(() => reg.step('bad', count, { ...sample(0), at: '2026-02-30T00:00:00Z' })).toThrow()
    expect(reg.step('bad', count, sample(0)).progress).toBe(1)
    expect(() => reg.step('bad', once, sample(1))).toThrow(/reset/)
    reg.reset('bad')
    expect(reg.step('bad', once, sample(1)).fire).toBe(true)
  })

  it('never compiles edited source in the registry and falls back to interpretation', () => {
    const state = memory()
    const reg = new WorkflowRegistry(state)
    const tool = reg.crystallize(continuous)
    const key = state.keys('kairos-workflow:tool:')[0]!
    state.set<WorkflowTool>(key, { ...tool, source: 'return 999999' })
    const restored = new WorkflowRegistry(state)
    expect(restored.step('a', continuous, sample(0))).toMatchObject({ engine: 'interpreted', progress: 0 })
    expect(restored.list()[0]?.status).toBe('rolled_back')
  })

  it('can publish the first hit and its action intent in one transaction or neither', () => {
    const file = temporaryFile()
    const state = new JsonState(file)
    const reg = new WorkflowRegistry(state)
    expect(() => state.transaction(() => {
      reg.step('a', once, sample(0))
      throw new Error('intent write failed')
    })).toThrow('intent write failed')
    state.transaction(() => {
      if (reg.step('a', once, sample(0)).fire) state.set('intent', 'action1')
    })
    const restored = new JsonState(file)
    expect(restored.get('intent')).toBe('action1')
    expect(new WorkflowRegistry(restored).step('a', once, sample(0)).fire).toBe(false)
  })
})
