import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { isAbsolute, normalize } from 'node:path'
import { z } from 'zod'
import { readCalendarFeed } from './calendar-feed.ts'
import type { CalendarWindow } from './calendar-feed.ts'
import type { NativeIngress, ObservedConnectorActivity } from './native.ts'
import type { SourceAccess } from './source-access.ts'
import type { MemoryStore } from './store.ts'

const predicate = { key: 'calendar.window_active', value: true } as const
const key = z.string().trim().min(1).max(200)
const absolutePath = z.string().min(1).max(2_048).refine(isAbsolute)
const configuration = z.array(z.strictObject({
  filePath: absolutePath,
  uid: z.string().min(1).max(1_024),
  endpointId: key,
  scopeId: key,
  actorId: key,
  purpose: key,
  token: z.string().regex(/^kairos-src-[A-Za-z0-9_-]{43}$/u),
})).max(16).refine(feeds => new Set(feeds.map(feed => feed.endpointId)).size === feeds.length)
type CalendarFeed = z.infer<typeof configuration>[number]

type OpenWindow = Pick<CalendarWindow, 'startsAt' | 'endsAt'> & { externalId: string; observed: ObservedConnectorActivity }
type FeedState = { id: string; sequence: number; pending_revision: string | null; open_window: string | null }

const schema = `CREATE TABLE IF NOT EXISTS v2_calendar_feed_state (
  id TEXT PRIMARY KEY NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence >= 0),
  pending_revision TEXT,
  open_window TEXT CHECK(json_valid(open_window))
) STRICT`

function feedId(feed: CalendarFeed): string {
  return createHash('sha256').update(JSON.stringify([
    feed.scopeId, feed.actorId, feed.purpose, feed.endpointId, normalize(feed.filePath), feed.uid,
  ])).digest('hex')
}

async function readConfiguration(path?: string): Promise<CalendarFeed[]> {
  if (!path || !isAbsolute(path) || /^[\\/]{2}/u.test(path)) return []
  try {
    if (!(await stat(path)).isFile()) return []
    const file = await open(path, 'r')
    try {
      if (!(await file.stat()).isFile()) return []
      const bytes = Buffer.alloc(65_537)
      let length = 0
      while (length < bytes.length) {
        const result = await file.read(bytes, length, bytes.length - length, null)
        if (!result.bytesRead) break
        length += result.bytesRead
      }
      if (length === bytes.length) return []
      const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, length))
      return configuration.parse(JSON.parse(raw))
    } finally { await file.close() }
  } catch { return [] }
}

/** The local feed emits only the selected window as typed connector evidence. */
export class CalendarFeedSource {
  constructor(
    private readonly store: MemoryStore,
    private readonly native: Pick<NativeIngress, 'recordStructuredConnector' | 'withdrawProviderActivity'>,
    private readonly access: Pick<SourceAccess, 'authorize' | 'authorizeObservedActivity'>,
    private readonly configurationPath?: string,
  ) {
    store.db.exec(schema)
  }

