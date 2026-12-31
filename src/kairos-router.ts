import type { Plan, Source } from './agreements.ts'
import type { HarnessBridge, HarnessRequest, HarnessResult } from './harness-bridge.ts'
import type { HouseholdRouter } from './household-router.ts'
import type { ActivityDecision, ActivityEvent } from './run-companion.ts'
import type { RunControl } from './run-control.ts'
import type { RunIntent } from './run-intent.ts'
import type { IntentContext } from './run-plan.ts'
import type { StreamEvent } from './run-store.ts'
import type { ScenarioEngine, ScenarioEvent, ScenarioPack } from './scenario-engine.ts'

export interface KairosRouterDeps {
  control: RunControl
  router: HouseholdRouter
  planner: Pick<RunIntent, 'plan'>
  harnessBridge: HarnessBridge
  scenarios: ScenarioEngine
  recordEvent: (event: Omit<StreamEvent, 'epoch'>) => void
  now?: () => number
}

/**
 * Single global brain facade (Phase 4): routes intent planning, background
 * Worker delegation, scenario semantic events, and activity decisions through
 * one coherent entry point without spawning independent ActivityWorker sessions.
 */
export class KairosRouter {
  private readonly now: () => number
  private readonly lastSpokenAt = new Map<string, number>()
  private readonly recentEvents: ScenarioEvent[] = []

  constructor(private readonly deps: KairosRouterDeps) {
    this.now = deps.now ?? (() => deps.control.now())
  }

  planIntent(s: Source, ctx: IntentContext, signal: AbortSignal): Promise<Plan> {
    return this.deps.planner.plan(s, ctx, signal)
  }

  delegateVoiceTask(req: HarnessRequest): Promise<HarnessResult> {
    return this.deps.harnessBridge.delegate(req)
  }

  handleScenarioEvent(event: ScenarioEvent, pack: ScenarioPack) {
    const g = this.deps.control.grant
    const at = event.at || this.now()
    this.recentEvents.unshift(event)
    if (this.recentEvents.length > 20) this.recentEvents.pop()

    this.deps.recordEvent({
      id: `scenario:${event.scenarioId}:${event.type}:${at}`,
      at,
      source: 'vision',
      actor: g.device,
      text: `[${pack.name}] ${event.summary}`,
      meta: { scenarioId: event.scenarioId, type: event.type, ...(event.evidence ? { evidence: event.evidence } : {}) },
    })

    if (g.active) {
      this.deps.control.store.log(g.epoch, at, 'scenario_event', event.scenarioId, `${event.type}:${event.summary}`.slice(0, 180))
    }

    if (event.spoken && pack.deliveryDefaults.voice && g.active) {
      const cooldown = pack.deliveryDefaults.cooldownMs ?? 60_000
      const key = `${event.scenarioId}:${event.type}`
      const last = this.lastSpokenAt.get(key) ?? 0
      if (!last || at - last >= cooldown) {
        this.lastSpokenAt.set(key, at)
        this.deps.control.queue(
          { purpose: 'companion', content: event.spoken, validUntil: this.now() + 20_000 },
          `sc:${key}:${at}`,
        )
      }
    }
  }

  async decideActivity(event: ActivityEvent): Promise<ActivityDecision> {
    const g = this.deps.control.grant
    if (g.active && event.kind === 'observation') {
      this.deps.control.store.log(g.epoch, this.now(), 'router_activity', event.runId, event.goal?.label ?? event.kind)
    }
    // Keep RunCompanion preset reminders and structured RunControl reports active
    // without spawning an independent ActivityWorker LLM session.
    return { action: 'unavailable' }
  }

  snapshot() {
    return {
      ready: this.deps.router.ready,
      busy: this.deps.router.active,
      scenarios: this.deps.scenarios.snapshot(),
      recentScenarioEvents: [...this.recentEvents],
    }
  }
}
