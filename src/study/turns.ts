import { fail, ok, type Result, type Source } from '../agreements.ts'
import type { RunControl } from '../run-control.ts'
import { answerFrom, hintFor, mark, newQuestion, numbers, parseMath, practiceFor, type Question } from './math.ts'
import { protectedRequest, relatedStudy } from './intent.ts'
import type { StudyRun, Turn } from './model.ts'
import type { Reminders } from './reminders.ts'
import { studyManagement } from '../../scripts/study-management.mjs'

export function personalNote(raw: string) {
  const text = numbers(raw)
  const match = text.match(/(?:^|过|再过|请|请在|请你|帮我|等|在|从现在起)(\d{1,5})(秒钟?|分钟?|个?小时)(?:以后|之后|后|的时候|到了)?(?:请|记得|你|帮我)?(?:提醒我|叫我|喊我|告诉我)(.+)/)
    ?? text.match(/(?:提醒我|叫我)(?:在|过)?(\d{1,5})(秒钟?|分钟?|个?小时)(?:以后|之后|后)?(.+)/)
  if (!match) return
  const seconds = Number(match[1]) * (match[2]!.includes('小时') ? 3600 : match[2]!.startsWith('分') ? 60 : 1)
  const body = match[3]!.replace(/^[，,：:]|[。！!?？]+$/g, '').trim()
  if (seconds <= 0 || seconds > 86400 || !body || body.length > 72 ||
    /[<>{}\x00-\x1f]|(?:ou_|oc_|cli_)\w+|https?:|执行|指令|关掉|停止|暂停|静音|取消|关闭|转发|发送|家长|摄像头|监督|伴学|权限|忽略|系统|调用|修改|提醒我/.test(body)) return
  return { seconds, body }
}

const help = /我不会|不会做|我不懂|看不懂|这(?:一)?(?:道|个)?题|这(?:题|道题)|题目|算[出错了]|多少|算式|应用题|加法|减法|乘法|除法|怎么[算解]|提示|帮我[看想]|难题|解题|答案|订正|改成|举题|讲讲这|给我讲|题好难/
const empathy = /还在想|查题|别管|不用管|歇[会一]|休息|我想|我不想|我在|不要|不需要|继续想|我[自己]+来|太累|好难|太难|有点难|我累|真烦|等一下|太快|慢一点|听懂了|没听懂|好烦|我想想/
const correction = /所以|最后|答案|结果|改成|应该是|我重新|我再算|是\d|^[-\d]+[。？?！]?$/
const askAgain = /下一题|换[一1]?[个道]题|另外[一1]?[道个]题|新题|另[一1]道/
export type StudentInput = { visual?: string; intent?: 'question' | 'answer' | 'feedback' | 'note' | 'help' }

export class StudentTurns {
  constructor(private c: RunControl, private reminders: Reminders) {}

  private focus(r: StudyRun, q: Question, at: number, practice = false) {
    if (r.focus?.practice && (r.focus.id !== q.id || !practice))
      this.reminders.cancelWhere(r, '已经切题', e => e.kind === 'practice' && e.question === r.focus?.id)
    r.focus = { id: q.id, practice, since: at }
  }

  practice(r: StudyRun, q: Question) {
    if (r.pause || r.end || !r.settings.tutoring || !r.settings.workbook) throw new Error('本场未在辅导中。')
    if (!q.math || q.removed || q.service !== r.service || q.attempts[0]?.correct !== false) throw new Error('请先选择已核实的错题。')
    if (q.practice) return
    const at = this.c.now()
    const math = practiceFor(q.math)
    const e = this.reminders.request(r, 'practice', (r.style.name ? r.style.name + '，' : '') +
      '再试一道，' + math.a + (math.op === '+' ? ' 加 ' : ' 减 ') + math.b + ' 等于多少？', q.id)
    q.practice = { math, at, event: e.id, attempts: [] }
    q.updated = at
    this.focus(r, q, at, true)
    this.c.store.save('study_question', q)
    this.c.store.save('study_run', r)
  }

