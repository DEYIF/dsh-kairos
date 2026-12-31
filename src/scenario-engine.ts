import type { Action, Plan, Source, Vote } from './agreements.ts'
import type { Esp32MemoryFrame } from './esp32-kind.ts'
import type { Reading } from './run-control.ts'
import type { VisionSubscriber, VisionWatch } from './run-vision.ts'

export interface VisionPredicate {
  id: string
  condition: string
  description?: string
  needsPair?: boolean
}

export interface ScenarioEvent {
  scenarioId: string
  type: string
  summary: string
  at: number
  spoken?: string
  evidence?: Record<string, unknown>
}

export interface ScenarioRuleContext {
  now: number
  state: Record<string, unknown>
  emit: (event: Omit<ScenarioEvent, 'scenarioId' | 'at'> & { at?: number }) => void
}

export interface ScenarioPack {
  id: string
  name: string
  enabled: boolean
  entryTriggers: {
    intervalMs?: number
    vision?: VisionPredicate[]
    schedule?: string[]
    events?: string[]
  }
  activeObservations: {
    intervalMs: number
    vision?: VisionPredicate[]
  }
  rules: {
    onEntryCheck: (readings: Record<string, Vote>, ctx: ScenarioRuleContext) => boolean
    onObservation: (readings: Record<string, Vote>, ctx: ScenarioRuleContext) => void
    onExitCheck?: (readings: Record<string, Vote>, ctx: ScenarioRuleContext) => boolean
  }
  prompts: {
    routerSkill: string
    omniHint?: string
  }
  deliveryDefaults: {
    voice?: boolean
    app?: boolean
    feishu?: boolean
    cooldownMs?: number
  }
}

export interface ActionLifecycleHook {
  id: string
  purpose: Action['purpose']
  permit?: (a: Action) => boolean
  dispatch?: (a: Action) => boolean
  deferred?: (id: string) => void
  started?: (a: Action, at: number) => void
  reserveIntent?: (s: Source, plan: Plan) => string | undefined
}

interface PackRuntime {
  pack: ScenarioPack
  phase: 'standby' | 'active'
  state: Record<string, unknown>
  lastPollAt: number
  activeSince?: number
}

export interface ScenarioSnapshot {
  id: string
  name: string
  enabled: boolean
  phase: 'standby' | 'active'
  activeSince?: number
}

/**
 * Generic, domain-agnostic engine that aggregates standby entry triggers and
 * active observation predicates from all enabled ScenarioPacks into a single
 * batched VisionSubscriber watch.
 */
export class ScenarioEngine implements VisionSubscriber {
  private readonly packs = new Map<string, PackRuntime>()
  private generation = 1
  onEvent?: (event: ScenarioEvent, pack: ScenarioPack) => void

  register(pack: ScenarioPack) {
    const existing = this.packs.get(pack.id)
    this.packs.set(pack.id, {
      pack,
      phase: existing?.phase ?? 'standby',
      state: existing?.state ?? {},
      lastPollAt: existing?.lastPollAt ?? 0,
      activeSince: existing?.activeSince,
    })
    this.generation++
    return () => this.unregister(pack.id)
  }

  unregister(id: string) {
    if (this.packs.delete(id)) this.generation++
  }

  get(id: string) {
    return this.packs.get(id)?.pack
  }

  list() {
    return [...this.packs.values()].map(entry => entry.pack)
  }

  setEnabled(id: string, enabled: boolean) {
    const entry = this.packs.get(id)
    if (!entry) return false
    entry.pack.enabled = enabled
    if (!enabled) {
      entry.phase = 'standby'
      entry.state = {}
      entry.lastPollAt = 0
      delete entry.activeSince
    }
    this.generation++
    return true
  }

  snapshot(): ScenarioSnapshot[] {
    return [...this.packs.values()].map(({ pack, phase, activeSince }) => ({
      id: pack.id,
      name: pack.name,
      enabled: pack.enabled,
      phase,
      ...(activeSince !== undefined ? { activeSince } : {}),
    }))
  }

  watch(at: number): VisionWatch | undefined {
    const checks: { id: string; condition: string }[] = []
    let needsPair = false
    let intervalMs = Infinity
    for (const entry of this.packs.values()) {
      const { pack, phase } = entry
      if (!pack.enabled) continue
      const predicates = phase === 'standby' ? pack.entryTriggers.vision : pack.activeObservations.vision
      if (!predicates?.length) continue
      const step = phase === 'standby' ? (pack.entryTriggers.intervalMs ?? 5000) : pack.activeObservations.intervalMs
      if (entry.lastPollAt && at - entry.lastPollAt < step) continue
      const tag = phase === 'standby' ? 'entry' : 'obs'
      for (const pred of predicates) {
        checks.push({ id: `sc:${pack.id}:${tag}:${pred.id}`, condition: pred.condition })
        if (pred.needsPair) needsPair = true
      }
      if (step < intervalMs) intervalMs = step
    }
    if (!checks.length) return undefined
    return {
      id: 'scenarios',
      key: `scenarios:${this.generation}`,
      from: 0,
      intervalMs: Number.isFinite(intervalMs) ? Math.max(1000, intervalMs) : 5000,
      needsPair,
      checks,
    }
  }

  onReadings(_key: string, at: number, rows: Reading[], _frame: Esp32MemoryFrame, _paired: boolean, _foregroundBusy: boolean) {
    const byPack = new Map<string, { entry: Record<string, Vote>; obs: Record<string, Vote> }>()
    for (const row of rows) {
      const parts = row.id.split(':')
      if (parts.length < 4 || parts[0] !== 'sc') continue
      const [, packId, tag, ...rest] = parts
      const predId = rest.join(':')
      if (!packId || (tag !== 'entry' && tag !== 'obs') || !predId) continue
      let bucket = byPack.get(packId)
      if (!bucket) {
        bucket = { entry: {}, obs: {} }
        byPack.set(packId, bucket)
      }
      bucket[tag][predId] = row.value
    }

    for (const [packId, bucket] of byPack) {
      const entry = this.packs.get(packId)
      if (!entry?.pack.enabled) continue
      entry.lastPollAt = at
      const emitted: ScenarioEvent[] = []
      const ctx: ScenarioRuleContext = {
        now: at,
        state: entry.state,
        emit: ev => emitted.push({ ...ev, scenarioId: entry.pack.id, at: ev.at ?? at }),
      }

      if (entry.phase === 'standby' && Object.keys(bucket.entry).length > 0) {
        if (entry.pack.rules.onEntryCheck(bucket.entry, ctx)) {
          entry.phase = 'active'
          entry.activeSince = at
          entry.lastPollAt = 0
          entry.state = {}
          emitted.push({
            scenarioId: entry.pack.id,
            type: 'scenario_started',
            summary: `${entry.pack.name}已自动开始`,
            at,
          })
          this.generation++
        }
      } else if (entry.phase === 'active' && Object.keys(bucket.obs).length > 0) {
        entry.pack.rules.onObservation(bucket.obs, ctx)
        if (entry.pack.rules.onExitCheck?.(bucket.obs, ctx)) {
          entry.phase = 'standby'
          delete entry.activeSince
          entry.lastPollAt = 0
          entry.state = {}
          emitted.push({
            scenarioId: entry.pack.id,
            type: 'scenario_finished',
            summary: `${entry.pack.name}已自动结束`,
            at,
          })
          this.generation++
        }
      }

      for (const ev of emitted) this.onEvent?.(ev, entry.pack)
    }
  }
}
