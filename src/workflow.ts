import { createHash } from 'node:crypto'
import { compileFunction } from 'node:vm'
import { z } from 'zod'
import type { KeyValueState } from './data.ts'
import { absoluteTime } from './time.ts'

// The planner supplies only values from this grammar. Semantic matching stays outside the clock.
const seconds = z.number().int().min(0).max(Math.floor(Number.MAX_SAFE_INTEGER / 1_000))
export const workflowSpecSchema = z.object({
  mode: z.enum(['once', 'continuous', 'cumulative', 'count']),
  threshold: seconds,
  maxGapSeconds: seconds,
  windowSeconds: seconds,
}).strict().refine(spec => {
  if (spec.mode === 'once') return true
  if (spec.threshold === 0) return false
  if (spec.mode === 'count') return true
  return spec.maxGapSeconds > 0 && (spec.windowSeconds === 0 || spec.windowSeconds >= spec.threshold)
}, 'Threshold and sampling interval must allow a match within the window')
export type WorkflowSpec = z.infer<typeof workflowSpecSchema>

// Parsing a service through this schema deliberately drops people, timestamps, text,
// evidence and any previous tool identifier. Only the operation sequence is reusable.
const shapeSchema = z.object({
  action: z.enum(['voice', 'message', 'report']),
  recurring: z.boolean(),
})
export type WorkflowShape = z.infer<typeof shapeSchema>

export interface WorkflowDefinition {
  workflowId: string
  steps: string[]
  shape?: WorkflowShape
}

export interface WorkflowSample {
  id: string
  at: string
  value: 'yes' | 'no' | 'unknown'
  frameTimes?: readonly string[]
  frameValues?: readonly WorkflowSample['value'][]
  interrupted?: boolean
  deliveryAllowed?: boolean
  minInterruptionSeconds?: number
}

export interface WorkflowCoverage {
  startAt: string
  elapsedSeconds: number
  confirmedSeconds: number
  continuousSeconds: number
  maxIntervalSeconds: number
  maxGapSeconds: number
  minInterruptionSeconds: number | null
  uncovered: { from: string; to: string }[]
  omittedGaps: number
}

export interface WorkflowResult {
  fire: boolean
  status: 'waiting' | 'fired' | 'complete' | 'duplicate' | 'stale'
  progress: number
  threshold: number
  engine: 'interpreted' | 'generated'
  workflowId: string
  coverage?: WorkflowCoverage
  action?: WorkflowShape['action']
  toolId?: string
}

export interface WorkflowTool {
  toolId: string
  workflowId: string
  version: number
  spec: WorkflowSpec
  source: string
  testsPassed: number
  createdAt: string
  status: 'active' | 'rolled_back'
}

interface Point {
  id: string
  time: number
  hit: boolean
  unknown?: boolean
}

interface Run {
  specId: string
  points: Point[]
  progress: number
  fired: boolean
  prefix?: WorkflowCoverage
  coverage?: WorkflowCoverage
}

const RUN = 'kairos-workflow:run:'
const TOOL = 'kairos-workflow:tool:'
const DEFINITION = 'kairos-workflow:definition:'
const VERSION = 1

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32)
}

function definition(spec: WorkflowSpec, input?: WorkflowShape): WorkflowDefinition {
  const steps = ['match', spec.mode, 'threshold']
  if (!input) return { workflowId: digest(spec), steps }
  const shape = shapeSchema.parse(input)
  if (shape.action === 'report') steps.push('worker')
  steps.push(shape.action, shape.recurring ? 'await_exit' : 'end')
  return { workflowId: digest(steps), steps, shape }
}

function canonicalSpec(input: WorkflowSpec): WorkflowSpec {
  const spec = workflowSpecSchema.parse(input)
  if (spec.mode === 'once') return { ...spec, threshold: 1, maxGapSeconds: 0, windowSeconds: 0 }
  if (spec.mode === 'count') spec.maxGapSeconds = 0
  return spec
}

// Only adjacent affirmative samples can attest to elapsed time. Clip the first covered
// interval at the window boundary. The count window includes both endpoints.
function interpret(spec: WorkflowSpec, points: Point[]): number {
  const last = points.at(-1)!
  if (spec.mode === 'once') return Number(last.hit)
  const start = spec.windowSeconds ? last.time - spec.windowSeconds * 1_000 : -Infinity
  if (spec.mode === 'count') return points.filter(p => p.hit && p.time >= start).length
  let covered = 0
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!
    const current = points[i]!
    if (prev.hit && current.hit && current.time - prev.time <= spec.maxGapSeconds * 1_000) {
      covered += Math.max(0, current.time - Math.max(start, prev.time))
    } else if (spec.mode === 'continuous') {
      covered = 0
    }
  }
  return covered / 1_000
}

