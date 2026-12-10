import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const HTTP_TIMEOUT_MS = 2000

async function readTextSafe(filePath) {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    return undefined
  }
}

async function readJsonSafe(filePath) {
  const raw = await readTextSafe(filePath)
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

async function probeJson(url) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      headers: { accept: 'application/json' },
    })
    const data = await response.json().catch(() => undefined)
    return { reachable: true, status: response.status, data }
  } catch (error) {
    return { reachable: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function probeReachable(url) {
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
    return { reachable: true, status: response.status }
  } catch (error) {
    return { reachable: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function lineCount(text) {
  if (!text) return 0
  return text.split(/\r?\n/).length
}

function parseYamlSection(yamlText, sectionId) {
  if (!yamlText) return ''
  const lines = yamlText.split(/\r?\n/)
  const collected = []
  let inSection = false
  for (const line of lines) {
    if (/^- id:\s*/.test(line)) {
      if (inSection) break
      const current = line.replace(/^- id:\s*/, '').trim().replace(/^['"]|['"]$/g, '')
      if (current === sectionId) inSection = true
      continue
    }
    if (inSection) collected.push(line)
  }
  return collected.join('\n')
}

function yamlScalar(blockText, key) {
  if (!blockText) return undefined
  const match = blockText.match(new RegExp(`^\\s*${key}:\\s*(.+)$`, 'm'))
  if (!match) return undefined
  const raw = match[1].trim()
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw)
  return raw.replace(/^['"]|['"]$/g, '')
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b))
}

async function scanDirectory(dirPath, filterExt) {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true })
    return entries
      .filter(entry => entry.isFile() && filterExt(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

function extractTsExports(text) {
  const symbols = []
  const re = /^export\s+(?:async\s+)?(?:class|function|const|interface|type)\s+([A-Za-z0-9_]+)/gm
  let match
  while ((match = re.exec(text)) !== null) {
    symbols.push(match[1])
  }
  return symbols
}

function extractTools(text) {
  const names = []
  const re = /name:\s*['"](kairos_[a-z0-9_]+)['"]/g
  let match
  while ((match = re.exec(text)) !== null) {
    names.push(match[1])
  }
  return names
}

function extractKairosApiPaths(text) {
  const paths = []
  const re = /['"](\/kairos\/api\/[a-z0-9/_-]+)['"]/g
  let match
  while ((match = re.exec(text)) !== null) {
    paths.push(match[1])
  }
  return paths
}

function extractFastApiRoutes(text) {
  const routes = []
  const re = /@app\.(get|post|put|delete)\(\s*["']([^"']+)["']/g
  let match
  while ((match = re.exec(text)) !== null) {
    routes.push(`${match[1].toUpperCase()} ${match[2]}`)
  }
  return routes
}

function extractDefines(text, keys) {
  const out = {}
  if (!text) return out
  for (const key of keys) {
    const re = new RegExp(`#define\\s+${key}\\s+([0-9A-Za-z_.-]+)`)
    const match = text.match(re)
    if (match) out[key] = /^\d+$/.test(match[1]) ? Number(match[1]) : match[1]
  }
  return out
}

async function inspectTypeScript(repoDir) {
  const srcDir = join(repoDir, 'src')
  const names = await scanDirectory(srcDir, name => name.endsWith('.ts'))
  const files = []
  const tools = []
  const apiPaths = []
  let frameDeltaThreshold

  for (const name of names) {
    const content = await readTextSafe(join(srcDir, name))
    if (content === undefined) continue
    files.push({
      name: `src/${name}`,
      lines: lineCount(content),
      exports: extractTsExports(content).slice(0, 8),
    })
    tools.push(...extractTools(content))
    apiPaths.push(...extractKairosApiPaths(content))
    if (name === 'ambient-observer.ts') {
      const m = content.match(/delta\s*<\s*(0\.\d+)/)
      if (m) frameDeltaThreshold = Number(m[1])
    }
  }

  return {
    files,
    tools: uniqueSorted(tools),
    apiPaths: uniqueSorted(apiPaths),
    frameDeltaThreshold: frameDeltaThreshold ?? 0.04,
  }
}

async function inspectPython(repoDir) {
  const serviceDir = join(repoDir, 'services', 'memo-rsi-service')
  const names = await scanDirectory(serviceDir, name => name.endsWith('.py'))
  const files = []
  const routes = []
  const slots = []

  for (const name of names) {
    const content = await readTextSafe(join(serviceDir, name))
    if (content === undefined) continue
    files.push({
      name: `services/memo-rsi-service/${name}`,
      lines: lineCount(content),
    })
    if (name === 'app.py') routes.push(...extractFastApiRoutes(content))
    if (name === 'playbook.py') {
      const m = content.match(/SLOTS\s*[:=][^=]*=\s*\(([^)]+)\)/)
      if (m) {
        const items = [...m[1].matchAll(/['"]([a-z_]+)['"]/g)].map(item => item[1])
        slots.push(...items)
      }
    }
  }

  return {
    files,
    routes: uniqueSorted(routes),
    playbookSlots: slots.length > 0 ? slots : ['gate', 'agenda', 'arbitration', 'action'],
  }
}

async function inspectFirmware(repoDir) {
  const fwDir = join(repoDir, 'firmware', 'lckfb-szpi-idf-minimal', 'main')
  const names = await scanDirectory(fwDir, name => (name.endsWith('.c') || name.endsWith('.h')) && !name.includes('secrets'))
  const files = []
  let constants = {}

  for (const name of names) {
    const content = await readTextSafe(join(fwDir, name))
    if (content === undefined) continue
    files.push({
      name: `firmware/.../${name}`,
      lines: lineCount(content),
    })
    if (name === 'device_session.c') {
      constants = extractDefines(content, [
        'PLAYBACK_NEAR_END_RMS',
        'IDLE_NEAR_END_RMS',
        'PLAYBACK_VOICE_MS',
        'PLAYBACK_AEC_WARMUP_MS',
        'SPEECH_CONTINUATION_RMS',
      ])
    }
  }

  return { files, constants }
}

async function inspectPrompts(repoDir) {
  const promptsDir = join(repoDir, 'config', 'prompts')
  const names = await scanDirectory(promptsDir, name => name.endsWith('.md'))
  const files = []
  for (const name of names) {
    const content = await readTextSafe(join(promptsDir, name))
    if (content === undefined) continue
    files.push({
      name: `config/prompts/${name}`,
      lines: lineCount(content),
    })
  }
  return files
}

async function inspectProfileAndHarness(profileName) {
  if (!profileName) return { profile: {}, harness: {} }
  const profileDir = join(homedir(), '.dsh', 'profiles', profileName)
  const patchText = await readTextSafe(join(profileDir, 'cordis.patch.yml'))
  const pkgJson = await readJsonSafe(join(profileDir, 'package.json'))

  const defaultModelBlock = parseYamlSection(patchText, 'agent-default-model')
  const kairosBlock = parseYamlSection(patchText, 'dsh-kairos')
  const superagentBlock = parseYamlSection(patchText, 'dsh-superagent')

  const profile = {
    name: profileName,
    routerProvider: yamlScalar(defaultModelBlock, 'provider'),
    routerModel: yamlScalar(defaultModelBlock, 'model'),
    vlmModel: yamlScalar(kairosBlock, 'vlmModel'),
    asrModel: yamlScalar(kairosBlock, 'asrModel'),
    ambientEnabled: yamlScalar(kairosBlock, 'ambientEnabled'),
    ambientIntervalSeconds: yamlScalar(kairosBlock, 'ambientIntervalSeconds'),
    localMode: yamlScalar(superagentBlock, 'localMode'),
  }

  let superagentDir
  const rawDep = pkgJson?.dependencies?.['dsh-superagent']
  if (typeof rawDep === 'string' && rawDep.startsWith('link:')) {
    superagentDir = resolve(profileDir, rawDep.slice('link:'.length))
  }

  let harnessHooks = {}
  if (superagentDir) {
    const sessionsText = await readTextSafe(join(superagentDir, 'src', 'app', 'sessions.ts'))
    if (sessionsText) {
      harnessHooks = {
        linkedPath: superagentDir,
        hasCalibrationSections: sessionsText.includes('calibrationSections'),
        hasNotifyCalibration: sessionsText.includes('notifyCalibration'),
        hasEmitTelemetry: sessionsText.includes('emitTelemetry'),
      }
    }
  }

  return { profile, harness: harnessHooks }
}

function trimTrace(trace) {
  if (!trace || typeof trace !== 'object') return undefined
  const evidence = Array.isArray(trace.retrievedEvidence)
    ? trace.retrievedEvidence.slice(0, 5).map(item => ({
      sourceId: item.sourceId,
      score: item.score,
      occurredAt: item.occurredAt,
      modality: item.modality,
      text: item.text,
      kind: item.kind,
    }))
    : []
  return {
    traceId: trace.traceId,
    observationId: trace.observationId,
    modality: trace.modality,
    occurredAt: trace.occurredAt,
    observationText: trace.observationText,
    retrievedEvidence: evidence,
    decision: trace.decision,
    playbookVersionAtGate: trace.playbookVersionAtGate,
    memoryIndexVersion: trace.memoryIndexVersion,
    candidate: trace.candidate,
    gateReason: trace.gateReason,
    routerDecision: trace.routerDecision,
    reactions: Array.isArray(trace.reactions) ? trace.reactions : [],
    reflected: Boolean(trace.reflected),
  }
}

async function readLocalData(dataDir) {
  if (!dataDir) return { traces: [], stateCounts: { events: 0, facts: 0, observations: 0 } }
  const tracesJson = await readJsonSafe(join(dataDir, 'memo-rsi', 'traces', 'traces.json'))
  const traces = []
  if (tracesJson && Array.isArray(tracesJson.order) && tracesJson.traces) {
    for (const id of [...tracesJson.order].reverse().slice(0, 20)) {
      const item = trimTrace(tracesJson.traces[id])
      if (item) traces.push(item)
    }
  }

  const stateJson = await readJsonSafe(join(dataDir, 'state.json'))
  const stateCounts = { events: 0, facts: 0, observations: 0 }
  if (stateJson && typeof stateJson === 'object') {
    for (const key of Object.keys(stateJson)) {
      if (key.startsWith('kairos-memory:event:')) stateCounts.events += 1
      else if (key.startsWith('kairos-memory:fact:')) stateCounts.facts += 1
      else if (key.startsWith('kairos-memory:observation:')) stateCounts.observations += 1
    }
  }

  return { traces, stateCounts }
}

/**
 * Build a live, zero-secret architecture + runtime snapshot by introspecting source code,
 * reading local DSH profile metadata, and probing active endpoints.
 */
export async function buildArchitectureSnapshot(config = {}) {
  const repoDir = config.repoDir ? resolve(String(config.repoDir)) : process.cwd()
  const dataDir = config.dataDir ? resolve(String(config.dataDir)) : undefined
  const ports = {
    server: config.serverPort ?? 3083,
    status: config.statusPort ?? 3084,
    bridge: config.bridgePort ?? 8788,
    esp32Bridge: config.esp32BridgePort ?? 8790,
    esp32Gateway: config.esp32GatewayPort ?? 8791,
    memoRsi: config.memoRsiPort ?? 8795,
  }

  const [tsInfo, pyInfo, fwInfo, promptFiles, profInfo, localData, memoProbe, espProbe, bridgeProbe, serverProbe] = await Promise.all([
    inspectTypeScript(repoDir),
    inspectPython(repoDir),
    inspectFirmware(repoDir),
    inspectPrompts(repoDir),
    inspectProfileAndHarness(config.profileName),
    readLocalData(dataDir),
    probeJson(`http://127.0.0.1:${ports.memoRsi}/overview`),
    probeJson(`http://127.0.0.1:${ports.esp32Bridge}/health`),
    probeJson(`http://127.0.0.1:${ports.bridge}/health`),
    probeReachable(`http://127.0.0.1:${ports.server}/`),
  ])

  const memoData = memoProbe.reachable && memoProbe.data && memoProbe.data.healthy ? memoProbe.data : undefined
  const espData = espProbe.reachable && espProbe.data ? espProbe.data : undefined
  const bridgeData = bridgeProbe.reachable && bridgeProbe.data ? bridgeProbe.data : undefined

  const traces = localData.traces.length > 0
    ? localData.traces
    : (Array.isArray(memoData?.recentTraces) ? memoData.recentTraces : [])

  return {
    generatedAt: new Date().toISOString(),
    profile: profInfo.profile,
    harness: profInfo.harness,
    ports,
    code: {
      typescript: tsInfo,
      python: pyInfo,
      firmware: fwInfo,
      prompts: promptFiles,
    },
    live: {
      dshServer: { online: serverProbe.reachable },
      feishuBridge: { online: Boolean(bridgeData?.ok), eventConfigured: Boolean(bridgeData?.event) },
      esp32: {
        online: Boolean(espData?.ok),
        connected: Boolean(espData?.connected),
        deviceId: espData?.deviceId,
        autonomous: Boolean(espData?.autonomous),
        audio: Boolean(espData?.audio),
        camera: Boolean(espData?.camera),
        opus: Boolean(espData?.opus),
      },
      memoRsi: {
        online: Boolean(memoData?.healthy),
        memoryIndexVersion: memoData?.memoryIndexVersion ?? 0,
        activeSourceCount: memoData?.activeSourceCount ?? 0,
        revokedCount: memoData?.revokedCount ?? 0,
        activeEntities: Array.isArray(memoData?.activeEntities) ? memoData.activeEntities : [],
        activeMemories: Array.isArray(memoData?.activeMemories) ? memoData.activeMemories.slice(0, 20) : [],
        playbook: memoData?.playbook ?? { version: 0, parentVersion: null, rules: [], rendered: {} },
      },
      stateCounts: localData.stateCounts,
    },
    traces,
  }
}
