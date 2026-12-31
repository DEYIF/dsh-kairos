import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { SourceContextLike } from './contracts.ts'

/** The subset of DSH state used by Kairos stores. Keeping it local lets plugin state live beside the plugin's data. */
export interface KeyValueState {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V | undefined): void
  keys(prefix: string): string[]
}

/** Per-plugin runtime data. Only runtime state, never editable prompts, code, or dependencies. */
export const DATA_DIRS = ['kairos-inbox', 'outbox', 'logs', 'run'] as const

/** Editable policy/configuration files. Kept out of dataDir so data contains runtime state only. */
export const CONFIG_DIRS = ['prompts'] as const

export function expandHome(input: string): string {
  const trimmed = input.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(homedir(), trimmed.slice(2))
  return trimmed
}

/** Default to the operating system's per-user data location; a configured absolute path always wins. */
export function resolveDataDir(configured?: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const explicit = configured?.trim() || env.KAIROS_DATA_DIR?.trim()
  if (explicit) return resolve(expandHome(explicit))
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local')
    return join(local, 'Kairos', 'data')
  }
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Kairos', 'data')
  const xdg = env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share')
  return join(xdg, 'kairos', 'data')
}

/** Default to the operating system's per-user config location; a configured absolute path always wins. */
export function resolveConfigDir(configured?: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const explicit = configured?.trim() || env.KAIROS_CONFIG_DIR?.trim()
  if (explicit) return resolve(expandHome(explicit))
  if (platform === 'win32') {
    const roaming = env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming')
    return join(roaming, 'Kairos', 'config')
  }
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Kairos', 'config')
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
  return join(xdg, 'kairos')
}

export function prepareDataDir(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true })
  for (const relative of DATA_DIRS) mkdirSync(join(dataDir, relative), { recursive: true })
}

export function prepareConfigDir(configDir: string): void {
  for (const relative of CONFIG_DIRS) mkdirSync(join(configDir, relative), { recursive: true })
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Persistent inbox deduplication and Worker watchdog markers. */
export class JsonState implements KeyValueState {
  private values: Record<string, unknown>
  private pending?: Record<string, unknown>
  private readonly file: string

  constructor(file: string) {
    this.file = file
    if (!existsSync(file)) {
      this.values = {}
      this.flush()
      return
    }
    try {
      this.values = asRecord(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      const corrupt = `${file}.corrupt-${Date.now()}`
      renameSync(file, corrupt)
      this.values = {}
      this.flush()
    }
  }

  get<V>(key: string): V | undefined { return (this.pending ?? this.values)[key] as V | undefined }

  set<V>(key: string, value: V | undefined): void {
    const values = this.pending ?? this.values
    if (value === undefined) delete values[key]
    else values[key] = value
    if (this.pending === undefined) this.flush()
  }

  keys(prefix: string): string[] {
    return Object.keys(this.pending ?? this.values).filter(key => key.startsWith(prefix))
  }

  /** Stage related synchronous updates and publish the new state only after one successful file replacement. */
  transaction<T>(work: () => T): T {
    if (this.pending !== undefined) return work()
    const pending = { ...this.values }
    this.pending = pending
    try {
      const result = work()
      this.flush(pending)
      this.values = pending
      return result
    } finally {
      this.pending = undefined
    }
  }

  private flush(values = this.values): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, `${JSON.stringify(values)}\n`, 'utf8')
    renameSync(tmp, this.file)
  }
}

export function scopedContext(base: SourceContextLike, dataDir: string, state: KeyValueState, configDir?: string): SourceContextLike {
  return new Proxy(base, {
    get(target, property) {
      if (property === 'state') return state
      if (property === 'deployment') {
        try {
          return { ...target.deployment, stateDir: dataDir, configDir }
        } catch {
          return { stateDir: dataDir, configDir }
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
    set(target, property, value) {
      return Reflect.set(target, property, value, target)
    },
  })
}
