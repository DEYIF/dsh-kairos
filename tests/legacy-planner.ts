// Historical compatibility for synthetic inference benchmarks only. The Host never imports this file.
import { judgeFrames } from '../src/harness-vision.ts'
import { planSchema, type Source, type Plan } from '../src/agreements.ts'
import { prepareIntent, type IntentContext } from '../src/run-plan.ts'
import type { Esp32MemoryFrame } from '../src/esp32-kind.ts'

export type { IntentContext } from '../src/run-plan.ts'

type ChatContent = string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[]
export interface AgentConfig {
  url: string
  key: string
  model: string
  visionModel: string
  fetcher?: typeof fetch
  householdPolicy?: string
}

export class RunPlanner {
  constructor(private readonly options: AgentConfig) {}

  private async ask(model: string, system: string, content: ChatContent, signal: AbortSignal, max: number) {
    const c = this.options
    if (!c.key || !c.url || !model) throw new Error('未配置感知模型')
    const endpoint = c.url.replace(/\/+$/, '')
    const response = await (c.fetcher ?? fetch)(endpoint.endsWith('/chat/completions') ? endpoint : endpoint + '/chat/completions', {
      method: 'POST', signal,
      headers: { authorization: 'Bearer ' + c.key, 'content-type': 'application/json' },
      body: JSON.stringify({
        model, messages: [{ role: 'system', content: system }, { role: 'user', content }],
        enable_thinking: false, response_format: { type: 'json_object' }, temperature: 0, max_tokens: max,
      }),
    })
    if (!response.ok) throw new Error('模型 HTTP ' + response.status)
    const raw = await response.json() as { choices?: { message?: { content?: string } }[] }
    const value = raw.choices?.[0]?.message?.content?.trim()
    if (!value) throw new Error('模型未返回结果')
    try { return JSON.parse(value.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) as unknown }
    catch { throw new Error('模型输出格式不完整') }
  }

  async plan(s: Source, ctx: IntentContext, signal: AbortSignal): Promise<Plan> {
    const prepared = prepareIntent(s, ctx, this.options.householdPolicy)
    if (!prepared) return planSchema.parse({ kind: 'ignore' })
    return prepared.resolve(await this.ask(this.options.model, prepared.prompt, JSON.stringify(prepared.input), signal, 2200))
  }

  async judge(checks: { id: string; condition: string }[], frames: Esp32MemoryFrame[], signal: AbortSignal) {
    return judgeFrames(checks, frames, signal, (system, maxTokens) => this.ask(this.options.visionModel, system, [
      { type: 'text', text: JSON.stringify(checks) },
      ...frames.map(f => ({ type: 'image_url' as const, image_url: { url: 'data:image/jpeg;base64,' + f.bytes.toString('base64') } })),
    ], signal, maxTokens))
  }
}
