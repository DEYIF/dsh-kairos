import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'

const script = fileURLToPath(new URL('../scripts/privacy-audit.mjs', import.meta.url))
const marker = ['sk', 'f13ac987'.repeat(4)].join('-')

function repository() {
  const cwd = mkdtempSync(join(tmpdir(), 'kairos-audit-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  // Hooks may inherit the parent repository's GIT_DIR and alternate index.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = join(cwd, 'empty-gitconfig')
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  function stage(path: string, body: string) {
    const file = join(cwd, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, body)
    git('add', '--force', '--', path)
    return file
  }
  function snapshot(parent?: string) {
    return git('commit-tree', git('write-tree'), '-m', 'fixture', ...(parent ? ['-p', parent] : []))
  }
  function audit(...args: string[]) {
    const result = spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8' })
    if (result.error) throw result.error
    const output = result.stdout + result.stderr
    expect(output).not.toContain(marker)
    return result.status
  }
  stage('README.md', '# Fixture')
  return { git, stage, snapshot, audit }
}

it('checks the staged bytes even after the working copy disappears', () => {
  const { stage, audit } = repository()
  expect(audit()).toBe(0)
  unlinkSync(stage('src/model.ts', `export const value = '${marker}'`))
  expect(audit()).toBe(1)
})

it.each(['docs/' + 'internal/design.md', 'config/prompts/notes.md', 'docs/guide/draft.md', 'scripts/kairos.config.json', '.env.local', 'device.token', 'ledger.json', 'config/prompts/tools/kairos_fact_record.md'])(
  'rejects a force-added private file at %s regardless of content', path => {
    const { stage, audit } = repository()
    stage(path, '{}')
    expect(audit()).toBe(1)
  },
)

it('rejects an intermediate leak even if the tip restores the original tree', () => {
  const { git, stage, snapshot, audit } = repository()
  const base = snapshot()
  stage('src/model.ts', `export const value = '${marker}'`)
  const leaked = snapshot(base)
  git('rm', '-q', '--cached', '--', 'src/model.ts')
  const tip = snapshot(leaked)
  expect(audit()).toBe(0)
  expect(audit('--range', tip, snapshot(tip))).toBe(0)
  expect(audit('--range', base, tip)).toBe(1)
})

it('blocks an embedded key even for providers without a recognizable prefix', () => {
  const { stage, audit } = repository()
  const value = 'dummy-' + '1234'.repeat(6)
  stage('src/client.ts', "const key = process.env.MODEL_API_KEY ?? '" + value + "'")
  expect(audit()).toBe(1)
  stage('src/client.ts', 'const key = process.env.MODEL_API_KEY')
  expect(audit()).toBe(0)
})
