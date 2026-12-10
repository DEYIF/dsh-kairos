import type { FactChannel, FactImportance } from './facts.ts'
import { uniqueChannels } from './facts.ts'
import { resolveEsp32SendUrl } from './esp32-kind.ts'

export type ChannelTarget = 'feishu' | 'esp32'

export interface ChannelPlanInput {
  /** The conversation that supplied the fact; also the fallback target for ordinary reminders. */
  fallback?: FactChannel
  importance?: FactImportance
  /** Router-selected targets for a unit service. An explicit target is never changed by the importance policy. */
  targets?: readonly ChannelTarget[]
  /** Direct channels passed by an advanced caller. They take precedence over targets. */
  explicitChannels?: readonly FactChannel[]
  /** Deliverables default to no voice; reminders may receive voice for high/critical work. */
  allowVoice?: boolean
}

export interface ChannelPlan {
  channels: FactChannel[]
  source: 'explicit' | 'policy'
  reason: string
  importance: FactImportance
}

export function esp32Channel(device = 'kairos-szpi'): FactChannel {
  return {
    source: 'kairos-esp32',
    thread: `esp32:${device}`,
    address: { bridgeUrl: resolveEsp32SendUrl(), device },
  }
}

function targetChannel(target: ChannelTarget, fallback: FactChannel | undefined): FactChannel {
  if (target === 'esp32') return esp32Channel()
  if (fallback === undefined) throw new Error('selected feishu channel but this message has no conversation channel')
  return fallback
}

/**
 * Turns the Router's intent (explicit target or importance) into actual Channel destinations. This is the only place
 * that maps "语音/消息/都提醒" to concrete channels, so adding a channel does not change the prompting contract.
 */
export function resolveChannelPlan(input: ChannelPlanInput): ChannelPlan {
  const importance = input.importance ?? 'normal'
  if (input.explicitChannels !== undefined && input.explicitChannels.length > 0) {
    return {
      channels: uniqueChannels(input.explicitChannels),
      source: 'explicit',
      reason: 'Router 显式指定了渠道',
      importance,
    }
  }
  if (input.targets !== undefined && input.targets.length > 0) {
    return {
      channels: uniqueChannels(input.targets.map(target => targetChannel(target, input.fallback))),
      source: 'explicit',
      reason: `Router 显式选择 ${input.targets.join('+')}`,
      importance,
    }
  }

  const channels = input.fallback === undefined ? [] : [input.fallback]
  const voice = (importance === 'high' || importance === 'critical') && input.allowVoice !== false
  if (voice) channels.push(esp32Channel())
  return {
    channels: uniqueChannels(channels),
    source: 'policy',
    reason: voice
      ? `importance=${importance}；高优先级使用消息+语音`
      : `importance=${importance}；按策略只发消息`,
    importance,
  }
}
