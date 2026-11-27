import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { SourceContextLike } from './contracts.ts'

/** The subset of DSH state used by Kairos stores. Keeping it local lets plugin state live beside the plugin's data. */
export interface KeyValueState {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V | undefined): void
  keys(prefix: string): string[]
}

/** Per-plugin runtime data. Only state, never code, dependencies, firmware, or build output. */
export const DATA_DIRS = ['prompts', 'prompts/tools', 'work', 'tts', 'kairos-inbox', 'outbox', 'logs', 'run'] as const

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

export function prepareDataDir(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true })
  for (const relative of DATA_DIRS) mkdirSync(join(dataDir, relative), { recursive: true })
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/**
 * JSON-keyed state with atomic replacement. The file is intentionally one small state file rather than SQLite: the
 * amount of Router memory is small, and a text file is inspectable and easy to back up.
 */
export class JsonState implements KeyValueState {
  private readonly values: Record<string, unknown>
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

  get<V>(key: string): V | undefined { return this.values[key] as V | undefined }

  set<V>(key: string, value: V | undefined): void {
    if (value === undefined) delete this.values[key]
    else this.values[key] = value
    this.flush()
  }

  keys(prefix: string): string[] {
    return Object.keys(this.values).filter(key => key.startsWith(prefix))
  }

  private flush(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, `${JSON.stringify(this.values)}\n`, 'utf8')
    renameSync(tmp, this.file)
  }
}

const LEGACY_PREFIXES = ['kairos-memory:', 'kairos-inbox:', 'kairos-worker:', 'kairos-agenda:'] as const

/**
 * Copy the previous DSH-source state into the plugin state exactly once. Returns the number of copied keys so the
 * caller can report a migration without pretending that an empty state was migrated.
 */
export function migrateLegacyState(sources: readonly KeyValueState[], target: JsonState): number {
  if (target.keys('kairos-meta:migrated').length > 0) return 0
  let copied = 0
  for (const source of sources) {
    for (const prefix of LEGACY_PREFIXES) {
      for (const key of source.keys(prefix)) {
        if (target.get(key) !== undefined) continue
        const value = source.get(key)
        if (value !== undefined) {
          target.set(key, value)
          copied += 1
        }
      }
    }
  }
  target.set('kairos-meta:migrated', true)
  return copied
}

function copyMissing(source: string, target: string): number {
  if (!existsSync(source)) return 0
  const info = statSync(source)
  if (info.isFile()) {
    if (existsSync(target)) return 0
    cpSync(source, target)
    return 1
  }
  if (!existsSync(target)) mkdirSync(target, { recursive: true })
  let copied = 0
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    copied += copyMissing(join(source, entry.name), join(target, entry.name))
  }
  return copied
}

/**
 * Copy the old deployment's editable prompt overrides exactly once. They are runtime configuration, not code; existing
 * files in the new data directory are never overwritten, so a user's later edits survive a restart.
 */
export function migrateLegacyFiles(sourceDir: string | undefined, dataDir: string): number {
  if (!sourceDir || resolve(sourceDir) === resolve(dataDir)) return 0
  const marker = join(dataDir, '.legacy-files-migrated')
  if (existsSync(marker)) return 0
  const copied = copyMissing(join(sourceDir, 'prompts'), join(dataDir, 'prompts'))
    + copyMissing(join(sourceDir, 'kairos-memory-rules.md'), join(dataDir, 'kairos-memory-rules.md'))
  writeFileSync(marker, `${new Date().toISOString()}\n`, 'utf8')
  return copied
}

/**
 * A view of a DSH SourceContext whose deployment/state point at the plugin's data directory. Methods are bound to the
 * original context so a Proxy does not accidentally change the `this` of DSH internals.
 */
export function scopedContext(base: SourceContextLike, dataDir: string, state: KeyValueState): SourceContextLike {
  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === 'state') return state
      if (property === 'deployment') return { ...target.deployment, stateDir: dataDir }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
    set(target, property, value) {
      return Reflect.set(target, property, value, target)
    },
  })
}
