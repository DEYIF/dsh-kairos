import { expect, it, onTestFinished, vi } from 'vitest'
import { openArchive } from '../scripts/home/archive.mjs'
import { householdRows, type MemoryQuery } from '../src/household-memory.ts'
import { HouseholdGraph } from '../src/household-graph.ts'
import { definition, setup } from './run-fixture.ts'

function fixture(days = 7) {
  const h = setup({}, true)
  const archive = openArchive(h.root, { now: () => h.now, days })
  onTestFinished(() => archive.close())
  const iso = () => new Date(h.now).toISOString()
  const turn = (turnId: string, text: string, answer?: string, playback?: string) => archive.turn({
    deviceId: h.grant.device, turnId, text, answer, playback, at: iso(),
  })
  const broadcast = (turnId: string, answer: string) => archive.turn({
    deviceId: h.grant.device, turnId, answer, at: iso(), kind: 'say', playback: 'played',
  })
  const read = (input: MemoryQuery & { since?: number; now?: number } = {}) => {
    const now = input.now ?? h.now
    const { rows } = householdRows(archive, h.grant, { now, since: input.since })
    const graph = new HouseholdGraph([], rows, {}, h.store, h.grant, now)
    const { scene, truncated } = graph.read(input)
    return { items: scene, truncated }
  }
  return { h, archive, iso, turn, broadcast, read }
}

it('returns the latest authorized Omni question and answer once, without raw frame, identity or private channels', () => {
  const { h, archive, iso, turn, read } = fixture()
  const run = h.start()
  h.advance(500)
  h.store.save('origin', h.source('voice', 'partial', {
    id: 'voice:' + h.grant.device + ':voicekey', run, topic: '灯光', playback: 'pending',
  }))
  h.store.save('origin', h.source('feishu', 'unrelated message'))
  h.store.save('origin', h.source('home', 'parent message'))
  h.store.save('origin', h.source('voice', 'cross device', { actor: 'other' }))
  const privateId = h.control.queue({ run, channel: 'private', purpose: 'report', content: 'private output' })
  h.store.save('action', { ...h.store.get('action', privateId)!, phase: 'confirmed', result: 'played' })
  turn('voicekey', '灯光怎么调？', '先降低 ISO。', 'interrupted')
  archive.image({ deviceId: h.grant.device, turnId: 'voicekey', kind: 'inspect',
    capturedAt: iso(), bytes: Buffer.from('raw jpeg') })

  const data = read()
  const { rows } = householdRows(archive, h.grant, { now: h.now })
  expect(rows.find(r => r.kind === 'voice')).toMatchObject({ runId: run, turnId: archive.feed().turns[0]!.id })
  expect(data.items.filter(item => item.kind === 'voice' && item.topic === '灯光')).toMatchObject([{
    at: h.now, ref: expect.stringMatching(/^S\d+$/), activity: '排练', text: '灯光怎么调？',
    answer: '先降低 ISO。', playback: 'interrupted', imageCount: 1,
  }])
  expect(JSON.stringify(data)).not.toMatch(/voicekey|partial|unrelated message|parent message|cross device|private output|raw jpeg|imageId|device|recipient|runId|turnId|eventId/)
  expect(read({ query: '排练 iso' }).items).toEqual([data.items[0]])
  turn('voicekey', '', '', 'played')
  expect(read({ query: 'iso' }).items[0]?.playback).toBe('played')
})

it('links a reminder to its observation without counting it twice, alongside independent announcements and reports', () => {
  const { h, iso, read, broadcast } = fixture()
  const run = h.start()
  h.observe(run, { '1.0': 'yes' }, iso())
  h.advance(1000)
  h.observe(run, { '1.0': 'yes' }, iso())
  const hit = h.now
  const reminder = h.actions(run).find(a => a.purpose === 'reminder')!
  h.advance(500)
  broadcast(reminder.id, reminder.content)
  h.advance(500)
  broadcast('another', '请准备下一轮')
  h.advance(1000)
  h.close(run)
  const memory = read()
  const active = memory.items.find(r => r.kind === 'run')
  expect(active).toMatchObject({ activity: '排练', targetSeconds: 2700, state: 'closed', elapsedSeconds: 3 })
  expect(memory.items.filter(r => r.kind === 'observation' || r.kind === 'say')).toMatchObject([
    { kind: 'say', text: '请准备下一轮', playback: 'played', ref: expect.stringMatching(/^S\d+$/) },
    { kind: 'observation', label: '白板入镜', at: hit, reason: 'fixture', text: reminder.content, uncertain: false,
      playback: 'played', ref: expect.stringMatching(/^S\d+$/) },
  ])
  expect(memory.items[0]).toMatchObject({ kind: 'report', at: h.now, activity: '排练', text: expect.stringContaining('本次摘要') })
  expect(memory.items.every((e, i) => !i || memory.items[i - 1]!.at >= e.at)).toBe(true)
})

