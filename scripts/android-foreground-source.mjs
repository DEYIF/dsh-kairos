import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { z } from 'zod'
import { androidPackageName, parseAndroidForegroundPackage, projectAndroidForegroundFacts } from './android-foreground-state.mjs'

const runAdb = promisify(execFile)
const sourceToken = /^kairos-src-[A-Za-z0-9_-]{43}$/u
const configSchema = z.strictObject({
  baseUrl: z.string().url(),
  tokenEnv: z.string().regex(/^[A-Z][A-Z_0-9]*$/u),
  serial: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
  androidUserId: z.number().int().min(0).max(2_147_483_647).default(0),
  adbPath: z.string().trim().min(1).default('adb'),
  pollIntervalMs: z.number().int().min(1_000).max(60_000).default(3_000),
  evidenceTtlMs: z.number().int().min(1_000).max(90_000).default(8_000),
  fieldKey: z.string().trim().min(1).max(120),
  packageCategories: z.record(z.string().regex(androidPackageName), z.string().trim().min(1).max(400)),
}).superRefine((config, context) => {
  const count = Object.keys(config.packageCategories).length
  if (count === 0 || count > 100 || new Set(Object.values(config.packageCategories)).size > 20) {
    context.addIssue({ code: 'custom', message: 'Enroll 1–100 packages and at most 20 categories' })
  }
  if (config.evidenceTtlMs <= config.pollIntervalMs) {
    context.addIssue({ code: 'custom', message: 'Evidence life must exceed the polling interval' })
  }
})

function localEvidenceUrl(baseUrl) {
  const target = new URL(baseUrl)
  if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
    || target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('Use the HTTP origin of the isolated loopback Kairos profile')
  }
  return new URL('/kairos/api/memory-v2/connector-evidence', target)
}

async function readAdb(config, args, maxBuffer) {
  const { stdout } = await runAdb(config.adbPath, ['-s', config.serial, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 5_000, maxBuffer,
  })
  return stdout
}

function queryActivityManager(config) {
  return readAdb(config, ['shell', 'dumpsys', 'activity', 'activities'], 4 * 1024 * 1024)
}

async function probeAndroidUser(config) {
  const output = await readAdb(config, ['shell', 'am', 'get-current-user'], 1_024)
  const user = output.trim()
  if (!/^\d{1,10}$/u.test(user)) throw new Error('ADB returned no current Android user')
  return Number(user)
}

const connectorReadiness = z.object({
  status: z.enum(['ready', 'waiting_for_activity', 'permission_required', 'local_provider_only']),
  fields: z.array(z.object({ key: z.string(), values: z.array(z.unknown()) })),
})

/** Probe transport, user and endpoint registration without observing any app or publishing evidence. */
export async function checkAndroidConnector(input, { token, probeUser = probeAndroidUser, fetchImpl = fetch } = {}) {
  const config = configSchema.parse(input)
  const target = localEvidenceUrl(config.baseUrl)
  if (!sourceToken.test(token ?? '')) throw new Error('An enrolled connector token is required')
  let endpoint = 'unreachable'
  try {
    const response = await fetchImpl(target, { method: 'GET', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(5_000), headers: { 'x-kairos-source-token': token } })
    if (response.ok) {
      const parsed = connectorReadiness.safeParse(await response.json())
      if (parsed.success) {
        const field = parsed.data.fields.find(field => field.key === config.fieldKey)
        endpoint = Object.values(config.packageCategories).every(category => field?.values.includes(category))
          ? parsed.data.status : 'category_not_enrolled'
      } else endpoint = 'invalid_response'
    } else {
      await response.body?.cancel().catch(() => {})
      endpoint = response.status === 401 || response.status === 403 ? 'unauthorized' : 'unavailable'
    }
  } catch { /* The endpoint was unreachable. */ }
  let android = 'unavailable'
  try { android = await probeUser(config) === config.androidUserId ? 'ready' : 'wrong_user' }
  catch { /* ADB or the explicitly selected device was unavailable. */ }
  return { ready: android === 'ready' && endpoint === 'ready', android, endpoint }
}

