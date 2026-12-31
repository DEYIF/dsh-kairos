import type { MemoryRecord } from './global-memory.ts'
import type { VoiceTask } from './voice-task.ts'
import type { StudyKinds } from './study/model.ts'
import { DatabaseSync } from 'node:sqlite'
import type { Action, Agreement, Grant, Run, Source, Vote } from './agreements.ts'

// Delivery receipts for private Router turns live beside the existing seven-day
// activity log. They are never presented to the Router as new device commands.
export interface HomeEntry {
  id: string
  study?: string
  epoch: number
  at: number
  role: 'user' | 'assistant' | 'review'
  text: string
  serviceId?: string
  announcementId?: string
  imageId?: string
  suggestion?: string
  proactive?: boolean
  runs?: string[]
  worker?: boolean
  memoryIds?: string[]
}
type Kind = StudyKinds & {
  memory: MemoryRecord
  voice_task: VoiceTask, grant: Grant, origin: Source, agreement: Agreement, run: Run, action: Action, home: HomeEntry
  group_text: Pick<Source, 'id' | 'epoch' | 'at' | 'text'>
}
export interface Sample { run: string; track: string; tick: number; at: number; value: Vote; reason: string; frame: string }

export interface StreamEvent {
  id: string
  epoch: number
  at: number
  source: 'voice' | 'feishu' | 'app' | 'vision'
  actor: string
  text: string
  reply?: string
  meta?: Record<string, unknown>
  distilledAt?: number
}

