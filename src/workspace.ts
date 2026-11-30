import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, relative, resolve } from 'node:path'

export interface WorkspaceHit {
  path: string
  relativePath: string
  bytes: number
  modifiedAt: string
  snippet: string
}

const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.csv', '.tsv', '.log', '.js', '.ts', '.py', '.html', '.css'])
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.venv', 'venv', '__pycache__', '.esphome', '.pio'])
const MAX_FILES = 4000
const MAX_FILE_BYTES = 2 * 1024 * 1024

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel)
}

function safeRoot(root: string): string {
  const absolute = resolve(root)
  if (!existsSync(absolute)) throw new Error(`工作区不存在：${absolute}`)
  return realpathSync(absolute)
}

function walk(root: string, dir: string, output: string[]): void {
  if (output.length >= MAX_FILES) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (output.length >= MAX_FILES) return
    const path = resolve(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, path, output)
      continue
    }
    if (!entry.isFile()) continue
    const ext = extname(entry.name).toLowerCase()
    if (TEXT_EXTENSIONS.has(ext)) output.push(path)
  }
}

function snippetFor(text: string, query: string): string {
  const clean = text.replace(/\r\n/g, '\n')
  if (query === '') return clean.slice(0, 240).replace(/\s+/g, ' ').trim()
  const at = clean.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return clean.slice(0, 240).replace(/\s+/g, ' ').trim()
  const start = Math.max(0, at - 100)
  return clean.slice(start, start + 320).replace(/\s+/g, ' ').trim()
}

export function searchWorkspace(root: string, query: string, limit = 10): WorkspaceHit[] {
  const safe = safeRoot(root)
  const files: string[] = []
  walk(safe, safe, files)
  const needle = query.trim().toLowerCase()
  const scored: { hit: WorkspaceHit; score: number }[] = []
  for (const path of files) {
    try {
      const stat = statSync(path)
      if (stat.size > MAX_FILE_BYTES) continue
      const text = readFileSync(path, 'utf8')
      const name = basename(path).toLowerCase()
      const haystack = `${name}\n${text.toLowerCase()}`
      const index = needle === '' ? 0 : haystack.indexOf(needle)
      if (needle !== '' && index < 0) continue
      const nameIndex = needle === '' ? 0 : name.indexOf(needle)
      const score = nameIndex >= 0 ? 100 : 0
      scored.push({
        score,
        hit: {
          path,
          relativePath: relative(safe, path),
          bytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
          snippet: snippetFor(text, needle),
        },
      })
    } catch {
      // A file can change while the workspace is being searched; skip only that file.
    }
  }
  return scored
    .sort((a, b) => b.score - a.score || a.hit.relativePath.localeCompare(b.hit.relativePath))
    .slice(0, Math.max(1, Math.min(50, limit)))
    .map(item => item.hit)
}

export function readWorkspaceText(root: string, relativePath: string): { path: string; bytes: number; text: string } {
  const safe = safeRoot(root)
  const target = resolve(safe, relativePath)
  if (!inside(safe, target)) throw new Error('路径超出工作区')
  const stat = lstatSync(target)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('只能读取工作区内的普通文件')
  if (stat.size > MAX_FILE_BYTES) throw new Error('文件过大，拒绝读取')
  if (!TEXT_EXTENSIONS.has(extname(target).toLowerCase())) throw new Error('只支持读取文本文件')
  return { path: target, bytes: stat.size, text: readFileSync(target, 'utf8') }
}
