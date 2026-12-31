import { afterEach, describe, expect, it, vi } from 'vitest'
import { HarnessVision, judgeFrames, VISION_UNAVAILABLE } from '../src/harness-vision.ts'
import { RunVision, type VisionEpisode } from '../src/run-vision.ts'
import type { Reading } from '../src/run-control.ts'
import type { ToolContext } from '../src/contracts.ts'
import { base, definition, setup } from './run-fixture.ts'

const checks = [{ id: '0:1.0', condition: '白板入镜' }]
const hit = { id: checks[0]!.id, value: 'yes', reason: '看见白板' } as const
const result = { items: [{ ...hit, previous: 'no' }] }
const frame = (at: number) => ({ bytes: Buffer.from('synthetic' + at), contentType: 'image/jpeg',
  deviceId: 'board', capturedAt: new Date(at).toISOString() })
const frames = [frame(base), frame(base + 500)]
const signal = new AbortController().signal

type Native = Awaited<ReturnType<NonNullable<ConstructorParameters<typeof HarnessVision>[2]>>>
type Dependencies = ConstructorParameters<Native['DeepSeekAdapter']>[0]
type Ref = Parameters<ReturnType<Dependencies['resolveAttachments']>['readImageRequest']>[0]
type Request = { messages: { role: string; content: ({ type: 'image'; attachment: Ref } | { type: 'text'; text: string })[] }[]
  provider: string; model: string; signal: AbortSignal }
const target = { width: 16, height: 16, maxBytes: 256 }

function mockSdk(options: { reject?: boolean; abort?: AbortController; textOnly?: boolean; finish?: string; account?: boolean } = {}) {
  const calls: Request[] = []
  const stores: ReturnType<Dependencies['resolveAttachments']>[] = []
  const data: Uint8Array[] = []
  const saveImage = vi.fn()
  const auth = vi.fn()
  const resolveModelInfo = vi.fn(async () => ({ inputModalities: options.textOnly ? ['text'] : ['image', 'text'] }))
  const services = { llm: { resolveModelInfo }, attachments: { saveImage,
    imageLimits: { maxImagesPerMessage: 3, maxMessageImageBytes: 256, mediaTypes: ['image/jpeg'] } } }
  const ctx = { get: (key: keyof typeof services) => services[key] } as unknown as ToolContext
  const sdk: Native = {
    resolveAdapterOptions: () => ({ baseURL: 'https://example.invalid/' }),
    getOrCreateAnonymousUserId: () => 'mock',
    resolveDeepSeekAccountToken: vi.fn(async () => options.account ? 'test' : undefined),
    requestImageVariantId: ref => ref.attachmentId,
    prepareImageFile: vi.fn(async ({ data, mediaType }) => ({ data, ref: { attachmentId: 'test-' + data.at(-3),
      bytes: data.byteLength, width: 16, height: 16, mediaType } })),
    DeepSeekAdapter: class {
      constructor(readonly deps: Dependencies) {}
      async *stream(input: object) {
        const request = input as Request
        calls.push(request)
        const store = this.deps.resolveAttachments()
        stores.push(store)
        for (const part of request.messages[0]!.content) {
          if (part.type !== 'image') continue
          const image = await store.readImageRequest(part.attachment, target, request.signal) as { data: Uint8Array }
          data.push(image.data)
        }
        auth(await this.deps.resolveAuth())
        // Mirror the adapter's Files admission before its bounded inline fallback.
        await expect(this.deps.resolveFiles().ensureUploaded()).rejects.toThrow('只允许内联')
        if (options.reject) throw new Error('declined')
        yield { type: 'text-delta', text: '```json\n' }
        yield { type: 'text-delta', text: JSON.stringify(result) + '\n```' }
        options.abort?.abort()
        yield { type: 'finish', reason: { kind: options.finish ?? 'stop' } }
      }
    },
  }
  return { observer: new HarnessVision(ctx, undefined, async () => sdk), calls, stores, saveImage, data, sdk, resolveModelInfo, auth }
}

