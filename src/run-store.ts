import { DatabaseSync } from 'node:sqlite'
import type { Action, Agreement, Grant, Run, Source, Vote } from './agreements.ts'

type Kind = { grant: Grant, origin: Source, agreement: Agreement, run: Run, action: Action }
export interface Sample { run: string; track: string; tick: number; at: number; value: Vote; reason: string; frame: string }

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
      CREATE TABLE IF NOT EXISTS samples(run TEXT, track TEXT, tick INTEGER, at INTEGER, value TEXT, reason TEXT, frame TEXT,
        PRIMARY KEY(run,track,tick), UNIQUE(run,track,frame));
      CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY, epoch INTEGER, at INTEGER, event TEXT, ref TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS log_by_scope ON audit(epoch,seq DESC);`)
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

  related<K extends 'origin' | 'action'>(kind: K, run: string): Kind[K][] {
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

  events(epoch: number, max = 60) {
    return this.db.prepare('SELECT * FROM audit WHERE epoch=? ORDER BY seq DESC LIMIT ?').all(epoch, max)
  }

  expire(before: number) {
    this.atomic(() => {
      this.db.prepare(`DELETE FROM samples WHERE run IN
        (SELECT id FROM records WHERE kind='run' AND json_extract(body,'$.end')<?)`).run(before)
      this.db.prepare(`DELETE FROM records WHERE (kind IN ('action','origin') AND at<?)
        OR (kind='run' AND json_extract(body,'$.end')<?)
        OR (kind='agreement' AND json_extract(body,'$.state')='disabled' AND at<?)`).run(before, before, before)
      this.db.prepare('DELETE FROM audit WHERE at<?').run(before)
    })
  }

  close() { this.db.close() }
}
