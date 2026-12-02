import { describe, expect, it } from 'vitest'
import { affirmationNeedsCitation, groundingWindows, onlyReportsVisualSetup } from '../src/memory-v2/grounding-citations.ts'

describe('grounding citation windows', () => {
  it('retains exact source punctuation and whitespace for adjacent sentences', () => {
    const text = '第一句。\r\n  Second sentence.  末句！'
    expect(groundingWindows(text)).toEqual([
      { id: 1, text: '第一句。' },
      { id: 2, text: 'Second sentence.' },
      { id: 3, text: '末句！' },
      { id: 4, text: '第一句。\r\n  Second sentence.' },
      { id: 5, text: 'Second sentence.  末句！' },
    ])
  })

  it('bounds and deduplicates the windows', () => {
    expect(groundingWindows('重复。重复。')).toEqual([
      { id: 1, text: '重复。' },
      { id: 2, text: '重复。重复。' },
    ])
    const text = Array.from({ length: 10 }, (_, index) => '第' + (index + 1) + '句。').join('')
    const windows = groundingWindows(text)
    expect(windows).toHaveLength(15)
    expect(windows.some(window => window.text.includes('第9句'))).toBe(false)
    expect(groundingWindows('长'.repeat(451) + '。短。')).toEqual([{ id: 1, text: '短。' }])
  })
})

describe('grounding polarity cues', () => {
  it.each([
    ['会下雨', '预报显示不会下雨。'],
    ['下雨', '这里不下雨。'],
    ['开启', '设备是否开启还不确定。'],
    ['opened', 'The container was not opened.'],
    ['running', 'The unit isn’t running.'],
    ['moving', 'It might be moving.'],
  ])('requires a separate citation when the span %s is inside negation or uncertainty', (span, source) => {
    expect(affirmationNeedsCitation(span, source)).toBe(true)
  })

  it('checks repeated matches and scans outside the candidate window limit', () => {
    expect(affirmationNeedsCitation('开始运行', '刚才还未开始运行。现在已经开始运行。')).toBe(true)
    expect(affirmationNeedsCitation('开始运行', '普通句子。'.repeat(10) + '目前还没开始运行。')).toBe(true)
  })

  it('keeps independent source sentences and lexical boundaries intact', () => {
    expect(affirmationNeedsCitation('正在运行', '设备正在运行。隔壁没有声音。')).toBe(false)
    expect(affirmationNeedsCitation('钢台上有人', '不锈钢台上有人。')).toBe(false)
    expect(affirmationNeedsCitation('notice', 'The notice is visible.')).toBe(false)
    expect(affirmationNeedsCitation('notarized', 'The notarized copy is visible.')).toBe(false)
  })
})

it.each([
  ['cartoon person sitting on the ground with a notebook and a pencil in their hands.', 'writing', true],
  ['小林在桌前，面前有攤開的練習簿，手裡拿著筆。', '正在寫字', true],
  ['The bow rests across their lap.', 'playing violin', true],
  ['小林在桌前坐着。', '坐着', false],
  ['A person holding a pencil is writing in a notebook.', 'writing', false],
  ['林林坐在书桌旁，正在逐题填写答案。', '正在写作业', false],
  ['Lin is standing at the door, then steps outside.', 'leaving', false],
  ['林林坐在桌边，没有写作业。', '写作业', false],
] as const)('distinguishes a setup quote from direct or mixed evidence in %s', (quote, hypothesis, onlySetup) => {
  expect(onlyReportsVisualSetup(quote, hypothesis)).toBe(onlySetup)
})