/** Only category facts and a fresh observation time leave the host. */
export async function sampleAndPublish(input, {
  queryForeground = queryActivityManager, token, now = Date.now, fetchImpl = fetch,
} = {}) {
  const config = configSchema.parse(input)
  const target = localEvidenceUrl(config.baseUrl)
  if (!sourceToken.test(token ?? '')) {
    throw new Error('An enrolled connector token is required')
  }
  const startedAt = now()
  let dump
  try { dump = await queryForeground(config) } catch { /* An unavailable sensor invalidates the prior category. */ }
  const finishedAt = now()
  const timely = finishedAt >= startedAt && finishedAt < startedAt + config.evidenceTtlMs
  const foreground = timely ? parseAndroidForegroundPackage(dump, config.androidUserId) : undefined
  const facts = projectAndroidForegroundFacts(foreground, config)
  const unknown = facts.length === 0
  // ADB does not timestamp its dump. Its earliest possible observation was when the read began.
  const capturedAt = unknown ? finishedAt : startedAt
  const event = {
    externalId: 'android-foreground:' + randomUUID(),
    capturedFrom: new Date(capturedAt).toISOString(),
    ...(!unknown && finishedAt > capturedAt && { capturedTo: new Date(finishedAt).toISOString() }),
    validUntil: new Date(capturedAt + config.evidenceTtlMs).toISOString(),
    facts,
    ...(unknown && { unknownKeys: [config.fieldKey] }),
  }
  const response = await fetchImpl(target, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
    headers: { 'content-type': 'application/json', 'x-kairos-source-token': token },
    body: JSON.stringify(event),
  })
  if (response.status !== 202) throw new Error(`Kairos connector rejected Android foreground state (HTTP ${response.status})`)
  const receipt = await response.json()
  if (!['recorded', 'duplicate', 'ignored'].includes(receipt?.status)) throw new Error('Kairos returned an invalid connector receipt')
  return unknown ? { status: 'unknown', receiptStatus: receipt.status, event } : { status: receipt.status, event }
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, once: { type: 'boolean' }, check: { type: 'boolean' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('node scripts/android-foreground-source.mjs --config <path> [--once | --check]')
    return
  }
  if (!values.config) throw new Error('Supply --config with an Android foreground connector configuration')
  const config = configSchema.parse(JSON.parse((await readFile(resolve(values.config), 'utf8')).replace(/^\uFEFF/u, '')))
  localEvidenceUrl(config.baseUrl)
  const token = process.env[config.tokenEnv]?.trim()
  if (!sourceToken.test(token ?? '')) throw new Error('Set the configured environment variable to the enrolled connector token')
  if (values.check && values.once) throw new Error('Choose either --check or --once')
  if (values.check) {
    const result = await checkAndroidConnector(config, { token })
    console.log(JSON.stringify(result))
    if (!result.ready) process.exitCode = 1
    return
  }
  const stop = new AbortController()
  const abort = () => stop.abort()
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  try {
    do {
      try {
        const { status, receiptStatus } = await sampleAndPublish(config, { token })
        console.log(JSON.stringify({ status, receiptStatus }))
      } catch (error) {
        if (values.once) throw error
        console.error('Android foreground connector could not publish its current sample')
      }
      if (values.once || stop.signal.aborted) break
      await delay(config.pollIntervalMs, undefined, { signal: stop.signal }).catch(error => {
        if (error.name !== 'AbortError') throw error
      })
    } while (!stop.signal.aborted)
  } finally {
    process.removeListener('SIGINT', abort)
    process.removeListener('SIGTERM', abort)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof z.ZodError ? 'Android foreground connector configuration is invalid' : error.message)
    process.exitCode = 1
  })
}
