import { describe, expect, it } from 'vitest'
import { resolveDeliveryChannels, DeliveryAudienceError, type Principal } from '../src/audience.ts'
import type { Fact, FactChannel } from '../src/facts.ts'

const owner: Principal = { feishuUserId: 'ou_owner' }
const group: FactChannel = { source: 'kairos-inbox', thread: 'feishu:group', address: { chatId: 'oc_group' } }
const voice: FactChannel = { source: 'kairos-esp32', thread: 'esp32:kairos-szpi', address: { device: 'kairos-szpi' } }

function fact(overrides: Partial<Fact> = {}): Fact {
  return {
    id: 'fact-1',
    kind: 'note',
    subject: '测试',
    text: '测试内容',
    delivery: 'notify',
    interruptionPolicy: 'direct',
    status: 'due',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    attempts: 0,
    emissions: 0,
    ...overrides,
  }
}

describe('delivery audience', () => {
  it('routes a deliverable to a private owner DM by default', () => {
    const channels = resolveDeliveryChannels(fact({ delivery: 'ticket', attachments: ['a.md'] }), owner, [group])
    expect(channels).toHaveLength(1)
    expect(channels[0]?.address.userId).toBe('ou_owner')
  })

  it('fails closed when a private delivery has no owner binding', () => {
    expect(() => resolveDeliveryChannels(fact({ audience: 'owner_private' }), undefined, [group]))
      .toThrow(DeliveryAudienceError)
  })

  it('keeps explicit origin-thread delivery', () => {
    expect(resolveDeliveryChannels(fact({ audience: 'origin_thread' }), owner, [group])).toEqual([group])
  })

  it('replaces only inbox channels for private delivery and keeps voice', () => {
    const channels = resolveDeliveryChannels(fact({ audience: 'owner_private' }), owner, [group, voice])
    expect(channels.map(channel => channel.source)).toEqual(['kairos-inbox', 'kairos-esp32'])
    expect(channels[0]?.address.userId).toBe('ou_owner')
  })

  it('only allows group delivery when explicitly approved', () => {
    expect(resolveDeliveryChannels(fact({ audience: 'owner_approved_group' }), owner, [group, voice]))
      .toEqual([group, voice])
  })
})
