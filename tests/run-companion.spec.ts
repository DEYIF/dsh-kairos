import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { planSchema } from '../src/agreements.ts'
import { loadPersona, personalBest, RunCompanion } from '../src/run-companion.ts'
import { definition, setup } from './run-fixture.ts'

describe('Kairos persona and proactive companion', () => {
  it('loads the default config/KAIROS_PERSONA.md definition', () => {
    const persona = loadPersona(join(process.cwd(), 'config', 'KAIROS_PERSONA.md'))
    expect(persona.loaded).toBe(true)
    expect(persona.text).toContain('话痨')
    expect(persona.text).toContain('呼吸感')
  })

  it('triggers 5-minute cheer, sustained distraction-free praise, and personal-best congrats with cooldown and guards', async () => {
    const h = setup()
    // Seed a prior closed run of 6 minutes (360s) to establish a personal best record
    h.create(definition({ title: '数学学习', durationSeconds: 2700, goals: [] }))
    const priorId = h.command('start').runId!
    h.advance(360_000)
    expect(h.command('finish').status).toBe('finished')
    expect(h.run(priorId).state).toBe('closed')

    // Start a fresh 45-minute study run
    h.advance(5_000)
    const runId = h.command('start').runId!
    expect(personalBest(h.store, h.grant.epoch, h.run(runId)).bestDurationSec).toBe(360)

    const companionLine = vi.fn(async (_persona: string, prompt: string) => {
      if (prompt.includes('打破')) return '太强了！刚刚直接刷新你的历史最长记录，继续保持！'
      if (prompt.includes('偏离提醒')) return '稳住了兄弟，连续这么久节奏一直在线，太赞了！'
      return '五分钟热身稳稳拿下，状态在线，咱们接着往下冲！'
    })
    const companion = new RunCompanion(h.control, { companionLine }, join(process.cwd(), 'config', 'KAIROS_PERSONA.md'))
    const health = { connected: true, autonomous: true, standalone: false, deviceId: h.grant.device, foregroundBusy: false }

    // Before 5 minutes (290s): no trigger yet
    h.advance(290_000)
    await companion.tick(health)
    expect(companion.stats).toMatchObject({ cheers: 0, praises: 0, records: 0 })

    // At 5 minutes (300s) while user is speaking (foregroundBusy=true): must NOT interrupt
    h.advance(10_000)
    await companion.tick({ ...health, foregroundBusy: true })
    expect(companion.stats.cheers).toBe(0)

    // Once quiet: triggers 5-minute cheer
    await companion.tick(health)
    expect(companion.stats).toMatchObject({ cheers: 1, praises: 0, records: 0, lastKind: 'cheer' })
    const cheerActions = h.store.list('action', h.grant.epoch).filter(a => a.purpose === 'companion')
    expect(cheerActions).toHaveLength(1)
    expect(cheerActions[0]?.content).toContain('五分钟')

    // At 370s (within 120s cooldown): suppressed for breathing room
    h.advance(70_000)
    await companion.tick(health)
    expect(companion.stats.records).toBe(0)

    // After cooldown (500s > 360s personal best): triggers personal-best congrats!
    h.advance(130_000)
    await companion.tick(health)
    expect(companion.stats).toMatchObject({ cheers: 1, praises: 0, records: 1, lastKind: 'record' })

    // After another cooldown at 700s (clean streak > 480s = 8 min): triggers distraction-free praise!
    h.advance(200_000)
    await companion.tick(health)
    expect(companion.stats).toMatchObject({ cheers: 1, praises: 1, records: 1, lastKind: 'praise' })
  })

  it('does not queue a duplicate end voice announcement after voice finish', () => {
    const h = setup()
    h.create(definition({ title: '数学学习', durationSeconds: 600, goals: [] }))
    const runId = h.command('start').runId!
    h.advance(605_000)
    const res = h.control.apply(h.source('voice', '结束吧'), planSchema.parse({ kind: 'control', operation: 'finish' }), true)
    expect(res.status).toBe('finished')
    expect(h.run(runId).announcedEnd).toBe(true)
    h.advance(2_000)
    h.control.clock()
    const voiceResponses = h.store.list('action', h.grant.epoch).filter(a => a.run === runId && a.channel === 'voice' && a.purpose === 'response')
    const voiceEnds = h.store.list('action', h.grant.epoch).filter(a => a.run === runId && a.channel === 'voice' && a.purpose === 'end')
    expect(voiceResponses).toHaveLength(1)
    expect(voiceEnds).toHaveLength(0)
    expect(h.run(runId).report).toContain('数学学习')
  })
})
