import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { createStatusServer } from '../scripts/status/server.mjs'
import { storySnapshot } from '../scripts/status/story/snapshot.mjs'

const at = '2026-12-17T17:13:30.000+08:00'
const event = {
  at, recordedAt: at, traceId: 'private-trace', observationId: 'private-observation',
  serviceId: 'private-service', actionId: 'private-action', modality: 'vision',
  kind: 'sample', decision: 'schedule', modelValue: 'yes', modelReason: '示例理由',
  goal: '示例目标', text: '现场文字 https://local.invalid/?token=xyz 13512345678 sk-secret XYZ@secret.local',
  harness: 'token=private_token', frameTimes: [at, 'not a date'],
  evidence: [{ observationId: 'private-source', at, modality: 'feishu', text: '历史文字', kind: 'cold_graph' }],
}
const action = {
  traceId: event.traceId, serviceId: event.serviceId, actionId: event.actionId, actor: 'private-user',
  status: 'played', action: 'voice', outboxIds: ['private-outbox'], deliveredAt: at,
}
const state = {
  'kairos-service:timeline': [event],
  'kairos-service:action:private-action': action,
  'other-module': { text: 'private-unrelated' },
}

describe('service story', () => {
  it('only counts current open offers, keeping their details off the read-only display', () => {
    const offer = {
      status: 'open', id: 'private-id', sourceId: 'private-source', text: 'private-text',
      title: 'private-title', createdAt: at, expiresAt: '2099-01-01T00:00:00Z',
    }
    const entries = {
      'kairos-service:offer:private-id': offer,
      'kairos-service:offer:accepted': { ...offer, id: 'accepted', status: 'accepted' },
      'kairos-service:offer:expired': { ...offer, id: 'expired', expiresAt: '2020-01-01T00:00:00Z' },
    }
    const snapshot = storySnapshot(entries, Date.parse(at), true)
    expect(snapshot.openOfferCount).toBe(1)
    expect(JSON.stringify(snapshot)).not.toContain('private-')
    expect(storySnapshot(entries, Date.parse(at) + 1).openOfferCount).toBe(0)
    expect(storySnapshot({ ...entries, 'kairos-service:revoked:private-source': true }, 0).openOfferCount).toBe(0)
  })

  it('keeps structured evidence and aliases, suppresses untrusted text and masks common secrets on opt-in', () => {
    const visible = storySnapshot(state, 0, true)
    const hidden = storySnapshot(state, 0)
    expect(JSON.stringify(hidden)).not.toMatch(/现场|示例|历史|private|secret|token|135123/)
    expect(JSON.stringify(visible)).not.toMatch(/private|secret|token|135123/)
    expect(visible.events[0]).toMatchObject({
      id: hidden.events[0].id, trace: hidden.events[0].trace, reason: '示例理由', text: expect.stringContaining('现场文字'),
      frameTimes: [new Date(at).toISOString()], delivery: { status: 'played', outbox: [expect.any(String)] },
      evidence: [{ text: '历史文字', kind: 'cold_graph', modality: 'feishu' }],
    })
    const unknown = storySnapshot({ 'kairos-service:timeline': [
      { ...event, modality: 'private', kind: 'private', modelValue: 'private', decision: 'private' },
    ] }, 0)
    expect(JSON.stringify(unknown)).not.toContain('private')
    expect(unknown.events[0].delivery).toBeUndefined()
  })

  it('does not join a receipt from another trace or misreport a voice Outbox sent status as played', () => {
    const withAction = (changes: object) => storySnapshot({
      ...state, 'kairos-service:action:private-action': { ...action, ...changes },
    }, 0).events[0]
    expect(withAction({ serviceId: 'another' }).delivery).toBeUndefined()
    expect(withAction({ traceId: 'another' }).delivery).toBeUndefined()
    expect(withAction({ status: 'sent', deliveredAt: undefined }).delivery.status).toBe('sent')
  })

  it('respects source and ingestion cutoffs, hides text derived from older or revoked evidence', () => {
    const start = Date.parse(at)
    expect(storySnapshot(state, start + 1, true).events).toHaveLength(0)
    const old = new Date(start - 1).toISOString()
    const snapshot = storySnapshot({
      ...state,
      'kairos-service:timeline': [{ ...event, at: old }, { ...event, recordedAt: old },
        { ...event, evidence: [{ ...event.evidence[0], at: old }] }],
    }, start, true)
    expect(snapshot.events).toHaveLength(1)
    expect(snapshot.events[0].restricted).toBe(true)
    expect(JSON.stringify(snapshot)).not.toMatch(/示例|历史|现场/)
    const revoked = storySnapshot({ ...state, 'kairos-service:revoked:private-source': true }, 0, true)
    expect(revoked.events[0].evidence).toHaveLength(0)
    expect(JSON.stringify(revoked)).not.toMatch(/示例|历史|现场/)
    expect(storySnapshot({ ...state, 'kairos-service:revoked:private-observation': true }, 0, true).events).toHaveLength(0)
  })

  it('serves a read-only local story without running the supervisor or opening a stream', async () => {
    const runSupervisor = vi.fn()
    const server = createStatusServer({ supervisorPort: 3083, runSupervisor, readStory: async () => state })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    try {
      for (const path of ['/story', '/story/app.js', '/story/style.css']) {
        const response = await fetch(base + path)
        expect(response.status).toBe(200)
        expect(response.headers.get('content-security-policy')).toContain("default-src 'self'")
        expect(await response.text()).not.toContain('/api/esp32/stream')
      }
      const url = base + '/api/story?since=0'
      expect((await fetch(base + '/api/story')).status).toBe(400)
      expect((await fetch(url, { method: 'POST' })).status).toBe(404)
      expect((await fetch(url, { headers: { Origin: 'https://example.org' } })).status).toBe(403)
      expect(await (await fetch(url)).text()).not.toContain('示例理由')
      const visible = await fetch(url, { headers: { 'X-Kairos-Story': 'excerpts' } })
      expect(visible.headers.get('cache-control')).toBe('no-store')
      expect(await visible.text()).toContain('示例理由')
      expect(runSupervisor).not.toHaveBeenCalled()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
