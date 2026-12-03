import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { MemoryStore } from './store.ts'

const id = z.string().min(1).max(200)
export const externalChannel = z.enum(['feishu-private', 'esp32'])
export const noticeChannel = z.enum(['local-file', ...externalChannel.options])

export const terminalBindingSchema = z.discriminatedUnion('channel', [
  z.strictObject({ scopeId: id, recipientId: id, channel: z.literal('feishu-private'),
    destination: z.string().regex(/^ou_[A-Za-z0-9_-]{1,150}$/u) }),
  z.strictObject({ scopeId: id, recipientId: id, channel: z.literal('esp32'),
    destination: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u)
      .refine(value => value !== 'local' && value !== 'kairos-szpi', 'Use the board ID from the gateway'),
    audienceEndpointId: id.optional() }),
])

type TerminalInput = z.output<typeof terminalBindingSchema>
export type ExternalChannel = z.output<typeof externalChannel>
export interface TerminalRef { id: string; revision: number }
export type TerminalBinding = TerminalInput & TerminalRef & { active: boolean }

export class TerminalRoutes {
  constructor(private readonly store: MemoryStore, private readonly supported: readonly ExternalChannel[]) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS v2_terminal_route (
      id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, recipient_id TEXT NOT NULL, channel TEXT NOT NULL,
      destination TEXT NOT NULL, revision INTEGER NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
      FOREIGN KEY (scope_id,recipient_id) REFERENCES memory_person(scope_id,id)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS v2_terminal_active_route
      ON v2_terminal_route(scope_id,recipient_id,channel) WHERE active=1;
    CREATE UNIQUE INDEX IF NOT EXISTS v2_terminal_destination
      ON v2_terminal_route(scope_id,channel,destination) WHERE active=1;`)
    const columns = store.db.prepare('PRAGMA table_info(v2_terminal_route)').all()
    if (!columns.some(column => column.name === 'audience_endpoint_id')) {
      store.db.exec('ALTER TABLE v2_terminal_route ADD COLUMN audience_endpoint_id TEXT')
    }
  }

  bind(input: TerminalInput): TerminalBinding {
    const target = terminalBindingSchema.parse(input)
    if (!this.supported.includes(target.channel)) throw new Error('Terminal has no configured bridge')
    if (!this.store.getPerson(target.scopeId, target.recipientId)) throw new Error('Terminal recipient is unknown')
    const id = 'terminal:' + createHash('sha256').update(JSON.stringify([
      target.scopeId, target.recipientId, target.channel, target.destination,
    ])).digest('hex')
    return this.store.transaction(() => {
      const previous = this.find(target.scopeId, target.recipientId, target.channel)
      const audienceEndpointId = target.channel === 'esp32' ? target.audienceEndpointId : undefined
      const previousEndpoint = previous?.channel === 'esp32' ? previous.audienceEndpointId : undefined
      if (previous?.id === id && previousEndpoint === audienceEndpointId) return previous
      if (previous && previous.id !== id) this.disable(target.scopeId, previous.id)
      this.store.db.prepare(`INSERT INTO v2_terminal_route
        (id, scope_id, recipient_id, channel, destination, revision, active, audience_endpoint_id)
        VALUES (?, ?, ?, ?, ?, 1, 1, ?) ON CONFLICT(id) DO UPDATE SET active=1,
        revision=v2_terminal_route.revision+1, audience_endpoint_id=excluded.audience_endpoint_id`)
        .run(id, target.scopeId, target.recipientId, target.channel, target.destination, audienceEndpointId ?? null)
      return this.find(target.scopeId, target.recipientId, target.channel)!
    })
  }

  disable(scopeId: string, id: string): boolean {
    return this.store.db.prepare(`UPDATE v2_terminal_route SET active=0, revision=revision+1
      WHERE scope_id=? AND id=? AND active=1`).run(scopeId, id).changes === 1
  }

  find(scopeId: string, recipientId: string, channel: string): TerminalBinding | undefined {
    if (!this.supported.includes(channel as ExternalChannel)) return
    const fields = this.store.db.prepare(`SELECT id,destination,revision,audience_endpoint_id FROM v2_terminal_route
      WHERE scope_id=? AND recipient_id=? AND channel=? AND active=1`).get(scopeId, recipientId, channel)
    if (!fields) return
    const input = terminalBindingSchema.parse({ scopeId, recipientId, channel, destination: fields.destination,
      ...(fields.audience_endpoint_id !== null && { audienceEndpointId: fields.audience_endpoint_id }) })
    return { ...input, id: String(fields.id), revision: Number(fields.revision), active: true }
  }

  resolve(scopeId: string, recipientId: string, channel: string, ref: TerminalRef | undefined): TerminalBinding | undefined {
    if (!ref) return
    const route = this.find(scopeId, recipientId, channel)
    if (route?.id === ref.id && route.revision === ref.revision) return route
  }
}