describe('one-shot Harness observation', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each([true, false])('only passes this batch to the native adapter, account route %s', async account => {
    vi.stubEnv('DEEPSEEK_API_KEY', ' fixture ')
    const h = mockSdk({ account })
    expect(await h.observer.judge(checks, frames, signal)).toEqual([{ ...hit, preceding: { at: base, value: 'no' } }])
    expect(await h.observer.judge(checks, [frames[1]!], signal)).toEqual([hit])
    expect(h.calls).toHaveLength(2)
    expect(h.saveImage).not.toHaveBeenCalled()
    expect(h.data).toEqual([frames[0]!.bytes, frames[1]!.bytes, frames[1]!.bytes])
    expect(h.auth).toHaveBeenCalledTimes(2)
    expect(h.auth).toHaveBeenCalledWith({ headers: account ? { 'x-dsh-auth-token': 'test' } : { 'x-api-key': 'fixture' } })
    expect(h.stores[0]).not.toBe(h.stores[1])
    for (const [index, call] of h.calls.entries()) {
      expect(call).toMatchObject({ model: 'deepseek-flash', provider: account ? 'deepseek-account' : 'deepseek-official',
        maxTokens: 220, reasoningEffort: 'off' })
      expect(call).not.toHaveProperty('sessionId')
      expect(call).not.toHaveProperty('tools')
      expect(call.messages).toHaveLength(1)
      const message = call.messages[0]!
      expect(message.role).toBe('user')
      expect(message.content[0]).toEqual({ type: 'text', text: JSON.stringify(checks) })
      expect(message.content).toHaveLength(3 - index)
      expect(JSON.stringify(message)).not.toContain('synthetic')
      const image = message.content[1]!
      if (image.type !== 'image') throw new Error('missing image')
      await expect(h.stores[index]!.readImageRequest(image.attachment, target, signal)).rejects.toThrow('临时画面无效')
    }
  })

  it.each(['reject', 'abort', 'incomplete', 'textOnly', 'missingKey'])('marks unavailable evidence unknown and releases bytes on %s', async mode => {
    vi.stubEnv('DEEPSEEK_API_KEY', mode === 'missingKey' ? undefined : 'fixture')
    const controller = new AbortController()
    const h = mockSdk({ reject: mode === 'reject', abort: mode === 'abort' ? controller : undefined,
      finish: mode === 'incomplete' ? 'length' : undefined, textOnly: mode === 'textOnly' })
    expect(await h.observer.judge(checks, frames, controller.signal)).toEqual([
      { id: hit.id, value: 'unknown', reason: VISION_UNAVAILABLE },
    ])
    if (mode === 'textOnly') expect(h.sdk.prepareImageFile).not.toHaveBeenCalled()
    if (mode === 'missingKey') expect(h.auth).not.toHaveBeenCalled()
    expect(h.saveImage).not.toHaveBeenCalled()
    for (const store of h.stores) {
      const image = h.calls[0]!.messages[0]!.content[1]!
      if (image.type !== 'image') throw new Error('missing image')
      await expect(store.readImageRequest(image.attachment, target, signal)).rejects.toThrow('临时画面无效')
    }
  })

  it('skips invalid frames and never turns missing, duplicate or malformed votes into evidence', async () => {
    const infer = vi.fn(async () => result)
    for (const invalid of [[], [...frames].reverse(), [...frames, frame(base + 1500)]]) {
      expect(await judgeFrames(checks, invalid, signal, infer)).toMatchObject([{ value: 'unknown' }])
    }
    expect(infer).not.toHaveBeenCalled()
    for (const items of [[], [hit, hit], [{ ...hit, id: 'foreign' }], [{ ...hit, reason: 'x'.repeat(121) }]]) {
      expect(await judgeFrames(checks, frames, signal, async () => ({ items }))).toMatchObject([{ value: 'unknown' }])
    }
    expect(await new HarnessVision(undefined).judge(checks, frames, signal)).toMatchObject([{ value: 'unknown' }])
  })
})

