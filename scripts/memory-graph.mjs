import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { safeText } from '../src/memo-ledger.ts'

const MAX_NODES = 240

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch {
    return undefined
  }
}

async function readBufferSafe(filePath) {
  try {
    return await readFile(filePath)
  } catch {
    return undefined
  }
}

async function readIndexFile(idxBase, filename, reader) {
  return (await reader(join(idxBase, `kairos_owner.${filename}`)))
    ?? (await reader(join(idxBase, 'kairos_owner', filename)))
    ?? (await reader(join(idxBase, filename)))
}

/**
 * Pure-JS NumPy .npy v1/v2 2D matrix parser supporting little-endian float32 ('<f4') and float64 ('<f8').
 */
export function parseNpyFloat32(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return undefined
  if (buffer[0] !== 0x93 || buffer.subarray(1, 6).toString('latin1') !== 'NUMPY') return undefined
  const major = buffer[6]
  if (major !== 1 && major !== 2) return undefined
  const headerLen = major === 1 ? buffer.readUInt16LE(8) : buffer.readUInt32LE(8)
  const dataOffset = (major === 1 ? 10 : 12) + headerLen
  if (dataOffset > buffer.length) return undefined

  const header = buffer.subarray(major === 1 ? 10 : 12, dataOffset).toString('latin1')
  const descrMatch = header.match(/['"]descr['"]\s*:\s*['"]([^'"]+)['"]/)
  const fortranMatch = header.match(/['"]fortran_order['"]\s*:\s*(True|False)/)
  const shapeMatch = header.match(/['"]shape['"]\s*:\s*\(([^)]*)\)/)
  if (!descrMatch || !shapeMatch || fortranMatch?.[1] === 'True') return undefined

  const descr = descrMatch[1]
  if (descr !== '<f4' && descr !== '|f4' && descr !== '<f8') return undefined
  const dims = shapeMatch[1]
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(Number)
  if (dims.length !== 2 || dims.some(n => !Number.isInteger(n) || n < 0)) return undefined

  const [rows, cols] = dims
  const elemBytes = descr === '<f8' ? 8 : 4
  const expectedBytes = rows * cols * elemBytes
  if (dataOffset + expectedBytes > buffer.length) return undefined

  const view = new DataView(buffer.buffer, buffer.byteOffset + dataOffset, expectedBytes)
  const vectors = []
  for (let r = 0; r < rows; r++) {
    const vec = new Float32Array(cols)
    const rowOff = r * cols * elemBytes
    if (descr === '<f8') {
      for (let c = 0; c < cols; c++) vec[c] = view.getFloat64(rowOff + c * 8, true)
    } else {
      for (let c = 0; c < cols; c++) vec[c] = view.getFloat32(rowOff + c * 4, true)
    }
    vectors.push(vec)
  }
  return { rows, cols, vectors }
}

function topEigenvector(matrix, n, excludeVec, excludeLambda) {
  const vec = new Float64Array(n)
  for (let i = 0; i < n; i++) vec[i] = Math.sin((i + 1) * 1.732) + 0.5
  const next = new Float64Array(n)
  let norm = Math.hypot(...vec) || 1
  for (let i = 0; i < n; i++) vec[i] /= norm

  let lambda = 0
  for (let iter = 0; iter < 32; iter++) {
    for (let i = 0; i < n; i++) {
      let s = 0
      const off = i * n
      for (let j = 0; j < n; j++) s += matrix[off + j] * vec[j]
      if (excludeVec && excludeLambda > 0) {
        let dot = 0
        for (let j = 0; j < n; j++) dot += excludeVec[j] * vec[j]
        s -= excludeLambda * dot * excludeVec[i]
      }
      next[i] = s
    }
    norm = 0
    let dotCur = 0
    for (let i = 0; i < n; i++) {
      norm += next[i] * next[i]
      dotCur += next[i] * vec[i]
    }
    norm = Math.sqrt(norm)
    if (norm <= 1e-12) return { lambda: 0, vec: new Float64Array(n) }
    lambda = Math.max(0, dotCur)
    for (let i = 0; i < n; i++) vec[i] = next[i] / norm
  }
  return { lambda, vec }
}

/**
 * Projects N embedding vectors onto their top 2 principal components normalized into [-0.92, 0.92].
 */
export function projectPca2d(vectors) {
  const n = Array.isArray(vectors) ? vectors.length : 0
  if (n === 0) return []
  if (n === 1) return [[0, 0]]
  if (n === 2) return [[-0.55, 0], [0.55, 0]]

  const dim = vectors[0]?.length ?? 0
  if (dim <= 0) {
    return vectors.map((_, i) => {
      const a = (2 * Math.PI * i) / n
      return [Number((Math.cos(a) * 0.72).toFixed(4)), Number((Math.sin(a) * 0.72).toFixed(4))]
    })
  }

  const mean = new Float64Array(dim)
  for (let i = 0; i < n; i++) {
    const v = vectors[i]
    for (let d = 0; d < dim; d++) mean[d] += (Number.isFinite(v[d]) ? v[d] : 0)
  }
  for (let d = 0; d < dim; d++) mean[d] /= n

  const centered = Array.from({ length: n }, (_, i) => {
    const row = new Float64Array(dim)
    const v = vectors[i]
    for (let d = 0; d < dim; d++) {
      row[d] = (Number.isFinite(v[d]) ? v[d] : 0) - mean[d]
    }
    return row
  })

  // Symmetric N x N Gram matrix G = Xc * Xc^T
  const gram = new Float64Array(n * n)
  for (let i = 0; i < n; i++) {
    const ri = centered[i]
    for (let j = i; j < n; j++) {
      const rj = centered[j]
      let dot = 0
      for (let d = 0; d < dim; d++) dot += ri[d] * rj[d]
      gram[i * n + j] = dot
      gram[j * n + i] = dot
    }
  }

  const first = topEigenvector(gram, n, null, 0)
  const second = topEigenvector(gram, n, first.vec, first.lambda)
  const sx = Math.sqrt(Math.max(0, first.lambda))
  const sy = Math.sqrt(Math.max(0, second.lambda))

  const rawX = new Float64Array(n)
  const rawY = new Float64Array(n)
  let maxAbs = 0
  for (let i = 0; i < n; i++) {
    rawX[i] = sx * first.vec[i]
    rawY[i] = sy * second.vec[i]
    maxAbs = Math.max(maxAbs, Math.abs(rawX[i]), Math.abs(rawY[i]))
  }

  if (maxAbs <= 1e-8) {
    return vectors.map((_, i) => {
      const a = (2 * Math.PI * i) / n
      return [Number((Math.cos(a) * 0.72).toFixed(4)), Number((Math.sin(a) * 0.72).toFixed(4))]
    })
  }

  const scale = 0.9 / maxAbs
  return Array.from({ length: n }, (_, i) => [
    Number((rawX[i] * scale).toFixed(4)),
    Number((rawY[i] * scale).toFixed(4)),
  ])
}

function shortLabel(text, maxLen = 18) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return '(空)'
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`
}

export async function buildMemoryGraph(config = {}) {
  const dataDir = config.memoDir ? resolve(String(config.memoDir)) : undefined
  if (!dataDir) {
    return {
      ready: false,
      indexVersion: 0,
      embeddingSignature: '',
      generatedAt: new Date().toISOString(),
      nodes: [],
      edges: [],
      stats: { totalNodes: 0, displayedNodes: 0, totalEdges: 0, displayedEdges: 0, truncated: false, hasEmbeddings: false, countsByKind: {} },
    }
  }

  const ledgerPath = join(dataDir, 'memory', 'ledger.json')
  const stamp = async () => {
    const s = await stat(ledgerPath, { bigint: true }).catch(() => undefined)
    return s && [s.ino, s.size, s.ctimeNs, s.mtimeNs].join(':')
  }
  const before = await stamp()
  const ledger = before && await readJsonSafe(ledgerPath)
  if (ledger?.formationVersion !== 2 || !ledger.revoked || !ledger.sources || !ledger.cache) {
    return {
      ready: false,
      indexVersion: 0,
      embeddingSignature: '',
      generatedAt: new Date().toISOString(),
      nodes: [],
      edges: [],
      stats: { totalNodes: 0, displayedNodes: 0, totalEdges: 0, displayedEdges: 0, truncated: false, hasEmbeddings: false, countsByKind: {} },
    }
  }

  const sources = ledger.sources && typeof ledger.sources === 'object' ? ledger.sources : {}
  const cache = ledger.cache && typeof ledger.cache === 'object' ? ledger.cache : {}
  const revoked = ledger.revoked && typeof ledger.revoked === 'object' ? ledger.revoked : {}
  const hotIds = Array.isArray(ledger.hotIds) ? ledger.hotIds : []
  const coldIds = Array.isArray(ledger.coldSourceIds) ? ledger.coldSourceIds : []
  const indexVersion = Number(ledger.indexVersion ?? 0)
  const activeRel = typeof ledger.activeIndexDir === 'string' && /^[a-zA-Z0-9_-]+$/.test(ledger.activeIndexDir)
    ? ledger.activeIndexDir
    : ''

  const idxBase = activeRel ? join(dataDir, 'memory', 'indexes', activeRel) : ''
  const [manifest, episodic, semantic, entityList, passageNpyBuf, entityNpyBuf, semanticNpyBuf] = idxBase
    ? await Promise.all([
      readIndexFile(idxBase, 'manifest.json', readJsonSafe),
      readIndexFile(idxBase, 'episodic.json', readJsonSafe),
      readIndexFile(idxBase, 'semantic.json', readJsonSafe),
      readIndexFile(idxBase, 'entity_list.json', readJsonSafe),
      readIndexFile(idxBase, 'passages_emb.npy', readBufferSafe),
      readIndexFile(idxBase, 'entity_emb.npy', readBufferSafe),
      readIndexFile(idxBase, 'semantic_emb.npy', readBufferSafe),
    ])
    : []

  const passageEmb = parseNpyFloat32(passageNpyBuf)
  const entityEmb = parseNpyFloat32(entityNpyBuf)
  const semanticEmb = parseNpyFloat32(semanticNpyBuf)

  const nodeMap = new Map()
  const vectorById = new Map()
  const edgeMap = new Map()

  const ensureEntity = (rawName, vec) => {
    const clean = String(rawName || '').trim()
    if (!clean) return undefined
    const id = `e:${clean.toLowerCase()}`
    let node = nodeMap.get(id)
    if (!node) {
      node = {
        id,
        kind: 'entity',
        label: shortLabel(clean, 20),
        fullText: clean,
        modality: 'entity',
        sourceIds: [],
        degree: 0,
      }
      nodeMap.set(id, node)
    }
    if (vec && !vectorById.has(id)) vectorById.set(id, vec)
    return node
  }

  const addEdge = (source, target, kind, relation, sourceId) => {
    if (!source || !target || source === target) return
    const key = `${source}->${target}|${kind}|${relation}`
    if (edgeMap.has(key)) return
    edgeMap.set(key, {
      id: `edge_${edgeMap.size + 1}`,
      source,
      target,
      kind,
      relation: String(relation || ''),
      ...(sourceId ? { sourceId } : {}),
    })
  }

  // While the new index is building, old passages (and their graph-only endpoints)
  // may no longer belong to the current revision, or may depend on a revoked source.
  const admitted = new Set()
  const admissible = (sid, path = new Set()) => {
    if (admitted.has(sid)) return true
    if (!sid || sid in revoked || path.has(sid) || !Object.hasOwn(sources, sid)) return false
    const entry = cache[sid + '@' + sources[sid].revision]
    if (entry?.decision !== 'write' || entry.sourceId !== sid || entry.revision !== sources[sid].revision || !entry.rewrite) return false
    const chain = new Set([...path, sid])
    if (!Object.entries(entry.contextRevisions || {}).every(([id, revision]) =>
      sources[id]?.revision === revision && admissible(id, chain))) return false
    admitted.add(sid)
    return true
  }
  const cold = new Set(coldIds)
  const eventsList = (Array.isArray(episodic?.events) ? episodic.events : [])
    .filter(e => cold.has(e.episode_id) && admissible(e.episode_id) &&
      cache[e.episode_id + '@' + sources[e.episode_id].revision].rewrite === e.rewrite)
  const visibleNames = new Set(eventsList.flatMap(e => e.entities || []))
  const visibleFacts = new Set(eventsList.flatMap(e => (e.semantic || []).map(t => JSON.stringify(t))))

  // 1. Cold graph entity nodes with real entity embeddings
  if (Array.isArray(entityList)) {
    entityList.forEach((name, idx) => {
      if (!visibleNames.has(name)) return
      const vec = entityEmb?.vectors[idx]
      ensureEntity(name, vec)
    })
  }

  // 2. Cold graph episodic passage nodes + triples
  for (const ev of eventsList) {
    const sid = String(ev?.episode_id || '')
    const src = sources[sid] || {}
    const modality = String(src.modality || ev.title || 'unknown')
    const fullText = String(ev.rewrite || src.text || '')
    const pId = `p:${sid}`
    nodeMap.set(pId, {
      id: pId,
      kind: 'passage',
      sourceId: sid,
      modality,
      occurredAt: String(src.occurredAt || (ev.day ? `${ev.day}T${ev.start || '00:00:00'}` : '')),
      label: shortLabel(fullText, 18),
      fullText,
      indexed: true,
      degree: 0,
    })
    const vec = Number.isInteger(ev.idx) ? passageEmb?.vectors[ev.idx] : undefined
    if (vec) vectorById.set(pId, vec)

    for (const name of (ev.entities || [])) {
      const entity = ensureEntity(name)
      if (entity && !entity.sourceIds.includes(sid)) entity.sourceIds.push(sid)
      if (entity) addEdge(pId, entity.id, 'mention', '提及', sid)
    }

    for (const triple of (Array.isArray(ev.triples) ? ev.triples : [])) {
      if (!Array.isArray(triple) || triple.length < 3) continue
      const [subj, pred, obj] = triple.map(x => String(x || '').trim())
      if (!subj || !obj) continue
      const eSubj = ensureEntity(subj)
      const eObj = ensureEntity(obj)
      if (eSubj && !eSubj.sourceIds.includes(sid)) eSubj.sourceIds.push(sid)
      if (eObj && !eObj.sourceIds.includes(sid)) eObj.sourceIds.push(sid)
      if (eSubj && eObj) addEdge(eSubj.id, eObj.id, 'episodic', pred, sid)
      if (eSubj) addEdge(pId, eSubj.id, 'mention', pred, sid)
      if (eObj) addEdge(pId, eObj.id, 'mention', pred, sid)
    }
  }

  // 3. Cold graph semantic triples
  const semTriples = Array.isArray(semantic?.triples) ? semantic.triples : []
  semTriples.forEach((triple, idx) => {
    if (!Array.isArray(triple) || triple.length < 3) return
    if (!visibleFacts.has(JSON.stringify(triple))) return
    const [subj, pred, obj] = triple.map(x => String(x || '').trim())
    if (!subj || !obj) return
    const semId = `sem:${idx}`
    nodeMap.set(semId, {
      id: semId,
      kind: 'semantic',
      modality: 'semantic',
      label: shortLabel(`${pred}: ${obj}`, 18),
      fullText: `${subj} · ${pred} · ${obj}`,
      indexed: true,
      degree: 0,
    })
    const vec = semanticEmb?.vectors[idx]
    if (vec) vectorById.set(semId, vec)
    const eSubj = ensureEntity(subj)
    if (eSubj) addEdge(semId, eSubj.id, 'semantic', pred)
    const eObj = nodeMap.get(`e:${obj.toLowerCase()}`)
    if (eObj) addEdge(semId, eObj.id, 'semantic', pred)
  })

  // 4. Hot buffer items (not yet rebuilt into cold index)
  for (const sid of hotIds) {
    if (!admissible(sid) || nodeMap.has(`p:${sid}`)) continue
    const src = sources[sid]
    if (!src || typeof src !== 'object') continue
    const rev = String(src.revision || '1')
    const cached = cache[`${sid}@${rev}`] || {}
    const fullText = String(cached.rewrite || src.text || '')
    const hotId = `p:${sid}`
    nodeMap.set(hotId, {
      id: hotId,
      kind: 'hot',
      sourceId: sid,
      modality: String(src.modality || 'unknown'),
      occurredAt: String(src.occurredAt || ''),
      label: shortLabel(fullText, 18),
      fullText,
      indexed: false,
      degree: 0,
    })
    if (Array.isArray(cached.embedding) && cached.embedding.length > 0) {
      vectorById.set(hotId, Float32Array.from(cached.embedding))
    }
    for (const ent of (Array.isArray(cached.entities) ? cached.entities : [])) {
      const eNode = ensureEntity(ent)
      if (eNode) {
        if (!eNode.sourceIds.includes(sid)) eNode.sourceIds.push(sid)
        addEdge(hotId, eNode.id, 'mention', '提及', sid)
      }
    }
  }

  // Degree calculation
  for (const edge of edgeMap.values()) {
    const a = nodeMap.get(edge.source)
    const b = nodeMap.get(edge.target)
    if (a) a.degree += 1
    if (b) b.degree += 1
  }

  const allNodes = [...nodeMap.values()]
  const allEdges = [...edgeMap.values()]
  const totalNodes = allNodes.length
  const totalEdges = allEdges.length

  let nodes = allNodes
  let edges = allEdges
  const truncated = totalNodes > MAX_NODES
  if (truncated) {
    const priority = node => {
      if (node.kind === 'hot') return 4
      if (node.kind === 'semantic') return 3
      if (node.kind === 'entity') return 2
      return 1
    }
    nodes = [...allNodes]
      .sort((a, b) => priority(b) - priority(a) || b.degree - a.degree || String(b.occurredAt || '').localeCompare(String(a.occurredAt || '')))
      .slice(0, MAX_NODES)
    const keep = new Set(nodes.map(n => n.id))
    edges = allEdges.filter(e => keep.has(e.source) && keep.has(e.target))
  }

  // 2D PCA projection over nodes that share the primary embedding dimension
  const vecNodes = []
  const vecList = []
  const primaryDim = vectorById.size > 0 ? vectorById.values().next().value.length : 0
  for (const node of nodes) {
    const v = vectorById.get(node.id)
    if (v && v.length === primaryDim) {
      vecNodes.push(node)
      vecList.push(v)
    }
  }
  const hasEmbeddings = vecList.length > 0
  if (hasEmbeddings) {
    const coords = projectPca2d(vecList)
    vecNodes.forEach((node, idx) => {
      node.pcaX = coords[idx][0]
      node.pcaY = coords[idx][1]
    })
  }

  // Fill any node without an embedding using neighbor centroid or deterministic circle
  const adj = new Map()
  for (const edge of edges) {
    if (!adj.has(edge.source)) adj.set(edge.source, [])
    if (!adj.has(edge.target)) adj.set(edge.target, [])
    adj.get(edge.source).push(edge.target)
    adj.get(edge.target).push(edge.source)
  }
  nodes.forEach((node, idx) => {
    if (typeof node.pcaX === 'number' && typeof node.pcaY === 'number') return
    const neighbors = adj.get(node.id) || []
    let sx = 0
    let sy = 0
    let count = 0
    for (const nid of neighbors) {
      const nb = nodeMap.get(nid)
      if (nb && typeof nb.pcaX === 'number') {
        sx += nb.pcaX
        sy += nb.pcaY
        count += 1
      }
    }
    if (count > 0) {
      node.pcaX = Number((sx / count).toFixed(4))
      node.pcaY = Number((sy / count).toFixed(4))
    } else {
      const a = (2 * Math.PI * (idx + 1)) / Math.max(1, nodes.length)
      node.pcaX = Number((Math.cos(a) * 0.68).toFixed(4))
      node.pcaY = Number((Math.sin(a) * 0.68).toFixed(4))
    }
  })

  const countsByKind = {}
  for (const node of allNodes) {
    countsByKind[node.kind] = (countsByKind[node.kind] || 0) + 1
  }

  const result = {
    ready: true,
    indexVersion,
    embeddingSignature: typeof manifest?.embedding_signature === 'string' ? manifest.embedding_signature : '',
    generatedAt: new Date().toISOString(),
    nodes,
    edges,
    stats: {
      totalNodes,
      displayedNodes: nodes.length,
      totalEdges,
      displayedEdges: edges.length,
      truncated,
      hasEmbeddings,
      countsByKind,
    },
  }
  // Do not return a mixed snapshot after a revoke or index swap during asynchronous reads.
  if (before !== await stamp()) return buildMemoryGraph()
  // The local display needs graph connectivity, never platform identifiers, source keys or vectors.
  const ids = new Map(nodes.map((n, index) => [n.id, 'N' + (index + 1)]))
  result.nodes = nodes.map(({ id, sourceId, sourceIds, label, fullText, ...node }) => ({
    ...node, id: ids.get(id), label: safeText(label), fullText: safeText(fullText),
  }))
  result.edges = edges.map(({ sourceId, source, target, relation, ...edge }) => ({
    ...edge, source: ids.get(source), target: ids.get(target), relation: safeText(relation),
  }))
  return result
}
