import { createHash } from 'node:crypto'
import { promptText } from './prompt-text.ts'
import type { KeyValueState } from './data.ts'
import type { ObserveInput, TargetRef } from './memo-rsi-client.ts'
import type { ObservationSchedule } from './observation-schedule.ts'
import { actionPrefix, factPrefix, type ServiceAction } from './service-delivery.ts'
import { redact, timeline } from './service-timeline.ts'

// A small closed grammar. Save only operations that actually completed and were
// adopted. Neither authorisations nor Worker input/output belong in this cache.
const operations = ['collect', 'coverage', 'request', 'ticket', 'artifact', 'register', 'outbox'] as const
type Operation = typeof operations[number]
const cache = 'kairos-workflow:adopted-report'
const signature = createHash('sha256').update(JSON.stringify(operations)).digest('hex').slice(0, 24)
type Recipe = { id: string, steps: Operation[] }

export interface ReportRun {
  recipe: Recipe
  reused: boolean
  executed: Operation[]
  sources: string[]
  missing: number
  triggerId?: string
  requestedAt?: string
}

function valid(recipe?: Recipe) {
  return recipe?.id === signature && JSON.stringify(recipe.steps) === JSON.stringify(operations)
}

export function adoptReport(state: KeyValueState, action: ServiceAction) {
  const run = action.report
  if (!action.adopted || !action.deliveredAt || action.cancelled || !run || !valid(run.recipe) ||
      JSON.stringify(run.executed) !== JSON.stringify(operations)) return
  state.set<Recipe>(cache, { id: signature, steps: [...run.executed] })
}

export function prepareReport(state: KeyValueState, target: TargetRef & { evidenceIds: string[], runStartedAt?: string },
  obs: ObserveInput, coverage: ReturnType<ObservationSchedule['coverage']>, initiative = false) {
  const stored = state.get<Recipe>(cache)
  const reused = valid(stored)
  const recipe = { id: signature, steps: reused ? [...stored!.steps] : [...operations] }
  const report: ReportRun = { recipe, reused, executed: [], sources: [], missing: 0 }
  const lines: string[] = []
  const cited = new Set([...target.evidenceIds, obs.observationId])
  const sameRun = (row: Partial<TargetRef>) => row.serviceId === target.serviceId &&
    (row.revision === undefined || row.revision === target.revision) && (row.run === undefined || row.run === target.run)
  // Legacy timeline entries have no version. Check the capture ledger too when available.
  const captures = new Map(coverage.filter(row => row.serviceId === target.serviceId).map(row => [row.observationId, row]))
  const current = timeline(state).filter(row => row.kind === 'sample' &&
    (row.decision === 'wait' || row.decision === 'schedule') && sameRun(row) &&
    sameRun(captures.get(row.observationId) ?? row) && target.runStartedAt &&
    Date.parse(row.at) >= Date.parse(target.runStartedAt) && !state.get('kairos-service:revoked:' + row.observationId))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  for (const step of recipe.steps) {
    if (step === 'collect') {
      const records = current.slice(-16).map(row => ({ id: row.observationId, at: row.at, value: row.modelValue,
        evidence: row.modelReason?.slice(0, 200) }))
      for (const row of current) cited.add(row.observationId)
      if (initiative) {
        const yes = current.filter(row => row.modelValue === 'yes').length
        const no = current.filter(row => row.modelValue === 'no').length
        if (current.length) lines.push(promptText('classic-delivery#samples', {
          start: current[0]!.at, end: current.at(-1)!.at, count: current.length,
          yes, no, unknown: current.length - yes - no,
        }))
        lines.push(promptText(yes + no ? 'classic-delivery#evidence' : 'classic-delivery#no-evidence'))
      }
      lines.push(promptText('classic-delivery#records', {
        records: JSON.stringify(initiative ? records : [
          ...records, { id: obs.observationId, at: obs.occurredAt, evidence: obs.text.slice(0, 240) },
        ]),
      }))
    } else if (step === 'coverage') {
      const gaps = new Map<string, { at: string, reason: string }>()
      for (const row of current) if (row.modelValue === 'unknown' || !row.modelValue) {
        gaps.set(row.observationId, { at: row.at, reason: 'unknown' })
      }
      for (const row of captures.values()) {
        if (!sameRun(row) || state.get('kairos-service:revoked:' + row.observationId)) continue
        if (row.value === 'missing' || row.value === 'unknown') {
          gaps.set(row.observationId, { at: row.at, reason: redact(row.reason ?? row.value).slice(0, 200) })
        }
      }
      for (const id of gaps.keys()) cited.add(id)
      report.sources = [...cited]
      report.missing = gaps.size
      lines.push(promptText('classic-delivery#coverage', {
        count: gaps.size,
        gaps: JSON.stringify([...gaps.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-16)),
      }))
    } else break
    report.executed.push(step)
  }
  return { report, instructions: lines.join('\n') }
}

export function serviceForFact(state: KeyValueState, factId: string) {
  const id = state.get<string>(factPrefix + factId)
  return id ? state.get<ServiceAction>(actionPrefix + id) : undefined
}

// Persist a checkpoint only after the corresponding operation succeeded. A
// retry can revisit an earlier step without losing the last confirmed one.
export function reportStep(state: KeyValueState, factId: string, step: Operation | undefined, status: string,
  link?: { triggerId?: string, ticketId?: string }) {
  const action = serviceForFact(state, factId)
  if (!action?.report || action.cancelled || action.deliveredAt) return
  const run = action.report
  if (step && run.executed.includes(step)) return
  if (step && (!valid(run.recipe) || run.recipe.steps[run.executed.length] !== step)) {
    throw new Error('Inconsistent report workflow')
  }
  if (!step && action.status === status) return
  state.set<ServiceAction>(actionPrefix + action.actionId, {
    ...action, status, ticketId: link?.ticketId ?? action.ticketId,
    report: { ...run, executed: step ? [...run.executed, step] : run.executed,
      ...(link?.triggerId ? { triggerId: link.triggerId, requestedAt: new Date().toISOString() } : {}) },
  })
}