const health = { deviceId: 'board', connected: true, autonomous: true, observationEpoch: '1' }
const drain = () => new Promise<void>(resolve => setImmediate(resolve))
describe('confirmed observation events', () => {
  it('starts the visibility gap clock at the first observation attempt, not the earlier voice request', async () => {
    const h = setup()
    const run = h.start()
    h.advance(15_000)
    const vision = new RunVision(h.control, { judge: async () => [] }, '', async () => 'busy')
    await vision.tick(health)
    expect(h.actions(run)).toEqual([])
    h.advance(12_001)
    await vision.tick(health)
    expect(h.actions(run)).toMatchObject([{ purpose: 'gap' }])
    vision.reset()
  })

  it.each([true, false])('sends the first threshold crossing once with original confirmation, notify=%s', async notify => {
    const h = setup()
    const d = definition()
    const run = h.start(definition({ goals: [{ ...d.goals[0]!, thresholdSeconds: 2, notify }] }))
    const start = h.now
    const events: VisionEpisode[] = []
    const archive = vi.fn()
    const judge = vi.fn(async (requested: typeof checks) => [{ ...hit, id: requested[0]!.id }])
    const vision = new RunVision(h.control, { judge }, '', async () => frame(h.now), archive, e => events.push(e))
    for (let step = 0; step < 7; ++step) {
      h.at(start + step * 500)
      await vision.tick(health)
      await drain()
      expect(events).toHaveLength(step < 4 ? 0 : 1)
    }
    expect(events[0]).toEqual({ runId: run, trackId: h.run(run).tracks[0]!.id, label: d.goals[0]!.label,
      reason: hit.reason, start, confirmedAt: start + 1000, frames: [frame(start + 1500), frame(start + 2000)] })
    expect(judge).toHaveBeenCalledTimes(4)
    expect(archive).toHaveBeenCalledTimes(4)
    expect(h.actions(run).some(a => a.purpose === 'reminder')).toBe(false)
    expect(h.run(run).tracks[0]!.episodes).toHaveLength(1)
    expect(JSON.stringify(h.run(run))).not.toContain('bytes')
    vision.reset()
  })

  it('orders out-of-order results, drops stale batches and suppresses callbacks after isolation', async () => {
    const h = setup()
    const run = h.start()
    const id = h.run(run).tracks[0]!.id
    const pending = Array.from({ length: 4 }, () => Promise.withResolvers<Reading[]>())
    let index = 0
    const event = vi.fn()
    const vision = new RunVision(h.control, { judge: async () => pending[index++]!.promise }, '', async () => frame(h.now), undefined, event)
    await vision.tick(health)
    h.advance(1000)
    await vision.tick(health)
    pending[1]!.resolve([{ ...hit, id: '0:' + id }])
    await drain()
    expect(h.store.measurements(run, id)).toEqual([])
    pending[0]!.resolve([{ ...hit, id: '0:' + id, value: 'no' }])
    await drain()
    expect(h.store.measurements(run, id).map(row => row.value)).toEqual(['no', 'yes'])
    h.advance(1000)
    await vision.tick(health)
    h.advance(8001)
    pending[2]!.resolve([{ ...hit, id: '0:' + id }])
    await drain()
    await vision.tick(health)
    await vision.tick({ ...health, observationIsolated: true })
    pending[3]!.resolve([{ ...hit, id: '0:' + id }])
    await drain()
    expect(h.store.measurements(run, id)).toHaveLength(2)
    expect(event).not.toHaveBeenCalled()
  })
})

it('keeps a 20-minute continuous scene to one decision despite 2,400 captures and a quiet Worker', async () => {
  const h = setup()
  const run = h.start()
  let requests = 0, archived = 0, largestBatch = 0
  const event = vi.fn()
  const vision = new RunVision(h.control, { judge: async (goals, frames) => {
    requests++
    largestBatch = Math.max(largestBatch, frames.length)
    return goals.map(({ id }) => ({ id, value: 'yes' as const, reason: '白板可见' }))
  } }, '', async () => frame(h.now), () => { archived++ }, event)
  for (let i = 0; i < 2400; i++) {
    await vision.tick(health)
    await drain()
    h.advance(500)
  }
  expect(requests).toBe(1200)
  expect(largestBatch).toBe(2)
  expect(archived).toBe(requests)
  expect(event).toHaveBeenCalledTimes(1)
  expect(h.run(run).tracks[0]!.episodes).toHaveLength(1)
  expect(h.actions(run)).toEqual([])
  const signal = event.mock.calls[0]![1] as AbortSignal
  vision.reset()
  expect(signal.aborted).toBe(true)
})
