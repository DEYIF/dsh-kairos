import { afterEach, expect, test, vi } from 'vitest'
import { RunControl, type Reading } from '../src/run-control.ts'
import { RunStore } from '../src/run-store.ts'
import { RunVision } from '../src/run-vision.ts'
import { StudyService } from '../src/study/service.ts'
import { maxAge, type Device, type Frame } from '../src/study/model.ts'
import { studyChecks } from '../src/study/vision.ts'

const cleanup: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).reverse()) close()
})
const drain = () => new Promise<void>(resolve => setImmediate(resolve))
const base = 1800000000000

async function desk() {
  let now = base
  const store = new RunStore(':memory:')
  const control = new RunControl(store, () => now)
  const { epoch } = control.setGrant({ device: 'desk', active: true, observe: true, share: true, shareTopics: true, chat: '*' })
  const health: Device = { deviceId: 'desk', connected: true, standalone: false, autonomous: true, observationEpoch: 'desk-session' }
  const host = () => new StudyService(control, { health: () => health, withdraw: vi.fn() })
  let service = host()
  cleanup.push(() => { service.close(); store.close() })
  await service.home(epoch, '最近孩子写作业总玩手机')
  service.tick()
  const set = (ms: number) => { now = base + ms }
  const frame = (ms: number, seat: Frame['seat'], delay = 0) => {
    set(ms + delay)
    service.observe(service.observation()!.key, base + ms, { seat, phone: 'no', posture: 'no', idle: 'no', reason: '近侧桌面' })
    service.tick()
  }
  function restart(ms: number) {
    set(ms)
    service.close()
    service = host()
    service.tick()
  }
  function camera(judge: ConstructorParameters<typeof RunVision>[1]['judge']) {
    const vision = new RunVision(control, { judge }, '', async () => ({
      deviceId: 'desk', contentType: 'image/jpeg', bytes: Buffer.from('fixture'), capturedAt: new Date(now).toISOString(),
    }), undefined, undefined, service)
    cleanup.push(() => vision.reset())
    return async (ms: number) => {
      set(ms)
      await vision.tick(health)
      await drain()
      service.tick()
    }
  }
  return { get service() { return service }, set, frame, restart, camera, store, epoch }
}

test('P03 / X02 / X03桌面机位可用手臂判在场，遮挡不离座，空桌暂停、回座续场、持续离座结算', async () => {
  const prompt = studyChecks([])[0]!.condition
  expect(prompt).toContain('手、前臂')
  expect(prompt).toContain('无需看见空椅')
  expect(prompt).toMatch(/题卡遮镜头.*unknown/)
  const f = await desk()
  let seat: Frame['seat'] = 'yes'
  const batchSizes: number[] = []
  const tick = f.camera(async (checks, frames) => {
    batchSizes.push(frames.length)
    return checks.map(c => ({
      id: c.id, value: c.id === 'study:seat' ? seat : 'no',
      reason: seat === 'yes' ? '仅前臂贴近桌沿' : seat === 'no' ? '近侧桌面清晰无人' : '题卡挡住操作区',
    }))
  })
  for (let i = 0; i < 3; i++) await tick(i * 1000)
  expect(f.service.live()).toBeUndefined()
  expect(f.service.view()).toMatchObject({ continuousMs: 2000, viewReason: '仅前臂贴近桌沿' })
  expect(JSON.stringify(f.service.status())).not.toContain('仅前臂贴近桌沿')
  seat = 'no'
  await tick(3000)
  seat = 'yes'
  for (let i = 4; i <= 7; i++) await tick(i * 1000)
  const run = f.service.live()!
  expect(run.start).toBe(base + 7000)
  seat = 'unknown'
  for (let i = 8; i < 20; i++) {
    await tick(i * 1000)
    expect(f.service.status().unclear).toBe(i >= 13)
  }
  seat = 'no'
  for (let i = 20; i < 23; i++) await tick(i * 1000)
  seat = 'yes'
  await tick(23000)
  expect(f.service.live()).toMatchObject({ id: run.id, leaves: 0, pauses: [] })
  seat = 'no'
  for (let i = 24; i < 32; i++) await tick(i * 1000)
  expect(f.service.status()).toMatchObject({ pause: 'away', continuousMs: 7000, left: 3000 })
  seat = 'yes'
  for (let i = 32; i <= 35; i++) {
    await tick(i * 1000)
    expect(f.service.live()?.id).toBe(run.id)
    expect(f.service.status().left).toBeUndefined()
    expect(f.service.live()?.pause).toBe(i < 35 ? 'away' : undefined)
  }
  seat = 'no'
  for (let i = 36; i <= 46; i++) await tick(i * 1000)
  expect(f.service.live()).toBeUndefined()
  expect(f.store.get('study_run', run.id)).toMatchObject({ end: base + 46000, leaves: 2 })
  expect(batchSizes[6]).toBe(1)
  expect(batchSizes[9]).toBe(2)
  expect(batchSizes[30]).toBe(1)
})