  async tick(signal?: AbortSignal, clock: () => number = Date.now): Promise<string[]> {
    const feeds = await readConfiguration(this.configurationPath)
    const now = clock()
    const entries = await Promise.all(feeds.map(async feed => ({
      feed, id: feedId(feed), snapshot: this.authorization(feed) && await readCalendarFeed(feed, now),
    })))
    if (signal?.aborted) return []
    const decidedAt = clock()
    const remembered = this.store.db.prepare(`SELECT * FROM v2_calendar_feed_state
      WHERE open_window IS NOT NULL OR pending_revision IS NOT NULL`).all() as unknown as FeedState[]
    if (!entries.length && !remembered.length) return []
    const actionIds: string[] = []
    this.store.transaction(() => {
      const currentIds = new Set(entries.map(entry => entry.id))
      for (const row of remembered) {
        if (!currentIds.has(row.id)) actionIds.push(...this.retire(row, decidedAt))
      }
      for (const { feed, id, snapshot } of entries) {
        const row = this.store.db.prepare('SELECT * FROM v2_calendar_feed_state WHERE id=?').get(id) as FeedState | undefined
        const observed = snapshot && this.authorization(feed)
        const window = snapshot && 'window' in snapshot ? snapshot.window : undefined
        const sequence = window?.sequence ?? (snapshot && 'sequence' in snapshot ? snapshot.sequence : undefined)
        if (observed && row && sequence !== undefined && sequence < row.sequence) continue

        const externalId = window && this.externalId(id, window)
        const lastOpen = row?.open_window ? JSON.parse(row.open_window) as OpenWindow : undefined
        const active = window && window.startsAt <= decidedAt && decidedAt < window.endsAt
        if (active && row && lastOpen && observed && observed.credentialId === lastOpen.observed.credentialId &&
          window.startsAt === lastOpen.startsAt && window.endsAt === lastOpen.endsAt) {
          // A metadata-only revision cannot restart an existing episode or repeat a notice.
          if (window.sequence > row.sequence) this.remember(id, window.sequence, { open: lastOpen })
          continue
        }
        if (lastOpen && row) actionIds.push(...this.retire(row, decidedAt))
        if (!window || !observed || !externalId || window.endsAt <= decidedAt) {
          const highWater = observed && sequence !== undefined ? sequence : row?.sequence
          if (highWater !== undefined && (row?.pending_revision || row?.sequence !== highWater)) this.remember(id, highWater)
          continue
        }
        if (row && window.sequence === row.sequence && row.pending_revision !== externalId) {
          if (row.pending_revision) this.remember(id, row.sequence)
          continue
        }
        if (!active) {
          if (row?.pending_revision !== externalId) this.remember(id, window.sequence, { pending: externalId })
          continue
        }
        this.remember(id, window.sequence, { pending: externalId })
        const status = this.native.recordStructuredConnector({
          endpointId: feed.endpointId, externalId, capturedFrom: new Date(decidedAt).toISOString(),
          activityStartedAt: new Date(window.startsAt).toISOString(), activityEndsAt: new Date(window.endsAt).toISOString(),
          facts: [{ ...predicate, truth: true }],
        }, decidedAt, observed, ids => actionIds.push(...ids))
        if (status === 'recorded') this.remember(id, window.sequence, {
          open: { externalId, observed, startsAt: window.startsAt, endsAt: window.endsAt },
        })
      }
    })
    return actionIds
  }

  private authorization(feed: CalendarFeed): ObservedConnectorActivity | undefined {
    const route = this.access.authorize(feed.token, 'connector')
    if (route?.endpointId !== feed.endpointId || !route.evidence?.some(item =>
      item.key === predicate.key && item.values.includes(predicate.value))) return
    const observed = this.access.authorizeObservedActivity(feed.token)
    const plan = observed?.plan
    if (observed?.predicate.key === predicate.key && observed.predicate.value === predicate.value &&
      plan?.providerActivityWindow && plan.endpointId === feed.endpointId && plan.scopeId === feed.scopeId &&
      plan.actorId === feed.actorId && plan.purpose === feed.purpose) return observed
  }

  private externalId(id: string, window: CalendarWindow): string {
    return 'calendar:' + createHash('sha256').update(JSON.stringify([id, window.occurrenceId, window.revision])).digest('hex')
  }

  private retire(state: FeedState, now: number): string[] {
    const window = state.open_window ? JSON.parse(state.open_window) as OpenWindow : undefined
    const actionIds = window ? this.native.withdrawProviderActivity(window.observed, window.externalId, now) : []
    this.remember(state.id, state.sequence)
    return actionIds
  }

  private remember(id: string, sequence: number, window?: { pending: string } | { open: OpenWindow }): void {
    this.store.db.prepare(`INSERT INTO v2_calendar_feed_state VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      sequence=excluded.sequence, pending_revision=excluded.pending_revision, open_window=excluded.open_window`)
      .run(id, sequence, window && 'pending' in window ? window.pending : null,
        window && 'open' in window ? JSON.stringify(window.open) : null)
  }
}
