import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const rootDir = dirname(fileURLToPath(import.meta.url))
const candidates = [
  process.env.DSH_SUPERAGENT_ROOT,
  resolve(rootDir, '../dsh-superagent-prototype'),
  resolve(rootDir, '../dsh-superagent-rsi'),
].filter((value): value is string => Boolean(value))

const upstreamRoot = candidates.find(dir => existsSync(resolve(dir, 'src')))
  ?? resolve(rootDir, '../dsh-superagent-prototype')

export default defineConfig({
  resolve: {
    alias: {
      '@upstream': `${upstreamRoot}/src`,
      '@upstream-fixtures': `${upstreamRoot}/tests/fixtures`,
    },
  },
  test: {
    include: ['tests/**/*.spec.ts'],
    testTimeout: 30_000,
  },
})
