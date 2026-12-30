import { expect, test } from 'vitest'
import { behaviors, greeting, manuscript, neutralOpening, original, previewStyle, speak, stages,
  type Persona } from '../src/study/settings.ts'

const example = '这一步算错了，别急。'
const child = { ...original, name: '小宇', example }
const ungrounded = /错|算|题|写|读|笔|步骤|这一步|没想通|不会|卡住|走神|看见|看到|趴|手机|坐直|累了/

test.each([
  ['温和', '先弄清思路'],
  ['严厉、坚定', '先问解法'],
  ['简洁', '先解释'],
  ['耐心', '先让孩子自己试一试'],
])('elapsed-time cues never assume a task, an answer or a behavior (%s)', (tone, order) => {
  const p = { ...child, tone, order }
  for (const kind of ['welcome', ...stages] as const) {
    const line = speak(kind, p)
    expect(line).toMatch(/^小宇，/)
    expect(line).not.toMatch(ungrounded)
    expect(line).toEqual(speak(kind, { ...p, example: '看见你又在玩手机了。' }))
  }
  expect(speak('invite', p)).toMatch(/问|琢磨/)
  for (const kind of behaviors) {
    expect(speak(kind, p)).not.toMatch(/算错|这一步|题目|接着写|纸面/)
  }
  expect(speak('phone', p)).toContain('手机')
  expect(speak('posture', p)).toContain('坐直')
})

test('legacy examples stay available to the tutor only as conditional illustrations', () => {
  const { welcome: _, ...legacy } = child
  const guide = manuscript(legacy)
  expect(guide).toContain(example)
  expect(guide).toContain('只有核实了相应情况')
  expect(speak('invite', legacy)).not.toContain(example)
  expect(speak('invite', legacy)).not.toEqual(speak('invite', { ...legacy, tone: '严格' }))
})

test('a saved opening must be safe in its entirety; rotation cannot reach a stale unsafe line', () => {
  const legacy = Object.freeze({ ...child, welcome: [example, '我在呢，你已经做对三道题了！', '今天想从哪儿开始？'] })
  const snapshot = structuredClone(legacy)
  const recent: string[] = []
  for (let i = 0; i < 9; i++) {
    const line = greeting(legacy, recent)
    expect(line).toMatch(/^小宇，/)
    expect(line).not.toMatch(ungrounded)
    expect(line).not.toBe(recent[0])
    recent.unshift(line)
  }
  expect(recent.at(-1)).toBe('小宇，今天想从哪儿开始？')
  expect(legacy).toEqual(snapshot)
})

test('unknown or conditional claims cannot be embedded in an otherwise friendly opening', () => {
  for (const line of ['先读题，圈出条件。', '准备好纸笔。', '你在想哪道题？', '又走神啦？',
    '来啦，你终于把它完成了。', '我看到你停了好一会儿。', '你好！这里少了一个数字。', '我在呢，3+4=7。'])
    expect(neutralOpening(line)).toBe(false)
  for (const tone of ['温和', '沉稳', '严厉', '简洁']) {
    const p = { ...original, tone }
    const recent: string[] = []
    for (let i = 0; i < 5; i++) {
      const line = greeting(p, recent)
      expect(neutralOpening(line)).toBe(true)
      recent.unshift(line)
    }
    expect(new Set(recent).size).toBeGreaterThanOrEqual(3)
  }
})

const preview = (patch: Partial<Persona>) => previewStyle(child, '讲题更坚定一点', async () => patch, () => true)

test('a teaching-only draft previews its example without changing any automatic cue', async () => {
  const draft = await preview({ example: '这道题先算哪一步？' })
  expect(draft.before).toContain('讲题示例')
  expect(draft.after).toContain('这道题先算哪一步？')
  const next = { ...child, ...draft.style }
  for (const kind of ['welcome', ...stages, ...behaviors] as const)
    expect(speak(kind, next)).toBe(speak(kind, child))
})

test('a new draft keeps the tone and safe openings without saving unverified claims', async () => {
  const draft = await preview({ tone: '坚定', welcome: [example, '今天从哪儿开始呢？', '先定个目标，准备好就开始！'] })
  expect(draft.style.tone).toBe('坚定')
  expect(draft.style.welcome).toHaveLength(3)
  expect(draft.style.welcome?.every(neutralOpening)).toBe(true)
  expect(draft.after).toBe('小宇，今天从哪儿开始呢？')
  expect(draft.after).toBe(greeting({ ...child, ...draft.style }))
  await expect(preview({ welcome: [example, '先读题。', '怎么又走神了？'] })).rejects.toThrow(/原来/)
})
