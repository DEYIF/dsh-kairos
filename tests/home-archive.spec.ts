import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { archiveDays, openArchive } from '../scripts/home/archive.mjs'
import { RunVision } from '../src/run-vision.ts'
import { definition, setup } from './run-fixture.ts'

const iso = (at: number) => new Date(at).toISOString()
const bytes = Buffer.from([0xff,0xd8,0xff,0xd9])
const day = 86400_000
const deviceId = 'board'
const health = { deviceId, connected: true, autonomous: true, standalone: false, observationEpoch: '1' }

function fixture(days = 7) {
  const h = setup({}, true)
  const { root } = h
  const archive = openArchive(root, { now: () => h.now, days })
  onTestFinished(() => archive.close())
  const event = (key: string) => ({ deviceId, turnId: key, at: iso(h.now), capturedAt: iso(h.now), bytes })
  return { h, root, archive, event }
}

describe('Kairos Home archive', () => {
  it('chooses the newest inspected image in preference to an ordinary dialogue frame', () => {
    const { h, archive, event } = fixture()
    archive.turn({ ...event('one'), text: '看哪一行？' })
    const attach = (kind: 'question' | 'inspect', tag: number) => {
      h.advance(500)
      archive.image({ ...event('one'), kind, bytes: Buffer.from([tag]) })
    }
    attach('question', 1)
    attach('question', 2)
    const first = archive.feed().turns[0]!
    expect(first.imageKind).toBe('question')
    expect(archive.picture(first.imageId!)).toEqual(Buffer.from([2]))
    attach('inspect', 3)
    attach('inspect', 4)
    attach('question', 5)
    const latest = archive.feed({ limit: 1 }).turns[0]!
    expect(latest).toMatchObject({ imageKind: 'inspect', imageCount: 5 })
    expect(archive.picture(latest.imageId!)).toEqual(Buffer.from([4]))
  })

  it('detects commits by both writers and authorization changes without cleaning up or querying history', () => {
    const { h, root, archive, event } = fixture(1)
    const other = openArchive(root, { now: () => h.now, days: 0 })
    try {
      const key = archive.changeKey()
      expect(archive.changeKey()).toBe(key)
      h.start()
      const started = archive.changeKey()
      expect(started).not.toBe(key)
      other.image({ ...event('one'), kind: 'inspect' })
      const id = other.feed().images[0]!.id
      const added = archive.changeKey()
      expect(added).not.toBe(started)
      archive.turn({ ...event('one'), text: 'hello' })
      const written = archive.changeKey()
      expect(written).not.toBe(added)
      h.advance(day + 1)
      expect(archive.changeKey()).toBe(written)
      expect(other.picture(id)).toEqual(bytes)
      h.control.setGrant({ ...h.grant, active: false })
      expect(archive.changeKey()).not.toBe(written)
    } finally { other.close() }
  })

  it('projects a sustained observation once and attaches the exact hit, late receipt and end to its stable card', () => {
    const { h, archive, event } = fixture()
    const run = h.start()
    const frame = (tag: number) => archive.image({ deviceId, capturedAt: iso(h.now), bytes: Buffer.from([tag]),
      kind: 'observation', runs: [run] })
    const start = h.now
    frame(1)
    h.observe(run, { '1.0': 'yes' }, iso(h.now))
    expect(archive.feed().events).toEqual([])
    h.advance(1000)
    const at = h.now
    frame(2)
    h.observe(run, { '1.0': 'yes' }, iso(at))
    const first = archive.feed().events
    expect(first).toMatchObject([{ kind: 'observation', at, start, run, device: deviceId, label: '白板入镜',
      reason: 'fixture', uncertain: false }])
    const observation = first[0]!
    if (observation.kind !== 'observation') throw new Error('缺少事件')
    expect(observation.playback).toBeUndefined()
    expect(observation.text).toBeUndefined()
    expect(observation.end).toBeUndefined()
    expect(archive.picture(observation.imageId!)).toEqual(Buffer.from([2]))
    const reminder = h.actions(run).find(a => a.purpose === 'reminder')!
    h.advance(500)
    const spokenAt = h.now
    archive.turn({ ...event(reminder.id), kind: 'say', answer: reminder.content, playback: 'played' })
    h.store.save('action', { ...reminder, result: 'played', phase: 'confirmed' })
    h.advance(500)
    frame(3)
    h.observe(run, { '1.0': 'yes' }, iso(h.now))
    h.advance(1000)
    const end = h.now
    h.observe(run, { '1.0': 'no' }, iso(h.now))
    h.advance(1000)
    h.observe(run, { '1.0': 'no' }, iso(h.now))
    const data = archive.feed({ limit: 1 })
    expect(data.images[0]?.id).not.toBe(observation.imageId)
    expect(data.turns.filter(t => t.kind === 'say')).toHaveLength(1)
    expect(data.events).toMatchObject([{ id: observation.id, at, end, text: reminder.content, playback: 'played',
      spokenAt, turnId: data.turns.find(t => t.kind === 'say')?.id, imageId: observation.imageId }])
    h.command('unshare', 'voice', run)
    expect(archive.feed().events).toEqual([])
    expect(archive.picture(observation.imageId!)).toBeUndefined()
  })

  it('does not label an unrelated, nearby, or ambiguous frame as the observation evidence', () => {
    const { h, archive, event } = fixture()
    const run = h.start()
    h.observe(run, { '1.0': 'yes' }, iso(h.now))
    h.advance(1000)
    h.observe(run, { '1.0': 'yes' }, iso(h.now))
    archive.image({ ...event('question'), kind: 'inspect' })
    archive.image({ deviceId, capturedAt: iso(h.now), bytes, kind: 'observation', runs: ['another'] })
    archive.image({ deviceId, capturedAt: iso(h.now - 1), bytes, kind: 'observation', runs: [run] })
    expect(archive.feed().events).toMatchObject([{ kind: 'observation', imageId: undefined }])
    h.advance(1000)
    h.observe(run, { '1.0': 'no' })
    h.advance(1000)
    h.observe(run, { '1.0': 'no' })
    h.advance(1000)
    h.observe(run, { '1.0': 'yes' })
    h.advance(1000)
    h.observe(run, { '1.0': 'yes' }) // synthetic non-timestamp frame ref
    archive.image({ deviceId, capturedAt: iso(h.now), bytes, kind: 'observation', runs: [run] })
    expect(archive.feed().events).toMatchObject([{ imageId: undefined }, { imageId: undefined }])
  })

  it('shows standalone gateway speech and Harness completion once, never a queued or failed action', () => {
    const { h, archive, event } = fixture()
    const say = (id: string, answer: string, playback: string) =>
      archive.turn({ ...event(id), kind: 'say', answer, playback })
    const complete = h.control.queue({ purpose: 'response', content: '任务完成' }, 'harness')
    const instant = h.control.queue({ purpose: 'response', content: '已开始', sourceId: 'trigger' })
    h.control.queue({ purpose: 'companion', content: '尚未播放' })
    for (const id of [complete, instant]) {
      const a = h.store.get('action', id)!
      h.store.save('action', { ...a, phase: 'confirmed', result: 'played' })
      say(id, a.content, 'played')
    }
    say('not-delivered', '无法播放', 'failed')
    h.advance(1000)
    say('native-outbox', '新任务的结果', 'uncertain')
    const events = archive.feed().events
    expect(events).toMatchObject([{ kind: 'say', text: '新任务的结果', playback: 'uncertain' },
      { kind: 'say', text: '任务完成', playback: 'played' }])
    say('native-outbox', '新任务的结果', 'interrupted')
    expect(archive.feed().events).toMatchObject([{ id: events[0]?.id, playback: 'interrupted' }, { id: events[1]?.id }])
  })

  it('lists a card on report creation for every authorized activity across days', () => {
    const { h, archive } = fixture()
    const first = h.start()
    h.advance(2000)
    h.close(first)
    const reportAt = h.now
    h.advance(day)
    const second = h.start()
    expect(archive.feed().events).toHaveLength(1)
    h.advance(2000)
    h.close(second)
    const data = archive.feed()
    expect(data.events).toMatchObject([{ kind: 'report', run: second, at: h.now }, { kind: 'report', run: first, at: reportAt }])
    expect(data.runs.every(r => !!r.report)).toBe(true)
    expect(archive.feed({ run: first }).events).toEqual([data.events[1]])
    h.control.setGrant({ ...h.grant })
    expect(archive.feed().events).toEqual([])
  })

  it('distinguishes a local voice start from an external report recipient and keeps external starts private', () => {
    const { h, archive, event } = fixture()
    const run = h.start()
    h.store.save('run', { ...h.run(run), recipient: 'external' })
    archive.image({ ...event('voice'), kind: 'observation', runs: [run] })
    expect(archive.feed().imageCount).toBe(1)
    const original = h.store.get('origin', h.run(run).sourceId)!
    h.store.save('origin', { ...original, channel: 'feishu', actor: 'external' })
    expect(archive.feed()).toMatchObject({ runs: [], turns: [], images: [] })
  })

  it('combines the old RunStore and gateway turns without duplicating input, output or announcements', () => {
    const { h, archive, event } = fixture()
    const run = h.start()
    h.advance(4000)
    const t = event('a')
    h.store.save('origin', h.source('voice', 'old', { id: 'voice:board:a', topic: 'short', run, playback: 'played', answer: 'earlier' }))
    h.store.save('origin', h.source('feishu', 'private input'))
    h.store.save('origin', h.source('home', 'private home'))
    h.store.save('origin', h.source('voice', 'unknown source', { actor: 'different device' }))
    const action = h.control.queue({ run, purpose: 'companion', content: 'nice' })
    h.store.save('action', { ...h.store.get('action', action)!, result: 'played', phase: 'confirmed' })
    const privateId = h.control.queue({ run, purpose: 'report', content: 'private output', channel: 'private' })
    h.store.save('action', { ...h.store.get('action', privateId)!, result: 'played' })
    archive.turn({ ...t, kind: 'say', turnId: action, answer: 'nice', playback: 'played' })
    archive.image({ ...t, kind: 'question' })
    expect(archive.feed().images).toHaveLength(1)
    archive.turn({ ...t, text: 'full input' })
    archive.turn({ ...t, answer: 'full output', playback: 'interrupted' })
    archive.turn({ ...t, text: 'full input' })
    const feed = archive.feed()
    expect(feed.turns.filter(row => row.text === 'full input')).toMatchObject([{
      answer: 'full output', topic: 'short', run, playback: 'interrupted', imageCount: 1, imageId: feed.images[0]!.id,
    }])
    expect(feed.turns.filter(row => row.answer === 'nice')).toHaveLength(1)
    expect(feed.runs).toMatchObject([{ id: run, title: '排练', elapsedSeconds: 4, turnCount: 3, imageCount: 1 }])
    expect(JSON.stringify(feed)).not.toMatch(/private|unknown source|ou_|oc_|tenant|appId/)
    expect(archive.feed({ turnId: feed.images[0]!.turnId }).turns).toHaveLength(1)
    h.close(run)
    expect(archive.feed({ run }).runs[0]?.report).toContain('相关提问共1次')
  })

  it('keeps separate activity history and detached device turns, paging images even at equal timestamps', () => {
    const { h, archive, event } = fixture()
    archive.turn({ ...event('other'), text: 'before' })
    const run = h.start()
    for (const kind of ['question','inspect','observation','observation'] as const) {
      archive.image({ ...event('test'), kind, ...(kind === 'observation' ? { turnId: undefined, runs: [run] } : {}) })
    }
    h.close(run)
    h.advance(day)
    const second = h.start()
    archive.turn({ ...event('new'), text: 'new day' })
    archive.image({ ...event('new'), kind: 'question' })
    expect(archive.feed().runs.map(r => r.id)).toEqual([second, run])
    expect(archive.feed().turns.some(t => t.text === 'before' && !t.run)).toBe(true)
    expect(archive.feed({ run }).imageCount).toBe(3)
    expect(archive.feed({ run, kind: 'interaction' }).imageCount).toBe(2)
    expect(archive.feed({ kind: 'observation' }).imageCount).toBe(1)
    const ids = new Set<string>()
    let before: string | undefined
    do {
      const page = archive.feed({ limit: 1, before })
      expect(page.images).toHaveLength(1)
      const id = page.images[0]!.id
      expect(ids.has(id)).toBe(false)
      ids.add(id)
      expect(archive.picture(id)).toEqual(bytes)
      before = page.nextBefore
    } while (before)
    expect(ids.size).toBe(4)
    expect(() => archive.feed({ before: 'bad cursor' })).toThrow()
  })

  it('keeps both run references if a subsequent visual check reuses the preceding frame', () => {
    const { h, archive } = fixture()
    const first = h.start()
    const frame = { deviceId, capturedAt: iso(h.now), bytes, kind: 'observation' as const }
    archive.image({ ...frame, runs: [first] })
    h.advance(250)
    const second = h.create(definition({ title: '练习', quote: '帮我观察练习时长' }), 'voice', true).runId!
    archive.image({ ...frame, runs: [second] })
    expect(archive.feed().imageCount).toBe(1)
    expect(archive.feed().runs.map(r => r.imageCount)).toEqual([1, 1])
    expect(archive.feed({ run: second }).images[0]?.run).toBe(second)
    h.command('unshare', 'voice', second)
    expect(archive.feed({ run: first }).images).toEqual([])
  })

  it('rejects stale, wrong-device, unshared, unbound and revoked data including direct JPEG reads', () => {
    const { h, archive, event } = fixture()
    const run = h.start()
    const t = event('a')
    expect(archive.turn({ ...t, deviceId: 'unknown' })).toBe(false)
    expect(archive.turn({ ...t, at: iso(h.grant.since - 1) })).toBe(false)
    expect(archive.image({ ...t, at: iso(h.grant.since - 1), kind: 'inspect' })).toBe(false)
    expect(archive.image({ ...t, kind: 'question' })).toBe(true)
    expect(archive.turn({ ...t, text: 'private' })).toBe(true)
    const id = archive.feed().images[0]!.id
    expect(archive.picture(id)).toEqual(bytes)
    h.command('unshare', 'voice', run)
    expect(archive.feed()).toMatchObject({ turns: [], runs: [], images: [] })
    expect(archive.picture(id)).toBeUndefined()
    h.advance(2000)
    h.close(run)
    const delayed = h.control.queue({ run, purpose: 'companion', content: 'late' })
    archive.turn({ ...event(delayed), kind: 'say', answer: 'late', playback: 'played' })
    h.store.save('origin', h.source('voice', 'late', { id: 'voice:board:later', run }))
    archive.image({ ...event('later'), kind: 'inspect' })
    expect(archive.feed()).toMatchObject({ turns: [], runs: [], images: [] })
    archive.image({ ...event('b'), kind: 'inspect' })
    const other = archive.feed().images[0]!.id
    h.advance(1000)
    h.control.setGrant({ ...h.grant, observe: false })
    expect(archive.scope().epoch).toBe(2)
    expect(archive.picture(other)).toBeUndefined()
    expect(archive.turn({ ...t, text: 'old' })).toBe(false)
    expect(archive.image({ ...event('c'), kind: 'inspect' })).toBe(false)
    expect(archive.turn({ ...event('d'), text: 'valid' })).toBe(true)
    expect(archive.feed().turns.map(t => t.text)).toEqual(['valid'])
    h.control.setGrant({ ...h.grant, active: false })
    expect(archive.feed()).toMatchObject({ turns: [], runs: [], images: [] })
  })

  it('expires gallery bytes, with a hard visibility limit when upstream permissions have expired', () => {
    expect(archiveDays('')).toBe(7)
    expect(archiveDays('0')).toBe(0)
    expect(archiveDays('1')).toBe(1)
    const { h, root, archive, event } = fixture(1)
    archive.image({ ...event('a'), kind: 'inspect' })
    const id = archive.feed().images[0]!.id
    h.advance(day + 1)
    expect(archive.picture(id)).toBeUndefined()
    const second = openArchive(root, { now: () => h.now, days: 0 })
    try {
      expect(second.picture(id)).toBeUndefined()
      second.image({ ...event('b'), kind: 'question' })
      const other = second.feed().images[0]!.id
      h.advance(8 * day)
      h.store.expire(h.now - 7 * day)
      expect(second.picture(other)).toBeUndefined()
    } finally { second.close() }
  })

  it('archives both frames sent for judgment, not every camera poll, and keeps judging on storage failure', async () => {
    const { h, archive } = fixture()
    const run = h.start()
    const judge = vi.fn(async () => [])
    const capture = async () => ({ bytes, capturedAt: iso(h.now), deviceId, contentType: 'image/jpeg' })
    let failure = false
    const vision = new RunVision(h.control, { judge }, '', capture, (deviceId, frames, runs) => {
      if (failure) throw new Error('full')
      for (const frame of frames) archive.image({ deviceId, ...frame, kind: 'observation', runs })
    })
    await vision.tick(health)
    h.advance(500)
    await vision.tick(health)
    expect(archive.feed().imageCount).toBe(1)
    h.advance(500)
    await vision.tick(health)
    expect(archive.feed({ run }).imageCount).toBe(3)
    failure = true
    h.advance(1000)
    await vision.tick(health)
    expect(vision.stats.archiveError).toBeDefined()
    expect(judge).toHaveBeenCalledTimes(3)
    h.advance(1000)
    await vision.tick({ ...health, observationIsolated: true })
    expect(judge).toHaveBeenCalledTimes(3)
    vision.reset()
  })
})
