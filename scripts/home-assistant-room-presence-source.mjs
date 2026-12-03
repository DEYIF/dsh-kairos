import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { createRoomPresenceSource } from './room-presence-source.mjs'

const maxAgeMs = 15_000
const maxEntityBytes = 64 * 1_024
const ioTimeoutMs = 5_000
const identifier = z.string().min(1).max(128).refine(value => value === value.trim() && !/\p{C}/u.test(value))
const envName = z.string().regex(/^[A-Z][A-Z_0-9]*$/u)
const configSchema = z.strictObject({
  homeAssistantUrl: z.url(),
  homeAssistantTokenEnv: envName,
  entityId: z.string().max(255).regex(/^[a-z0-9_]+\.[a-z0-9_]+$/u),
  baseUrl: z.url(),
  roomId: identifier,
  recipients: z.array(z.strictObject({ recipientId: identifier, tokenEnv: envName })).min(1).max(32),
  pollIntervalMs: z.number().int().min(1_000).max(10_000).default(2_000),
})
const observationTime = z.iso.datetime({ offset: true }).refine(value =>
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value))
const entitySchema = z.object({
  entity_id: z.string(),
  state: z.string().min(1),
  attributes: z.object({ kairos_roster: z.unknown().optional() }),
})
const rosterSchema = z.strictObject({
  roomId: identifier,
  observedAt: observationTime,
  complete: z.boolean(),
  occupants: z.array(identifier.nullable()).max(32),
})

function entityUrl(origin, entityId) {
  const url = new URL(origin)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use a Home Assistant HTTPS or loopback HTTP origin')
  }
  return new URL('/api/states/' + entityId, url)
}

async function readEntity(response) {
  let length = 0
  const chunks = []
  if (!response.body) throw new Error('Home Assistant entity body is missing')
  for await (const chunk of response.body) {
    length += chunk.byteLength
    if (length > maxEntityBytes) throw new Error('Home Assistant entity body is too large')
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)))
}

/** The configured sensor certifies the roster and uses its original observation time. */
export function createHomeAssistantRoomPresenceSource(rawConfig, { env = process.env, now = Date.now, fetchImpl = fetch } = {}) {
  const { homeAssistantUrl, homeAssistantTokenEnv, entityId, baseUrl, roomId, recipients } = configSchema.parse(rawConfig)
  const url = entityUrl(homeAssistantUrl, entityId)
  const token = env[homeAssistantTokenEnv]?.trim()
  if (!token || token.length > 4096 || /[^\x21-\x7e]/u.test(token)) throw new Error('Home Assistant bearer token is missing or invalid')
  if (new Set(recipients.map(item => item.recipientId)).size !== recipients.length) {
    throw new Error('Configure each room presence recipient once')
  }
  const tokens = recipients.map(item => env[item.tokenEnv]?.trim())
  if (new Set([token, ...tokens]).size !== recipients.length + 1) {
    throw new Error('Use a distinct source credential for each room presence recipient')
  }
  const publish = recipients.map(({ recipientId, tokenEnv }, index) => createRoomPresenceSource(
    { baseUrl, roomId, recipientId, tokenEnv }, { token: tokens[index], now, fetchImpl }))

  return async function poll() {
    let response
    try {
      response = await fetchImpl(url, {
        method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(ioTimeoutMs),
        headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
      })
    } catch {
      return { status: 'unavailable' }
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {})
      return { status: 'unavailable', httpStatus: response.status }
    }
    let entity
    try {
      entity = entitySchema.safeParse(await readEntity(response))
    } catch {
      return { status: 'invalid' }
    }
    if (!entity.success || entity.data.entity_id !== entityId) return { status: 'invalid' }
    if (['unknown', 'unavailable'].includes(entity.data.state)) return { status: 'unavailable' }
    const roster = rosterSchema.safeParse(entity.data.attributes.kairos_roster)
    if (!roster.success || roster.data.roomId !== roomId) return { status: 'invalid' }
    const snapshot = roster.data
    const observedAt = Date.parse(snapshot.observedAt)
    const age = now() - observedAt
    if (!Number.isFinite(age) || age < 0 || age >= maxAgeMs) return { status: 'ignored' }

    const receipts = await Promise.allSettled(publish.map(send => send(snapshot)))
    const counts = { recorded: 0, duplicate: 0, ignored: 0, failed: 0 }
    for (const receipt of receipts) {
      if (receipt.status === 'fulfilled') counts[receipt.value.status]++
      else counts.failed++
    }
    return { status: 'polled', ...counts }
  }
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, once: { type: 'boolean' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('node scripts/home-assistant-room-presence-source.mjs --config <path> [--once]')
    console.log('Config fields: homeAssistantUrl, homeAssistantTokenEnv, entityId, baseUrl, roomId, recipients, pollIntervalMs (optional)')
    console.log('Each recipient has recipientId and tokenEnv. Use HTTPS or loopback HTTP origins; provide tokens via environment variables.')
    console.log('The entity attribute kairos_roster contains roomId, observedAt (source ISO timestamp), complete and occupants. Use null for an unidentified occupant.')
    return
  }
  if (!values.config) throw new Error('A Home Assistant presence configuration is required')
  const config = configSchema.parse(JSON.parse((await readFile(resolve(values.config), 'utf8')).replace(/^\uFEFF/u, '')))
  const poll = createHomeAssistantRoomPresenceSource(config)
  let previous
  do {
    const result = await poll()
    const status = JSON.stringify(result)
    if (status !== previous || result.recorded) console.log(status)
    previous = status
    if (values.once) {
      if (result.status === 'invalid' || result.status === 'unavailable' || result.failed) process.exitCode = 1
      return
    }
    await delay(config.pollIntervalMs)
  } while (true)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error('Home Assistant room presence source could not start')
    process.exitCode = 1
  })
}
