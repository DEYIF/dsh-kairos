import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { HouseholdRouter } from '../household-router.ts'
import { promptText } from '../prompt-text.ts'
import { neutralOpening } from './settings.ts'

const line = z.string().trim().min(1).max(100)
export const styleDecision = z.strictObject({
  id: z.string().uuid(),
  patch: z.strictObject({
    name: z.string().trim().max(10),
    tone: line, humor: line, depth: line, order: line,
    example: line.describe(promptText('household-tools#style-example')),
    welcome: z.array(z.string().trim().min(1).max(45)).length(3)
      .refine(lines => new Set(lines).size === 3)
      .describe(promptText('household-tools#style-welcome')),
    summary: line,
  }).partial().refine(p => !p.welcome || p.welcome.some(neutralOpening) ||
    Object.keys(p).some(key => key !== 'welcome' && key !== 'summary')),
})

/** Only a completed, private master turn can propose a draft. Applying it belongs to Home. */
export async function requestStudyStyle(
  router: HouseholdRouter, { current, request }: { current: string; request: string },
  signal: AbortSignal, valid: () => boolean,
): Promise<unknown> {
  // Leave room for Home's 25-second HTTP deadline, including time waiting for the master.
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  deadline.throwIfAborted()
  const authorized = () => !deadline.aborted && valid()
  const result = Promise.withResolvers<unknown>()
  let candidate: unknown
  void router.submit({
    id: randomUUID(), tool: 'kairos_study_style', signal: deadline, valid: authorized,
    instructions: promptText('household-tools#style-edit'), packet: () => ({ current, request }),
    handle: (patch: unknown) => { candidate = patch },
    finish: reason => {
      try {
        if (reason === 'done' && candidate && authorized()) return result.resolve(candidate)
      } catch { /* the service or its grant may have been removed */ }
      result.reject(deadline.reason ?? new Error('伴学改稿未完成或已失效'))
    },
  }).catch(result.reject)
  return result.promise
}