// A generated tool scans backwards so it can stop at the first broken streak or window
// boundary. Only compiler-owned literals and parsed integer constants can reach the compiler.
function generate(spec: WorkflowSpec, shape?: WorkflowShape): string {
  const gap = shape ? 'params.maxGapSeconds * 1000' : String(spec.maxGapSeconds * 1_000)
  const action = shape ? JSON.stringify(shape.action) : 'true'
  const lines = [
    '"use strict"',
    'const end = points.length - 1',
    `const emit = progress => ({ progress, action: points[end].hit && progress >= params.threshold ? ${action} : false })`,
  ]
  if (spec.mode === 'once') return [...lines, 'return emit(points[end].hit ? 1 : 0)'].join('\n')
  lines.push(
    'const start = params.windowSeconds ? points[end].time - params.windowSeconds * 1000 : -Infinity',
    'let n = 0',
  )
  if (spec.mode === 'count') {
    lines.push(
      'for (let i = end; i >= 0 && points[i].time >= start; i--) {',
      '  if (points[i].hit) n++',
      '}',
      'return emit(n)',
    )
  } else {
    lines.push(
      'for (let i = end; i > 0 && points[i].time > start; i--) {',
      '  const left = points[i - 1], right = points[i]',
      `  if (!left.hit || !right.hit || right.time - left.time > ${gap}) ${spec.mode === 'continuous' ? 'break' : 'continue'}`,
      '  n += right.time - Math.max(start, left.time)',
      '}',
      'return emit(n / 1000)',
    )
  }
  return lines.join('\n')
}

type Measure = (points: Point[], params: WorkflowSpec) => {
  progress: number
  action: boolean | WorkflowShape['action']
}

function evaluate(points: Point[], params: WorkflowSpec, shape?: WorkflowShape) {
  const progress = interpret(params, points)
  const fire = points.at(-1)!.hit && progress >= params.threshold
  return { progress, action: fire && (shape?.action ?? true) }
}

function compileVerified(spec: WorkflowSpec, shape?: WorkflowShape) {
  // Persistent source is an audit artifact only. Even after a restart compilation always
  // uses fresh output from the closed grammar, never a user, model or disk-provided string.
  const source = generate(spec, shape)
  const measure = compileFunction(source, ['points', 'params']) as Measure
  const gap = spec.maxGapSeconds * 1_000
  const window = spec.windowSeconds * 1_000
  let testsPassed = 0
  const intervals = new Set([0, 1, gap, gap + 1, window, window + 1, spec.threshold * 1_000])
  for (const delta of intervals) {
    for (let flags = 0; flags < 8; flags++) {
      const points = [0, delta, delta + 1].map((time, i) => ({
        id: String(i), time, hit: (flags & (1 << i)) !== 0,
      }))
      const bindings = [spec]
      if (shape) bindings.push({ ...spec, maxGapSeconds: 2, threshold: 1, windowSeconds: 3 })
      for (const binding of bindings) {
        const expected = evaluate(points, binding, shape)
        const actual = measure(points, binding)
        if (actual.progress !== expected.progress || actual.action !== expected.action) {
          throw new Error('Workflow tool failed differential verification')
        }
        testsPassed++
      }
    }
  }
  return { measure, source, testsPassed }
}

export const VISUAL_DELIVERY_WINDOW_MS = 30_000

// Validation also runs in the Host before a revision can cancel a previous run.
export function validWorkflowEvidence(sample: WorkflowSample) {
  const { frameTimes, frameValues, value } = sample
  try {
    const end = Date.parse(absoluteTime(sample.at))
    const times = frameTimes?.map(at => Date.parse(absoluteTime(at)))
    if (times && (times.at(-1) !== end || times.some((t, i) => i > 0 && t <= times[i - 1]!))) return false
    return !frameValues || (frameValues.length === times?.length && frameValues.at(-1) === value &&
      frameValues.every(v => ['yes', 'no', 'unknown'].includes(v)))
  } catch {
    return false
  }
}