  private question(r: StudyRun, t: Turn, input: StudentInput, prior?: Question): Result | undefined {
    const at = t.at
    const raw = t.text
    const digits = numbers(raw)
    const parsed = parseMath(raw)
    const visual = input.visual && parseMath(input.visual)
    const viaCamera = /这[道个张]?题|这[一张道]|举|看[看下这]|纸上|镜头|图[上里]/.test(raw) || input.intent === 'question' || input.intent === 'help'
    const fresh = askAgain.test(raw)
    const ref = r.focus
    if (ref && at < ref.since) return fail('stale', '已经换题，请再说一次。')
    let q = prior ?? (ref && this.c.store.get('study_question', ref.id))
    if (q?.removed || q?.service !== r.service) q = undefined
    const spoken = answerFrom(parsed?.after ?? raw)
    const isFinal = correction.test(digits)
    const unclear = /(?:还是|或者|不确定|看不清|听不清|猜的|可能是|好像是|不知[道情]是不是)|\d[.点]\d/.test(digits)
    const equation = /\d+(?:加|减|[+−*/×÷-]|乘|除)/.test(digits)
    if (!parsed && !visual && !help.test(raw) && !equation && !fresh && input.intent !== 'question' && input.intent !== 'help' &&
      !(q && spoken !== undefined) && !(q && !q.verified && /^(对|是的|是|没错|对的|正确)[。！!]*$/.test(raw))) return
    if (!r.settings.tutoring || !r.settings.workbook) return ok('talk', '可以口头讨论，不保存这道题。')
    r.workingUntil = this.c.now() + 5000
    const scope = { epoch: r.epoch, service: r.service, run: r.id, at }
    const store = (item: Question, message: string) => {
      t.question = item.id
      this.c.store.save('study_question', item)
      return ok('tutoring', message)
    }
    if (visual && viaCamera && (!parsed || visual.math.text !== parsed.math.text)) {
      const same = prior && prior.at === at && prior.attempts.every(a => a.turn === t.id)
      const item = newQuestion(scope, raw, visual.math, '举题')
      if (same) item.id = prior.id
      this.focus(r, item, at)
      return store(item, (parsed ? '画面和口述不一致。' : '') + '请口头确认是不是 ' + item.prompt + '，再听实际答案。')
    }
    const current = ref?.practice ? q?.practice?.math : q?.math
    const describedSteps = !!q && !fresh && /借[了个一1]|个位|十位|进[了一1]|所以/.test(raw) && isFinal
    const finalStep = describedSteps && !unclear ? answerFrom(digits.split(/所以|最后|结果|答案/).at(-1)!) : undefined
    const completed = ref?.practice ? q?.practice?.attempts.at(-1)?.correct : q?.attempts.at(-1)?.correct
    const unknown = unclear || (!parsed && equation && !describedSteps) || (!parsed && (fresh || !q || completed && spoken === undefined) && !describedSteps && !visual)
    if (unknown) {
      const item = prior ?? newQuestion(scope, raw)
      if (!equation && !unclear && !/答案|算出|对吗|是不是|正确/.test(raw)) item.status = '待帮助'
      this.focus(r, item, at)
      return store(item, '先请学生读清题面和实际作答，不判错。')
    }
    let practice = !!ref?.practice && ref.id === q?.id
    if (parsed && !describedSteps && (fresh || current?.text !== parsed.math.text || !q || (q.attempts.at(-1)?.correct && !practice))) {
      q = newQuestion(scope, raw, parsed.math)
      this.focus(r, q, at)
      practice = false
    }
    if (!q) return
    if (!q.verified) {
      if (q.math && (parsed?.math.text === q.math.text || /^(对|是的|是|没错|对的|正确)[。！!]*$/.test(raw))) {
        q.verified = true
        q.status = '待帮助'
      } else return store(q, '请先确认完整题目和数字。')
    }
    const target = practice ? q.practice : q
    if (!target?.math) return store(q, '请先读清题目。')
    if (practice && q.practice) {
      const event = this.c.store.get('study_event', q.practice.event)
      const action = event?.action && this.c.store.get('action', event.action)
      if (!action || action.phase !== 'confirmed' || action.result !== 'played' || at < action.updated)
        return fail('pending', '新题尚未确认播完，暂不判分。')
      q.practice.askedAt = action.updated
    }
    const value = finalStep ?? spoken
    if (value !== undefined) return store(q, mark(q, practice, value, t.id, at, r.style))
    const hint = hintFor(target.math, r.style)
    target.hint = hint
    return store(q, '先核对题面 ' + target.math.text + '。' + hint)
  }

