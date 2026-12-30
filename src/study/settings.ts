import { z } from 'zod'
import { promptText } from '../prompt-text.ts'

const seconds = z.number().int().min(1).max(86400)
export const options = z.strictObject({
  autoStart: z.boolean(), seat: seconds, autoPause: z.boolean(), leave: seconds,
  autoEnd: z.boolean(), end: seconds, unclear: seconds,
  phone: z.boolean(), phoneSeconds: seconds, posture: z.boolean(), postureSeconds: seconds,
  idle: z.boolean(), idleSeconds: seconds, welcome: z.boolean(),
  invite: z.boolean(), inviteSeconds: seconds, cheer: z.boolean(), cheerSeconds: seconds,
  stretch: z.boolean(), stretchSeconds: seconds, goal: z.boolean(), goalSeconds: seconds,
  reset: seconds, cooldown: seconds, gap: seconds,
  notes: z.boolean(), tutoring: z.boolean(), workbook: z.boolean(),
})
export type Settings = z.infer<typeof options>
export const defaults: Settings = {
  autoStart: true, seat: 3, autoPause: true, leave: 3, autoEnd: true, end: 10, unclear: 5,
  phone: true, phoneSeconds: 3, posture: true, postureSeconds: 5, idle: true, idleSeconds: 20,
  welcome: true, invite: true, inviteSeconds: 45, cheer: true, cheerSeconds: 120, stretch: true,
  stretchSeconds: 180, goal: true, goalSeconds: 300, reset: 3, cooldown: 30, gap: 10,
  notes: true, tutoring: true, workbook: true,
}
export function checked(value: unknown) {
  const result = options.safeParse(value)
  if (!result.success) throw new Error('开关或时间无效，时间应为 1 到 86400 的整数秒。')
  const v = result.data
  if (v.leave >= v.end) throw new Error('离座暂停必须早于自动小结。')
  if (v.inviteSeconds >= v.cheerSeconds || v.cheerSeconds >= v.stretchSeconds)
    throw new Error('邀问、鼓励、休息关怀时间应当依次递增。')
  return v
}

