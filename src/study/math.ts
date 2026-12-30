import { randomInt, randomUUID } from 'node:crypto'
import { manner, type Persona } from './settings.ts'

export type Arithmetic = { a: number; b: number; op: '+' | '-'; answer: number; exchange: boolean; text: string }
type Attempt = { turn: string; at: number; value: number; correct: boolean; hint?: string; independent: boolean }
export type Question = {
  id: string; epoch: number; service: string; run: string; at: number; updated: number
  source: '口述' | '举题' | '家长更正'
  prompt: string; math?: Arithmetic; status: '待帮助' | '待核实' | '首答正确' | '待订正' | '提示后订正' | '已订正'
  attempts: Attempt[]; hint?: string; hintAt?: number; verified?: boolean
  practice?: { math: Arithmetic; at: number; event: string; attempts: Attempt[]; hint?: string; askedAt?: number }
  removed?: boolean
}

export function numbers(text: string) {
  return text.normalize('NFKC').replace(/[\s，,]/g, '').replace(/[〇零一二两三四五六七八九十百]+/g, word => {
    const d = (s: string) => '零一二三四五六七八九'.indexOf(s.replace('两','二').replace('〇','零'))
    let value = 0, digit = 0
    for (const s of word) {
      if (s === '百' || s === '十') {
        value += (digit || 1) * (s === '百' ? 100 : 10)
        digit = 0
      } else digit = digit * 10 + d(s)
    }
    return String(value + digit)
  })
}
function arithmetic(a: number, op: '+' | '-', b: number): Arithmetic | undefined {
  if (![a, b].every(n => Number.isInteger(n) && n >= 10 && n <= 99) || (op === '-' && a < b)) return
  return { a, op, b, answer: op === '+' ? a + b : a - b,
    exchange: op === '+' ? a % 10 + b % 10 >= 10 : a % 10 < b % 10,
    text: a + (op === '+' ? ' ＋ ' : ' − ') + b }
}
const equation = /(?<![\d.])(\d{2})(加上?|减去?|[+−-])(\d{2})(?![\d.])/g
const uncertain = /还是|或者|可能|大概|好像|不确定|没听清|看不清|不知道是不是|(?<!对)不对|(?<!是)不是|猜|假如|如果|听错|别人说|他说|她说|比如|举例/
export function parseMath(raw: string) {
  const text = numbers(raw)
  const found = [...text.matchAll(equation)]
  if (found.length !== 1 || uncertain.test(text) || /[×*÷/]|乘|除以|[加减+-]\d+[加减+-]\d+|\d+[.点]\d/.test(text)) return
  const m = found[0]!
  const math = arithmetic(Number(m[1]), /[+加]/.test(m[2]!) ? '+' : '-', Number(m[3]))
  if (!math) return
  const after = text.slice(m.index + m[0].length)
  if (/^(?:[+−-]|加|减)/.test(after)) return
  return { math, after }
}
export function answerFrom(raw: string) {
  const t = numbers(raw).replace(/[。！？?!~～.]+$/g,'').replace(/[。！？?!]+(?=这(?:道)?题|太难|好难)/g,'')
  if (uncertain.test(t) || /[.点]\d|第\d+题|加油|不要记|没说|分钟|秒后|换[个一道题]|发给/.test(t)) return
  const m = t.match(/(?:^|答案(?:应该)?(?:是|为)?|算(?:出[来]?|的|完了|出来的)?(?:是|得|为)?|等于|=|得数(?:是|为)?|我(?:改成|答|选|觉得是|认为是|得到)|改成|应该是|最后(?:是|得|得到)|所以(?:结果)?(?:是|为)?|结果(?:是|为)?|就是|得出|是)(-?\d{1,3})(?:吧|吗|呀|啊|了|呢|对吗|对不对|正确吗|对吧|没错吧|行吗|对不|这题好难|这道题好难|这题太难了|好难)*$/)
  if (!m || (/^\d{1,3}$/.test(t) && t.length > 1 && t[0] === '0')) return
  // A partial working step such as “12 减 8 是 4” is not a final answer.
  if (/\d+(?:加上?|减去?|[+−-])\d+/.test(t) && !/(?:所以|最后|答案|结果|我算出来|改成)/.test(t)) return
  if (/多少|怎么做|什么|举例|例如|^是\d+(?:吗|吧)$/.test(t) && !/我算|答案|结果/.test(t)) return
  return Number(m[1])
}

export function hintFor(m: Arithmetic, p: Persona) {
  const ones = m.a % 10, other = m.b % 10
  const ask = m.op === '-' ? m.exchange ? ones + ' 不够减 ' + other + '，你想从哪儿借一个十？'
    : '先看个位，' + ones + ' 减 ' + other + ' 得多少？'
    : m.exchange ? '先把个位的 ' + ones + ' 和 ' + other + ' 加起来，满十了要怎么办？'
    : '从个位开始，' + ones + ' 加 ' + other + ' 是多少？'
  const { independent, firm, brief } = manner(p)
  return (independent ? '你先自己再试一下。' : firm || brief ? '' : '咱们先不急。') + ask
}
export function practiceFor(m: Arithmetic) {
  const choices: Arithmetic[] = []
  for (let a = 10; a < 100; a++) for (let b = 10; b < 100; b++) {
    const candidate = arithmetic(a, m.op, b)
    if (candidate && candidate.exchange === m.exchange && a !== m.a && b !== m.b &&
      candidate.answer !== m.answer && (candidate.answer >= 100) === (m.answer >= 100) &&
      (m.op === '+' ? candidate.answer - a === b : candidate.answer + b === a)) choices.push(candidate)
  }
  // Some extremal additions share an operand with every other three-digit exercise.
  if (!choices.length) throw new Error('暂时无法生成同一考点的练习。')
  return choices[randomInt(choices.length)]!
}
export function newQuestion(scope: { epoch: number; service: string; run: string; at: number }, prompt: string,
  math?: Arithmetic, source: Question['source'] = '口述'): Question {
  return { ...scope, id: randomUUID(), updated: scope.at, source, prompt: math?.text ?? prompt.slice(0, 320),
    math, status: math && source !== '举题' ? '待帮助' : '待核实', attempts: [], verified: !!math && source !== '举题' }
}
export function mark(q: Question, practice: boolean, value: number, turn: string, at: number, p: Persona) {
  const target = practice ? q.practice : q
  if (!target?.math || !q.verified) return '先确认题目和你的答案。'
  const correct = value === target.math.answer
  const first = !target.attempts.length
  const prev = target.attempts.find(a => a.turn === turn)
  if (prev || target.attempts.at(-1)?.correct) return '这次作答已核对。'
  const hint = correct ? undefined : hintFor(target.math, p)
  const independent = first && !target.hint
  target.attempts.push({ turn, at, value, correct, independent, hint })
  q.updated = at
  if (!practice) q.status = !correct ? '待订正' : first ? '首答正确' : q.hintAt && q.hintAt <= at ? '提示后订正' : '已订正'
  if (hint) target.hint = hint
  return correct ? '答案 ' + value + ' 正确。只肯定实际说出的步骤。'
    : '这次答案需要再想一想。只提示一步，不说答案。' + hint
}
