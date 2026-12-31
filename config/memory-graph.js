/**
 * Pure HTML5 Canvas visualizer for MemoProAgent's real retrieval graph (2D PCA point cloud + force topology)
 * with Trace Overlay highlighting. Zero external dependencies, zero idle animation loops.
 */

function readPalette() {
  const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
  const styles = getComputedStyle(document.documentElement)
  const css = (name, fallback) => styles.getPropertyValue(name).trim() || fallback
  return {
    dark,
    bg: dark ? '#1a1814' : '#f7f5ef',
    grid: dark ? 'rgba(255,255,255,0.07)' : 'rgba(29,27,22,0.08)',
    axisText: dark ? 'rgba(239,237,231,0.42)' : 'rgba(29,27,22,0.45)',
    label: dark ? '#efede7' : '#1d1b16',
    mutedLabel: dark ? 'rgba(239,237,231,0.68)' : 'rgba(29,27,22,0.68)',
    entity: dark ? '#72b9f0' : '#18598a',
    feishu: dark ? '#5cd896' : '#167247',
    voice: dark ? '#5ad2dc' : '#0e7c86',
    vision: dark ? '#f39c56' : '#b85d19',
    semantic: dark ? '#b997f5' : '#7346b5',
    hot: dark ? '#f1cf7a' : '#b5740a',
    accent: css('--accent', dark ? '#f1cf7a' : '#6c4a0d'),
    edgeDefault: dark ? 'rgba(200,194,180,0.22)' : 'rgba(60,55,44,0.18)',
    edgeSemantic: dark ? 'rgba(185,151,245,0.34)' : 'rgba(115,70,181,0.28)',
    edgeHighlight: dark ? '#f1cf7a' : '#b5740a',
    tooltipBg: dark ? 'rgba(31,29,25,0.94)' : 'rgba(255,255,255,0.96)',
    tooltipBorder: dark ? '#5c5548' : '#bfb9a8',
  }
}

function nodeColor(node, pal) {
  if (node.kind === 'entity') return pal.entity
  if (node.kind === 'semantic') return pal.semantic
  if (node.kind === 'hot') return pal.hot
  if (node.modality === 'feishu') return pal.feishu
  if (node.modality === 'vision' || node.modality === 'image') return pal.vision
  return pal.voice
}

function nodeRadius(node) {
  if (node.kind === 'entity') return Math.min(13, 5.5 + Math.sqrt(Math.max(1, node.degree || 1)) * 1.35)
  if (node.kind === 'semantic') return 6.2
  if (node.kind === 'hot') return 7.5
  return Math.min(9.5, 5 + Math.sqrt(Math.max(1, node.degree || 1)) * 0.9)
}

function computePcaLayout(nodes) {
  const scale = 360
  const coords = new Map()
  for (const n of nodes) {
    coords.set(n.id, {
      x: (Number.isFinite(n.pcaX) ? n.pcaX : 0) * scale,
      y: (Number.isFinite(n.pcaY) ? n.pcaY : 0) * scale,
    })
  }
  // Light collision separation so identical-vector dots remain individually clickable
  const ids = nodes.map(n => n.id)
  const minDist = 14
  for (let step = 0; step < 10; step++) {
    for (let i = 0; i < ids.length; i++) {
      const a = coords.get(ids[i])
      for (let j = i + 1; j < ids.length; j++) {
        const b = coords.get(ids[j])
        let dx = b.x - a.x
        let dy = b.y - a.y
        let dist = Math.hypot(dx, dy)
        if (dist < minDist) {
          if (dist < 0.01) {
            const ang = (i * 2.39996 + j) % (Math.PI * 2)
            dx = Math.cos(ang)
            dy = Math.sin(ang)
            dist = 1
          }
          const push = (minDist - dist) * 0.45
          const ux = (dx / dist) * push
          const uy = (dy / dist) * push
          a.x -= ux
          a.y -= uy
          b.x += ux
          b.y += uy
        }
      }
    }
  }
  return coords
}

