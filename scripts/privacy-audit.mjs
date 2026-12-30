// Scan Git objects, never an exported directory. A deleted working file may
// still be staged, and a clean tip can have an unsafe parent.
import { isUtf8 } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const limit = 1024 * 1024
const publicDocs = new Set([
  'README.md', 'README_zh.md', 'docs/guide/windows.md', 'docs/guide/windows_zh.md',
  'docs/guide/kairos.svg', 'config/PROMPTS.md', 'services/memo-rsi-service/README.md',
  'firmware/lckfb-szpi-idf-minimal/rtc_components/kairos_rtc/README.md',
])
// Prompt templates are part of the executable configuration. Review new
// templates explicitly so a note saved alongside them is private by default.
const prompts = `
  activity-tools classic-delivery classic-memory classic-perception classic-tool-feedback classic-voice
  classic-worker-timebox home-legacy home-worker household-review household-tools inbox memo-extract
  memo-gate omni-narrator omni-narrator-system omni-session omni-tools perception-image
  perception-multi-image persona-default proactive-router rsi-curator run-intent study ticket unit vision
  voice-front voice-task
`.trim().split(/\s+/)
const tools = `
  availability_cancel availability_list availability_next availability_set
  device_listen device_observe device_say device_sense duet_say
  event_list event_upsert fact_cancel fact_deliver fact_link_event
  fact_list fact_record fact_update feedback_record memory_apply
  observation_get observation_list offer playbook_rollback
  playbook_status report_list report_record rsi_reflect
  service_feedback source_revoke unit_cancel unit_rebuild watch
  work_request workspace_read workspace_search
`.trim().split(/\s+/)
for (const name of prompts) publicDocs.add('config/prompts/' + name + '.md')
for (const name of tools) publicDocs.add('config/prompts/tools/kairos_' + name + '.md')

const uiAssets = new Set([
  'config/architecture.html', 'config/duplex.html', 'config/home/index.html',
  'scripts/status/index.html', 'scripts/status/architecture/index.html', 'scripts/status/story/index.html',
  'config/home/scene.svg',
])
const privatePath = [
  /(^|\/)(?:\.env(?:\..*)?|.*\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(?:rsa|ed25519)|\.offline-only)$/i,
  /(^|\/)(?:private|internal|\.tmp[^/]*|\.cache|\.venv|__pycache__|\.pytest_cache|vendor|node_modules|build|lib|dist|data|logs|coverage|promo|managed_components|\.esphome|\.pio|\.idea|\.vscode)(\/|$)/i,
  /(^|\/)(?:usb\.json|home-preference\.json|nicknames\.json|allowed-users|selected-chat|frpc\.[^/]+|sdkconfig(?:\.old)?|dependencies\.lock|kairos_secrets\.h|secrets\.(?!yaml\.example$)[^/]+|credentials(?:\..*)?)$/i,
  /(?:\.config\.json|\.local\.[^/]+|\.(?:pem|p12|key|pfx|crt|cer|token|internal|secret|log|lnk|pyc|pid|db|sqlite[^/]*|jsonl|zip|7z|tar|gz|bak|bin|exe))$/i,
]

function allowedPath(path) {
  if (privatePath.some(pattern => pattern.test(path)) || /[\x00-\x1f\\]/.test(path)) return false
  if (publicDocs.has(path) || uiAssets.has(path)) return true
  if (/^docs\//i.test(path) || /\.(?:html?|svg|mdx?|markdown|txt|rst|adoc|docx?|pptx?|xlsx?|pdf|rtf|odt|ipynb)$/i.test(path)) {
    return /^(?:config\/(?:KAIROS_(?:PERSONA|HOUSEHOLD|ACTIVITY)|kairos-memory-rules)\.md|firmware\/[^/]+\/(?:main\/|rtc_components\/kairos_rtc\/)?CMakeLists\.txt|services\/memo-rsi-service\/requirements\.txt)$/.test(path)
  }
  return true
}