// Keep aggregate coverage for the whole run, even when an interruption resets the
// streak or a window expires. The first retained point is shared with the prefix.
function coverageFor(points: Point[], spec: WorkflowSpec, sample: WorkflowSample, prefix?: WorkflowCoverage): WorkflowCoverage {
  const iso = (t: number) => new Date(t).toISOString()
  const startAt = prefix?.startAt ?? iso(points[0]!.time)
  const uncovered = prefix?.uncovered.slice() ?? []
  let confirmed = Math.round((prefix?.confirmedSeconds ?? 0) * 1_000)
  let continuous = Math.round((prefix?.continuousSeconds ?? 0) * 1_000)
  let max = prefix?.maxIntervalSeconds ?? 0
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!
    const b = points[i]!
    const dt = b.time - a.time
    if (a.unknown || b.unknown || dt > spec.maxGapSeconds * 1_000) {
      continuous = 0
      if (!dt) continue
      const prior = uncovered.at(-1)
      if (prior?.to === iso(a.time)) uncovered[uncovered.length - 1] = { ...prior, to: iso(b.time) }
      else uncovered.push({ from: iso(a.time), to: iso(b.time) })
    } else {
      max = Math.max(max, dt / 1_000)
      if (a.hit && b.hit) {
        confirmed += dt
        continuous += dt
      } else continuous = 0
    }
  }
  return {
    startAt, elapsedSeconds: (points.at(-1)!.time - Date.parse(startAt)) / 1_000,
    confirmedSeconds: confirmed / 1_000, continuousSeconds: continuous / 1_000,
    maxIntervalSeconds: max, maxGapSeconds: spec.maxGapSeconds,
    minInterruptionSeconds: sample.minInterruptionSeconds ?? prefix?.minInterruptionSeconds ?? null,
    uncovered: uncovered.slice(-100), omittedGaps: (prefix?.omittedGaps ?? 0) + Math.max(0, uncovered.length - 100),
  }
}

// Discard settled history without losing a segment straddling the left edge of a window.
function trim(spec: WorkflowSpec, points: Point[]): Point[] {
  const last = points.at(-1)!
  if (spec.mode === 'once') return [last]
  const start = spec.windowSeconds ? last.time - spec.windowSeconds * 1_000 : -Infinity
  if (spec.mode === 'count') return points.filter(p => p === last || (p.hit && p.time >= start))
  let first = points.findLastIndex(p => p.time <= start)
  if (spec.mode === 'continuous') {
    const broken = points.findLastIndex((p, i) => !p.hit || (i > 0 && p.time - points[i - 1]!.time > spec.maxGapSeconds * 1_000))
    first = Math.max(first, broken)
  }
  // Delayed counter-evidence can still change the run total even after a reset.
  const settled = points.findLastIndex(p => p.time <= last.time - VISUAL_DELIVERY_WINDOW_MS)
  return points.slice(Math.max(0, Math.min(first, settled)))
}

export class WorkflowRegistry {
  private readonly compiled = new Map<string, { measure: Measure; source: string }>()

  constructor(private readonly state: KeyValueState) {}

  list(): WorkflowTool[] {
    return this.state.keys(TOOL).flatMap(key => {
      const tool = this.state.get<WorkflowTool>(key)
      return tool ? [structuredClone(tool)] : []
    })
  }

  definitions(): WorkflowDefinition[] {
    return this.state.keys(DEFINITION).map(key => structuredClone(this.state.get<WorkflowDefinition>(key)!))
  }

  private register(workflow: WorkflowDefinition): boolean {
    const key = DEFINITION + workflow.workflowId
    if (this.state.get(key)) return true
    this.state.set(key, workflow)
    return false
  }

  /** With an explicit shape the clock parameters are bound at invocation time. The old
   * spec-only API continues to match only tools with the exact same parameters. */
  bind(input: WorkflowSpec, shape: WorkflowShape) {
    const spec = canonicalSpec(input)
    const workflow = definition(spec, shape)
    const reused = this.register(workflow)
    const toolId = this.resolve(spec, workflow) ? workflow.workflowId : undefined
    return { workflowId: workflow.workflowId, toolId, reused }
  }

  crystallize(input: WorkflowSpec, shape?: WorkflowShape): WorkflowTool {
    const spec = canonicalSpec(input)
    const workflow = definition(spec, shape)
    const toolId = workflow.workflowId
    const old = this.state.get<WorkflowTool>(TOOL + toolId)
    if (old && this.resolve(spec, workflow)) return structuredClone(old)
    const { measure, source, testsPassed } = compileVerified(spec, workflow.shape)
    const tool: WorkflowTool = {
      toolId, workflowId: workflow.workflowId, spec, version: VERSION, status: 'active', source, testsPassed,
      createdAt: new Date().toISOString(),
    }
    this.register(workflow)
    this.state.set(TOOL + toolId, tool)
    this.compiled.set(toolId, { measure, source })
    return structuredClone(tool)
  }

  rollback(input: WorkflowSpec, shape?: WorkflowShape): void {
    const id = definition(canonicalSpec(input), shape).workflowId
    const tool = this.state.get<WorkflowTool>(TOOL + id)
    this.compiled.delete(id)
    if (tool) this.state.set(TOOL + id, { ...tool, status: 'rolled_back' })
  }