function computeForceLayout(nodes, edges) {
  const n = nodes.length
  const pos = nodes.map((node, i) => {
    const baseAngle = (2 * Math.PI * i) / Math.max(1, n)
    const r = node.kind === 'entity' ? 120 : node.kind === 'semantic' ? 210 : 250
    const px = Number.isFinite(node.pcaX) ? node.pcaX * 140 : Math.cos(baseAngle) * r
    const py = Number.isFinite(node.pcaY) ? node.pcaY * 140 : Math.sin(baseAngle) * r
    return { x: px || Math.cos(baseAngle) * r, y: py || Math.sin(baseAngle) * r }
  })
  const idxById = new Map(nodes.map((node, i) => [node.id, i]))
  const validEdges = edges
    .map(e => ({ a: idxById.get(e.source), b: idxById.get(e.target), kind: e.kind }))
    .filter(e => e.a !== undefined && e.b !== undefined)

  const dispX = new Float64Array(n)
  const dispY = new Float64Array(n)
  const area = Math.max(300_000, n * 16_000)
  const k = Math.sqrt(area / Math.max(1, n))

  for (let iter = 0; iter < 110; iter++) {
    dispX.fill(0)
    dispY.fill(0)
    const temp = Math.max(2, 42 * (1 - iter / 115))

    // Repulsion
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = pos[i].x - pos[j].x
        let dy = pos[i].y - pos[j].y
        let dist = Math.hypot(dx, dy)
        if (dist < 0.5) {
          dx = Math.cos(i + j * 1.7)
          dy = Math.sin(i + j * 1.7)
          dist = 1
        }
        if (dist > 480) continue
        const force = (k * k) / dist
        const fx = (dx / dist) * force
        const fy = (dy / dist) * force
        dispX[i] += fx
        dispY[i] += fy
        dispX[j] -= fx
        dispY[j] -= fy
      }
    }

    // Spring attraction along edges
    for (const e of validEdges) {
      const dx = pos[e.a].x - pos[e.b].x
      const dy = pos[e.a].y - pos[e.b].y
      const dist = Math.max(1, Math.hypot(dx, dy))
      const targetLen = e.kind === 'episodic' ? k * 0.72 : k * 0.92
      const force = ((dist - targetLen) * dist) / Math.max(1, k * 1.6)
      const fx = (dx / dist) * force
      const fy = (dy / dist) * force
      dispX[e.a] -= fx
      dispY[e.a] -= fy
      dispX[e.b] += fx
      dispY[e.b] += fy
    }

    // Gentle centering gravity
    for (let i = 0; i < n; i++) {
      dispX[i] -= pos[i].x * 0.08
      dispY[i] -= pos[i].y * 0.08
      const d = Math.hypot(dispX[i], dispY[i])
      if (d > 0) {
        const step = Math.min(d, temp)
        pos[i].x += (dispX[i] / d) * step
        pos[i].y += (dispY[i] / d) * step
      }
    }
  }

  // Normalize fitted bounding box into [-360, 360]
  let maxAbs = 1
  for (const p of pos) maxAbs = Math.max(maxAbs, Math.abs(p.x), Math.abs(p.y))
  const norm = Math.min(1.4, 340 / maxAbs)
  const out = new Map()
  nodes.forEach((node, i) => {
    out.set(node.id, { x: pos[i].x * norm, y: pos[i].y * norm })
  })
  return out
}

