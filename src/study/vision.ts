import type { Reading } from '../run-control.ts'
import type { Behavior } from './settings.ts'
import type { Frame } from './model.ts'

const conditions = {
  seat: '固定书桌近侧的使用者是否在场？不要求拍到头肩、椅子或看到学习动作。桌边使用者的手、前臂或靠桌躯干任一清晰可见即yes，手静止、趴低、用手机仍算在场。人明确起身离开，或近侧操作区清楚无遮挡且无使用者的手、臂和身体即no，无需看见空椅。仅路过、手或题卡遮镜头、只有纸面看不到操作区、黑屏或难辨为unknown。简述末帧依据。',
  phone: '仅判断坐在桌前的人明显在看、刷或操作能辨认的手机。仅静放、拿起但没有看或操作、路人的手机、正常写字均no。手机与手或视线关系不清为unknown。',
  posture: '坐在桌前的人头肩明显趴到桌上、眼睛非常靠近纸面才yes。坐直或普通低头书写是no。头肩或桌面高度不清是unknown。',
  idle: '手、笔、桌面清楚，且连续两幅中手和笔都没有书写、翻页或移动才yes。动笔或翻页为no。看不到手、只有一幅、举题或遮挡为unknown。',
}
export function studyChecks(active: readonly Behavior[]) {
  return (['seat', ...active] as const).map(k => ({ id: 'study:' + k, condition: conditions[k] }))
}
export function studyFrame(rows: Reading[], paired: boolean): Frame {
  const get = (key: string) => rows.find(v => v.id === 'study:' + key)
  const seat = get('seat')
  const value = (key: string) => seat?.value === 'yes' ? get(key)?.value ?? 'unknown' : 'unknown'
  return { seat: seat?.value ?? 'unknown', reason: seat?.reason ?? '没有可靠画面', phone: value('phone'),
    posture: value('posture'), idle: paired ? value('idle') : 'unknown',
    details: { phone: get('phone')?.reason, posture: get('posture')?.reason, idle: get('idle')?.reason } }
}
