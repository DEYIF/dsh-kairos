import { z } from 'zod'
import type { ToolContext } from './contracts.ts'

const id = z.string().min(1).max(120).regex(/^[\w.:-]+$/)
export const lookupSchema = z.strictObject({
  deviceId: id.max(80), turnId:id, requestId:z.string().min(3).max(260).regex(/^[\w.:-]+$/), at:z.iso.datetime({ offset:true }),
  observationEpoch:id, kind:z.enum(['recall','search']), query:z.string().trim().min(1).max(500),
})
export type VoiceLookup = z.infer<typeof lookupSchema>
export interface LookupResult {
  ok: boolean
  status: 'running' | 'failed' | 'completed' | 'missing' | 'denied'
  query?: string
  answer?: string
  error?: string
  sources?: string[]
  playback?: string
}

type SearchHit = { url: string; title?: string; snippet?: string; publishedAt?: string; summary?: string }
interface SearchHost {
  get(key: 'web'): {
    searchReady?(provider?: string): Promise<boolean>
    search(request: { query: string; maxResults: number; llmProvider?: string }, signal: AbortSignal):
      Promise<{ content?: string; sources: SearchHit[] }>
  }
  agents?: { get(id: string): { model?: { current(): {provider?:string} | undefined } } | undefined }
}
const clean = (s = '', n = 480) => s.replace(/[<>\u0000-\u001f]|https?:\/\/\S+|(?:ou|oc|cli)_[\w-]+/gi,' ').trim().slice(0,n)

async function webRoute(context: ToolContext | undefined, master: string) {
  const ctx = context as unknown as SearchHost
  const web = ctx.get('web')
  const llmProvider = ctx.agents?.get(master)?.model?.current?.()?.provider ?? 'deepseek-account'
  if (!web?.search || (web.searchReady && !await web.searchReady(llmProvider))) throw new Error('Search unavailable')
  return { web, llmProvider }
}

// Probes the configured DSH provider only. No test query or session is sent.
export async function hasSearch(context: ToolContext | undefined, master: string) {
  try { await webRoute(context, master); return true } catch { return false }
}

function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}

// Use the same search service and account route as the active DSH model.
// Only the specific public query is passed to it, never device or memory data.
export async function searchWeb(context: ToolContext | undefined, master: string, query: string, signal: AbortSignal): Promise<LookupResult> {
  const unavailable: LookupResult = { ok:false, status:'failed', error:'本次未取得可核实的搜索结果。' }
  try {
    signal.throwIfAborted()
    if (/(?:^|\b)(?:ou|oc|cli)_[\w-]{6,}|(?:api[_-]?key|access[_-]?token)\s*[:=]/i.test(query)) return unavailable
    const { web, llmProvider } = await cancellable(webRoute(context, master), signal)
    signal.throwIfAborted()
    const result = await cancellable(web.search({ query, maxResults: 5, llmProvider }, signal), signal)
    signal.throwIfAborted()
    const lines = [], sources = new Set<string>()
    for (const hit of result.sources.slice(0,5)) {
      let url
      try { url = new URL(hit.url) } catch { continue }
      if (!/^https?:$/.test(url.protocol) || !url.hostname) continue
      const excerpt = clean(hit.summary || hit.snippet)
      if (!excerpt && !result.content?.trim()) continue
      sources.add(url.hostname)
      lines.push([url.hostname, clean(hit.publishedAt,30), clean(hit.title,90), excerpt].filter(Boolean).join(' '))
    }
    if (!sources.size) return unavailable
    const answer = [clean(result.content,640),...lines].filter(Boolean).join('\n').slice(0,2000)
    return { ok:true, status:'completed', sources:[...sources], answer }
  } catch { return unavailable }
}
