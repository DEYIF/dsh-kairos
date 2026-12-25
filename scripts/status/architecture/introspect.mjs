import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { scanVisionFolders, summarizeVision } from './vision.mjs'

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
        'RATE',
        'CHUNK',
        'PLAYBACK_NEAR_END_RMS',
        'IDLE_NEAR_END_RMS',
        'PLAYBACK_VOICE_MS',
        'SPEECH_CONTINUATION_RMS',
      ])
    }
  }

  const frameMs = constants.RATE > 0 && constants.CHUNK > 0 ? 1000 * constants.CHUNK / constants.RATE : undefined
  return { files, constants, frameMs }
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
    emergentEnabled: yamlScalar(kairosBlock, 'emergentEnabled') ?? true,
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
    retrievedEvidenceCount: Array.isArray(trace.retrievedEvidence) ? trace.retrievedEvidence.length : 0,
    deliveryOutcomes: (Array.isArray(trace.deliveryOutcomes) ? trace.deliveryOutcomes : [])
      .filter(Boolean).map(({ status, actionId, outboxId, playbackId, at }) => ({ status, actionId, outboxId, playbackId, at })),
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

function emptyLocalData() {
  return {
    traces: [],
    vision: summarizeVision(null, null),
    emergent: { services: [], workflows: [], tools: [], actions: [], audit: [] },
    stateCounts: {
      events: 0,
      activeEvents: 0,
      units: 0,
      facts: 0,
      waitingFacts: 0,
      observations: 0,
      observationDirs: 0,
    },
    operationalSample: { events: [], facts: [], observations: [] },
    memoryGraph: {
      indexVersion: 0,
      hotCount: 0,
      coldCount: 0,
      revokedCount: 0,
      cacheCount: 0,
      modalityCounts: {},
      manifestCounts: { events: 0, triples: 0, entities: 0, semantic: 0, passages: 0 },
      embeddingSignature: '',
    },
  }
}

