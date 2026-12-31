import { randomUUID } from 'node:crypto'
import { planSchema, trusted, type Plan, type Source } from './agreements.ts'
import type { HouseholdRouter } from './household-router.ts'
import { prepareIntent, type IntentContext } from './run-plan.ts'

/** DSH decides intent. Only the caller can apply the resulting plan to RunControl. */
export class RunIntent {
  constructor(private readonly router: Pick<HouseholdRouter, 'submit'>, private readonly policy?: string) {}

  async plan(s: Source, ctx: IntentContext, signal: AbortSignal): Promise<Plan> {
    signal.throwIfAborted()
    const prepared = prepareIntent(s, ctx, this.policy)
    if (!prepared) return planSchema.parse({ kind: 'ignore' })
    const result = Promise.withResolvers<Plan>()
    const valid = () => !signal.aborted && trusted(ctx.grant, s) && (ctx.valid?.() ?? true)
    let candidate: Plan | undefined
    void this.router.submit({
      id: randomUUID(), signal, valid, instructions: prepared.prompt, packet: () => prepared.input,
      handle: (value: unknown) => { candidate = prepared.resolve(value) },
      finish: reason => {
        try {
          if (reason === 'done' && candidate && valid()) return result.resolve(candidate)
        } catch { /* a stale context is never actionable */ }
        result.reject(signal.reason ?? new Error('活动意图判断未完成或已失效'))
      },
    }).catch(result.reject)
    return result.promise
  }
}
