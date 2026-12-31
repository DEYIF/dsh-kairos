import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

export function piece(sequence: number, time: number, total: number, offset: number, data: Buffer) {
  const header = Buffer.alloc(13)
  header[0] = 10
  header.writeUInt32BE(sequence, 1)
  header.writeUInt32BE(time, 5)
  header.writeUInt16BE(total, 9)
  header.writeUInt16BE(offset, 11)
  return Buffer.concat([header, data])
}

// Use a temporary, in-memory keypair. Never load real device credentials or
// bypass certificate validation, even when the gateway and board are local.
export function loopbackTls() {
  let openssl = 'openssl'
  if (process.platform === 'win32' && spawnSync(openssl, ['version']).error) {
    const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' })
    if (git.status === 0) openssl = resolve(git.stdout.trim(), '../../../usr/bin/openssl.exe')
  }
  const result = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', '-', '-out', '-'], { encoding: 'utf8' })
  if ((result.error as NodeJS.ErrnoException)?.code === 'ENOENT') return
  const index = result.stdout?.indexOf('-----BEGIN CERTIFICATE-----')
  if (result.status !== 0 || !(index > 0)) throw new Error('Unable to generate a temporary loopback TLS certificate')
  return { key: result.stdout.slice(0, index), cert: result.stdout.slice(index) }
}
