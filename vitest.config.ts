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

// A source-only checkout cannot load the Host fixtures. Prefer an installed
// sibling when the user hasn't selected an explicit checkout.
const usable = candidates.filter(dir => existsSync(resolve(dir, 'src')))
const upstreamRoot = usable.find(dir => dir === process.env.DSH_SUPERAGENT_ROOT
    || existsSync(resolve(dir, 'node_modules/@deepseek-ai/cordis')))
  ?? usable[0]
  ?? resolve(rootDir, '../dsh-superagent-prototype')

export default defineConfig({
  envDir: false,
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
