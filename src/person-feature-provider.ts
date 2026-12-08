import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { PersonBindingModality, PersonFeatures } from './person-enrollment-api.ts'

const program = fileURLToPath(new URL('../scripts/kairos-person-features.py', import.meta.url))
const response = z.strictObject({ model: z.string().min(1), vectors: z.array(z.array(z.number()).min(2).max(2048)).max(12) })
const MAX_SAMPLE_BYTES = 4 * 1024 * 1024

export function personFeatureProvider(python: string, models: string) {
  return async (modality: PersonBindingModality, sample: string | Buffer, signal?: AbortSignal): Promise<PersonFeatures> => {
    const deadline = AbortSignal.timeout(15_000)
    const active = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
    active.throwIfAborted()
    const bytes = typeof sample === 'string' ? await readFile(sample, { signal: active }) : sample
    if (bytes.length === 0 || bytes.length > MAX_SAMPLE_BYTES) throw new Error('Invalid local identity sample size')
    return new Promise((resolve, reject) => {
      const worker = spawn(python, [program, modality, models], { windowsHide: true, signal: active, stdio: ['pipe', 'pipe', 'ignore'] })
      const chunks: Buffer[] = []
      let size = 0
      worker.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size <= 1024 * 1024) chunks.push(chunk)
        else worker.kill()
      })
      worker.on('error', reject)
      worker.stdin.on('error', reject)
      worker.on('close', code => {
        try {
          if (code !== 0 || size > 1024 * 1024) throw new Error('Local identity feature extraction failed')
          resolve(response.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
        } catch (error) {
          reject(error)
        }
      })
      worker.stdin.end(bytes)
    })
  }
}
