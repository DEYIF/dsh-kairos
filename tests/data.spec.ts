import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JsonState, prepareConfigDir, prepareDataDir, resolveConfigDir, resolveDataDir, scopedContext, type KeyValueState } from '../src/data.ts'
import type { SourceContextLike } from '../src/contracts.ts'

class MemoryState implements KeyValueState {
  readonly values = new Map<string, unknown>()
  get<V>(key: string): V | undefined { return this.values.get(key) as V | undefined }
  set<V>(key: string, value: V | undefined): void { value === undefined ? this.values.delete(key) : this.values.set(key, value) }
  keys(prefix: string): string[] { return [...this.values.keys()].filter(key => key.startsWith(prefix)) }
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-data-'))
  dirs.push(dir)
  return dir
}

function fakeContext(state: MemoryState, stateDir: string): SourceContextLike {
  return {
    deployment: { stateDir },
    ready: Promise.resolve(),
    configured: () => true,
    config: () => ({}),
    receive: () => 'stored',
    state,
    threads: { get: () => undefined, describe: () => undefined },
    tickets: { get: () => undefined, open: () => [] },
    triggers: { get: () => undefined, latest: () => undefined },
    notify: () => undefined,
    report: () => undefined,
  }
}

describe('resolveDataDir', () => {
  it('uses the platform per-user data directory by default', () => {
    const win = resolveDataDir('', { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'win32')
    expect(win).toContain('Kairos')
    expect(win).toContain('AppData')
    const linux = resolveDataDir('', { XDG_DATA_HOME: '/home/me/.local/share' }, 'linux')
    expect(linux).toContain('kairos')
  })

  it('prefers an explicit absolute path and expands a home path', () => {
    const explicit = resolveDataDir('D:\\Kairos\\data', {}, 'win32')
    expect(explicit).toContain('Kairos')
    const home = resolveDataDir('~/kairos-data', {}, 'linux')
    expect(home).toContain('kairos-data')
    expect(home.startsWith('~')).toBe(false)
  })
})

describe('resolveConfigDir', () => {
  it('uses the platform per-user config directory by default', () => {
    const win = resolveConfigDir('', { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, 'win32')
    expect(win).toContain('Kairos')
    expect(win).toContain('config')
    const linux = resolveConfigDir('', { XDG_CONFIG_HOME: '/home/me/.config' }, 'linux')
    expect(linux).toContain('kairos')
  })
})

describe('prepareDataDir', () => {
  it('creates only runtime directories and leaves prompts to configDir', () => {
    const dir = tempDir()
    prepareDataDir(join(dir, 'data'))
    for (const name of ['kairos-inbox', 'outbox', 'logs', 'run']) {
      expect(existsSync(join(dir, 'data', name))).toBe(true)
    }
    expect(existsSync(join(dir, 'data', 'prompts'))).toBe(false)
    prepareConfigDir(join(dir, 'config'))
    expect(existsSync(join(dir, 'config', 'prompts'))).toBe(true)
  })
})

describe('JsonState', () => {
  it('persists atomic keyed values and filters by prefix', () => {
    const file = join(tempDir(), 'state.json')
    const state = new JsonState(file)
    state.set('kairos-worker:nudged:1', { id: '1' })
    state.set('kairos-inbox:seen:1', true)
    expect(state.keys('kairos-worker:')).toEqual(['kairos-worker:nudged:1'])
    const reloaded = new JsonState(file)
    expect(reloaded.get('kairos-worker:nudged:1')).toEqual({ id: '1' })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveProperty('kairos-inbox:seen:1')
  })

  it('backs up a corrupt state file instead of crashing', () => {
    const dir = tempDir()
    const file = join(dir, 'state.json')
    writeFileSync(file, '{not json', 'utf8')
    const state = new JsonState(file)
    expect(state.keys('')).toEqual([])
    expect(existsSync(join(dir, 'state.json'))).toBe(true)
  })
})

describe('scopedContext', () => {
  it('replaces only state and deployment while binding base methods', () => {
    const state = new MemoryState()
    const base = fakeContext(new MemoryState(), 'C:\\kairos-test\\old-state')
    base.notify = () => { throw new Error('not used') }
    const scoped = scopedContext(base, 'C:\\kairos-test\\data', state, 'C:\\kairos-test\\config')
    expect(scoped.deployment.stateDir).toBe('C:\\kairos-test\\data')
    expect(scoped.deployment.configDir).toBe('C:\\kairos-test\\config')
    expect(scoped.state).toBe(state)
    expect(scoped.ready).toBe(base.ready)
    expect(scoped.configured()).toBe(true)
  })
})
