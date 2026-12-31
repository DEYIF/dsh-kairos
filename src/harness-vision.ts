import { promptText } from './prompt-text.ts'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { Esp32MemoryFrame } from './esp32-kind.ts'
import type { Reading } from './run-control.ts'
import type { ToolContext } from './contracts.ts'

export const VISION_UNAVAILABLE = '画面判断超时或返回结果无效'
type Check = { id: string; condition: string }
const vote = z.enum(['yes', 'no', 'unknown'])
const verdict = z.object({ items: z.array(z.object({
  id: z.string(), value: vote, previous: vote.optional(), reason: z.string().max(120),
})) })

export async function judgeFrames(checks: readonly Check[], frames: readonly Esp32MemoryFrame[], signal: AbortSignal,
  infer: (system: string, maxTokens: number) => Promise<unknown>): Promise<Reading[]> {
  const unknown = (reason: string) => checks.map(({ id }): Reading => ({ id, value: 'unknown', reason }))
  if (!checks.length) return []
  if (!frames.length || frames.length > 2 || frames.some((f, i) => !f.bytes.length || !Number.isFinite(Date.parse(f.capturedAt)) ||
    (i > 0 && Date.parse(f.capturedAt) <= Date.parse(frames[i - 1]!.capturedAt)))) return unknown('画面缺失或时间顺序不明')
  try {
    signal.throwIfAborted()
    const raw = await infer(promptText('vision'), Math.min(1800, 120 + 100 * checks.length))
    signal.throwIfAborted()
    const result = verdict.parse(Array.isArray(raw) && raw.length === 1 ? raw[0] : raw)
    return checks.map(({ id }): Reading => {
      const found = result.items.filter(i => i.id === id)
      if (found.length !== 1) return { id, value: 'unknown', reason: '条目不匹配' }
      const { value, reason, previous } = found[0]!
      return { id, value, reason, ...(previous && frames.length === 2 ?
        { preceding: { at: Date.parse(frames[0]!.capturedAt), value: previous } } : {}) }
    })
  } catch { return unknown(VISION_UNAVAILABLE) }
}

// Public DSH Host modules are supplied by the running desktop app. Keep this
// surface local so a missing/older Host disables perception, not voice or Home.
type Ref = { attachmentId: string; mediaType: string; bytes: number; width: number; height: number }
type Image = { ref: Ref; data: Uint8Array }
type Target = { width: number; height: number; maxBytes: number }
type Chunk = { type: string; text?: string; reason?: { kind: string } }
type Limits = { maxImagesPerMessage: number; maxMessageImageBytes: number; mediaTypes: readonly string[] }
interface VisionHost extends ToolContext {
  get(key: 'llm'): { resolveModelInfo(provider: string, model: string, signal: AbortSignal): Promise<{ inputModalities: string[] }> }
  get(key: 'attachments'): { imageLimits: Limits }
}
interface VisionSdk {
  prepareImageFile(input: { data: Uint8Array; mediaType: string }, limits: Limits,
    policy: { maxPixels: number; maxDimension: number; maxBytes: number }): Promise<Image>
  requestImageVariantId(ref: Ref, target: Target): string
  getOrCreateAnonymousUserId(): string
  resolveAdapterOptions(config: object): { baseURL: string }
  resolveDeepSeekAccountToken(ctx: ToolContext, endpoint: string): Promise<string | undefined>
  DeepSeekAdapter: new (deps: {
    options(): object
    resolveAuth(): Promise<{ headers: Record<string, string> }>
    resolveUserId(): string
    resolveAttachments(): { readImageRequest(ref: Ref, target: Target, signal: AbortSignal): Promise<object> }
    resolveFiles(): { ensureUploaded(): Promise<never> }
    prepareExtensions(): Promise<{ fields: object; accept(): Promise<void> }>
  }) => { stream(request: object): AsyncIterable<Chunk> }
}

let modules: Promise<VisionSdk> | undefined
function hostSdk() {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const host = createRequire(resources ? join(resources, 'app.asar', 'dsh', 'package.json') : process.argv[1] ?? import.meta.url)
  const load = (name: string) => import(pathToFileURL(host.resolve('@deepseek-ai/dsh-' + name)).href)
  return modules ??= Promise.all([load('llm-deepseek'), load('attachment-local'), load('anonymous-user-id')])
    .then(([provider, image, identity]) => ({ ...provider, ...image, ...identity } as VisionSdk))
}

export class HarnessVision {
  constructor(private readonly ctx: ToolContext | undefined, private readonly model = 'deepseek-flash',
    private readonly sdk: () => Promise<VisionSdk> = hostSdk) {}

