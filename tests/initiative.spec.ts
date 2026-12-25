import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { JsonState } from '../src/data.ts'
import { initiativeLevel, recordInitiativeFeedback, recordOfferFeedback } from '../src/initiative.ts'
import type { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { rsiTools } from '../src/rsi-tools.ts'
import { actionPrefix, type ServiceAction } from '../src/service-delivery.ts'

const paths: string[] = []
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-initiative-'))
  paths.push(dir)
  const file = join(dir, 'state.json')
  const state = new JsonState(file)
  const client = {
    recordFeedback: vi.fn(async () => ({ ok: true, changedSlots: [], playbookVersion: 0 })),
    activePlaybook: vi.fn(async () => ({ version: 0 })),
  }
  const tool = rsiTools({ client: client as unknown as MemoRsiClient, state, defaultActor: 'owner' })[0]!
  const put = (id: string, patch: Partial<ServiceAction> = {}) => {
    const action: ServiceAction = {
      actionId: id, traceId: 'trace-' + id, actor: 'owner', serviceId: 's', runId: 'r', action: 'report',
      outboxIds: ['out-' + id], factId: 'f', unitId: 'u', createdAt: '2026-12-22T12:00:00Z',
      status: 'sent', deliveredAt: '2026-12-22T12:02:00Z', ...patch,
    }
    state.set(actionPrefix + id, action)
    return action
  }
  return { state, client, tool, put, file }
}

afterEach(() => {
  while (paths.length) rmSync(paths.pop()!, { force: true, recursive: true })
})

const source = { actor: 'owner', text: '不用这么频繁地给我发。', occurredAt: '2026-12-22T12:03:00Z',
  modality: 'feishu', sourceId: 'feishu:msg', revision: 'r' }
const input = { linkedTraceId: 'trace-1', actor: source.actor, text: source.text, sourceId: source.sourceId,
  initiativeFeedback: 'negative' }

it('scopes explicit feedback on delivered work to its recipient and channel', async () => {
  const { state, tool, put, file } = setup()
  put('1')
  state.set('kairos-memo:source:' + source.sourceId, source)
  expect(initiativeLevel(state, 'owner', 'report')).toBe('eager')
  expect(await tool.execute(tool.schema.parse(input), undefined)).toMatchObject({ ok: true, initiative: 'balanced' })
  const rated = state.get<ServiceAction>(actionPrefix + '1')!
  expect(rated.feedback).toBe('negative')
  expect(recordInitiativeFeedback(state, rated, 'positive')).toBeUndefined()
  expect(await tool.execute(input, undefined)).toMatchObject({ ok: false })
  expect(initiativeLevel(new JsonState(file), 'owner', 'report')).toBe('balanced')
  expect(initiativeLevel(state, 'owner', 'voice')).toBe('eager')
  expect(initiativeLevel(state, 'peer', 'report')).toBe('eager')
  expect(recordInitiativeFeedback(state, put('2'), 'negative')).toBe('quiet')
  expect(recordInitiativeFeedback(state, put('3'), 'positive')).toBe('balanced')
  expect(recordInitiativeFeedback(state, put('4'), 'positive')).toBe('eager')
})

it('refuses guessed ownership, altered, withdrawn or stale quotes and shared traces', async () => {
  const { state, tool, put, client } = setup()
  put('1')
  const key = 'kairos-memo:source:' + source.sourceId
  for (const change of [{ actor: 'bystander' }, { text: 'other' }, { revoked: true }, { occurredAt: '2024-01-01T00:00:00Z' }]) {
    state.set(key, { ...source, ...change })
    expect(await tool.execute(input, undefined)).toMatchObject({ ok: false })
  }
  state.set(key, source)
  put('2', { traceId: input.linkedTraceId })
  expect(await tool.execute(input, undefined)).toMatchObject({ ok: false })
  expect(client.recordFeedback).not.toHaveBeenCalled()
  expect(initiativeLevel(state, 'owner', 'report')).toBe('eager')
})

it('resolves direct replies by their actual outgoing message ID and rejects a conflicting trace', async () => {
  const { state, tool, put, client } = setup()
  put('1', { messageIds: ['answer-1'] })
  put('2', { messageIds: ['answer-2'] })
  state.set('kairos-memo:source:' + source.sourceId, source)
  state.set('kairos-service:history', [{ observationId: source.sourceId, replyTo: 'answer-2' }])
  expect(await tool.execute(input, undefined)).toMatchObject({ ok: false })
  expect(await tool.execute({ ...input, linkedTraceId: undefined }, undefined)).toMatchObject({ ok: true, initiative: 'balanced' })
  expect(client.recordFeedback).toHaveBeenCalledWith(expect.objectContaining({ linkedTraceId: 'trace-2' }), undefined)
})

it('counts each user interruption immediately and ignores duplicate receipts', () => {
  const { state, put } = setup()
  const stop = { action: 'voice', status: 'interrupted', interrupted: true, deliveredAt: undefined } as const
  const first = put('1', stop)
  expect(recordInitiativeFeedback(state, first, 'interrupted')).toBe('balanced')
  expect(recordInitiativeFeedback(state, first, 'interrupted')).toBeUndefined()
  expect(recordInitiativeFeedback(state, put('2', { ...stop, cancelled: true }), 'interrupted')).toBeUndefined()
  expect(recordInitiativeFeedback(state, put('3', stop), 'interrupted')).toBe('quiet')
  const played = put('4', { action: 'voice', status: 'played' })
  expect(initiativeLevel(state, 'owner', 'voice')).toBe('quiet')
  expect(recordInitiativeFeedback(state, { ...played, actor: 'peer' }, 'negative')).toBeUndefined()
  expect(recordInitiativeFeedback(state, played, 'positive')).toBe('balanced')
})

it('rejects undelivered or unbound actions and prevents counting the same source twice', () => {
  const { state, put } = setup()
  for (const patch of [{ deliveredAt: undefined }, { status: 'uncertain' }, { cancelled: true }, { outboxIds: [] }]) {
    expect(recordInitiativeFeedback(state, put('1', patch), 'negative')).toBeUndefined()
  }
  expect(recordInitiativeFeedback(state, put('1'), 'negative', 's')).toBe('balanced')
  expect(recordInitiativeFeedback(state, put('2'), 'negative', 's')).toBeUndefined()
  expect(initiativeLevel(state, 'owner', 'report')).toBe('balanced')
})

it('counts an explicit offer decision once and keeps feedback state bounded', () => {
  const { state } = setup()
  expect(recordOfferFeedback(state, 'owner', 'report', 'x', false)).toBe('balanced')
  expect(recordOfferFeedback(state, 'owner', 'report', 'x', true)).toBeUndefined()
  expect(recordOfferFeedback(state, 'owner', 'report', 'y', true)).toBe('eager')
  expect(recordOfferFeedback(state, 'owner', 'message', 'z', false)).toBe('balanced')
  expect(initiativeLevel(state, 'owner', 'report')).toBe('eager')
  state.transaction(() => {
    for (let i = 0; i < 550; i++) recordOfferFeedback(state, 'a' + i, 'message', String(i), false)
  })
  const saved = state.get<{ profiles: unknown[]; recent: unknown[] }>('kairos-initiative:preferences')!
  expect(saved.profiles).toHaveLength(128)
  expect(saved.recent).toHaveLength(512)
})
