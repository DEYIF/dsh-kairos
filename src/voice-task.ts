import { createHash } from 'node:crypto'
import { homeRunVisible } from '../scripts/home/archive.mjs'
import type { LookupResult } from './voice-lookup.ts'
import type { Grant } from './agreements.ts'
import type { RunStore } from './run-store.ts'

export interface VoiceTask {
  id: string
  epoch: number
  device: string
  turnId: string
  at: number
  followups?: string[]
  query: string
  answer?: string
  playback?: string
  completedAt?: number
  actionId?: string
  kind?: 'ticket' | 'search'
  status: 'running' | 'completed' | 'failed'
}

const day = 86_400_000
export const voiceTaskId = (epoch: number, device: string, requestId: string) =>
  createHash('sha256').update(JSON.stringify([epoch,device,requestId])).digest('hex').slice(0, 32)

// Prior versions saved the request in the audit log and used an exact queue key.
// Never infer identity from time proximity or use an unrelated /say as a result.
function previousTickets(store: RunStore, g: Grant, since: number, known: Set<string>) {
  const found: VoiceTask[] = []
  const prefix = 'voice:' + g.device + ':'
  for (const row of store.voiceRequests(g.epoch, since)) {
    const id = voiceTaskId(g.epoch, g.device, row.ref)
    if (known.has(id)) continue
    const turnId = row.ref.slice(0, row.ref.lastIndexOf(':'))
    if (!turnId || !row.ref.includes(':')) continue
    const source = store.get('origin', prefix + turnId)
    if (!source || source.actor !== g.device || source.epoch !== g.epoch || source.at < since ||
      source.outcome?.status !== 'delegated' || source.channel !== 'voice') continue
    const key = [g.epoch, null, null, 'response', null, 'harness:' + row.ref]
    const actionId = 'run-' + createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32)
    const a = store.get('action', actionId)
    if (!a || a.at < row.at || a.epoch !== g.epoch || a.channel !== 'voice' || a.purpose !== 'response' || a.run || a.sourceId) continue
    known.add(id)
    found.push({ id, epoch:g.epoch, device:g.device, at:source.at, turnId, query:source.text, status:'completed',
      answer:a.content, actionId, completedAt:a.at, playback:a.result ?? a.phase })
  }
  return found
}

export function voiceTasks(store: RunStore, grant: Grant, now: number): VoiceTask[] {
  const live = store.get('grant')
  if (!grant.active || !live?.active || live.epoch !== grant.epoch || live.device !== grant.device || live.since !== grant.since) return []
  const since = Math.max(grant.since, now - (process.env.KAIROS_HOME_DAYS === '1' ? 1 : 7) * day)
  const tasks = store.list('voice_task', grant.epoch, 500)
  const previous = previousTickets(store, grant, since, new Set(tasks.map(t => t.id)))
  if (!tasks.length && !previous.length) return []
  const unshared = store.unshared(grant.epoch)
  const blocked = store.list('run', grant.epoch).filter(r => (!r.end || r.end >= since) &&
    !homeRunVisible(grant, r, store.get('origin', r.sourceId), unshared, now))
  const hidden = (at: number) => blocked.some(r => at >= r.start && at <= (r.end ?? now))
  return tasks.concat(previous).filter(t => t.device === grant.device && t.at >= since && t.at <= now &&
    !hidden(t.at) && (!t.completedAt || !hidden(t.completedAt))).map(task => {
      if (task.status === 'running' && now-task.at > 12*60_000) return { ...task, status: 'failed' as const }
      const action = task.actionId && store.get('action', task.actionId)
      if (action && action.epoch === grant.epoch) return { ...task, playback: action.result ?? action.phase }
      if (task.kind === 'search') {
        const source = store.get('origin','voice:' + grant.device + ':' + task.turnId)
        if (source?.epoch === grant.epoch && source.playback) return { ...task, playback:source.playback,
          answer: source.playback === 'played' && source.answer || task.answer }
      }
      return task
    }).sort((a,b) => b.at-a.at)
}

export function recallTask(store: RunStore, grant: Grant, now: number, query: string, followup?: string): LookupResult {
  const tasks = voiceTasks(store, grant, now)
  const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
  const key = norm(query).replace(/刚才|上次|刚刚|之前|那个|这个|前面|查询|查的|结果|一下|多少|什么|重播|再说|帮我|说的|上一个|任务|进度|最新|是什么|怎么样|如何|再讲|一遍|一遍吧|查完了|查到|帮忙|继续说|的事|还记得/g,'')
  const parts = new Set(Array.from(key).slice(1).map((v,i) => key[i]+v))
  const ranked = tasks.map(task => {
    const source = norm(task.query + ' ' + (task.answer || ''))
    let score = key.length && source.includes(key) ? 2 + key.length : 0
    for (const pair of parts) if (source.includes(pair)) score++
    return { task, score }
  }).sort((a,b) => b.score-a.score)
  const best = ranked[0]
  // Short anaphoric questions can refer to a task that just finished even if
  // they use different words. Do not silently substitute an unrelated old fact.
  const relative = /刚才|刚刚|上一个|再说|刚查|重播|上次|那个|之前查|查完|再讲|进度|结果|查到|上一条|接着说/.test(query)
  if (!best || (!best.score && (key.length >= 2 || !relative || now-best.task.at > 30*60_000)))
    return { ok:false, status:'missing', error:'未找到匹配的语音任务，请确认所指的查询。' }
  const t = best.task
  if (followup && followup !== t.turnId && !t.followups?.includes(followup)) {
    store.save('voice_task', { ...t, followups: [...(t.followups ?? []), followup].slice(-24) })
  }
  if (t.status !== 'completed' || !t.answer) return { ok:true, status:t.status, query:t.query }
  return { ok:true, status:t.status, query:t.query, answer:t.answer.slice(0,1800), playback:t.playback }
}