test('缺帧打断入座和离座，连续看不清的提示不被稀疏采样或长时间缺帧重置', async () => {
  const f = await desk()
  for (const ms of [0, 1000, 2000, 4000, 5000, 6000]) f.frame(ms, 'yes', 250)
  expect(f.service.live()).toBeUndefined()
  expect(f.service.status()).toMatchObject({ continuousMs: 2000, latency: 250 })
  f.frame(7000, 'yes', 250)
  for (const ms of [8000, 9000, 10000, 12000]) f.frame(ms, 'no')
  expect(f.service.live()).toMatchObject({ leaves: 0, pauses: [] })
  for (const ms of [13000, 15000, 17000]) f.frame(ms, 'unknown')
  f.set(18000)
  f.service.tick()
  expect(f.service.status()).toMatchObject({ unclear: true, status: '看不清' })
  f.set(17000 + maxAge)
  f.service.tick()
  expect(f.service.current()?.unclearSince).toBe(base + 13000)
  expect(f.service.view().viewReason).toContain('未收到')
  expect(f.service.status().left).toBeUndefined()
  f.frame(23000, 'yes')
  expect(f.service.status()).toMatchObject({ unclear: false, continuousMs: 0 })
})

test('连续采集的判断即使每帧延迟 4.8 秒，也按采集时间暂停和结束，不用回调时钟补秒', async () => {
  const f = await desk()
  for (let i = 0; i <= 3; i++) f.frame(i * 1000, 'yes', 4800)
  const run = f.service.live()!
  for (let i = 4; i <= 14; i++) {
    f.set(i * 1000 + 4600)
    f.service.tick()
    expect(f.service.live()?.id).toBe(run.id)
    expect(f.service.status().unclear).toBe(false)
    f.frame(i * 1000, 'no', 4800)
    if (i === 7) expect(f.service.live()?.pause).toBe('away')
  }
  expect(f.store.get('study_run', run.id)).toMatchObject({
    start: base + 3000, end: base + 14000, pauses: [{ start: base + 7000, end: base + 14000 }],
  })
})

test('主机重启拒绝缓存画面，旧版家长结束留下的保护标志不阻止重新检测在场', async () => {
  const f = await desk()
  for (const ms of [0, 1000, 2000]) f.frame(ms, 'yes')
  const prior = f.service.observation()!.key
  f.restart(2500)
  expect(f.service.observation()!.key).not.toBe(prior)
  f.frame(2000, 'yes', 500)
  expect(f.service.status().evidence).toBeUndefined()
  for (const ms of [3000, 4000, 5000]) f.frame(ms, 'yes')
  expect(f.service.live()).toBeUndefined()
  f.frame(6000, 'yes')
  const run = f.service.live()!
  await f.service.command({ action: 'end', service: run.service, epoch: f.epoch, version: run.v, run: run.id })
  const legacy = { ...f.service.current()!, rearm: true }
  f.store.save('study',legacy)
  f.restart(6500)
  for (const ms of [7000, 8000, 9000]) f.frame(ms, 'yes')
  expect(f.service.status().status).toBe('等待入座')
  f.frame(10000, 'yes')
  expect(f.service.live()).toMatchObject({ start: base + 10000, method: 'auto' })
  expect(f.service.live()!.id).not.toBe(run.id)
})

test('推理未响应取消时按采集截止时间释放后续有序判断，迟到结果不改变场次', async () => {
  const f = await desk()
  const stuck = Promise.withResolvers<Reading[]>()
  const deadline = new AbortController()
  const timers = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  let first = true
  const tick = f.camera(async () => {
    if (first) {
      first = false
      return stuck.promise
    }
    return [{ id: 'study:seat', value: 'yes', reason: '能看到手' }]
  })
  for (const ms of [0, 1000, 2000, 3000, 4000]) await tick(ms)
  expect(timers).toHaveBeenNthCalledWith(1, maxAge)
  expect(f.service.live()).toBeUndefined()
  f.set(maxAge)
  deadline.abort()
  await drain()
  expect(f.service.live()?.start).toBe(base + 4000)
  stuck.resolve([{ id: 'study:seat', value: 'no', reason: '过期的空桌' }])
  await drain()
  expect(f.service.status()).toMatchObject({ evidence: 'yes', sample: base + 4000 })
})
