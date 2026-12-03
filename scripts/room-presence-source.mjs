import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'

const freshnessMs = 15_000
const maxLineBytes = 16 * 1_024
const identifier = z.string().min(1).max(128).refine(value => value === value.trim() && !/\p{C}/u.test(value))
const tokenPattern = /^kairos-src-[A-Za-z0-9_-]{43}$/u
const preciseInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u
const configSchema = z.strictObject({
  baseUrl: z.url(),
  tokenEnv: z.string().regex(/^[A-Z][A-Z_0-9]*$/u),
  roomId: identifier,
  recipientId: identifier,
})
const snapshotSchema = z.strictObject({
  roomId: identifier,
  observedAt: z.iso.datetime({ offset: true }).refine(value => preciseInstant.test(value)),
  complete: z.boolean(),
  occupants: z.array(identifier.nullable()).max(32),
})
const receipt = z.strictObject({ status: z.enum(['recorded', 'duplicate', 'ignored']) })

function audienceUrl(origin) {
  const target = new URL(origin)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  if ((target.protocol !== 'https:' && !(target.protocol === 'http:' && loopback))
    || target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('Use a private HTTPS or loopback HTTP Kairos origin')
  }
  return new URL('/kairos/api/memory-v2/room-audience', target)
}

/** The trusted local producer supplies a complete roster or explicitly marks it incomplete. */
export function createRoomPresenceSource(rawConfig, { token, now = Date.now, fetchImpl = fetch } = {}) {
  const config = configSchema.safeParse(rawConfig)
  if (!config.success || typeof token !== 'string' || !tokenPattern.test(token)) {
    throw new Error('Room presence connector needs a valid configuration and source token')
  }
  const { roomId, recipientId } = config.data
  const target = audienceUrl(config.data.baseUrl)
  let latest
  let sending = false

  return async function publish(input) {
    const snapshot = snapshotSchema.safeParse(input)
    if (!snapshot.success) throw new Error('Invalid room presence snapshot')
    const { observedAt, complete, occupants } = snapshot.data
    const timestamp = Date.parse(observedAt)
    const currentTime = now()
    if (snapshot.data.roomId !== roomId || timestamp > currentTime || currentTime - timestamp >= freshnessMs
      || (latest && timestamp < latest.timestamp)) return { status: 'ignored' }
    if (sending) throw new Error('A room presence report is already being sent')

    // Repeated track identities are ambiguous. Deduplicating them could hide another occupant.
    const identified = complete && !occupants.includes(null) && new Set(occupants).size === occupants.length
    const recipientAlone = identified ? occupants.length === 1 && occupants[0] === recipientId : null
    if (latest?.timestamp !== timestamp) {
      latest = { timestamp, observedAt, recipientAlone, published: false }
    } else if (latest.recipientAlone !== null && latest.recipientAlone !== recipientAlone) {
      latest.recipientAlone = null
      latest.published = false
    }
    if (latest.published) return { status: 'duplicate' }

    sending = true
    try {
      const response = await fetchImpl(target, {
        method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5_000),
        headers: { 'content-type': 'application/json', 'x-kairos-source-token': token },
        body: JSON.stringify({ observedAt: latest.observedAt, recipientAlone: latest.recipientAlone }),
      })
      if (response.status !== 202) {
        await response.body?.cancel().catch(() => {})
        throw new Error('Room audience report was rejected')
      }
      const parsed = receipt.parse(await response.json())
      latest.published = true
      return parsed
    } catch {
      throw new Error('Could not publish room presence')
    } finally {
      sending = false
    }
  }
}

async function* inputLines(input) {
  const buffer = Buffer.allocUnsafe(maxLineBytes)
  const decode = new TextDecoder('utf-8', { fatal: true })
  let length = 0
  for await (const chunk of input) {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline
      if (length + end - start > buffer.length) throw new Error('Room presence snapshot is too large')
      buffer.set(chunk.subarray(start, end), length)
      length += end - start
      if (newline < 0) break
      yield decode.decode(buffer.subarray(0, length))
      length = 0
      start = newline + 1
    }
  }
  if (length) yield decode.decode(buffer.subarray(0, length))
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('node scripts/room-presence-source.mjs --config <path>')
    console.log('Config fields: baseUrl, tokenEnv, roomId, recipientId')
    console.log('Pipe one JSON snapshot per line with roomId, observedAt, complete and occupants. Use null for an unidentified occupant.')
    return
  }
  if (!values.config) throw new Error('Room presence connector configuration is required')
  const config = configSchema.parse(JSON.parse((await readFile(resolve(values.config), 'utf8')).replace(/^\uFEFF/u, '')))
  const publish = createRoomPresenceSource(config, { token: process.env[config.tokenEnv]?.trim() })
  for await (const line of inputLines(process.stdin)) {
    if (!line.trim()) continue
    try {
      console.log(JSON.stringify(await publish(JSON.parse(line))))
    } catch {
      console.log(JSON.stringify({ status: 'error' }))
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error('Room presence connector could not start or read its input')
    process.exitCode = 1
  })
}
