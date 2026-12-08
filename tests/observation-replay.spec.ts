import { describe, expect, it } from 'vitest'
import * as replay from '../src/observation-replay.ts'

describe('observation model replay', () => {
  it('reports wrong names, missing reminders, evidence errors, latency and billed input', async () => {
    const rounds = [
      { id: '01', capturedAt: '2026-12-08T10:00:00.000Z', frame: 'a.jpg', transcript: '我来陪小宇',
        expected: { recipient: '妈妈', evidence: ['01'] } },
      { id: '02', capturedAt: '2026-12-08T10:00:05.000Z', frame: 'b.jpg', transcript: '开始做作业',
        expected: { recipient: '妈妈', evidence: ['01', '02'] } },
      { id: '03', capturedAt: '2026-12-08T10:00:10.000Z', frame: 'c.jpg', transcript: '我路过一下',
        expected: { recipient: null, evidence: ['03'] } },
    ]
    const replies = [
      { recipient: '奶奶', evidence: ['01'], elapsedMs: 30, usage: { input: 120, output: 6, cached: 20 } },
      { recipient: null, evidence: ['02'], elapsedMs: 90, usage: { input: 50, output: 5, cached: 5 } },
      { recipient: '外婆', evidence: ['03', '04'], elapsedMs: 50, usage: { input: 40, output: 4, cached: 0 } },
    ]
    const result = await replay.runObservationReplay(rounds, async round => replies[Number(round.id) - 1]!)
    expect(result).toMatchObject({ sampleCount: 3, wrongNamed: 2, missedReminder: 1, invalidEvidence: 1,
      incompleteEvidence: 1, p95Ms: 90, usage: { input: 210, output: 15, cached: 25 },
      rounds: [{ id: '01' }, { id: '02' }, { id: '03' }],
    })
  })
})