// Report the location and category only. Never echo a matching line or credential.
const signatures = [
  ['provider credential', /\b(?:sk-(?:proj-|ant-)?[\w-]{16,}|AIza[\w-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[baprs]-[\w-]{16,})/],
  ['private key', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ['account identifier', /\b(?:cli_[0-9a-f]{12,}|(?:ou|oc|om)_[0-9a-f]{20,})\b/i],
  ['embedded authentication', /(?:\bBearer\s+[\w.+/=-]{18,}|https?:\/\/[^\s/]+:[^\s/@]+@|[?&](?:login|api_?key|(?:access_?)?token|secret)=[\w.+/%=-]{12,})/i],
  ['personal directory', /(?:\b[a-z]:[\\/]+Users[\\/]+(?!me[\\/]|Public[\\/])[^\\/\s'"]+|\/(?:Users|home)\/[a-z0-9_-]+\/(?:Desktop|Documents|Downloads|\.ssh|\.dsh)\/)/i],
  ['machine-specific path', /\b[a-z]:[\\/]+(?:dsh-[\w-]+|Kairos[\\/]+duplex|Espressif[\\/]+python_env|deepseekharness)\b/i],
  ['private documentation reference', /docs[\\/]+(?:internal|kairos-duplex|archive)[\\/]+/i],
]
const literal = /(?:\b(?:\w*api[_-]?key|\w*(?:app[_-]?secret|client[_-]?secret|access[_-]?token|send[_-]?token|gateway[_-]?token)|\w*password|MEMO_RSI_LEAN_DEEPSEEK_KEY)|(?<![\w-])token)['"]?\s*[:=]\s*(?:['"]([a-z0-9_+./=!-]{6,})['"]|([a-z0-9_+./=-]{16,})(?=\s*(?:$|#)))/i
const fallback = /(?:API_KEY|DEEPSEEK_KEY)\b[^\r\n]{0,8}(?:\|\||\?\?)\s*['"][^'"]{6,}['"]/i
const knownSecrets = Object.entries(process.env)
  .filter(([name, value]) => /(?:API_KEY|DEEPSEEK_KEY|_TOKEN|_SECRET|PASSWORD)$/i.test(name) && value.length >= 12)
  .map(([, value]) => value)
const inspected = new Set()
let violations = 0
function report(label, path, category, line) {
  violations++
  if (violations > 40) return
  const safePath = literal.test(path) || signatures.some(([, pattern]) => pattern.test(path)) || knownSecrets.some(v => path.includes(v))
    ? '[redacted path]' : JSON.stringify(path)
  console.error(label + ' ' + safePath + (line ? ':' + line : '') + ' (' + category + ')')
}

function scanText(label, path, text) {
  const fixture = /(^|\/)tests\//.test(path)
  const lines = text.split(/\r?\n/)
  for (const [i, line] of lines.entries()) {
    const target = fixture ? line.replace(/\?(?:login|token)=(?:[a-z-]*test[a-z-]*|private-marker)(?=['"])/g, '') : line
    const match = signatures.find(([, pattern]) => pattern.test(target))
    const assignment = literal.exec(line)
    const value = assignment?.[1] ?? assignment?.[2]
    if (match) report(label, path, match[0], i + 1)
    else if (fallback.test(line)) report(label, path, 'hardcoded fallback', i + 1)
    else if (value && !/^(?:REPLACE_|your[_-]|process\.env\.)/i.test(value)
      && !(fixture && (/^[a-z-]+$/.test(value) || /^a-local-test-[a-z]+-\d+$/.test(value)))) report(label, path, 'literal credential', i + 1)
    else if (knownSecrets.some(secret => line.includes(secret))) report(label, path, 'environment credential', i + 1)
  }
}

function git(...args) {
  const result = spawnSync('git', ['--no-replace-objects', ...args], {
    maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  })
  if (result.status !== 0) throw new Error('Cannot read Git ' + args[0] + '. Check the repository, index and available history.')
  return result.stdout.toString('utf8').trimEnd()
}

function scanTree(ref, label) {
  const objects = []
  for (const row of git('ls-tree', '-rlz', '--full-tree', ref).split('\0')) {
    if (!row) continue
    const [mode, type, oid, size] = row.slice(0, row.indexOf('\t')).split(/\s+/)
    const path = row.slice(row.indexOf('\t') + 1)
    const id = mode + ':' + oid + ':' + path
    if (inspected.has(id)) continue
    inspected.add(id)
    if (!allowedPath(path) || !/^100(?:644|755)$/.test(mode) || type !== 'blob') {
      report(label, path, 'private or unsupported path')
    } else if (Number(size) > limit) {
      report(label, path, 'larger than 1 MiB')
    } else {
      scanText(label, path, path)
      objects.push({ path, oid, size: Number(size) })
    }
  }

  // Read blobs in batches, with no checkout or working-tree filters.
  for (let start = 0; start < objects.length; start += 128) {
    const batch = objects.slice(start, start + 128)
    const result = spawnSync('git', ['--no-replace-objects', 'cat-file', '--batch'], {
      input: batch.map(o => o.oid + '\n').join(''), windowsHide: true,
      maxBuffer: batch.reduce((n, o) => n + o.size + 128, 4096),
    })
    if (result.status !== 0) throw new Error('Cannot read Git blobs.')
    let offset = 0
    for (const { path, oid, size } of batch) {
      const end = result.stdout.indexOf(10, offset)
      if (result.stdout.toString('ascii', offset, end) !== oid + ' blob ' + size) throw new Error('Invalid Git blob.')
      const bytes = result.stdout.subarray(end + 1, end + 1 + size)
      offset = end + 2 + size
      if (/^config\/home\/(?:chat-profile|icon(?:-192|-512)?)\.png$/.test(path) && bytes.toString('hex', 0, 8) === '89504e470d0a1a0a') {
        // Check metadata and trailing bytes for plaintext credentials too.
        scanText(label, path, bytes.toString('latin1'))
        continue
      }
      // These two original BSP files contain damaged UTF-8 in comments.
      // Decode with replacement and scan the source just like other text.
      const bsp = /^firmware\/lckfb-szpi-idf-minimal\/main\/esp32_s3_szp\.[ch]$/.test(path)
      if ((!isUtf8(bytes) && !bsp) || bytes.includes(0)) report(label, path, 'unexpected binary or encoding')
      else scanText(label, path, bytes.toString('utf8'))
    }
  }
}

const zero = /^0+$/
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
function scanRange(base, tip) {
  if (!sha.test(base) || !sha.test(tip)) throw new Error('Expected full Git object IDs.')
  if (zero.test(tip)) return
  if (git('rev-parse', '--is-shallow-repository') !== 'false') throw new Error('Fetch complete history before pushing.')
  const commit = git('rev-parse', '--verify', tip + '^{commit}')
  if (commit !== tip) scanText(tip.slice(0, 10), 'tag', git('cat-file', 'tag', tip))
  const exclude = zero.test(base) ? ['--not', '--remotes=origin'] : ['^' + base]
  const history = git('rev-list', commit, ...exclude).split('\n').filter(Boolean)
  for (const revision of new Set([commit, ...history])) {
    const label = revision.slice(0, 10)
    scanText(label, 'commit message', git('show', '-s', '--format=%B', revision))
    scanTree(revision, label)
    if (violations) break
  }
}

try {
  const [mode, base, tip] = process.argv.slice(2)
  if (!mode) scanTree(git('write-tree'), 'index')
  else if (mode === '--range') scanRange(base, tip)
  else if (mode === '--push') {
    for (const line of readFileSync(0, 'utf8').split(/\r?\n/).filter(Boolean)) {
      const [, local, , remote] = line.split(' ')
      scanRange(remote, local)
    }
  } else throw new Error('Usage: node scripts/privacy-audit.mjs [--range <base> <tip> | --push]')
  console.log('privacy-audit: ' + inspected.size + ' file versions checked, ' + violations + ' violation(s)')
  if (violations) process.exitCode = 1
} catch (error) {
  console.error('privacy-audit: ' + error.message)
  process.exitCode = 1
}