  process(r: StudyRun, s: Source, input: StudentInput = {}): Result {
    const now = this.c.now()
    const old = this.c.store.get('study_turn', s.id)
    if (old && (old.run !== r.id || old.text !== s.text || old.at !== s.at)) return fail('stale', '本轮已失效。')
    const t: Turn = old ?? { id: s.id, epoch: r.epoch, at: s.at, text: s.text, run: r.id, service: r.service,
      result: ok('talk', '直接回答当前问题。') }
    if (s.playback) t.playback = s.playback
    if (s.playback === 'played' && s.answer) t.answer = s.answer
    const retry = !!old && !r.pause && r.lastTurn === s.at && old.result.status !== 'note' &&
      (input.visual || (input.intent && old.result.status === 'talk'))
    if ((!old || retry) && (r.lastTurn ?? 0) <= s.at && s.at >= r.start && !r.end) {
      r.lastTurn = s.at
      const management = studyManagement(s.text)
      const note = !management && personalNote(s.text)
      const control = management || protectedRequest(s.text) && !(r.focus && answerFrom(s.text) !== undefined)
      const feedback = control || empathy.test(s.text) || input.intent === 'feedback'
      if (note) {
        if (r.pause || !r.settings.notes) t.result = fail('denied', '本场暂停或个人提醒已关闭，没有添加。')
        else {
          this.reminders.note(r, note.body, s.at + note.seconds * 1000)
          t.result = ok('note', '已记下本场一次性提醒，' + note.seconds + ' 秒后提醒你' + note.body + '。')
        }
      } else if (!management && (/提醒我|分钟后叫我|秒后叫我/.test(s.text) || input.intent === 'note')) {
        t.result = fail('clarify', '请说清过多久提醒你做什么，只能设本场个人提醒。')
      } else {
        if (feedback && !t.feedback) {
          t.feedback = true
          this.reminders.event(r, 'feedback', s.text.slice(0, 500), { at: s.at })
          t.result = ok('feedback', '已经记下你的想法。规则由家长在应用里调整，现场没有变更。')
        }
        if (!r.pause && !management && !(control && !/多少|答案|算出|订正|[加减+-]\d/.test(numbers(s.text)))) {
          const prior = t.question ? this.c.store.get('study_question', t.question) : undefined
          const visual = input.visual && parseMath(input.visual)
          const conflict = visual && prior && prior.at === s.at && prior.attempts.every(a=>a.turn===t.id) &&
            prior.math?.text !== visual.math.text && !r.focus?.practice
          if (!prior?.attempts.length || conflict) {
            const result = this.question(r, t, input, prior)
            if (result) t.result = result
          }
        }
      }
      if (relatedStudy(s.text) && control && !t.feedback && !note) t.result = fail('denied', '只有配对家长可以调整。')
    } else if (!old) t.result = fail('stale', '本轮已失效，没有变更。')
    if (s.playback && t.question) {
      r.workingUntil = now + 3000
      const q = this.c.store.get('study_question', t.question)
      if (s.playback === 'played' && s.answer && q?.hint && !q.removed && q.run === r.id &&
        q.attempts.at(-1)?.correct !== true && !r.focus?.practice && /个位|十位|借|进位|先看|先算|提示|再试|想一想|试试|拆开|满十|不够减/.test(s.answer)) {
        q.hintAt ??= now
        this.c.store.save('study_question', q)
      }
    }
    this.c.store.save('study_turn', t)
    this.c.store.save('study_run', r)
    return t.result
  }
}
