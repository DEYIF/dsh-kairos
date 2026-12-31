import type { ScenarioPack } from '../scenario-engine.ts'

export interface RehearsalPackOptions {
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

/** Second lightweight ScenarioPack proving zero core-engine edits for new scenarios. */
export function createRehearsalScenarioPack(options: RehearsalPackOptions = {}): ScenarioPack {
  const entryHits = options.entryHits ?? 2
  const alertHits = options.alertHits ?? 2
  const exitAwayHits = options.exitAwayHits ?? 5
  const cooldownMs = options.cooldownMs ?? 60_000

  return {
    id: 'whiteboard-rehearsal',
    name: '白板排练',
    enabled: options.enabled ?? false,
    entryTriggers: {
      intervalMs: options.entryIntervalMs ?? 5000,
      vision: [
        {
          id: 'presenter',
          condition: '画面中是否有人站在白板或演示区前准备排练？',
          description: '低频巡检自动识别开始排练',
        },
      ],
    },
    activeObservations: {
      intervalMs: options.activeIntervalMs ?? 3000,
      vision: [
        { id: 'board_missing', condition: '白板或演示画面是否移出镜头范围？' },
        { id: 'presenter', condition: '演示者是否仍在画面中？' },
      ],
    },
    rules: {
      onEntryCheck(readings, ctx) {
        if (readings.presenter === 'yes') {
          const hits = num(ctx.state, 'presenterHits') + 1
          ctx.state.presenterHits = hits
          return hits >= entryHits
        }
        ctx.state.presenterHits = 0
        return false
      },
      onObservation(readings, ctx) {
        if (readings.presenter === 'no') {
          ctx.state.awayHits = num(ctx.state, 'awayHits') + 1
        } else if (readings.presenter === 'yes') {
          ctx.state.awayHits = 0
        }
        if (readings.board_missing === 'yes') {
          const hits = num(ctx.state, 'boardMissingHits') + 1
          ctx.state.boardMissingHits = hits
          const lastAlert = num(ctx.state, 'last:board_missing')
          if (hits >= alertHits && (!lastAlert || ctx.now - lastAlert >= cooldownMs)) {
            ctx.state['last:board_missing'] = ctx.now
            ctx.state.boardMissingHits = 0
            ctx.emit({
              type: 'board_out_of_frame',
              summary: '白板已移出画面范围',
              spoken: '白板好像移出画面了，方便调整一下机位吗？',
              evidence: { hits },
            })
          }
        } else {
          ctx.state.boardMissingHits = 0
        }
      },
      onExitCheck(_readings, ctx) {
        return num(ctx.state, 'awayHits') >= exitAwayHits
      },
    },
    prompts: {
      routerSkill: '白板排练场景：留意白板出画与停顿提醒，结束后汇总提醒次数与改进建议。',
    },
    deliveryDefaults: {
      voice: true,
      app: true,
      feishu: false,
      cooldownMs,
    },
  }
}