async function readLocalData(dataDir) {
  if (!dataDir) return emptyLocalData()
  const base = emptyLocalData()
  const tracesJson = await readJsonSafe(join(dataDir, 'memo-rsi', 'traces', 'traces.json'))
  const traces = []
  if (tracesJson && Array.isArray(tracesJson.order) && tracesJson.traces) {
    for (const id of [...tracesJson.order].reverse().slice(0, 20)) {
      const item = trimTrace(tracesJson.traces[id])
      if (item) traces.push(item)
    }
  }

  const [stateJson, folders, ledgerJson] = await Promise.all([
    readJsonSafe(join(dataDir, 'state.json')),
    scanVisionFolders(dataDir),
    readJsonSafe(join(dataDir, 'memo-rsi', 'memory', 'ledger.json')),
  ])

  const vision = summarizeVision(stateJson, folders)
  const stateCounts = { ...base.stateCounts, observationDirs: folders?.length ?? 0 }
  const emergent = base.emergent
  const eventSamples = []
  const factSamples = []
  const obsSamples = []
  if (stateJson && typeof stateJson === 'object') {
    for (const [key, val] of Object.entries(stateJson)) {
      if (!val || typeof val !== 'object') continue
      if (key.startsWith('kairos-service:definition:')) {
        const { serviceId, goal, subject, actor, action, origin, state, condition, success, revision, lastAt, run,
          workflowId, toolId, evidenceIds, progress, spec, reason, cooldownUntil } = val
        emergent.services.push({ serviceId, goal, subject, actor, action, origin, state, condition, success, revision,
          lastAt, run, workflowId, toolId, evidenceIds, progress, spec, reason, cooldownUntil })
      } else if (key.startsWith('kairos-workflow:definition:')) {
        const { workflowId, steps } = val
        emergent.workflows.push({ workflowId, steps })
      } else if (key.startsWith('kairos-workflow:tool:')) {
        const { toolId, version, status, testsPassed, createdAt } = val
        emergent.tools.push({ toolId, version, status, testsPassed, createdAt })
      } else if (key.startsWith('kairos-service:action:')) {
        const { serviceId, actionId, runId, status, adopted, interrupted, deliveredAt, cancelled, createdAt,
          traceId, outboxIds, messageIds } = val
        emergent.actions.push({ serviceId, actionId, runId, status, adopted, interrupted, deliveredAt, cancelled,
          createdAt, traceId, outboxIds, messageIds })
      } else if (key === 'kairos-service:audit' && Array.isArray(val)) {
        emergent.audit = val.slice(-100).map(({ serviceId, kind, at, traceId, reason }) => ({ serviceId, kind, at, traceId, reason }))
      } else if (key.startsWith('kairos-memory:event:')) {
        stateCounts.events += 1
        if (val.status === 'active') stateCounts.activeEvents += 1
        eventSamples.push({
          id: String(val.id || key.slice('kairos-memory:event:'.length)),
          eventKey: String(val.eventKey || ''),
          title: String(val.title || '').slice(0, 80),
          status: String(val.status || 'active'),
          time: typeof val.time === 'string' ? val.time : undefined,
          revision: Number(val.revision ?? 1),
          factsCount: Array.isArray(val.facts) ? val.facts.length : 0,
          cuesCount: Array.isArray(val.cues) ? val.cues.length : 0,
          sortAt: String(val.updatedAt || val.createdAt || ''),
        })
      } else if (key.startsWith('kairos-memory:unit:')) {
        stateCounts.units += 1
      } else if (key.startsWith('kairos-memory:fact:')) {
        stateCounts.facts += 1
        if (val.status === 'waiting' || val.status === 'due') stateCounts.waitingFacts += 1
        factSamples.push({
          id: String(val.id || key.slice('kairos-memory:fact:'.length)),
          subject: String(val.subject || '').slice(0, 80),
          status: String(val.status || 'stored'),
          delivery: String(val.delivery || 'notify'),
          dueAt: typeof val.dueAt === 'string' ? val.dueAt : undefined,
          interruptionPolicy: typeof val.interruptionPolicy === 'string' ? val.interruptionPolicy : 'direct',
          sortAt: String(val.updatedAt || val.createdAt || ''),
        })
      } else if (key.startsWith('kairos-memory:observation:')) {
        stateCounts.observations += 1
        obsSamples.push({
          id: String(val.id || key.slice('kairos-memory:observation:'.length)),
          modality: String(val.modality || 'unknown'),
          trigger: typeof val.trigger === 'string' ? val.trigger : undefined,
          capturedAt: typeof val.capturedAt === 'string' ? val.capturedAt : (typeof val.createdAt === 'string' ? val.createdAt : undefined),
          summary: String(val.summary || val.transcript || '').replace(/\s+/g, ' ').trim().slice(0, 120),
          sortAt: String(val.createdAt || val.capturedAt || ''),
        })
      }
    }
  }

  const byNewest = (a, b) => b.sortAt.localeCompare(a.sortAt)
  const stripSort = ({ sortAt: _sortAt, ...rest }) => rest
  const operationalSample = {
    events: eventSamples.sort(byNewest).slice(0, 5).map(stripSort),
    facts: factSamples
      .sort((a, b) => {
        const rank = s => (s === 'due' ? 0 : s === 'waiting' ? 1 : s === 'stored' ? 2 : 3)
        return rank(a.status) - rank(b.status) || byNewest(a, b)
      })
      .slice(0, 5)
      .map(stripSort),
    observations: obsSamples.sort(byNewest).slice(0, 5).map(stripSort),
  }

  const memoryGraph = { ...base.memoryGraph }
  if (ledgerJson && typeof ledgerJson === 'object') {
    const revoked = ledgerJson.revoked && typeof ledgerJson.revoked === 'object' ? ledgerJson.revoked : {}
    const sources = ledgerJson.sources && typeof ledgerJson.sources === 'object' ? ledgerJson.sources : {}
    const cache = ledgerJson.cache && typeof ledgerJson.cache === 'object' ? ledgerJson.cache : {}
    const modalityCounts = {}
    for (const [sid, src] of Object.entries(sources)) {
      if (sid in revoked || !src || typeof src !== 'object') continue
      const mod = String(src.modality || 'unknown')
      modalityCounts[mod] = (modalityCounts[mod] || 0) + 1
    }
    memoryGraph.indexVersion = Number(ledgerJson.indexVersion ?? 0)
    memoryGraph.hotCount = Array.isArray(ledgerJson.hotIds) ? ledgerJson.hotIds.length : 0
    memoryGraph.coldCount = Array.isArray(ledgerJson.coldSourceIds) ? ledgerJson.coldSourceIds.length : 0
    memoryGraph.revokedCount = Object.keys(revoked).length
    memoryGraph.cacheCount = Object.keys(cache).length
    memoryGraph.modalityCounts = modalityCounts

    const activeRel = typeof ledgerJson.activeIndexDir === 'string' ? ledgerJson.activeIndexDir : ''
    if (activeRel && !activeRel.includes('..')) {
      const idxBase = join(dataDir, 'memo-rsi', 'memory', 'indexes', activeRel)
      const manifest = (await readJsonSafe(join(idxBase, 'kairos_owner.manifest.json')))
        ?? (await readJsonSafe(join(idxBase, 'kairos_owner', 'manifest.json')))
        ?? (await readJsonSafe(join(idxBase, 'manifest.json')))
      if (manifest && typeof manifest === 'object') {
        const c = manifest.counts && typeof manifest.counts === 'object' ? manifest.counts : {}
        memoryGraph.manifestCounts = {
          events: Number(c.events ?? 0),
          triples: Number(c.triples ?? 0),
          entities: Number(c.entities ?? 0),
          semantic: Number(c.semantic ?? 0),
          passages: Number(c.passages ?? 0),
        }
        memoryGraph.embeddingSignature = typeof manifest.embedding_signature === 'string' ? manifest.embedding_signature : ''
      }
    }
  }

  emergent.actions = emergent.actions.slice(-100)
  return { traces, stateCounts, operationalSample, memoryGraph, emergent, vision }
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
    tunnel: {
      enabled: Boolean(config.esp32TunnelEnabled),
      publicUrl: typeof config.esp32TunnelPublicUrl === 'string' ? config.esp32TunnelPublicUrl : '',
    },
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
        omniRealtime: Boolean(espData?.omniRealtime),
        audioStream: Boolean(espData?.audioStream),
        frameClock: Boolean(espData?.frameClock),
        foregroundBusy: Boolean(espData?.foregroundBusy),
        videoStream: Boolean(espData?.videoStream),
        videoStreaming: Boolean(espData?.videoStreaming),
        videoViewers: Number(espData?.videoViewers ?? 0),
      },
      memoRsi: {
        online: Boolean(memoData?.healthy),
        memoryIndexVersion: memoData?.memoryIndexVersion ?? localData.memoryGraph.indexVersion,
        activeSourceCount: memoData?.activeSourceCount ?? (localData.memoryGraph.hotCount + localData.memoryGraph.coldCount),
        hotBufferCount: memoData?.hotBufferCount ?? localData.memoryGraph.hotCount,
        revokedCount: memoData?.revokedCount ?? localData.memoryGraph.revokedCount,
        activeEntities: Array.isArray(memoData?.activeEntities) ? memoData.activeEntities : [],
        activeMemories: Array.isArray(memoData?.activeMemories) ? memoData.activeMemories.slice(0, 20) : [],
        playbook: memoData?.playbook ?? { version: 0, parentVersion: null, rules: [], rendered: {} },
      },
      stateCounts: localData.stateCounts,
      vision: localData.vision,
      emergent: localData.emergent,
      memoryGraph: localData.memoryGraph,
      operationalSample: localData.operationalSample,
    },
    traces,
  }
}
