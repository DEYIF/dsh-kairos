import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChannelLink, OutboundMessage, SourceChannel } from './contracts.ts'

/**
 * A Channel that writes each reply to a JSON file. The file name is the SHA-1 of the message ID, so an Outbox retry after a
 * crash does not write twice; a duplicate is reported as sent.
 */
export function fileChannel(): SourceChannel<Record<string, unknown>> {
  return {
    allowed(address) { return typeof address.dir === 'string' && address.dir.trim().length > 0 },
    async send(_host, message: OutboundMessage) {
      const dir = message.channel.address.dir
      if (!dir) return 'gone'
      mkdirSync(dir, { recursive: true })
      const name = createHash('sha1').update(message.id).digest('hex')
      const file = join(dir, `${name}.json`)
      try {
        writeFileSync(file, `${JSON.stringify({ ...message, deliveredAt: new Date().toISOString() }, null, 2)}\n`, { flag: 'wx' })
        return 'sent'
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'sent'
        throw error
      }
    },
    link(): ChannelLink { return { url: '', label: { zh: '本地文件', en: 'Local file' } } },
  }
}

export function outboxDir(stateDir: string): string { return join(stateDir, 'kairos-outbox') }
