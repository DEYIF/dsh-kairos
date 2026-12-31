import { utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { planSchema } from '../src/agreements.ts'
import { loadPersona, personalBest, RunCompanion } from '../src/run-companion.ts'
import type { ActivityEvent } from '../src/activity-worker.ts'
import { definition, setup } from './run-fixture.ts'

describe('Kairos persona and proactive companion', () => {
  it('projects real milestones and applies only the bound household style when generating a cheer', async () => {
    const h = setup({},true)
    const run = h.start(definition({ goals:[], durationSeconds:600 }))
    const profile = { epoch:h.grant.epoch, device:h.grant.device, persona:'亲切', text:'简短提醒' }
    const file = join(h.root,'home-preference.json')
    writeFileSync(file, JSON.stringify(profile))
    const decide = vi.fn(async (_event: ActivityEvent) => ({ action: 'speak' as const, text: '加油' }))
    const companion = new RunCompanion(h.control,{ decide },undefined,h.root)
    expect(companion.nextCheer(h.run(run),h.now)).toBe(300)
    const health = { connected:true, autonomous:true, deviceId:h.grant.device }
    h.advance(300_000)
    await companion.tick(health)
    expect(JSON.stringify(decide.mock.calls[0]![0].packet)).toContain('简短提醒')
    expect(JSON.stringify(decide.mock.calls[0]![0].packet)).toContain('亲切')
    expect(companion.nextCheer(h.run(run),h.now)).toBe(480)
    writeFileSync(file, JSON.stringify({ ...profile, epoch:h.grant.epoch + 1 }))
    h.advance(180_000)
    await companion.tick(health)
    expect(JSON.stringify(decide.mock.calls[1]![0].packet)).not.toContain('亲切')
    expect(companion.nextCheer(h.run(run),h.now)).toBeUndefined()
  })

  it('reloads an edited persona and falls back when the file is missing or empty', () => {
    const h = setup({}, true)
    const file = join(h.root, 'KAIROS_PERSONA.md')
    expect(loadPersona(file).loaded).toBe(false)
    writeFileSync(file, '# 测试角色\n使用短句。')
    expect(loadPersona(file)).toMatchObject({ loaded: true, title: '测试角色', text: '# 测试角色\n使用短句。' })
    writeFileSync(file, '# 更新角色\n放慢语速。')
    utimesSync(file, new Date(h.now), new Date(h.now))
    expect(loadPersona(file)).toMatchObject({ title: '更新角色', text: '# 更新角色\n放慢语速。' })
    writeFileSync(file, '  ')
    expect(loadPersona(file).text).toBe(loadPersona().text)
    expect(loadPersona(join(process.cwd(), 'config', 'KAIROS_PERSONA.md')).loaded).toBe(true)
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

    const decide = vi.fn(async (event: ActivityEvent) => {
      const kind = (event.packet as { kind: string }).kind
      return { action: 'speak' as const, text: kind === 'record' ? '刷新了你的记录！' :
        kind === 'praise' ? '稳住了！' : '五分钟热身稳稳拿下，咱们接着往下冲！' }
    })
    const companion = new RunCompanion(h.control, { decide }, join(process.cwd(), 'config', 'KAIROS_PERSONA.md'))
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
