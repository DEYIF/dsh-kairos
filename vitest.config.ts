import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const upstream = process.env.KAIROS_DSH_SOURCE_DIR
  || fileURLToPath(new URL('../dsh-superagent-prototype/src', import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@upstream': upstream,
    },
  },
  test: {
    include: ['tests/**/*.spec.ts'],
    testTimeout: 30_000,
  },
})
