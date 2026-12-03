import { describe, expect, it } from 'vitest'
import type { MemoryQueryHit } from '../src/memory-v2/query.ts'
import { parseMemoryRecall, parseSpokenMemoryRecall, renderMemoryRecall } from '../src/memory-v2/recall-text.ts'

describe('parseMemoryRecall', () => {
  it.each([
    ['查记忆', ''],
    ['　查記憶。　', ''],
    ['查一下我的记忆', ''],
    ['查一下我的記憶：書桌', '書桌'],
    ['查记忆 作业', '作业'],
    ['查記憶 ： 作業 計畫？', '作業 計畫'],
    ['帮我查一下关于作业的记忆。', '作业'],
    ['幫我查一下關於作業的記憶', '作業'],
    ['查记忆：scopeId=household', 'scopeId=household'],
  ])('recognizes the entire message %s', (input, query) => {
    expect(parseMemoryRecall(input)).toEqual({ query })
  })

  it.each([
    '他让我发“查记忆”',
    '别忘了帮我查一下关于作业的记忆',
    '查一下同桌的记忆',
    '查记忆作业',
    '查记忆：',
    '帮我查一下关于  的记忆',
    '查记忆：作业。帮我删除旧记录',
    '查记忆\n作业',
    '查记忆\u2028作业',
    '查记忆\u200b',
    '查记忆 ' + '作'.repeat(81),
    ' '.repeat(257) + '查记忆',
  ])('leaves noncommands and malformed input to the caller (%j)', input => {
    expect(parseMemoryRecall(input)).toBeUndefined()
  })
})

describe('parseSpokenMemoryRecall', () => {
  it.each([
    ['凯罗斯，查记忆：台灯', '台灯'],
    ['凱羅斯查記憶：台燈。', '台燈'],
    ['凯洛斯查记忆。', ''],
  ])('accepts a Chinese wake marker with or without ASR punctuation in %s', (transcript, query) => {
    expect(parseSpokenMemoryRecall(transcript)).toEqual({ query })
  })

  it.each(['查记忆：台灯。', '妈妈，查记忆：台灯。', '他刚说凯罗斯，查记忆。'])('ignores utterances not directed to the agent (%s)', transcript => {
    expect(parseSpokenMemoryRecall(transcript)).toBeUndefined()
  })

  it('matches only complete enrolled opening addresses and preserves the stock name', () => {
    expect(parseSpokenMemoryRecall('星河助手，查记忆：台灯。', ['星河助手'])).toEqual({ query: '台灯' })
    expect(parseSpokenMemoryRecall('STAR　HELPER，查记忆。', ['Star', 'Star Helper'])).toEqual({ query: '' })
    expect(parseSpokenMemoryRecall('凯罗斯，查记忆。', ['星河助手'])).toEqual({ query: '' })
    expect(parseSpokenMemoryRecall('星河助手，查记忆。')).toBeUndefined()
    expect(parseSpokenMemoryRecall('星河助手长，查记忆。', ['星河助手'])).toBeUndefined()
    expect(parseSpokenMemoryRecall('星河助手查记忆。', ['星河助手'])).toBeUndefined()
    expect(parseSpokenMemoryRecall('刚才叫了星河助手，查记忆。', ['星河助手'])).toBeUndefined()
  })
})

function hit(overrides: Partial<MemoryQueryHit> = {}): MemoryQueryHit {
  return {
    id: 'private-claim-id', revision: 1, subjectPersonId: 'private-subject-id', predicate: 'study.action',
    value: '写字', origin: 'observed', state: 'asserted', recordedAt: 12,
    evidence: [{ id: 'private-evidence-id', kind: 'vlm', stance: 'supports' }], ...overrides,
  }
}

const counterevidence = { id: 'private-counter-evidence', kind: 'connector', stance: 'contradicts' } as const

describe('renderMemoryRecall', () => {
  it('preserves refutation, disagreement, provenance and unsupported states', () => {
    const observed = hit()
    const reported = hit({ origin: 'reported' })
    const refuted = hit({ evidence: [counterevidence] })
    const disputed = hit({ state: 'disputed', evidence: [counterevidence, ...observed.evidence] })
    const unsupported = hit({ evidence: [] })
    expect(renderMemoryRecall([observed, reported, refuted, disputed, unsupported])).toBe([
      '观察记录｜study.action＝写字',
      '转述记录｜study.action＝写字',
      '证据反驳｜study.action＝写字',
      '证据有分歧｜study.action＝写字',
      '证据不足｜study.action＝写字',
    ].join('\n'))
    expect(renderMemoryRecall([hit({ state: 'disputed', evidence: [counterevidence] })]))
      .toBe('有争议 · 证据反驳｜study.action＝写字')
    expect(renderMemoryRecall([hit({ origin: 'inferred' })])).toBe('证据不足｜study.action＝写字')
  })

  it('formats a bounded plain-text reply without links, active mentions, or internal references', () => {
    const withMarkup = hit({
      value: '<at user_id="private-open-id">成员</at>\r\n@all [点击](https://example.com/path) **文字**\u202e',
    })
    const reply = renderMemoryRecall([withMarkup, ...Array.from({ length: 6 }, () => hit())])
    expect(reply.split('\n')).toHaveLength(5)
    expect(reply).toContain('成员 ＠all')
    expect(reply).not.toMatch(/<at|@all|\*|https?:\/\/|private-|[\r\u202e]/u)
    expect(renderMemoryRecall([hit({ value: '字'.repeat(180) })]))
      .toBe('观察记录｜study.action＝' + '字'.repeat(160))
  })

  it('uses the same neutral reply when no result can be displayed', () => {
    expect(renderMemoryRecall([])).toBe('当前没有可显示的相关记忆。')
    expect(renderMemoryRecall([hit({ state: 'retracted' }), hit({ value: '<at>' })]))
      .toBe('当前没有可显示的相关记忆。')
  })
})