export function createMemoryGraphCanvas(canvas, options = {}) {
  const ctx = canvas.getContext('2d')
  let graphData = { nodes: [], edges: [] }
  let mode = options.mode || 'pointcloud'
  let filters = { showEntities: true, showPassages: true, showSemantic: true, showEdges: true, search: '' }
  let selectedId = ''
  let hoveredId = ''
  let activeTrace = null
  let pcaCoords = new Map()
  let topoCoords = new Map()
  let nodeById = new Map()
  let adjacency = new Map()
  let traceDirectScores = new Map()
  let traceSubgraphIds = new Set()
  let traceEdgeIds = new Set()
  let searchMatchIds = new Set()

  // Camera state (world coords centered at 0,0)
  let cam = { x: 0, y: 0, zoom: 1 }
  let dragging = false
  let movedDuringDrag = false
  let dragStart = { x: 0, y: 0, camX: 0, camY: 0 }
  let scheduled = false
  let destroyed = false

  function scheduleDraw() {
    if (destroyed || scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      if (!destroyed) draw()
    })
  }

  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect()
    const dpr = Math.max(1, Math.min(2.5, window.devicePixelRatio || 1))
    const w = Math.max(300, Math.round(rect.width))
    const h = Math.max(320, Math.round(rect.height))
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
    }
    scheduleDraw()
  }

  function recomputeTraceOverlay() {
    traceDirectScores = new Map()
    traceSubgraphIds = new Set()
    traceEdgeIds = new Set()
    if (!activeTrace || !Array.isArray(activeTrace.retrievedEvidence)) return

    const evMap = new Map()
    for (const ev of activeTrace.retrievedEvidence) {
      if (ev?.sourceId) evMap.set(ev.sourceId, Number(ev.score ?? 0))
    }
    if (evMap.size === 0) return

    for (const node of graphData.nodes) {
      if (node.sourceId && evMap.has(node.sourceId)) {
        traceDirectScores.set(node.id, evMap.get(node.sourceId))
        traceSubgraphIds.add(node.id)
      }
      if (node.kind === 'entity' && Array.isArray(node.sourceIds)) {
        for (const sid of node.sourceIds) {
          if (evMap.has(sid)) traceSubgraphIds.add(node.id)
        }
      }
    }

    for (const edge of graphData.edges) {
      const aDirect = traceDirectScores.has(edge.source)
      const bDirect = traceDirectScores.has(edge.target)
      const sidMatched = edge.sourceId && evMap.has(edge.sourceId)
      if (aDirect || bDirect || sidMatched) {
        traceSubgraphIds.add(edge.source)
        traceSubgraphIds.add(edge.target)
      }
    }

    for (const edge of graphData.edges) {
      if (traceSubgraphIds.has(edge.source) && traceSubgraphIds.has(edge.target)) {
        traceEdgeIds.add(edge.id)
      }
    }
  }

  function recomputeSearch() {
    searchMatchIds = new Set()
    const q = String(filters.search || '').trim().toLowerCase()
    if (!q) return
    for (const node of graphData.nodes) {
      if (
        String(node.label || '').toLowerCase().includes(q)
        || String(node.fullText || '').toLowerCase().includes(q)
        || String(node.sourceId || '').toLowerCase().includes(q)
      ) {
        searchMatchIds.add(node.id)
      }
    }
  }

  function isNodeVisible(node) {
    if (node.kind === 'entity') return filters.showEntities !== false
    if (node.kind === 'semantic') return filters.showSemantic !== false
    return filters.showPassages !== false
  }

  function activeCoords() {
    return mode === 'topology' ? topoCoords : pcaCoords
  }

  function worldToScreen(wx, wy, width, height) {
    return {
      sx: width / 2 + (wx - cam.x) * cam.zoom,
      sy: height / 2 + (wy - cam.y) * cam.zoom,
    }
  }

  function screenToWorld(sx, sy, width, height) {
    return {
      wx: (sx - width / 2) / cam.zoom + cam.x,
      wy: (sy - height / 2) / cam.zoom + cam.y,
    }
  }

  function hitTest(sx, sy) {
    const rect = canvas.getBoundingClientRect()
    const coords = activeCoords()
    const hits = []
    for (const node of graphData.nodes) {
      if (!isNodeVisible(node)) continue
      const p = coords.get(node.id)
      if (!p) continue
      const sp = worldToScreen(p.x, p.y, rect.width, rect.height)
      const r = Math.max(9, nodeRadius(node) * Math.min(1.35, Math.max(0.75, cam.zoom)))
      const dist = Math.hypot(sp.sx - sx, sp.sy - sy)
      if (dist <= r + 4) hits.push({ node, dist })
    }
    hits.sort((a, b) => a.dist - b.dist)
    return hits[0]?.node
  }

  function emitSelection(node) {
    if (!options.onSelectNode) return
    if (!node) {
      options.onSelectNode(null, [])
      return
    }
    const connected = (adjacency.get(node.id) || []).map(item => ({
      edge: item.edge,
      neighbor: nodeById.get(item.neighborId),
    })).filter(item => item.neighbor)
    options.onSelectNode(node, connected, traceDirectScores.get(node.id))
  }

  function draw() {
    const dpr = Math.max(1, Math.min(2.5, window.devicePixelRatio || 1))
    const width = canvas.width / dpr
    const height = canvas.height / dpr
    if (width <= 0 || height <= 0) return

    const pal = readPalette()
    ctx.save()
    ctx.scale(dpr, dpr)
    ctx.fillStyle = pal.bg
    ctx.fillRect(0, 0, width, height)

    const coords = activeCoords()
    const hasTrace = traceSubgraphIds.size > 0
    const hasSearch = searchMatchIds.size > 0
    const focusId = hoveredId || selectedId
    const focusNeighbors = new Set()
    if (focusId) {
      focusNeighbors.add(focusId)
      for (const item of adjacency.get(focusId) || []) focusNeighbors.add(item.neighborId)
    }

    // Background coordinate grid / rings for semantic point cloud
    if (mode === 'pointcloud') {
      const origin = worldToScreen(0, 0, width, height)
      ctx.save()
      ctx.strokeStyle = pal.grid
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(0, origin.sy)
      ctx.lineTo(width, origin.sy)
      ctx.moveTo(origin.sx, 0)
      ctx.lineTo(origin.sx, height)
      ctx.stroke()
      for (const ring of [140, 280]) {
        ctx.beginPath()
        ctx.arc(origin.sx, origin.sy, ring * cam.zoom, 0, Math.PI * 2)
        ctx.stroke()
      }
      ctx.fillStyle = pal.axisText
      ctx.font = '11px ui-monospace, Consolas, monospace'
      ctx.fillText('PC1 · 主语义轴 →', Math.max(12, width - 122), Math.min(height - 10, Math.max(18, origin.sy - 6)))
      ctx.fillText('PC2 · 次语义轴 ↑', Math.min(width - 110, Math.max(12, origin.sx + 8)), 18)
      ctx.restore()
    }

    // 1. Edges
    if (filters.showEdges !== false) {
      for (const edge of graphData.edges) {
        const na = nodeById.get(edge.source)
        const nb = nodeById.get(edge.target)
        if (!na || !nb || !isNodeVisible(na) || !isNodeVisible(nb)) continue
        const pa = coords.get(edge.source)
        const pb = coords.get(edge.target)
        if (!pa || !pb) continue

        const sa = worldToScreen(pa.x, pa.y, width, height)
        const sb = worldToScreen(pb.x, pb.y, width, height)
        const isTraceEdge = traceEdgeIds.has(edge.id)
        const isFocusEdge = focusId && (edge.source === focusId || edge.target === focusId)

        let alpha = mode === 'pointcloud' ? 0.35 : 0.72
        if (hasTrace) alpha = isTraceEdge ? 0.95 : 0.08
        else if (hasSearch) alpha = (searchMatchIds.has(edge.source) || searchMatchIds.has(edge.target)) ? 0.85 : 0.12
        else if (focusId) alpha = isFocusEdge ? 0.95 : 0.14

        ctx.save()
        ctx.globalAlpha = alpha
        ctx.strokeStyle = isTraceEdge || isFocusEdge
          ? pal.edgeHighlight
          : (edge.kind === 'semantic' ? pal.edgeSemantic : pal.edgeDefault)
        ctx.lineWidth = (isTraceEdge || isFocusEdge) ? 2 : 1
        if (edge.kind === 'semantic') ctx.setLineDash([4, 4])
        ctx.beginPath()
        ctx.moveTo(sa.sx, sa.sy)
        ctx.lineTo(sb.sx, sb.sy)
        ctx.stroke()

        // Draw relation text on highlighted edges or when deeply zoomed
        if ((isTraceEdge || isFocusEdge || (cam.zoom >= 1.45 && mode === 'topology')) && edge.relation) {
          ctx.setLineDash([])
          ctx.fillStyle = pal.mutedLabel
          ctx.font = '10px "Segoe UI", "PingFang SC", sans-serif'
          ctx.textAlign = 'center'
          ctx.fillText(edge.relation.slice(0, 12), (sa.sx + sb.sx) / 2, (sa.sy + sb.sy) / 2 - 3)
        }
        ctx.restore()
      }
    }

    // 2. Soft point-cloud glow
    if (mode === 'pointcloud') {
      for (const node of graphData.nodes) {
        if (!isNodeVisible(node)) continue
        const p = coords.get(node.id)
        if (!p) continue
        const s = worldToScreen(p.x, p.y, width, height)
        const col = nodeColor(node, pal)
        const rad = (nodeRadius(node) + 12) * cam.zoom
        ctx.save()
        ctx.globalAlpha = hasTrace ? (traceSubgraphIds.has(node.id) ? 0.24 : 0.03) : 0.11
        ctx.fillStyle = col
        ctx.beginPath()
        ctx.arc(s.sx, s.sy, rad, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
      }
    }

    // 3. Nodes
    for (const node of graphData.nodes) {
      if (!isNodeVisible(node)) continue
      const p = coords.get(node.id)
      if (!p) continue
      const s = worldToScreen(p.x, p.y, width, height)
      const r = nodeRadius(node) * Math.min(1.45, Math.max(0.75, Math.sqrt(cam.zoom)))
      const isDirectHit = traceDirectScores.has(node.id)
      const isTraceMember = traceSubgraphIds.has(node.id)
      const isSelected = node.id === selectedId
      const isHovered = node.id === hoveredId
      const isNeighbor = focusId && focusNeighbors.has(node.id)
      const isSearched = searchMatchIds.has(node.id)

      let alpha = 0.94
      if (hasTrace && !isTraceMember && !isSelected && !isHovered) alpha = 0.15
      else if (hasSearch && !isSearched && !isSelected && !isHovered) alpha = 0.18
      else if (focusId && !isNeighbor && !hasTrace && !hasSearch) alpha = 0.25

      ctx.save()
      ctx.globalAlpha = alpha
      const color = nodeColor(node, pal)

      if (isDirectHit || isSelected || isHovered || isSearched) {
        ctx.beginPath()
        ctx.arc(s.sx, s.sy, r + 5, 0, Math.PI * 2)
        ctx.fillStyle = isSelected ? pal.accent : pal.edgeHighlight
        ctx.globalAlpha = alpha * 0.28
        ctx.fill()
        ctx.globalAlpha = alpha
      }

      ctx.beginPath()
      ctx.arc(s.sx, s.sy, r, 0, Math.PI * 2)
      ctx.fillStyle = color
      ctx.fill()

      if (node.kind === 'hot') {
        ctx.setLineDash([3, 2])
        ctx.strokeStyle = pal.label
        ctx.lineWidth = 1.6
        ctx.stroke()
      } else if (isDirectHit || isSelected || isHovered) {
        ctx.setLineDash([])
        ctx.strokeStyle = isSelected ? pal.label : pal.edgeHighlight
        ctx.lineWidth = 2.2
        ctx.stroke()
      }

      const showLabel = isSelected || isHovered || isDirectHit || isSearched
        || (hasTrace && isTraceMember)
        || (node.kind === 'entity' && (node.degree >= 3 || cam.zoom >= 1.15))
        || cam.zoom >= 1.55
      if (showLabel) {
        ctx.setLineDash([])
        ctx.font = isSelected || isDirectHit ? '700 11.5px "Segoe UI", "PingFang SC", sans-serif' : '11px "Segoe UI", "PingFang SC", sans-serif'
        ctx.fillStyle = isSelected || isDirectHit ? pal.label : pal.mutedLabel
        ctx.textAlign = 'left'
        const scoreTag = isDirectHit ? ` (${traceDirectScores.get(node.id).toFixed(2)})` : ''
        ctx.fillText(`${node.label}${scoreTag}`, s.sx + r + 5, s.sy + 4)
      }
      ctx.restore()
    }

    // 4. Hover tooltip pill
    if (hoveredId) {
      const hNode = nodeById.get(hoveredId)
      const hp = hNode && coords.get(hoveredId)
      if (hNode && hp) {
        const hs = worldToScreen(hp.x, hp.y, width, height)
        const text = `${hNode.label} · ${hNode.kind === 'entity' ? '实体' : hNode.kind === 'semantic' ? '语义偏好' : hNode.modality}`
        ctx.save()
        ctx.font = '600 11.5px "Segoe UI", "PingFang SC", sans-serif'
        const tw = Math.min(300, ctx.measureText(text).width + 16)
        const bx = Math.max(8, Math.min(width - tw - 8, hs.sx + 12))
        const by = Math.max(8, hs.sy - 32)
        ctx.fillStyle = pal.tooltipBg
        ctx.strokeStyle = pal.tooltipBorder
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.roundRect(bx, by, tw, 24, 6)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = pal.label
        ctx.fillText(text, bx + 8, by + 16, tw - 14)
        ctx.restore()
      }
    }

    ctx.restore()
  }

  function fitPoints(ids) {
    const coords = activeCoords()
    const targetIds = ids && ids.length > 0 ? ids : [...coords.keys()]
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    let count = 0
    for (const id of targetIds) {
      const p = coords.get(id)
      if (!p) continue
      minX = Math.min(minX, p.x)
      maxX = Math.max(maxX, p.x)
      minY = Math.min(minY, p.y)
      maxY = Math.max(maxY, p.y)
      count += 1
    }
    if (count === 0) {
      cam = { x: 0, y: 0, zoom: 1 }
      scheduleDraw()
      return
    }
    const rect = canvas.getBoundingClientRect()
    const spanX = Math.max(90, maxX - minX + 120)
    const spanY = Math.max(90, maxY - minY + 120)
    const zoom = Math.max(0.45, Math.min(2.4, Math.min(rect.width / spanX, rect.height / spanY) * 0.85))
    cam = { x: (minX + maxX) / 2, y: (minY + maxY) / 2, zoom }
    scheduleDraw()
  }

  // Pointer & Wheel Handlers
  const onPointerDown = ev => {
    if (ev.button !== 0) return
    dragging = true
    movedDuringDrag = false
    dragStart = { x: ev.clientX, y: ev.clientY, camX: cam.x, camY: cam.y }
    canvas.setPointerCapture?.(ev.pointerId)
  }

  const onPointerMove = ev => {
    const rect = canvas.getBoundingClientRect()
    const sx = ev.clientX - rect.left
    const sy = ev.clientY - rect.top
    if (dragging) {
      const dx = ev.clientX - dragStart.x
      const dy = ev.clientY - dragStart.y
      if (Math.hypot(dx, dy) > 4) movedDuringDrag = true
      cam.x = dragStart.camX - dx / cam.zoom
      cam.y = dragStart.camY - dy / cam.zoom
      scheduleDraw()
      return
    }
    const hit = hitTest(sx, sy)
    const nextHover = hit ? hit.id : ''
    if (nextHover !== hoveredId) {
      hoveredId = nextHover
      canvas.style.cursor = nextHover ? 'pointer' : 'grab'
      scheduleDraw()
    }
  }

  const onPointerUp = ev => {
    if (!dragging) return
    dragging = false
    canvas.releasePointerCapture?.(ev.pointerId)
    if (!movedDuringDrag) {
      const rect = canvas.getBoundingClientRect()
      const hit = hitTest(ev.clientX - rect.left, ev.clientY - rect.top)
      selectedId = hit ? hit.id : ''
      emitSelection(hit || null)
      scheduleDraw()
    }
  }

  const onWheel = ev => {
    ev.preventDefault()
    const rect = canvas.getBoundingClientRect()
    const sx = ev.clientX - rect.left
    const sy = ev.clientY - rect.top
    const before = screenToWorld(sx, sy, rect.width, rect.height)
    const factor = ev.deltaY < 0 ? 1.14 : 0.88
    cam.zoom = Math.max(0.3, Math.min(4.2, cam.zoom * factor))
    const after = screenToWorld(sx, sy, rect.width, rect.height)
    cam.x += before.wx - after.wx
    cam.y += before.wy - after.wy
    scheduleDraw()
  }

  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => resizeCanvas())
    : null
  resizeObserver?.observe(canvas)
  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointermove', onPointerMove)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('pointercancel', onPointerUp)
  canvas.addEventListener('wheel', onWheel, { passive: false })
  window.addEventListener('resize', resizeCanvas)
  canvas.style.cursor = 'grab'

  const api = {
    setData(data) {
      graphData = data || { nodes: [], edges: [] }
      nodeById = new Map(graphData.nodes.map(n => [n.id, n]))
      adjacency = new Map()
      for (const e of graphData.edges) {
        if (!adjacency.has(e.source)) adjacency.set(e.source, [])
        if (!adjacency.has(e.target)) adjacency.set(e.target, [])
        adjacency.get(e.source).push({ neighborId: e.target, edge: e })
        adjacency.get(e.target).push({ neighborId: e.source, edge: e })
      }
      pcaCoords = computePcaLayout(graphData.nodes)
      topoCoords = computeForceLayout(graphData.nodes, graphData.edges)
      recomputeTraceOverlay()
      recomputeSearch()
      resizeCanvas()
      fitPoints()
      if (selectedId && nodeById.has(selectedId)) emitSelection(nodeById.get(selectedId))
    },
    setMode(nextMode) {
      mode = nextMode === 'topology' ? 'topology' : 'pointcloud'
      fitPoints(traceSubgraphIds.size > 0 ? [...traceSubgraphIds] : undefined)
    },
    setFilters(nextFilters) {
      filters = { ...filters, ...nextFilters }
      recomputeSearch()
      scheduleDraw()
    },
    setTraceOverlay(trace) {
      activeTrace = trace || null
      recomputeTraceOverlay()
      if (traceSubgraphIds.size > 0) fitPoints([...traceSubgraphIds])
      else scheduleDraw()
    },
    selectNodeById(id, focusCamera = false) {
      const node = nodeById.get(id) || null
      selectedId = node ? node.id : ''
      emitSelection(node)
      if (focusCamera && node) {
        const p = activeCoords().get(node.id)
        if (p) {
          cam.x = p.x
          cam.y = p.y
          cam.zoom = Math.max(cam.zoom, 1.35)
        }
      }
      scheduleDraw()
    },
    focusHighlights() {
      if (traceSubgraphIds.size > 0) fitPoints([...traceSubgraphIds])
      else if (searchMatchIds.size > 0) fitPoints([...searchMatchIds])
      else fitPoints()
    },
    resetView() {
      fitPoints()
    },
    getTraceHitIds() {
      return new Set(traceDirectScores.keys())
    },
    destroy() {
      destroyed = true
      resizeObserver?.disconnect()
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', onPointerUp)
      canvas.removeEventListener('pointercancel', onPointerUp)
      canvas.removeEventListener('wheel', onWheel)
      window.removeEventListener('resize', resizeCanvas)
    },
  }

  resizeCanvas()
  return api
}