// Small documents and queues share a transaction. High frequency observations never
// touch state.json. One unique acquisition can count at most once per track.
export class RunStore {
  private db: DatabaseSync
  private depth = 0
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS records(kind TEXT, id TEXT, epoch INTEGER, at INTEGER,
        body TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE INDEX IF NOT EXISTS by_scope ON records(kind,epoch,at DESC);
      CREATE INDEX IF NOT EXISTS by_study_run ON records(kind,json_extract(body,'$.run'),at)
        WHERE kind IN ('study_turn','study_event','study_question');
      CREATE TABLE IF NOT EXISTS samples(run TEXT, track TEXT, tick INTEGER, at INTEGER, value TEXT, reason TEXT, frame TEXT,
        PRIMARY KEY(run,track,tick), UNIQUE(run,track,frame));
      CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY, epoch INTEGER, at INTEGER, event TEXT, ref TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS log_by_scope ON audit(epoch,seq DESC);
      CREATE TABLE IF NOT EXISTS event_stream(
        id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        at INTEGER NOT NULL,
        source TEXT NOT NULL,
        actor TEXT NOT NULL,
        text TEXT NOT NULL,
        reply TEXT,
        meta TEXT,
        distilled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS event_stream_by_epoch ON event_stream(epoch, at DESC);
      CREATE INDEX IF NOT EXISTS event_stream_pending ON event_stream(epoch, distilled_at, at ASC);`)
  }

  atomic<T>(fn: () => T): T {
    if (this.depth) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this.depth++
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    } finally { this.depth-- }
  }

  save<K extends keyof Kind>(kind: K, obj: Kind[K]) {
    let id = 'current'
    if ('id' in obj) id = obj.id
    const at = 'at' in obj ? obj.at : 'updated' in obj ? obj.updated : 'start' in obj ? obj.start : obj.since
    this.db.prepare(`INSERT INTO records(kind,id,epoch,at,body) VALUES(?,?,?,?,?)
      ON CONFLICT(kind,id) DO UPDATE SET epoch=excluded.epoch,at=excluded.at,body=excluded.body`)
      .run(kind, id, obj.epoch, at, JSON.stringify(obj))
    return obj
  }

  get<K extends keyof Kind>(kind: K, id = 'current'): Kind[K] | undefined {
    const row = this.db.prepare('SELECT body FROM records WHERE kind=? AND id=?').get(kind, id)
    if (row) return JSON.parse(String(row.body)) as Kind[K]
  }

  list<K extends keyof Kind>(kind: K, epoch: number, max = -1): Kind[K][] {
    return this.db.prepare('SELECT body FROM records WHERE kind=? AND epoch=? ORDER BY at DESC,rowid DESC LIMIT ?')
      .all(kind, epoch, max).map(row => JSON.parse(String(row.body)) as Kind[K])
  }

  plannerContext(grant: Grant, s: Source): Source[] {
    if (s.channel !== 'feishu') return this.list('origin', grant.epoch, 30).filter(e => !e.study)
    // Limit after scoping so other groups and interleaved device turns cannot
    // displace the conversation. A processed request still informs semantics.
    return this.db.prepare(`SELECT body FROM records WHERE kind='origin' AND epoch=? AND at BETWEEN ? AND ?
      AND id<>? AND json_extract(body,'$.study') IS NULL AND json_extract(body,'$.channel')='feishu' AND length(json_extract(body,'$.actor'))>0
      AND json_extract(body,'$.chat')=? AND json_extract(body,'$.appId') IS ? AND json_extract(body,'$.tenantKey') IS ?
      ORDER BY at DESC,rowid DESC LIMIT 10`)
      .all(grant.epoch, grant.since, s.at, s.id, s.chat ?? null, s.appId ?? null, s.tenantKey ?? null)
      .reverse().map(row => JSON.parse(String(row.body)) as Source)
  }

  groupOrigins(epoch: number, since: number, now: number) {
    return this.db.prepare(`SELECT o.body, json_extract(t.body,'$.text') AS original FROM records o
      LEFT JOIN records t ON t.kind='group_text' AND t.id=o.id AND t.epoch=o.epoch AND t.at=o.at
      WHERE o.kind='origin' AND o.epoch=? AND o.at BETWEEN ? AND ? AND json_extract(o.body,'$.channel')='feishu'
      ORDER BY o.at DESC,o.rowid DESC`).all(epoch, since, now)
      .map(row => ({ source: JSON.parse(String(row.body)) as Source, original: row.original as string | null }))
  }

  pending(epoch: number) {
    return this.db.prepare(`SELECT body FROM records WHERE kind='action' AND epoch=? AND
      json_extract(body,'$.phase') IN ('queued','submitted') ORDER BY at ASC`).all(epoch)
      .map(row => JSON.parse(String(row.body)) as Action)
  }

  ending(epoch: number) {
    return this.db.prepare(`SELECT body FROM records WHERE kind='run' AND epoch=? AND
      json_extract(body,'$.pendingReportAt') IS NOT NULL ORDER BY at DESC`).all(epoch)
      .map(row => JSON.parse(String(row.body)) as Run)
  }

  open(epoch: number) {
    return this.db.prepare(`SELECT body FROM records WHERE kind='run' AND epoch=? AND
      json_extract(body,'$.end') IS NULL ORDER BY at DESC`).all(epoch)
      .map(row => JSON.parse(String(row.body)) as Run)
  }

  related<K extends 'origin' | 'action' | 'study_turn' | 'study_event' | 'study_question'>(kind: K, run: string): Kind[K][] {
    return this.db.prepare(`SELECT body FROM records WHERE kind=? AND json_extract(body,'$.run')=? ORDER BY at ASC`)
      .all(kind, run).map(row => JSON.parse(String(row.body)) as Kind[K])
  }

  sample(s: Sample) {
    return this.db.prepare('INSERT OR IGNORE INTO samples(run,track,tick,at,value,reason,frame) VALUES(?,?,?,?,?,?,?)')
      .run(s.run, s.track, s.tick, s.at, s.value, s.reason.slice(0, 160), s.frame).changes === 1
  }

  measurements(run: string, track: string) {
    return this.db.prepare('SELECT * FROM samples WHERE run=? AND track=? ORDER BY tick').all(run, track) as unknown as Sample[]
  }

  log(epoch: number, at: number, event: string, ref: string, detail = '') {
    this.db.prepare('INSERT INTO audit(epoch,at,event,ref,detail) VALUES(?,?,?,?,?)').run(epoch, at, event, ref, detail.slice(0, 250))
  }

  voiceRequests(epoch: number, since: number) {
    return this.db.prepare("SELECT ref,at FROM audit WHERE epoch=? AND event='harness_task' AND at>=? ORDER BY at DESC LIMIT 500")
      .all(epoch, since) as unknown as { ref: string; at: number }[]
  }

  events(epoch: number, max = 60) {
    return this.db.prepare('SELECT * FROM audit WHERE epoch=? ORDER BY seq DESC LIMIT ?').all(epoch, max)
  }

  unshared(epoch: number) {
    return new Set(this.db.prepare("SELECT ref FROM audit WHERE epoch=? AND event='unshare'")
      .all(epoch).map(row => String(row.ref)))
  }

  deleteNote(epoch: number, id: string) {
    this.db.prepare("DELETE FROM records WHERE kind='memory' AND epoch=? AND id=?").run(epoch, id)
  }

  recordEvent(e: StreamEvent) {
    this.db.prepare(`INSERT INTO event_stream(id,epoch,at,source,actor,text,reply,meta,distilled_at)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        reply=COALESCE(excluded.reply,event_stream.reply),
        meta=COALESCE(excluded.meta,event_stream.meta)`)
      .run(e.id, e.epoch, e.at, e.source, e.actor, e.text, e.reply ?? null,
        e.meta ? JSON.stringify(e.meta) : null, e.distilledAt ?? null)
  }

  private mapStreamEvent(row: Record<string, unknown>): StreamEvent {
    return {
      id: String(row.id),
      epoch: Number(row.epoch),
      at: Number(row.at),
      source: String(row.source) as StreamEvent['source'],
      actor: String(row.actor),
      text: String(row.text),
      ...(row.reply != null ? { reply: String(row.reply) } : {}),
      ...(row.meta != null ? { meta: JSON.parse(String(row.meta)) as Record<string, unknown> } : {}),
      ...(row.distilled_at != null ? { distilledAt: Number(row.distilled_at) } : {}),
    }
  }

  listEvents(epoch: number, limit = 100): StreamEvent[] {
    return this.db.prepare('SELECT * FROM event_stream WHERE epoch=? ORDER BY at DESC, rowid DESC LIMIT ?')
      .all(epoch, limit).map(row => this.mapStreamEvent(row as Record<string, unknown>))
  }

  pendingEvents(epoch: number, limit = 20): StreamEvent[] {
    return this.db.prepare('SELECT * FROM event_stream WHERE epoch=? AND distilled_at IS NULL ORDER BY at ASC, rowid ASC LIMIT ?')
      .all(epoch, limit).map(row => this.mapStreamEvent(row as Record<string, unknown>))
  }

  markEventsDistilled(ids: string[], at: number) {
    if (!ids.length) return
    this.atomic(() => {
      const stmt = this.db.prepare('UPDATE event_stream SET distilled_at=? WHERE id=?')
      for (const id of ids) stmt.run(at, id)
    })
  }

  expire(before: number) {
    this.atomic(() => {
      this.db.prepare("DELETE FROM records WHERE kind IN ('study_event','study_turn') AND at<?").run(before)
      this.db.prepare("DELETE FROM records WHERE kind='study_run' AND json_extract(body,'$.end')<?").run(before)
      this.db.prepare(`DELETE FROM samples WHERE run IN
        (SELECT id FROM records WHERE kind='run' AND json_extract(body,'$.end')<?)`).run(before)
      this.db.prepare(`DELETE FROM records WHERE (kind IN ('action','origin','home','voice_task','group_text') AND at<?)
        OR (kind='run' AND json_extract(body,'$.end')<?)
        OR (kind='agreement' AND json_extract(body,'$.state')='disabled' AND at<?)`).run(before, before, before)
      this.db.prepare('DELETE FROM audit WHERE at<?').run(before)
      this.db.prepare('DELETE FROM event_stream WHERE distilled_at IS NOT NULL AND at<?').run(before - 23 * 86400_000)
    })
  }

  close() { this.db.close() }
}
