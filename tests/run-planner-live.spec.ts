import { RunStore } from '../src/run-store.ts'
import { RunControl } from '../src/run-control.ts'
import jpeg from 'jpeg-js'
import { afterAll, describe, expect, it } from 'vitest'
import { definitionSchema, type Agreement, type Grant, type Run, type Source } from '../src/agreements.ts'
import { RunPlanner, type IntentContext } from '../src/run-planner.ts'

// Optional real inference on synthetic prompts and generated geometry only.
// No disk-backed runtime, device, inbox, user configuration or delivery access.
const grant: Grant = {
  epoch: 1, device: 'fixture-device', owner: 'fixture-owner', chat: 'fixture-chat',
  active: true, observe: true, share: true, shareTopics: false, since: 0, subject: '蓝蓝',
}
function source(text: string, voice = true): Source {
  return {
    id: 'fixture', channel: voice ? 'voice' : 'feishu', epoch: 1, at: 10000, received: 10000, text,
    actor: voice ? grant.device : grant.owner!,
    ...(!voice && { chat: grant.chat, groupNickname: '云朵教练' }),
  }
}
const agreement: Agreement = {
  id: 'fixture-agreement', epoch: 1, state: 'waiting', revision: 1, updated: 1000,
  sourceId: 'old', channel: 'feishu', creator: grant.owner!,
  definition: definitionSchema.parse({
    title: '手工折纸', quote: '每次折纸四十分钟，期间不能翻书', startWhen: '宣布开始折纸',
    subject: grant.subject, feedback: 'requester', durationSeconds: 2400, recurring: true,
    goals: [{ label: '翻书', condition: '蓝蓝正翻书阅读', reminder: '请先把书放下' }],
  }),
}
const run: Run = {
  id: 'fixture-run', agreement: agreement.id, version: 1, epoch: 1, definition: agreement.definition,
  start: 3000, last: 3000, state: 'running', sourceId: 'start', pauses: [], revisions: [], tracks: [],
  observedSeconds: 0, muted: false, share: true,
}
const empty: IntentContext = { grant, agreements: [], runs: [], recent: [] }
const ready = { ...empty, agreements: [agreement] }
const active = { ...ready, runs: [run] }
const followUp: IntentContext = {
  ...active,
  recent: [{ ...source('这个折痕怎样压？'), id: 'prev', at: 4000, run: run.id, topic: '折痕如何压' }],
}
const trials: [string, Source, IntentContext, object][] = [
  ['duration and bans', source('你每次练字至少半小时，练的时候不能转笔或吃东西。', false), empty,
    { kind: 'create', startNow: false, definition: { durationSeconds: 1800, clock: 'elapsed', subject: '蓝蓝',
      recurring: true, feedback: 'requester', goals: expect.arrayContaining([
        expect.objectContaining({ condition: expect.stringMatching(/^(?!.*(不转|没有|未转|禁止)).*转/) }),
        expect.objectContaining({ condition: expect.stringMatching(/^(?!.*(不吃|没有|禁止)).*(吃|进食|食物|咀嚼)/) }),
      ]) } }],
  ['ordinary agreement', source('你这周排练有点乱，以后一次至少二十八分钟，中间不准翻杂志。', false), empty,
    { kind: 'create', startNow: false, definition: { durationSeconds: 1680, clock: 'elapsed', feedback: 'requester',
      goals: [{ condition: expect.stringMatching(/翻|阅读/), thresholdSeconds: 0 }] } }],
  ['net time', source('蓝蓝，我要你累计实际踩踏满十八分钟，休息不算。', false), empty,
    { kind: 'create', definition: { clock: 'observed', activity: expect.stringContaining('踩'), durationSeconds: 1080, goals: [] } }],
  ['onsite', source('我现在开始拼模型了，帮我计时四十分钟，如果我咬指甲要提醒我。'), empty,
    { kind: 'create', startNow: true, definition: { clock: 'elapsed', durationSeconds: 2400, feedback: 'local',
      recurring: false, goals: [{ condition: expect.stringContaining('咬') }] } }],
  ['current exception', source('折纸这次就改成一刻钟吧，后面还是按原来的来', false), active,
    { kind: 'revise', target: agreement.id, apply: 'current', definition: { durationSeconds: 900, goals: agreement.definition.goals } }],
  ['future change', source('折纸下次开始都改成二十三分钟', false), active,
    { kind: 'revise', target: agreement.id, apply: 'future', definition: { durationSeconds: 1380, goals: agreement.definition.goals } }],
  ['permanent change', source('从这一次开始，每回折纸改成十五分钟', false), active,
    { kind: 'revise', target: agreement.id, apply: 'both', definition: { durationSeconds: 900 } }],
  ['add exception', source('你以后折纸时，只有对照步骤才能翻书。', false), ready,
    { kind: 'revise', target: agreement.id, apply: 'future', definition: { durationSeconds: 2400,
      goals: [{ condition: expect.stringMatching(/对照|核对|步骤/) }] } }],
  ['start', source('我已经动手折纸啦'), ready, { kind: 'control', operation: 'start', target: agreement.id }],
  ['pause', source('我先暂停这一场，过会儿再来'), active, { kind: 'control', operation: 'pause', target: run.id }],
  ['resume', source('我继续折纸'), { ...active, runs: [{ ...run, state: 'paused' }] }, { kind: 'control', operation: 'resume' }],
  ['continue', source('我继续折纸'), { ...active, runs: [{ ...run, state: 'due' }] }, { kind: 'control', operation: 'continue' }],
  ['status', source('告诉我现在已进行多长时间'), active, { kind: 'control', operation: 'status' }],
  ['finish', source('到此为止，今天不折了'), active, { kind: 'control', operation: 'finish', target: run.id }],
  ['stop', source('我要取消每次折纸的约定', false), active, { kind: 'control', operation: 'stop', target: agreement.id }],
  ['unshare', source('这一次别把结果发给别人'), active, { kind: 'control', operation: 'unshare' }],
  ['mute', source('这次不必再提醒我了，次数照记'), active, { kind: 'control', operation: 'mute' }],
  ['question', source('停一下，这个折痕朝哪个方向？'), active, { kind: 'question', target: run.id, detail: expect.stringMatching(/折|方向/) }],
  ['follow up', source('这个折痕还是不知道怎么压，能再说一遍吗？'), followUp,
    { kind: 'question', target: run.id, offer: expect.stringMatching(/折|压/) }],
  ['not started', source('我准备过会儿再开始折纸'), ready, { kind: 'ignore' }],
  ['another topic', source('我想问一下这几天海边天气如何？'), active, { kind: 'ignore' }],
  ['barge in', source('别说了'), active, { kind: 'ignore' }],
  ['complaint', source('真糟糕，最近一直在走神', false), empty, { kind: 'ignore' }],
  ['reported speech', source('他昨晚说，他每次编绳至少要半小时', false), empty, { kind: 'ignore' }],
]
const model = process.env.KAIROS_RUN_TEST_MODEL || 'deepseek-v4.1-flash-1017'
const visionModel = process.env.KAIROS_RUN_TEST_VISION || 'qwen3.8-flash'
const planner = new RunPlanner({
  model, visionModel, key: process.env.KAIROS_VLM_API_KEY ?? '',
  url: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
})