  judge(checks: readonly Check[], frames: readonly Esp32MemoryFrame[], signal: AbortSignal) {
    return judgeFrames(checks, frames, signal, (system, maxTokens) =>
      this.infer(checks, frames, signal, system, maxTokens))
  }

  studyInterpret(task: 'intent', text: string, signal: AbortSignal) {
    return this.infer([{ id: task, condition: text }], [], signal, promptText('study#' + task), 220)
  }

  async inspect(question: string, frame: Esp32MemoryFrame, signal: AbortSignal): Promise<{ ok: boolean; observation?: string }> {
    const readings = await this.judge([{ id: 'inspect', condition: question }], [frame], signal)
    const hit = readings.find(r => r.id === 'inspect')
    if (!hit || hit.reason === VISION_UNAVAILABLE) return { ok: false }
    return { ok: true, observation: hit.reason || hit.value }
  }

  private async infer(checks: readonly Check[], frames: readonly Esp32MemoryFrame[], signal: AbortSignal,
    system: string, maxTokens: number) {
    const ctx = this.ctx as VisionHost | undefined
    if (!ctx?.get) throw new Error('DSH Host 不可用')
    const limits = ctx.get('attachments').imageLimits
    if (!limits.mediaTypes.includes('image/jpeg') || frames.some(f => f.contentType !== 'image/jpeg') ||
      frames.length > limits.maxImagesPerMessage || frames.reduce((n, f) => n + f.bytes.length, 0) > limits.maxMessageImageBytes)
      throw new Error('画面不符合 DSH 输入限制')
    const sdk = await this.sdk()
    signal.throwIfAborted()
    const options = sdk.resolveAdapterOptions({ thinking: 'disabled' })
    const account = await sdk.resolveDeepSeekAccountToken(ctx, options.baseURL)
    const provider = account ? 'deepseek-account' : 'deepseek-official'
    const info = await ctx.get('llm').resolveModelInfo(provider, this.model, signal)
    if (!info.inputModalities.includes('image')) throw new Error('当前模型不支持画面')
    signal.throwIfAborted()

    // prepareImageFile decodes and normalizes in memory. Never commit the
    // result to DSH's durable attachment store or share a map across requests.
    const images = new Map<string, Image>()
    const clear = () => images.clear()
    signal.addEventListener('abort', clear, { once: true })
    try {
      const content: ({ type: 'text'; text: string } | { type: 'image'; attachment: Ref })[] = [
        { type: 'text', text: JSON.stringify(checks) },
      ]
      for (const frame of frames) {
        const image = await sdk.prepareImageFile({ data: frame.bytes, mediaType: frame.contentType }, limits,
          { maxPixels: 1280 * 1024, maxDimension: 1280, maxBytes: 2 * 1024 * 1024 })
        signal.throwIfAborted()
        images.set(image.ref.attachmentId, image)
        content.push({ type: 'image', attachment: image.ref })
      }
      const adapter = new sdk.DeepSeekAdapter({
        options: () => options,
        resolveAuth: async () => {
          const value = account ?? process.env.DEEPSEEK_API_KEY?.trim()
          if (!value) throw new Error('DSH 模型不可用')
          return { headers: { [account ? 'x-dsh-auth-token' : 'x-api-key']: value } }
        },
        resolveUserId: () => sdk.getOrCreateAnonymousUserId(),
        resolveAttachments: () => ({
          async readImageRequest(ref, target, requestSignal) {
            requestSignal.throwIfAborted()
            const image = images.get(ref.attachmentId)
            if (!image || ref.bytes > target.maxBytes || ref.width > target.width || ref.height > target.height)
              throw new Error('临时画面无效')
            return { ...ref, attachment: ref, data: image.data, variantId: sdk.requestImageVariantId(ref, target),
              depth: 'uchar', space: 'srgb', hasAlpha: false }
          },
        }),
        // The official adapter uses its size-checked inline path when the
        // Files store declines an upload. No remote file IDs or local index.
        resolveFiles: () => ({ async ensureUploaded() { throw new Error('临时画面只允许内联') } }),
        prepareExtensions: async () => ({ fields: {}, async accept() {} }),
      })
      let text = ''
      const chunks = adapter.stream({ provider, model: this.model, system, signal, temperature: 0,
        reasoningEffort: 'off', maxTokens, messages: [{ role: 'user', content }] })
      for await (const chunk of chunks) {
        signal.throwIfAborted()
        if (chunk.type === 'text-delta') text += chunk.text ?? ''
        if (text.length > 32_768 || chunk.type === 'tool-call-delta') break
        if (chunk.type === 'finish') {
          if (chunk.reason?.kind !== 'stop') break
          return JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) as unknown
        }
      }
      throw new Error(VISION_UNAVAILABLE)
    } finally {
      clear()
      signal.removeEventListener('abort', clear)
    }
  }
}
