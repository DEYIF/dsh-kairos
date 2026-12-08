import { describe, expect, it, vi } from 'vitest'
import { registerObservationTaskTools } from '../src/observation-task-tools.ts'
import { ObservationTasks } from '../src/observation-tasks.ts'
import type { ObservationShadowResult } from '../src/observation-shadow.ts'

const plan = {
  goal: '看托盘上是否出现新的包裹',
  completionCondition: '确认托盘上有新包裹',
  durationMinutes: 10,
}

function message(id: string, kind = 'user') {
  return { type: 'user/message', data: { id, source: { kind, rpcId: `rpc-${id}` } } }
}

function setup(readShadow?: (task: { id: string; inferred?: { conversation: string } }) => ObservationShadowResult[] | undefined) {
  const state = new Map<string, unknown>()
  const tasks = new ObservationTasks({
    get<T>(key: string): T | undefined { return state.get(key) as T | undefined },
    set(key, value) { state.set(key, value) },
    keys(prefix) { return [...state.keys()].filter(key => key.startsWith(prefix)) },
  }, {
    now: () => Date.UTC(2026, 11, 3, 2),
    observe: async () => ({
      summary: '托盘里有包裹', verdict: 'complete', evidenceIds: [], artifactPath: 'E:/private/frame.jpg',
    }),
  })
  const registered = new Map<string, { execute(args: unknown, execution: unknown): Promise<unknown> }>()
  const install = (tool: Record<string, unknown>) => {
    const name = tool.name as string
    registered.set(name, tool as unknown as { execute(args: unknown, execution: unknown): Promise<unknown> })
    return () => { registered.delete(name) }
  }
  const agent = { id: 'master', ctx: { tools: { register: install } } }
  const device = vi.fn(() => 'camera-1')
  let owner = 'ou_owner'
  const dispose = registerObservationTaskTools({ on: () => undefined, agents: { get: () => agent } }, { masterId: 'master' }, tasks, device, () => owner, readShadow)
  const execute = (tool: string, input: unknown, events: readonly unknown[], agentId = 'master') => {
    return registered.get(`kairos_observation_task_${tool}`)!.execute(input, {
      agent: { id: agentId, session: { snapshotEvents: () => events } },
    })
  }
  return { tasks, device, execute, dispose, changeOwner(value: string) { owner = value } }
}

describe('observation task Router tools', () => {
  it('lets a direct workbench request inspect authorized household shadow results', async () => {
    const { tasks, execute, dispose } = setup(task => task.inferred?.conversation === 'oc_household' ? [{
      taskId: task.id, roundId: task.id + '-1', summary: '托盘里有包裹', evidenceIds: [task.id + '-1'],
      capturedAt: '2026-12-03T02:00:00.000Z', device: 'camera-1',
    }] : undefined)
    try {
      const inference = { sourceMessageId: 'message-1', personId: 'person-1', activityStartCondition: '有人打开水龙头', personDescription: '甲' }
      const allowed = tasks.start({ ...plan, requestId: 'a' }, 'camera-1', undefined, { ...inference, conversation: 'oc_household' })
      const other = tasks.start({ ...plan, requestId: 'b' }, 'camera-2', undefined, { ...inference, conversation: 'oc_other' })
      const status = [{ type: 'turn/start' }, message('status')]
      expect(await execute('status', { id: allowed.id }, status)).toMatchObject({
        ok: true, task: { id: allowed.id, shadow: [{ roundId: allowed.id + '-1' }] },
      })
      expect(await execute('status', { id: other.id }, status)).toMatchObject({ ok: false })
      expect(await execute('status', { id: allowed.id }, [{ type: 'turn/start' }, message('relay', 'dsh-superagent')])).toMatchObject({ ok: false })
    } finally {
      dispose()
    }
  })

  it('starts once per direct request and returns frozen evidence without the media path', async () => {
    const { tasks, execute, changeOwner, dispose } = setup()
    const start = [{ type: 'turn/start' }, message('start')]
    expect(await execute('start', plan, start)).toMatchObject({ ok: true, task: { status: 'active' } })
    await execute('start', plan, start)
    expect(tasks.list()).toHaveLength(1)
    await tasks.tick()

    const id = tasks.list()[0]!.id
    const status = [{ type: 'turn/start' }, message('status')]
    const result = await execute('status', { id }, status)
    expect(result).toMatchObject({ ok: true, task: {
      status: 'completed',
      completionEvidenceIds: [`${id}-1`],
      evidence: [{ id: `${id}-1`, summary: '托盘里有包裹', verdict: 'complete' }],
    } })
    expect(JSON.stringify(result)).not.toContain('E:/private/frame.jpg')
    changeOwner('ou_new_owner')
    expect(await execute('status', { id }, status)).toMatchObject({ ok: false })
    dispose()
  })

  it('accepts a console RPC message surrounded by Orchestrator context', async () => {
    const { execute, tasks } = setup()
    const notice = { type: 'user/message', data: { source: { kind: 'dsh-superagent', form: 'notice' } } }
    const runtime = { type: 'user/message', data: { source: { kind: 'runtime-context', form: 'snapshot' } } }
    const time = { type: 'user/message', data: { source: { kind: 'time-context', form: 'snapshot' } } }
    const relay = { type: 'user/message', data: { source: { kind: 'dsh-superagent', form: 'relay' } } }
    const turn = { type: 'turn/start' }

    expect(await execute('start', plan, [turn, notice, runtime, time])).toMatchObject({ ok: false })
    expect(await execute('start', plan, [turn, notice, message('mixed'), relay, runtime, time])).toMatchObject({ ok: false })
    expect(await execute('start', plan, [turn, notice, message('console'), runtime, time])).toMatchObject({
      ok: true, task: { status: 'active' },
    })
    expect(tasks.list()).toHaveLength(1)
  })

  it('denies relays, mixed turns, stale direct messages, and non-master callers', async () => {
    const { tasks, device, execute } = setup()
    const turn = { type: 'turn/start' }
    const direct = message('direct')
    const relay = message('relay', 'dsh-superagent')
    for (const events of [[turn, relay], [turn, direct, relay], [turn, direct, { type: 'turn/end' }, turn]]) {
      expect(await execute('start', plan, events)).toMatchObject({ ok: false })
    }
    expect(await execute('start', plan, [turn, direct], 'worker')).toMatchObject({ ok: false })
    expect(tasks.list()).toHaveLength(0)
    expect(device).not.toHaveBeenCalled()
  })

  it('accepts a later direct stop in the same turn', async () => {
    const { execute, tasks } = setup()
    const start = [{ type: 'turn/start' }, message('start')]
    await execute('start', plan, start)
    const id = tasks.list()[0]!.id
    expect(await execute('stop', { id }, [...start, message('stop')])).toMatchObject({
      ok: true, task: { id, status: 'cancelled' },
    })
  })
})