it('honors unshare, external starts, rebindings and grant changes while reading', () => {
  const { h, turn, read, archive } = fixture()
  const run = h.start()
  h.advance(1000)
  turn('first', '现在的现场')
  expect(read({ query: '现场' }).items).toHaveLength(1)
  h.command('unshare', 'voice', run)
  expect(read().items).toEqual([])
  h.close(run)
  h.advance(1000)
  const other = h.create(definition({ title: '另一个活动', quote: '新的委托' }), 'feishu', true).runId!
  const source = h.store.get('origin', h.run(other).sourceId)!
  h.store.save('origin', { ...source, actor: 'other' })
  turn('second', '外部现场')
  expect(read().items).toEqual([])
  for (const changed of [{ active: false }, { since: h.now }, { device: 'other' }, { observe: false }]) {
    expect(() => householdRows(archive, { ...h.grant, ...changed }, { now: h.now })).toThrow('授权')
  }
  const feed = vi.fn(() => {
    const data = archive.feed()
    h.control.setGrant({ ...h.grant })
    return data
  })
  expect(() => householdRows({ scope: archive.scope, feed }, h.grant, { now: h.now })).toThrow('授权')
  expect(feed).toHaveBeenCalledOnce()
  expect(() => read()).toThrow('授权')
})

it.each([1, 0])('limits retention to Home visibility and seven days even with configured days=%d', days => {
  const { h, turn, read } = fixture(days)
  turn('old', '旧记录')
  h.advance((days || 7) * 86_400_000 + 1)
  const since = h.now
  turn('match', 'abc')
  h.advance(100)
  turn('future', 'later')
  expect(read().items).toHaveLength(2)
  expect(read({ now: since, since }).items.map(t => t.text)).toEqual(['abc'])
  expect(read({ since: h.now }).items.map(t => t.text)).toEqual(['later'])
  expect(read({ query: 'absent' }).items).toEqual([])
  expect(() => read({ since: NaN })).toThrow('时间无效')
})

it('bounds record and serialized character counts and finds a match at the end of long transcripts', () => {
  const { h, turn, read } = fixture()
  for (let i = 0; i < 35; i++) {
    h.advance(100)
    turn(String(i), '文本 ' + i)
  }
  expect(read().items).toHaveLength(12)
  expect(read({ limit: 500 })).toMatchObject({ truncated: true })
  expect(read({ limit: 500 }).items).toHaveLength(24)
  expect(read({ limit: 1 }).items[0]?.text).toBe('文本 34')
  for (let i = 0; i < 8; i++) {
    h.advance(100)
    turn('large' + i, '重复'.repeat(1024) + '📚检索重点' + h.grant.owner, '"'.repeat(1500))
  }
  const data = read({ query: '检索重点' })
  expect(data.items.length).toBeLessThan(8)
  expect(data.items.length).toBeGreaterThan(0)
  expect(data.truncated).toBe(true)
  expect(data.items[0]?.text).toContain('检索重点')
  expect(JSON.stringify(data)).not.toContain(h.grant.owner)
  expect(JSON.stringify(data).length).toBeLessThan(8000)
})

it('ranks exact phrases ahead of concept and overlapping phrase matches and allows bounded query alternatives', () => {
  const { h, turn, read } = fixture()
  turn('exact', '这次分心了')
  h.advance(1)
  turn('variant', '我走神了')
  h.advance(1)
  turn('overlap', '准备练习钢琴曲')
  h.advance(1)
  turn('unrelated', '今天下雨')
  expect(read({ query: '分心' }).items.map(i => i.text)).toEqual(['这次分心了', '我走神了'])
  expect(read({ queries: ['排练钢琴曲', '走神'] }).items.map(i => i.text)).toContain('准备练习钢琴曲')
  expect(read({ query: '分心 无此内容' }).items).toHaveLength(0)
})
