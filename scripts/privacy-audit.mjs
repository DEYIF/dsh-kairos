/**
 * Scans a repository or exported public release directory for leaked secrets,
 * personal paths, internal artifacts, and oversized binaries.
 *
 * Usage: node scripts/privacy-audit.mjs [targetDir]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

const root = resolve(process.argv[2] ?? process.cwd())

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'lib',
  'data',
  '.tmp',
  '.tmp-dsh',
  '.pytest_cache',
  '__pycache__',
  '.venv',
  'vendor',
  'coverage',
  'promo',
  '.scratch',
  'build',
  'managed_components',
  '.esphome',
  '.pio',
])

const SKIP_FILES = new Set([
  'pnpm-lock.yaml',
])

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg',
  '.wav', '.mp3', '.pcm', '.opus', '.woff', '.woff2', '.ttf',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.sqlite',
])

const MAX_FILE_BYTES = 1_048_576

const FORBIDDEN_PATH_TESTS = [
  { name: 'STAGE-SUMMARY.md', test: rel => rel === 'STAGE-SUMMARY.md' },
  { name: 'HANDOFF.md', test: rel => rel === 'HANDOFF.md' },
  { name: 'GLOSSARY.md', test: rel => rel === 'GLOSSARY.md' },
  { name: 'docs/panel.png', test: rel => rel === 'docs/panel.png' },
  { name: 'docs/DEMO-SCRIPT.md', test: rel => rel === 'docs/DEMO-SCRIPT.md' },
  { name: 'docs/OBSERVATION-ROLLOUT.md', test: rel => rel === 'docs/OBSERVATION-ROLLOUT.md' },
  { name: 'docs/ESP32-DEMO.md', test: rel => rel === 'docs/ESP32-DEMO.md' },
  { name: 'docs/FUTURE-WORK.md', test: rel => rel === 'docs/FUTURE-WORK.md' },
  { name: 'docs/MEMORY-ARCHIVE.md', test: rel => rel === 'docs/MEMORY-ARCHIVE.md' },
  { name: 'docs/architecture-cover.png', test: rel => rel === 'docs/architecture-cover.png' },
  { name: 'docs/Kairos-*', test: rel => /^docs\/Kairos-/.test(rel) },
  { name: 'docs/advisor-*', test: rel => /^docs\/advisor-/.test(rel) },
  { name: 'legacy ADR 0001-0004', test: rel => /^docs\/adr\/000[1-4]-/.test(rel) },
  { name: 'scripts/README.txt', test: rel => rel === 'scripts/README.txt' },
  { name: 'firmware/*/README.md', test: rel => /^firmware\/[^/]+\/README\.md$/.test(rel) },
  { name: 'config/prompts/**/README.md', test: rel => /^config\/prompts\/(?:tools\/)?README\.md$/.test(rel) },
  { name: 'local kairos config', test: rel => /^scripts\/kairos(?:-rsi)?\.config(?:\.example)?\.json$/.test(rel) && rel !== 'scripts/kairos.config.example.json' },
  { name: 'local env file', test: rel => /(^|\/)\.env(?:\.local)?$/.test(rel) },
  { name: 'secret/cert/key/token', test: rel => /\.(pem|key|token)$/i.test(rel) },
  { name: 'office/pdf document', test: rel => /\.(pdf|docx)$/i.test(rel) },
  { name: 'firmware secrets', test: rel => /(^|\/)(?:kairos_secrets\.h|secrets\.yaml)$/.test(rel) },
]

const ALLOWLIST_SNIPPETS = [
  'deyif163@outlook.com',
  'https://github.com/DEYIF',
  'git@github.com:DEYIF',
  'github.com/DEYIF',
  'DEYIF/dsh-kairos',
  'Copyright (c) 2026 DEYIF',
]

const TEXT_PATTERNS = [
  { name: 'personal email/domain', regex: /kth\.se/i },
  { name: 'internal company reference', regex: /\bHUAWEI\b/i },
  { name: 'internal prototype name', regex: /小豆/ },
  { name: 'personal username', regex: /\bdeyif\b/i, stripAllowlist: true },
  { name: 'real Feishu chat/bot ID', regex: /(?:oc_a7016b|oc_b4f584|oc_3a974b|cli_aa1388)/i },
  { name: 'API key literal', regex: /\bsk-[A-Za-z0-9]{16,}\b/ },
  { name: 'real Feishu app/chat/user hex ID', regex: /\b(?:cli_[a-f0-9]{12,}|oc_[a-f0-9]{20,}|ou_[a-f0-9]{20,})\b/i },
  { name: 'personal Windows path', regex: /(?:C:[\\/]+Users[\\/]+deyif|E:[\\/]+dsh-|E:[\\/]+Kairos|D:[\\/]+deepseekharness|D:[\\/]+Git[\\/]+usr[\\/]+bin|\.gemini[\\/]+antigravity[\\/]+worktrees)/i },
]

const violations = []
let scannedFiles = 0

function walk(dir) {
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.tmp-')) continue
      walk(join(dir, entry.name))
      continue
    }
    if (!entry.isFile()) continue
    const full = join(dir, entry.name)
    const rel = relative(root, full).replace(/\\/g, '/')
    if (SKIP_FILES.has(rel) || SKIP_FILES.has(entry.name)) continue

    scannedFiles++

    for (const rule of FORBIDDEN_PATH_TESTS) {
      if (rule.test(rel)) {
        violations.push(`[FILE] ${rel} (forbidden: ${rule.name})`)
      }
    }

    const size = statSync(full).size
    if (size > MAX_FILE_BYTES) {
      violations.push(`[SIZE] ${rel} (${size} bytes > ${MAX_FILE_BYTES})`)
    }

    if (rel === 'scripts/privacy-audit.mjs') continue
    if (BINARY_EXTS.has(extname(entry.name).toLowerCase())) continue

    let text
    try {
      text = readFileSync(full, 'utf8')
    } catch {
      continue
    }
    if (text.includes('\u0000')) continue

    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i]
      for (const rule of TEXT_PATTERNS) {
        let target = rawLine
        if (rule.stripAllowlist) {
          for (const allowed of ALLOWLIST_SNIPPETS) {
            target = target.split(allowed).join('')
          }
        }
        if (rule.regex.test(target)) {
          violations.push(`[PATTERN] ${rel}:${i + 1} (${rule.name})`)
        }
      }
    }
  }
}

walk(root)

if (violations.length > 0) {
  console.error(`privacy-audit: FAILED (${violations.length} violation(s) across ${scannedFiles} files)`)
  for (const v of violations) console.error(`  ${v}`)
  process.exit(1)
}

console.log(`privacy-audit: PASS (${scannedFiles} files scanned, 0 violations)`)
