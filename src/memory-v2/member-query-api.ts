import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { DeviceApiHost } from '../device-api.ts'
import { boundedJson, memberQueryCredentialSchema, send } from './control.ts'
import { queryMemory } from './query.ts'
import type { MemoryStore } from './store.ts'

const id = z.string().min(1).max(200)
const instant = z.number().int().nonnegative()
const credentialId = z.uuid()
const tokenPattern = /^kairos-read-[A-Za-z0-9_-]{43}$/u
const maximumLifetimeMs = 24 * 60 * 60 * 1000

const queryBody = z.strictObject({
  subjectPersonId: id.optional(),
  query: z.string().trim().max(200).optional(),
  at: instant.optional(),
  limit: z.number().int().min(1).max(40).optional(),
})

type CredentialInput = z.infer<typeof memberQueryCredentialSchema>
type MemberIdentity = Pick<CredentialInput, 'scopeId' | 'principalId' | 'purpose'>

const schema = `
  CREATE TABLE IF NOT EXISTS v2_member_query_credential (
    id TEXT PRIMARY KEY NOT NULL,
    token_digest BLOB NOT NULL UNIQUE CHECK(length(token_digest)=32),
    scope_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    valid_until INTEGER NOT NULL CHECK(valid_until>issued_at),
    revoked_at INTEGER,
    FOREIGN KEY (scope_id, principal_id) REFERENCES memory_person(scope_id, id)
  ) STRICT;
`

function digest(token: string): Buffer {
  return createHash('sha256').update(token, 'ascii').digest()
}

export class MemberQueryAccess {
  constructor(private readonly store: MemoryStore) { store.db.exec(schema) }

  issue(input: CredentialInput, now = Date.now()): { id: string; token: string; validUntil: number } {
    const { scopeId, principalId, purpose, validUntil } = memberQueryCredentialSchema.parse(input)
    if (!instant.safeParse(now).success || validUntil <= now || validUntil - now > maximumLifetimeMs) {
      throw new Error('Member query credential must expire within 24 hours')
    }
    return this.store.transaction(() => {
      if (!this.store.getPerson(scopeId, principalId)) throw new Error('Member query credential requires an enrolled member')
      const id = randomUUID()
      const token = 'kairos-read-' + randomBytes(32).toString('base64url')
      this.store.db.prepare(
        'INSERT INTO v2_member_query_credential (id,token_digest,scope_id,principal_id,purpose,issued_at,valid_until) VALUES (?,?,?,?,?,?,?)',
      ).run(id, digest(token), scopeId, principalId, purpose, now, validUntil)
      return { id, token, validUntil }
    })
  }

  revoke(id: string, now = Date.now()): boolean {
    if (!credentialId.safeParse(id).success || !instant.safeParse(now).success) return false
    return this.store.db.prepare('UPDATE v2_member_query_credential SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
      .run(now, id).changes === 1
  }

  authorize(token: string, now = Date.now()): MemberIdentity | undefined {
    if (!tokenPattern.test(token) || !instant.safeParse(now).success) return
    return this.store.db.prepare(
      'SELECT scope_id AS scopeId, principal_id AS principalId, purpose FROM v2_member_query_credential ' +
      'WHERE token_digest=? AND issued_at<=? AND valid_until>? AND revoked_at IS NULL',
    ).get(digest(token), now, now) as MemberIdentity | undefined
  }
}

export function registerMemberQuery(web: DeviceApiHost, access: MemberQueryAccess, store: MemoryStore): () => void {
  return web.register({
    kind: 'exact', path: '/kairos/api/memory-v2/query',
    async handler(request, response) {
      const token = request.headers['x-kairos-query-token']
      if (typeof token !== 'string' || !access.authorize(token)) return send(response, { error: 'Unauthorized' }, 401)
      if (request.method !== 'POST') return send(response, { error: 'Unsupported method' }, 405)

      let input: z.infer<typeof queryBody> | undefined
      try {
        const parsed = queryBody.safeParse(await boundedJson(request))
        if (parsed.success) input = parsed.data
      } catch { /* Report invalid input only to a still-authenticated caller. */ }

      try {
        const result = store.transaction(() => {
          const now = Date.now()
          const identity = access.authorize(token, now)
          if (!identity) return { status: 401, body: { error: 'Unauthorized' } }
          if (!input) return { status: 400, body: { error: 'Invalid memory query' } }
          return { status: 200, body: { hits: queryMemory(store, identity, input, now) } }
        })
        return send(response, result.body, result.status)
      } catch {
        return send(response, { error: 'Memory query unavailable' }, 500)
      }
    },
  })
}
