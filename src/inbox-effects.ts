import type { KeyValueState } from './data.ts'
import type { FeishuMessageSource } from './inbox-source.ts'

export const OBSERVATION_MESSAGE_AGE_MS = 5 * 60_000
const RETRY_DELAY_MS = 30_000

export interface BusinessResult {
  eventId: string
  unitId: string
  factIds: string[]
  cancelledIds: string[]
}

export type BusinessEffect = { status: 'skipped' } | { status: 'applied'; results: Record<string, BusinessResult> }
export type ObservationEffect = { status: 'started'; taskId: string }
  | { status: 'rejected' | 'expired' | 'skipped'; reason: string }

interface InboxEffectState {
  source: FeishuMessageSource
  acceptedAt?: number
  queuedAttempts: number
  observationEnabled: boolean
  business?: BusinessEffect
  observation?: ObservationEffect
}

type State = Pick<KeyValueState, 'get' | 'set'> & { transaction?<T>(work: () => T): T }

export class InboxEffects {
  constructor(private readonly state: State) {}

  private key({ chatId, messageId }: FeishuMessageSource): string {
    return 'kairos-inbox:effects:' + JSON.stringify([chatId, messageId])
  }

  get(source: FeishuMessageSource): InboxEffectState | undefined {
    return this.state.get(this.key(source))
  }

  private getOrStart(source: FeishuMessageSource, observationEnabled = false): InboxEffectState {
    return this.get(source) ?? { source, queuedAttempts: 0, observationEnabled }
  }

  prepare(source: FeishuMessageSource, observationEnabled: boolean): void {
    if (this.get(source) === undefined) this.state.set(this.key(source), this.getOrStart(source, observationEnabled))
  }

  accepted(source: FeishuMessageSource, now = Date.now()): void {
    const record = this.getOrStart(source)
    this.state.set(this.key(source), { ...record, acceptedAt: now, queuedAttempts: record.queuedAttempts + 1 })
  }

  pendingReplay(source: FeishuMessageSource, capturedAt?: string, now = Date.now()): number | undefined {
    const record = this.get(source)
    if (record === undefined || record.acceptedAt === undefined) return undefined
    const age = now - Date.parse(capturedAt ?? '')
    if (record.observationEnabled && record.observation === undefined && !(age <= OBSERVATION_MESSAGE_AGE_MS)) {
      this.recordObservation(source, { status: 'expired', reason: '原消息已超过观察有效期' })
    }
    const waiting = this.get(source)!
    if (waiting.business !== undefined && (!waiting.observationEnabled || waiting.observation !== undefined)) return undefined
    const delay = Math.min(RETRY_DELAY_MS * 2 ** (record.queuedAttempts - 1), OBSERVATION_MESSAGE_AGE_MS)
    return now - record.acceptedAt >= delay ? record.queuedAttempts : undefined
  }

  applyBusiness(source: FeishuMessageSource, eventKey: string, run: () => BusinessResult): BusinessResult {
    const record = this.getOrStart(source)
    const results = record.business?.status === 'applied' ? record.business.results : {}
    if (Object.hasOwn(results, eventKey)) return results[eventKey]!
    const work = () => {
      const result = run()
      this.state.set(this.key(source), { ...record, business: { status: 'applied', results: { ...results, [eventKey]: result } } })
      return result
    }
    return this.state.transaction === undefined ? work() : this.state.transaction(work)
  }

  recordObservation(source: FeishuMessageSource, observation: ObservationEffect): void {
    const record = this.getOrStart(source, true)
    if (record.observation === undefined || observation.status === 'started') {
      this.state.set(this.key(source), { ...record, observation })
    }
  }

  skip(source: FeishuMessageSource, side: 'business' | 'observation'): void {
    const record = this.getOrStart(source)
    if (side === 'observation') {
      this.recordObservation(source, { status: 'skipped', reason: '本轮没有持续感知需求' })
    } else if (record.business === undefined) {
      this.state.set(this.key(source), { ...record, business: { status: 'skipped' } })
    }
  }
}
