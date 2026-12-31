import type { Grant } from './agreements.ts'
import { labels, safeText, type GlobalMemory, type MemorySource } from './global-memory.ts'
import type { RunStore, StreamEvent } from './run-store.ts'

export interface DistilledCandidate {
  text: string
  entities: string[]
  source: MemorySource
  category: 'fact' | 'preference' | 'agreement'
  eventIds: string[]
}

export type DistillExtractor = (events: StreamEvent[], signal: AbortSignal) => Promise<DistilledCandidate[]>

const trivial = /^(?:好的?|嗯+|哦+|啊+|谢谢|收到|哈哈+|行|可以|ok|okay|yes|no|你好|在吗|再见|拜拜)[。！!？?,.，\s]*$/i
const preferenceCue = /喜欢|不喜欢|偏好|习惯|不要|别再|以后都|语气|风格/
const agreementCue = /每天|每周|定时|提醒|约定|安排|计划|以后.*开始|下周|明天/
const sourceLabel: Record<StreamEvent['source'], string> = {
  feishu: '飞书日常',
  voice: '现场对话',
  app: '家长对话',
  vision: '现场观察',
}

/** Deterministic offline-safe distillation from the unified event stream. */
export function defaultDistillExtractor(events: StreamEvent[]): DistilledCandidate[] {
  const candidates: DistilledCandidate[] = []
  for (const event of events) {
    const cleaned = safeText(event.text)
    if (!cleaned || trivial.test(cleaned)) continue
    const tags = Array.from(cleaned.matchAll(/(?:^|\s)#([\p{L}\p{N}_-]{2,48})/gu), m => m[1]!)
    if (!tags.length && cleaned.length < 6) continue
    const category: DistilledCandidate['category'] = preferenceCue.test(cleaned)
      ? 'preference'
      : agreementCue.test(cleaned)
        ? 'agreement'
        : 'fact'
    const entities = labels(tags.length ? tags : [sourceLabel[event.source]])
    const text = cleaned.slice(0, 400)
    candidates.push({
      text,
      entities,
      source: event.source,
      category,
      eventIds: [event.id],
    })
  }
  return candidates
}

/** Drains undistilled events in small batches into GlobalMemory without blocking live turns. */
export class MemoryDistiller {
  private running = false

  constructor(
    private readonly store: RunStore,
    private readonly memory: GlobalMemory,
    private readonly now = Date.now,
    private readonly extractor?: DistillExtractor,
  ) {}

  async flush(grant: Grant, signal?: AbortSignal): Promise<{ processed: number; saved: number }> {
    if (!grant.active || this.running || signal?.aborted) return { processed: 0, saved: 0 }
    const batch = this.store.pendingEvents(grant.epoch, 20)
    if (!batch.length) return { processed: 0, saved: 0 }
    this.running = true
    try {
      const controller = new AbortController()
      const sig = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
      const candidates = this.extractor ? await this.extractor(batch, sig) : defaultDistillExtractor(batch)
      if (sig.aborted) return { processed: 0, saved: 0 }
      const at = this.now()
      let saved = 0
      for (const candidate of candidates) {
        if (this.memory.distillSave(grant, candidate, at)) saved++
      }
      this.store.markEventsDistilled(batch.map(e => e.id), at)
      return { processed: batch.length, saved }
    } finally {
      this.running = false
    }
  }
}