  private resolve(spec: WorkflowSpec, workflow: WorkflowDefinition): Measure | undefined {
    const { workflowId: id, shape } = workflow
    const record = this.state.get<WorkflowTool>(TOOL + id)
    if (record?.status !== 'active') return
    try {
      if (record.version === VERSION && record.toolId === id && record.workflowId === id) {
        const cached = this.compiled.get(id) ?? compileVerified(spec, shape)
        if (record.source === cached.source) {
          this.compiled.set(id, cached)
          return cached.measure
        }
      }
    } catch {
      // An unavailable compiler or a verification failure only disables the optimization.
    }
    this.rollback(spec, shape)
    return undefined
  }

  reset(runKey: string): void {
    this.state.set(RUN + runKey, undefined)
  }

  /** One run has a fixed definition and can fire at most once. Enclose step and the
   * resulting action intent in the same JsonState transaction before dispatch. */
  step(runKey: string, input: WorkflowSpec, sample: WorkflowSample, shape?: WorkflowShape): WorkflowResult {
    if (!runKey.trim() || !sample.id.trim() || !['yes', 'no', 'unknown'].includes(sample.value) ||
      !validWorkflowEvidence(sample)) {
      throw new Error('Invalid workflow input')
    }
    const time = Date.parse(sample.at)
    const spec = canonicalSpec(input)
    const workflow = definition(spec, shape)
    const { workflowId } = workflow
    const id = shape ? digest([workflowId, spec]) : workflowId
    const old = this.state.get<Run>(RUN + runKey)
    if (old && old.specId !== id) throw new Error('Changed workflow requires a new run or an explicit reset')
    this.register(workflow)
    const measure = this.resolve(spec, workflow)
    const result: WorkflowResult = {
      fire: false, status: 'waiting', progress: old?.progress ?? 0, threshold: spec.threshold,
      ...(old?.coverage && { coverage: old.coverage }),
      workflowId, ...(measure ? { engine: 'generated', toolId: workflowId } : { engine: 'interpreted' }),
    }
    if (old?.fired) return { ...result, status: 'complete' }
    const history = old?.points ?? []
    if (history.some(p => p.id === sample.id)) return { ...result, status: 'duplicate' }
    const newest = history.at(-1)
    const timed = spec.mode === 'continuous' || spec.mode === 'cumulative'
    const late = newest !== undefined && time < newest.time
    if (late && (!timed || time < history[0]!.time)) {
      return { ...result, status: 'stale' }
    }
    // A batch has one current-state decision. Interior frames inform elapsed time
    // only, never an extra occurrence or an intermediate delivery.
    const batch: Point[] = []
    const add = (at: number, value: WorkflowSample['value'], id: string) => {
      if (newest && at < newest.time && (value === 'yes' || at < history[0]!.time)) return
      if (newest && at === newest.time && value === 'yes' && timed) return
      batch.push({ id, time: at, hit: value === 'yes', ...(value === 'unknown' && { unknown: true }) })
    }
    if (timed) {
      const prior = sample.frameValues?.slice(0, -1) ?? []
      if ((sample.interrupted && !prior.includes('no')) || (!prior.length && (sample.frameTimes?.length ?? 0) > 1)) {
        // An unlocated break invalidates the whole interval. End it just before
        // the final frame in sequence, with no guessed timestamp or duration.
        add(time, 'unknown', sample.id + ':break')
      } else {
        prior.forEach((v, i) => add(Date.parse(sample.frameTimes![i]!), v, sample.id + ':frame:' + i))
      }
    }
    add(time, sample.value, sample.id)
    if (!batch.length) return { ...result, status: 'stale' }
    const points = [...history, ...batch]
    if (newest && batch[0]!.time < newest.time) points.sort((a, b) => a.time - b.time)
    const kept = trim(spec, points)
    let prefix = old?.prefix
    if (timed) {
      const cut = points.length - kept.length
      if (cut) prefix = coverageFor(points.slice(0, cut + 1), spec, sample, prefix)
      result.coverage = coverageFor(kept, spec, sample, prefix)
    }
    const { progress, action } = measure ? measure(kept, spec) : evaluate(kept, spec, workflow.shape)
    const fire = !late && sample.deliveryAllowed !== false && Boolean(action)
    this.state.set<Run>(RUN + runKey, {
      specId: id, points: fire ? [] : kept, progress, fired: fire, prefix, coverage: result.coverage,
    })
    return {
      ...result, progress, fire, status: fire ? 'fired' : late ? 'stale' : 'waiting',
      ...(fire && typeof action === 'string' ? { action } : {}),
    }
  }
}