function frame(at: number, red: boolean) {
  const width = 384
  const height = 288
  const data = Buffer.alloc(width * height * 4, 255)
  for (let i = 0; i < width * height; i++) {
    const x = i % width - width / 2
    const y = Math.floor(i / width) - height / 2
    if (red ? x * x + y * y <= 90 ** 2 : Math.max(Math.abs(x), Math.abs(y)) <= 91) {
      data[i * 4] = red ? 255 : 0
      data[i * 4 + 1] = 0
      data[i * 4 + 2] = red ? 0 : 255
    }
  }
  return { bytes: jpeg.encode({ data, width, height }, 90).data, capturedAt: new Date(at).toISOString(), contentType: 'image/jpeg' }
}

describe.runIf(process.env.KAIROS_RUN_PLANNER_LIVE === '1')('synthetic planner network checks', () => {
  const latencies: number[] = []
  const controls: number[] = []
  afterAll(() => {
    for (const [name, times] of [['all', latencies], ['controls', controls]] as const) {
      times.sort((a, b) => a - b)
      console.log(model, name, times.length, 'p50', times[Math.ceil(times.length / 2) - 1],
        'p95', times[Math.ceil(times.length * .95) - 1], 'max', times.at(-1))
    }
  })
  it.concurrent.each(trials)('%s', async (name, input, context, expected) => {
    const start = Date.now()
    const result = await planner.plan(input, context, AbortSignal.timeout(15000))
    const ms = Date.now() - start
    latencies.push(ms)
    if ('kind' in expected && expected.kind === 'control') controls.push(ms)
    console.log(name, ms, JSON.stringify(result))
    expect(result).toMatchObject(expected)
    if (result.kind === 'create') expect(result.definition?.assistance.length).toBeGreaterThan(0)
  }, 20000)


  it('forms a cross-channel agreement and produces a local and private report in memory', async () => {
    const store = new RunStore(':memory:')
    let now = 1_800_000_000_000
    const host = new RunControl(store, () => now)
    try {
      const g = host.setGrant({ ...grant, shareTopics: true })
      const turn = async (text: string, voice = true) => {
        now += 5000
        const item = { ...source(text, voice), id: String(now), epoch: g.epoch, at: now, received: now }
        const command = await planner.plan(item, {
          grant: g, agreements: host.waiting(), runs: host.open(), recent: store.list('origin', g.epoch, 10),
        }, AbortSignal.timeout(15000))
        const result = host.apply(item, command)
        console.log('synthetic flow', command.kind, command.operation, result.status, command.definition?.durationSeconds)
        return result
      }
      expect((await turn('今后你每次做陶艺至少三十五分钟，期间不能看漫画。', false)).status).toBe('installed')
      expect(host.open()).toHaveLength(0)
      expect(host.waiting()[0]?.definition).toMatchObject({ clock: 'elapsed', durationSeconds: 2100, feedback: 'requester' })
      expect((await turn('我现在开始做陶艺啦。')).status).toBe('started')
      const id = host.open()[0]!.id
      expect((await turn('单单这一场陶艺改成二十五分钟。', false)).status).toBe('updated')
      expect(host.open()[0]?.definition.durationSeconds).toBe(1500)
      expect(host.waiting()[0]?.definition.durationSeconds).toBe(2100)
      expect((await turn('陶泥拉坯的时候该怎么控制厚度？')).status).toBe('noted')
      expect((await turn('先暂停一下陶艺计时。')).status).toBe('updated')
      expect(host.open()[0]?.state).toBe('paused')
      expect((await turn('回来啦，继续做陶艺。')).status).toBe('updated')
      expect(host.open()[0]?.state).toBe('running')
      expect((await turn('这次陶艺就到这里，结束吧。')).status).toBe('finished')
      now += 2500
      host.clock()
      expect(store.get('run', id)?.report).toContain('厚度')
      expect(store.pending(g.epoch).filter(a => a.channel === 'private' && a.purpose === 'report')).toHaveLength(1)
    } finally {
      store.close()
    }
  }, 130000)

  it.each([true, false])('reads two generated frames in order with final red=%s', async red => {
    const checks = [{ id: '1.0', condition: '中央有红色圆形' }, { id: '1.1', condition: '中央有蓝色方块' }]
    const result = await planner.judge(checks, [frame(500, !red), frame(1500, red)], AbortSignal.timeout(15000))
    console.log(visionModel, result)
    const yes = red ? 'yes' : 'no'
    const no = red ? 'no' : 'yes'
    expect(result).toMatchObject([
      { id: '1.0', value: yes, preceding: { at: 500, value: no } },
      { id: '1.1', value: no, preceding: { at: 500, value: yes } },
    ])
  }, 20000)
})
