import { expect, it } from 'vitest'
import type { KeyValueState } from '../src/data.ts'
import { prepareReport } from '../src/report-workflow.ts'

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString()
const ref = { serviceId: 's', revision: 3, run: 2 }
const target = { ...ref, runStartedAt: at(0), evidenceIds: ['agreement'] }
const request = { observationId: 'request', modality: 'feishu' as const, occurredAt: at(60), text: 'private context' }
const sample = (observationId: string, second: number, modelValue: string) => ({
  ...ref, observationId, at: at(second), kind: 'sample', modality: 'vision', modelValue,
  modelReason: 'reason-' + observationId, decision: 'wait',
})
const gap = (observationId: string, second: number) => ({
  ...ref, observationId, at: at(second), dueAt: at(second), nextAt: at(second + 1),
  finishedAt: at(second), value: 'missing' as const, reason: 'device_busy',
})
function state(rows: unknown[]): KeyValueState {
  const data = new Map<string, unknown>([['kairos-service:timeline', rows]])
  return {
    get: <T>(key: string) => data.get(key) as T | undefined,
    set: (key, value) => { data.set(key, value) },
    keys: prefix => [...data.keys()].filter(k => k.startsWith(prefix)),
  }
}

it('includes scheduled and waiting samples in capture order and cites deduplicated gaps for withdrawal', () => {
  const data = state([
    { ...sample('fired', 12, 'yes'), decision: 'schedule' },
    sample('uncertain', 5, 'unknown'), sample('negative', 1, 'no'),
    { ...sample('instruction', 1, 'yes'), kind: 'create' }, { ...sample('stale', 1, 'yes'), decision: 'ignore' },
    { ...sample('foreign', 2, 'yes'), serviceId: 'b' }, { ...sample('prior', 2, 'yes'), run: 1 },
    { ...sample('outdated', 3, 'yes'), revision: 1 }, sample('revoked', 2, 'yes'), sample('earlier', -1, 'yes'),
  ])
  data.set('kairos-service:revoked:revoked', true)
  const { instructions, report } = prepareReport(data, target, request, [
    { ...gap('uncertain', 5), value: 'unknown' }, gap('offline', 8), gap('revoked', 2), { ...gap('old', 3), run: 1 },
  ], true)
  expect(report.sources.sort()).toEqual(['agreement', 'fired', 'negative', 'offline', 'request', 'uncertain'])
  expect(report.missing).toBe(2)
  expect(instructions).toMatch(/reason-negative.*reason-uncertain.*reason-fired/)
  expect(instructions).toContain(at(1) + ' 至 ' + at(12))
  expect(instructions).toContain('device_busy')
  expect(instructions).not.toMatch(/private context|instruction|stale|foreign|prior|outdated|revoked|earlier/)
})

it('does not present a concern or ambiguous evidence as verified activity and preserves explicit requests', () => {
  const data = state([sample('uncertain', 2, 'unknown')])
  for (const source of [state([]), data]) {
    const proactive = prepareReport(source, target, request, [], true)
    expect(proactive.instructions).toContain('无可确认的观测')
    expect(proactive.instructions).toContain('建议或资料')
    expect(proactive.instructions).not.toContain(request.text)
  }
  const explicit = prepareReport(data, target, request, [])
  expect(explicit.instructions).toContain(request.text)
  expect(explicit.instructions).not.toContain('无可确认的观测')
})

it('accounts for all retained samples behind a bounded excerpt without implying continuous coverage', () => {
  const data = state(Array.from({ length: 18 }, (_, i) => sample('row-' + i, i + 1, i ? 'no' : 'unknown')))
  const { instructions, report } = prepareReport(data, target, request, [], true)
  expect(report.missing).toBe(1)
  expect(report.sources).toContain('row-0')
  expect(instructions).toContain(at(1) + ' 至 ' + at(18))
  expect(instructions).toContain('最近 16 条')
  expect(instructions).not.toContain('reason-row-0')
})
