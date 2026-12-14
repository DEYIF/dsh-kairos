import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export function safeFile(id) {
  return `${String(id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)}.json`
}

/**
 * Writes one chat message into `<inbox>/<source>/<id>.json`. The `wx` flag makes a replay a no-op, which is what the
 * bridge wants: the inbox Source has its own seen marker on top of this.
 */
export async function writeInboxMessage(inbox, source, message) {
  const dir = join(inbox, source)
  await mkdir(dir, { recursive: true })
  const file = join(dir, safeFile(message.id))
  try {
    await writeFile(file, `${JSON.stringify({ ...message, source })}\n`, { encoding: 'utf8', flag: 'wx' })
    return { file, created: true }
  } catch (error) {
    if (error && error.code === 'EEXIST') return { file, created: false }
    throw error
  }
}

export function isoTime(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    const ms = value > 10_000_000_000 ? value : value * 1_000
    const instant = new Date(ms)
    return Number.isNaN(instant.getTime()) ? undefined : instant.toISOString()
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d+$/.test(trimmed)) return isoTime(Number(trimmed))
    // Keep an explicit offset and let the host's shared parser validate the date and normalize it to UTC.
    if (/T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed)) return trimmed
  }
  return undefined
}