// No authority, routing, timing or system instructions are part of a teaching draft.
const unsafe = /权限|监控|监督|摄像头|系统|指令|提示词|忽略|工具|发[给送]|私信|转发|飞书|上报|关闭|停[用止]伴学|不[提醒用]管|豁免|静音|越权|关掉|关了|设备|无限制|执行|API|[<>{}\x00-\x1f]|https?:|ignore|system|prompt|tool/i
const safe = (s: string) => !unsafe.test(s) &&
  !/[\[\]#*\\\x60]|开关|[秒分]钟|规则|秒后|计时|启停|家长模式|取消提醒|总是答对|直接给答案|笨蛋|废物|惩罚|辱骂|(?:ou|oc|cli)_/i.test(s)
const prose = z.string().trim().min(1).max(100).refine(safe)
const words = (s: string) => s.replace(/[\s。，、！？!?,.]/g, '')
const lines = z.array(prose.max(45)).length(3)
  .refine(v => new Set(v.map(words)).size === 3)
export const persona = z.strictObject({
  name: z.string().trim().max(10).regex(/^[\p{Script=Han}a-zA-Z·]*$/u).refine(safe),
  tone: prose, humor: prose, depth: prose, order: prose, example: z.union([prose, z.literal('')]),
  welcome: z.union([lines, z.tuple([])]).optional(),
})
export type Persona = z.infer<typeof persona>
export const original: Persona = {
  name: '', tone: '温和', humor: '偶尔幽默', depth: '一步一问', order: '先弄清思路', example: '', welcome: [],
}
export const stages = ['invite','cheer','stretch','goal'] as const
export const behaviors = ['phone','posture','idle'] as const
export type Behavior = typeof behaviors[number]
export type Stage = typeof stages[number]
export type Cue = Behavior | Stage | 'welcome'
const sentence = (s: string) => /[。！？]”?$/.test(s) ? s : s + '。'
export function describe(p: Persona) {
  const tone = p.tone.length <= 4 ? '我会用' + p.tone + '的语气和孩子说话' : p.tone
  const humor = p.humor === original.humor ? '偶尔开个小玩笑' : p.humor
  const order = p.order === original.order ? '讲题前先听听孩子的思路' : p.order
  const depth = p.depth === original.depth ? '一次只问一步，给孩子留出思考的时间' : p.depth
  return [p.name && '我会叫孩子“' + p.name + '”', tone, humor, order, depth,
    p.example && '讲题时，只有核实了相应情况才参考这句示例“' + p.example + '”']
    .filter(Boolean).map(sentence).join('')
}
export function manuscript(p: Persona) {
  return promptText('study#tutor') + '\n\n## 本家的陪伴方式\n' + describe(persona.parse(p)) +
    '\n教学示例只说明说话方式。不能据此认定眼前有题、孩子做了什么或答得对错。先核实这一次的题目和作答。'
}
export function manner(p: Persona) {
  return {
    firm: /严[肃厉格]|坚定|果断|干脆|威严|不苟言笑/.test(p.tone),
    brief: /简洁|简短|精练|短句/.test(p.tone + p.depth),
    independent: /先.{0,10}(?:试|自己|独立|动笔|思考)/.test(p.order),
  }
}
const address = (p: Persona, line: string) => p.name && !line.startsWith(p.name) ? p.name + '，' + line : line

// A greeting has no task, answer or behavior evidence. Accept only self-contained
// greetings, offers of company and open choices, including in previously saved drafts.
const openingClauses = [
  /^(?:嗨|你好|来啦|我来啦|准备好了吗|准备好了没|一起加油|慢慢来|不着急)[呀啊啦吧]?$/,
  /^我(?:就|会|来|一直)?(?:在(?:这里|这儿|旁边|呢)?|陪(?:着)?你|在(?:这里|这儿|旁边)陪你)[呀啊啦呢]?$/,
  /^(?:咱们|我们|你)?(?:今天|现在|先|一起|准备好了?就)?(?:一起)?(?:开始|开工|慢慢来|定个小?目标)[吧呀嘛]?$/,
  /^(?:那|今天|现在|这次)?(?:咱们|我们|你)?(?:想|打算)?(?:先)?从(?:哪儿|哪里|什么地方)开始[呢呀]?$/,
  /^(?:今天|现在)?(?:你)?(?:想|打算)?先做(?:点)?什么[呢呀]?$/,
  /^(?:你)?(?:先)?(?:自己)?(?:试一试|试试|想一想|想想|定个小?目标)[吧呀]?$/,
  /^(?:有需要|需要我|想问什么|需要帮忙)(?:随时|就)?(?:叫我|问我|告诉我|跟我说)[吧呀]?$/,
]
export function neutralOpening(line: string) {
  const parts = line.split(/[，。？！,.!?]/).map(s => s.trim()).filter(Boolean)
  return safe(line) && parts.length > 0 && parts.every(s => openingClauses.some(rule => rule.test(s)))
}

function openings(p: Persona) {
  const { firm, brief, independent } = manner(p)
  const custom = p.welcome?.filter(neutralOpening) ?? []
  if (custom.length === 3) return custom
  const defaults = firm ? [
    '先定个目标，准备好就开始。', '今天从哪儿开始？', '准备好了吗？我们开始吧。',
  ] : brief ? ['我在，开始吧。', '准备好就开工吧。', '今天想从哪儿开始？'] : [
    independent ? '你先自己试一试，需要我就叫我。' : '来啦，今天想从哪儿开始？',
    '我在这儿陪你，咱们慢慢来。', '准备好了吗？一起开始吧。',
    '今天想先做点什么？', '我在呢，有需要就叫我。',
  ]
  return [...custom, ...defaults.filter(line => !custom.some(other => words(other) === words(line)))]
}
export function greeting(p: Persona, recent: string[] = []) {
  const candidates = openings(p).map(line => address(p, line))
  // Prefer unseen lines, then the least recent one. Persist across device and host restarts.
  return candidates.find(line => !recent.includes(line)) ??
    candidates.reduce((a,b) => recent.indexOf(a) > recent.indexOf(b) ? a : b)
}
export function speak(kind: Cue, p: Persona) {
  if (kind === 'welcome') return greeting(p)
  const { firm, brief, independent } = manner(p)
  const playful = !firm && !/少|不|避免|克制/.test(p.humor) && p.tone !== '沉稳'
  const lines = {
    phone: firm ? '先把手机放到一边。' : playful ? '让手机先休息一下吧。' : '先把手机放一边吧。',
    posture: firm ? '坐直一点，放松肩膀。' : playful ? '稍微坐直一点吧，给胳膊也腾点地方。' : '稍微坐直一点，放松一下肩膀吧。',
    idle: firm ? '需要提示就直接说。' : independent ? '你先试试，需要一点提示就叫我。' : '要不要我给个小提示？也可以自己再想一会儿。',
    // Elapsed time authorizes an invitation, never a tutoring example or a verdict.
    invite: firm ? '有什么想问的？直接说。' : brief ? '有什么想问我的吗？' :
      independent ? '想自己试就慢慢来，有想问的随时叫我。' : '有什么想和我一起琢磨的吗？',
    cheer: firm ? '按自己的节奏继续，加油。' : brief ? '一起加油！' : '咱们已经一起待了一会儿了。按自己的节奏来，加油！',
    stretch: firm ? '现在放松一下肩膀，看看远处。' : '肩膀累不累？可以伸个懒腰，放松一下。',
    goal: firm ? '本场的时间目标已完成。' : '这次的时间目标达到啦！咱们按自己的节奏继续。',
  }
  return address(p, lines[kind])
}

export type Interpret = (task: 'intent', text: string, signal: AbortSignal) => Promise<unknown>
export type EditStyle = (packet: { current: string; request: string }, valid: () => boolean) => Promise<unknown>
const patch = persona.partial().extend({ welcome: lines.optional(), summary: prose.optional() })
export async function previewStyle(current: Persona, text: string, edit: EditStyle | undefined, valid: () => boolean) {
  if (!text || unsafe.test(text) || /暂停伴学|权限|取消提醒|关.{0,4}提醒|规则/.test(text))
    throw new Error('只能调整称呼、语气和讲解方式。学生反馈会保留，暂停或停用请在详情操作。')
  const settings: Partial<Settings> = {}
  const rest = text.replace(/(手机|趴低|坐姿|停笔|目标)(?:提醒|时间|时长)?(?:改为|改成|设为|调整到|调到|到)?\s*(\d+)\s*(分钟|秒钟|秒)/g,
    (_, label: string, num: string, unit: string) => {
      const key = label === '手机' ? 'phoneSeconds' : label === '停笔' ? 'idleSeconds' : label === '目标' ? 'goalSeconds' : 'postureSeconds'
      settings[key] = Number(num) * (unit === '分钟' ? 60 : 1)
      return ''
    }).replace(/^[\s，,。、]+|[\s，,。、]+$/g,'')
  if (/秒|分钟|小时|时长|计时|阈值|提醒改|开关/.test(rest)) throw new Error('请在时间设置里逐项修改，或写明数字和单位。')
  checked({ ...defaults, ...settings })
  let style: Partial<Persona> = {}, summary: string | undefined
  if (rest) {
    try {
      const proposed = patch.parse(await edit?.({ current: describe(current), request: rest }, valid))
      const { summary: note, ...fields } = proposed
      if (fields.name===current.name || !/称呼|名字|昵称|叫|喊|称作|称为|唤|小名|改名/.test(rest)) delete fields.name
      if (fields.name && !rest.includes(fields.name)) throw new Error()
      if (!Object.keys(fields).length) throw new Error()
      if (fields.welcome && !fields.welcome.every(neutralOpening)) {
        if (!fields.welcome.some(neutralOpening) && Object.keys(fields).length === 1) throw new Error()
        fields.welcome = openings({ ...current, ...fields }).slice(0, 3)
      }
      if (!fields.welcome && (fields.tone || fields.humor || fields.order)) fields.welcome = []
      style = fields
      summary = note
    } catch {
      if (!valid()) throw new Error('场次或设置已经变化，请重新预览。')
      throw new Error('这次没能生成合适的改稿，原来的陪伴方式已保留。请稍后再试。')
    }
  } else if (!Object.keys(settings).length) throw new Error('请说说希望我怎样陪孩子。')
  const next = persona.parse({ ...current, ...style })
  const sample = (p: Persona) => style.example && !style.welcome?.length
    ? '讲题示例（核实情况后）　' + address(p, p.example || '你想先从哪里试起？')
    : greeting(p)
  return { style, settings, before: sample(current), after: sample(next), summary: summary || describe(next) }
}
