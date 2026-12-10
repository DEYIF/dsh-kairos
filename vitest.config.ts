import { existsSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

const upstreamRoot = process.env.DSH_SUPERAGENT_ROOT
  ?? (existsSync('E:/dsh-superagent-rsi/src') ? 'E:/dsh-superagent-rsi' : 'E:/dsh-superagent-prototype')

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
