import { z } from 'zod'
import { studyManagement } from '../../scripts/study-management.mjs'
import type { Interpret } from './settings.ts'

const study = /作业|[写做刷算]题|学习|自习|功课|练字|复习|上网课|备考|[写读看]书|伴学|辅导|错题|讲题|书桌|写字|背单词|背课文|学数学|读英语|学不进去/
const child = /孩子|小孩|娃|儿子|女儿|学生|小朋友|小家伙|弟弟|妹妹|小[宇明宝]|他|她/
const school = /成绩|分数|考试|测验|功课|学业/
const setback = /下滑|下降|退步|变差|掉了|跟不上|没考好|考砸|不及格|不理想/
const focus = /(?:希望|最好|应该|要|得|让|能否|能不能).{0,12}(?:认真|专心|专注|集中注意力|自觉|少玩|少看|坐直)|不够?(?:认真|专心|专注)|没(?:有)?认真|学不进去/
const habit = /老是|最近|总是|经常|每次|又|一直|反复|总在|天天/
const self = /我(?:自己|最近|在|想|每次|平时)*[写做学读看复练]|我自己|帮我做|帮我写/
const issue = /分[心神]|走神|不专心|不集中|磨蹭|拖拉|拖延|[玩看刷摸拿用盯].{0,5}(?:手机|游戏|短视频|平板)|趴|驼背|坐姿|低[头得]|歪着|离.{0,5}(?:近|低)|凑.{0,3}近|开小差|静不下来|坐不住|犯困|不[爱肯愿想].{0,4}(?:写|做|学|动笔)|老是停|不会做|粗心|粗枝大叶|卡住|太慢|太久|没人陪|没人管|陪.{0,4}(?:学|写|做|读)|伴学|盯.{0,3}(?:他|她|孩子|写|作业)|监督|辅导一下/
const denial = /不(?:要|必|用|需|想|打算|希望).{0,10}(?:伴学|监督|陪|提醒|管|关注|观察|帮)|别(?:再|给|去|帮|管|提醒|陪|开|启)|不(?:再|会(?!做|写|解|算)|是|怎么|总|玩|看|分心|趴低)|[并从]未|(?:没[有再]?|并无|并不|不曾).{0,8}(?:玩|分心|趴|问题|走神|[拿刷看]手机|下滑|下降|退步|变差|掉了)/
const hypothetical = /假[如设]|(?<!主)要是|如果|比如|举例|转发|转述|引用|聊天记录|原话|[说提]过|(?:他说|她说|老师说|有人说|家长说|听说)|[“”「」"『』]/
const knowledge = /怎么(?:算|写|解|做|求|教|读|翻译|专注|集中)|什么意思|是什么|等于|[=＝]|讲一讲|解释一下|为什么|如何(?:学习|计算)|翻译|写一篇|影响.{0,12}[吗呢？?]$/
const request = /(?:停掉|停止|停用|关[闭掉]|禁用|静音|取消|结束|暂停|恢复|重[启开]|启用|延长|修改|调整|改[为下成一]|发送|私信|发我|给我发|发给|报告|小结|结果|记录|汇报|时长|多[少久]|再加|人设|权限|接收人|查看|查询|提醒改|别提醒|不要提醒|不用管|不管我|我在查题|我是在查题|查一下|不监督)/
export const relatedStudy = (text: string) => study.test(text) || /手机提醒|趴低|坐姿|在座|离座|家长模式/.test(text)
export const protectedRequest = (text: string) => studyManagement(text) || request.test(text) || /我是.{0,3}(爸爸|妈妈|家长)|别管我|歇一下|想休息/.test(text)
export const reservedVoice = (text: string) => studyManagement(text) || /伴学|学习陪伴|陪学/.test(text) ||
  (relatedStudy(text) && protectedRequest(text))

// A-not-A questions express uncertainty. Preserve every other negative in the same sentence.
function normalized(text: string) {
  return text.replace(/\s+/g, '').replace(/是不是|会不会/g, '是否')
}

function excluded(t: string) {
  return !t || t.length > 500 || denial.test(t) || hypothetical.test(t) || knowledge.test(t) ||
    (!study.test(t) && /工作|开车|球[队赛]|比赛|销售|业绩|财报|股价/.test(t)) ||
    /关掉|停用|结束|重启|暂停|延长|取消|报告|小结|查询|发我|发给我|改.{0,4}时长|启用已停/.test(t)
}

export function hasChildContext(text: string) {
  const t = normalized(text)
  return !excluded(t) && !self.test(t) && (child.test(t) && study.test(t) || school.test(t) && (child.test(t) || setback.test(t)))
}

export function classify(text: string, context: boolean) {
  const t = normalized(text)
  if (excluded(t)) return 'ignore'
  const domain = study.test(t)
  const connected = context && (child.test(t) || /^(又|还|老|总|最近|一到|每次)/.test(t))
  if (/伴学|陪.{0,5}(学|做作业|写作业|写题)/.test(t) && !/是什么|区别|[吗呢？?]$|记录|反馈|进度|报告|开了吗|查/.test(t)) return 'install'
  if (self.test(t)) return 'ignore'
  if (/是否/.test(t) && !child.test(t) && !habit.test(t)) return 'ignore'
  if (school.test(t) && setback.test(t) && (child.test(t) || habit.test(t) || context)) return 'install'
  if ((domain || connected) && (issue.test(t) || focus.test(t))) return 'install'
  if (/怎么|什么|哪[个些]|[？?]$|知识|原理|解答|几点|请问/.test(t)) return 'ignore'
  return domain || school.test(t) || connected ? 'check' : 'ignore'
}

export async function studyNeed(text: string, context: boolean, interpret?: Interpret, recent: string[] = []) {
  const intent = classify(text, context)
  if (intent !== 'check' || !interpret) return intent === 'install'
  try {
    const input = JSON.stringify({ current: text, recent, childContext: context })
    return z.strictObject({ help: z.boolean() }).parse(await interpret('intent', input, AbortSignal.timeout(4000))).help
  } catch { return false }
}
