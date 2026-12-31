import type { ScenarioPack } from '../scenario-engine.ts'

export interface StudyPackOptions {
  enabled?: boolean
  entryHits?: number
  alertHits?: number
  exitAwayHits?: number
  cooldownMs?: number
  entryIntervalMs?: number
  activeIntervalMs?: number
}

function num(state: Record<string, unknown>, key: string) {
  return typeof state[key] === 'number' ? (state[key] as number) : 0
}

/** Reference ScenarioPack for Study Companion (伴学标杆场景包). */
export function createStudyScenarioPack(options: StudyPackOptions = {}): ScenarioPack {
  const entryHits = options.entryHits ?? 2
  const alertHits = options.alertHits ?? 3
  const exitAwayHits = options.exitAwayHits ?? 5
  const cooldownMs = options.cooldownMs ?? 60_000

  return {
    id: 'study-companion',
    name: '伴学',
    enabled: options.enabled ?? false,
    entryTriggers: {
      intervalMs: options.entryIntervalMs ?? 5000,
      vision: [
        {
          id: 'seat',
          condition: '书桌前是否有人坐下准备学习？',
          description: '低频巡检自动识别开始学习',
        },
      ],
    },
    activeObservations: {
      intervalMs: options.activeIntervalMs ?? 2000,
      vision: [
        { id: 'seat', condition: '书桌前的人是否仍在场？' },
        { id: 'phone', condition: '坐在桌前的人是否在看或刷手机？' },
        { id: 'posture', condition: '坐在桌前的人是否明显趴桌或低头过近？' },
        { id: 'idle', condition: '连续两幅画面中手和笔是否都没有移动或书写？', needsPair: true },
      ],
    },
    rules: {
      onEntryCheck(readings, ctx) {
        if (readings.seat === 'yes') {
          const hits = num(ctx.state, 'seatHits') + 1
          ctx.state.seatHits = hits
          return hits >= entryHits
        }
        ctx.state.seatHits = 0
        return false
      },
      onObservation(readings, ctx) {
        if (readings.seat === 'no') {
          ctx.state.awayHits = num(ctx.state, 'awayHits') + 1
          ctx.state.phoneHits = 0
          ctx.state.postureHits = 0
          ctx.state.idleHits = 0
          return
        }
        if (readings.seat === 'yes') ctx.state.awayHits = 0
        const checks: [string, string, string][] = [
          ['phone', 'phoneHits', '先放下手机，专心把这一小段完成吧。'],
          ['posture', 'postureHits', '坐直一点，保护好眼睛哦。'],
          ['idle', 'idleHits', '卡住了吗？有不懂的题目可以直接问我。'],
        ]
        for (const [pred, key, spoken] of checks) {
          if (readings[pred] === 'yes') {
            const count = num(ctx.state, key) + 1
            ctx.state[key] = count
            const lastAlert = num(ctx.state, `last:${pred}`)
            if (count >= alertHits && (!lastAlert || ctx.now - lastAlert >= cooldownMs)) {
              ctx.state[`last:${pred}`] = ctx.now
              ctx.state[key] = 0
              ctx.emit({
                type: 'distraction_alert',
                summary: pred === 'phone' ? '持续看手机' : pred === 'posture' ? '持续趴桌或低头过近' : '长时间停笔不动',
                spoken,
                evidence: { behavior: pred, hits: count },
              })
            }
          } else {
            ctx.state[key] = 0
          }
        }
      },
      onExitCheck(_readings, ctx) {
        return num(ctx.state, 'awayHits') >= exitAwayHits
      },
    },
    prompts: {
      routerSkill: '伴学场景：收到学习分心或状态事件后，结合家长偏好与统一记忆决定温和提醒、保持静默或整理学习复盘。',
      omniHint: '孩子在学习中可直接提问或请我细看题目。',
    },
    deliveryDefaults: {
      voice: true,
      app: true,
      feishu: false,
      cooldownMs,
    },
  }
}
