import { createMemoryGraphCanvas } from './graph-canvas.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

const state = {
  level: 'L1',
  subtab: 'funnel',
  selectedId: 'pillar-kairos',
  funnelTier: 1,
  memoryLayer: 1,
  rsiPart: 'fast',
  traceId: '',
  traceStep: 0,
  autoLive: true,
  replayPlaying: false,
  data: null,
  graphData: null,
  graphKey: '',
  graphLoading: false,
  graphError: '',
  graphMode: 'pointcloud',
  graphTraceId: '',
  graphSelected: null,
  graphSearch: '',
  graphFilters: { showEntities: true, showPassages: true, showSemantic: true, showEdges: true },
}

let activeGraphController = null
let activeGraphHostKey = ''
let graphTraceSelectEl = null

const stageEl = document.getElementById('stage')
const inspectorEl = document.getElementById('inspector')
const metaStripEl = document.getElementById('meta-strip')
const subtabsEl = document.getElementById('subtabs')
const errorEl = document.getElementById('banner-error')
const toggleLiveBtn = document.getElementById('toggle-live')
const refreshBtn = document.getElementById('refresh-now')

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'className') node.className = v
    else if (k === 'hidden') node.hidden = Boolean(v)
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v)
    else node.setAttribute(k, String(v))
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  return node
}

function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue
    node.setAttribute(k, String(v))
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null) continue
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  return node
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild)
}

function pill(text, tone = '') {
  return el('span', { className: `pill ${tone}`.trim() }, el('span', { className: 'dot' }), text)
}

function fmtTime(iso) {
  if (!iso) return '未知时间'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function modalityLabel(m) {
  return ({ vision: '视觉', voice: '语音', feishu: '飞书', audio_cue: '环境音' })[m] || m || '未知'
}

function slotLabel(slot) {
  return ({ gate: '感知门控 (gate)', agenda: '议程筛选 (agenda)', arbitration: '时机仲裁 (arbitration)', action: '渠道行动 (action)' })[slot] || slot
}

function findFiles(prefixList) {
  const ts = state.data?.code?.typescript?.files ?? []
  const py = state.data?.code?.python?.files ?? []
  const fw = state.data?.code?.firmware?.files ?? []
  const all = [...ts, ...py, ...fw]
  return all.filter(f => prefixList.some(p => f.name.includes(p)))
}

function pickDefaultTrace(traces) {
  if (!Array.isArray(traces) || traces.length === 0) return ''
  const candidate = traces.find(t => t.decision === 'CANDIDATE')
  return (candidate || traces[0]).traceId
}

function renderHeader() {
  for (const btn of document.querySelectorAll('.depth-btn')) {
    btn.classList.toggle('active', btn.dataset.level === state.level)
  }
  subtabsEl.hidden = state.level !== 'L3'
  for (const btn of document.querySelectorAll('.subtab-btn')) {
    btn.classList.toggle('active', btn.dataset.subtab === state.subtab)
  }
  toggleLiveBtn.classList.toggle('active', state.autoLive)
  toggleLiveBtn.textContent = state.autoLive ? '实时轮询: 开 (5s)' : '实时轮询: 关'

  if (!state.data) return
  const d = state.data
  const prof = d.profile || {}
  const pbVer = d.live?.memoRsi?.playbook?.version ?? 0
  const memCount = d.live?.memoRsi?.activeSourceCount ?? 0
  const espStatus = d.live?.esp32?.connected
    ? (d.live.esp32.autonomous ? 'ESP32 在线 (常驻开启)' : 'ESP32 在线 (待机)')
    : 'ESP32 未连接'
  metaStripEl.textContent = [
    `Profile: ${prof.name || 'default'}`,
    `Router: ${prof.routerModel || '未配置'}`,
    `VLM: ${prof.vlmModel || '未配置'}`,
    `ASR: ${prof.asrModel || '未配置'}`,
    `Playbook v${pbVer} · 长期记忆 ${memCount} 条 · ${espStatus}`,
    `刷新于 ${fmtTime(d.generatedAt)}`,
  ].join('  |  ')
}

/* ---------------- L1: 宏观全景 ---------------- */

function getL1Nodes() {
  const d = state.data
  const ports = d.ports || {}
  const prof = d.profile || {}
  const live = d.live || {}
  return [
    {
      id: 'pillar-esp32',
      x: 24, y: 36, w: 190, h: 98,
      title: 'ESP32-S3 端侧硬件',
      sub: `WSS :${ports.esp32Gateway} / 网关 :${ports.esp32Bridge}`,
      badge: live.esp32?.connected ? (live.esp32.autonomous ? '在线·ON' : '在线·待机') : '离线',
      tone: live.esp32?.connected ? 'ok' : 'warn',
      summary: '全双工实时音视频前台 (Omni Realtime) + 1Hz 抓拍、硬件 AEC 防自打断与按需 Sense 采集。',
      details: [
        ['设备 ID', live.esp32?.deviceId || '未连接'],
        ['采集与语音', `每 ${prof.ambientIntervalSeconds ?? 1}s 抓拍 / Opus=${live.esp32?.opus ? '开' : '关'} / Omni=${live.esp32?.omniRealtime ? '开' : '关'}`],
        ['网关端口', `WSS :${ports.esp32Gateway} -> HTTP :${ports.esp32Bridge}`],
      ],
      files: findFiles(['device_session.c', 'device_hw.c', 'esp32-kind.ts', 'device-api.ts']),
      jump: { label: '深潜：查看视觉 Gate 四层漏斗', level: 'L3', subtab: 'funnel' },
    },
    {
      id: 'pillar-feishu',
      x: 24, y: 204, w: 190, h: 98,
      title: '飞书群聊与私聊',
      sub: `Bridge HTTP :${ports.bridge}`,
      badge: live.feishuBridge?.online ? '在线' : '离线',
      tone: live.feishuBridge?.online ? 'ok' : 'warn',
      summary: '接收群聊历史与反馈消息，并作为主动提醒、材料交付的结果投递通道。',
      details: [
        ['Bridge 端口', `HTTP :${ports.bridge}`],
        ['事件订阅', live.feishuBridge?.eventConfigured ? '已配置' : '未就绪'],
        ['用途', '群聊事实摄入 + 个人私聊/群聊投递'],
      ],
      files: findFiles(['inbox.ts', 'inbox-kind.ts', 'inbox-source.ts']),
      jump: { label: '拆解：查看接入模块细节', level: 'L2', selectedId: 'mod-feishu' },
    },
    {
      id: 'pillar-kairos',
      x: 284, y: 118, w: 220, h: 108,
      title: 'dsh-kairos 感知与桥接',
      sub: `VLM: ${prof.vlmModel || '-'} | ASR: ${prof.asrModel || '-'}`,
      badge: `插件 (${d.code?.typescript?.files?.length ?? 0} TS)`,
      tone: 'brand',
      summary: '负责本地视觉差分拦截、多模态理解、实体聚焦提示注入、以及跨进程桥接 MemoProAgent 与 DSH。',
      details: [
        ['视觉模型 (VLM)', prof.vlmModel || '未配置'],
        ['语音模型 (ASR)', prof.asrModel || '未配置'],
        ['注册工具数', `${d.code?.typescript?.tools?.length ?? 0} 个 kairos_* 工具`],
        ['本地事件 / 观察', `Events ${live.stateCounts?.events ?? 0} · Obs ${live.stateCounts?.observations ?? 0}`],
      ],
      files: findFiles(['ambient-observer.ts', 'perception.ts', 'proactive-bridge.ts', 'index.ts']),
      jump: { label: '拆解：查看 dsh-kairos 模块边界', level: 'L2', selectedId: 'mod-observer' },
    },
    {
      id: 'pillar-memo-rsi',
      x: 576, y: 36, w: 230, h: 104,
      title: 'MemoProAgent × RSI',
      sub: `FastAPI Sidecar :${ports.memoRsi}`,
      badge: live.memoRsi?.online ? `Playbook v${live.memoRsi.playbook?.version ?? 0}` : '离线',
      tone: live.memoRsi?.online ? 'accent' : 'warn',
      summary: '核心长期记忆检索（冷图谱 PPR + 热缓冲）、介入 Gate 门控，以及快慢双回路策略演进引擎。',
      details: [
        ['Sidecar 端口', `HTTP :${ports.memoRsi}`],
        ['记忆条目', `${live.memoRsi?.activeSourceCount ?? 0} 条活跃 (已撤回 ${live.memoRsi?.revokedCount ?? 0})`],
        ['当前策略版本', `Playbook v${live.memoRsi?.playbook?.version ?? 0}`],
        ['FastAPI 路由数', `${d.code?.python?.routes?.length ?? 0} 个端点`],
      ],
      files: findFiles(['memory_engine.py', 'rsi_engine.py', 'playbook.py', 'replay_gate.py']),
      jump: { label: '深潜：RSI 双回路与改动生效方式', level: 'L3', subtab: 'rsi' },
    },
    {
      id: 'pillar-dsh',
      x: 576, y: 204, w: 230, h: 104,
      title: 'DSH SuperAgent Harness',
      sub: `Router: ${prof.routerModel || '-'} (:${ports.server})`,
      badge: live.dshServer?.online ? '在线' : '离线',
      tone: live.dshServer?.online ? 'ok' : 'warn',
      summary: '长生命周期会话底座：负责 Router 最终仲裁、派发 Worker、动态注入 Calibration 策略以及 Outbox 遥测回传。',
      details: [
        ['Router 默认模型', `${prof.routerProvider || '-'} / ${prof.routerModel || '-'}`],
        ['Web 服务端口', `http://127.0.0.1:${ports.server}`],
        ['Harness 钩子', `calibration=${Boolean(d.harness?.hasCalibrationSections)} / telemetry=${Boolean(d.harness?.hasEmitTelemetry)}`],
      ],
      files: findFiles(['proactive-bridge.ts', 'tools.ts', 'rsi-tools.ts']),
      jump: { label: '回放：查看真实 Trace 闭环流转', level: 'L3', subtab: 'trace' },
    },
  ]
}

function renderL1() {
  const nodes = getL1Nodes()
  if (!nodes.some(n => n.id === state.selectedId)) state.selectedId = 'pillar-kairos'

  const header = el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, 'L1 · 宏观全景：五大支柱如何协作'),
    el('p', { className: 'stage-subtitle' }, '点击任意节点查看真实端口、在线模型与源码文件；推荐从左向右讲解。'),
  )

  const svg = svgEl('svg', { class: 'arch-svg', viewBox: '0 0 830 340', role: 'img', 'aria-label': '系统宏观拓扑图' },
    svgEl('defs', {},
      svgEl('marker', { id: 'arrow-flow', viewBox: '0 0 10 10', refX: '8', refY: '5', markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse' },
        svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'currentColor' }),
      ),
    ),
  )

  const edges = [
    { d: 'M 214 85 C 245 85, 250 152, 284 152', label: '画面 / 语音流', cls: 'animated', lx: 222, ly: 112 },
    { d: 'M 214 252 C 245 252, 250 192, 284 192', label: '群聊 / 反馈', cls: 'animated', lx: 226, ly: 236 },
    { d: 'M 504 150 C 540 150, 540 88, 576 88', label: '/sources + /observe', cls: 'animated', lx: 506, ly: 102 },
    { d: 'M 504 194 C 540 194, 540 248, 576 248', label: 'CANDIDATE 唤醒', cls: 'animated', lx: 505, ly: 232 },
    { d: 'M 691 140 L 691 204', label: 'Calibration / Telemetry', cls: 'rsi', lx: 698, ly: 176 },
  ]

  for (const e of edges) {
    svg.append(svgEl('path', { d: e.d, class: `edge-line ${e.cls}`, 'marker-end': 'url(#arrow-flow)' }))
    svg.append(svgEl('text', { x: e.lx, y: e.ly, class: 'edge-label-text' }, e.label))
  }

  for (const n of nodes) {
    const g = svgEl('g', {
      class: `svg-node${state.selectedId === n.id ? ' selected' : ''}`,
      tabindex: '0',
      role: 'button',
    })
    g.addEventListener('click', () => { state.selectedId = n.id; render() })
    g.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); state.selectedId = n.id; render() } })
    g.append(
      svgEl('rect', { x: n.x, y: n.y, width: n.w, height: n.h, rx: 12, class: 'svg-node-box' }),
      svgEl('text', { x: n.x + 14, y: n.y + 28, class: 'svg-node-title' }, n.title),
      svgEl('text', { x: n.x + 14, y: n.y + 50, class: 'svg-node-sub' }, n.sub),
      svgEl('text', { x: n.x + 14, y: n.y + 78, class: 'svg-node-sub' }, `状态: ${n.badge}`),
    )
    svg.append(g)
  }

  stageEl.append(header, el('div', { className: 'svg-wrap' }, svg))

  const sel = nodes.find(n => n.id === state.selectedId) || nodes[0]
  renderInspectorNode(sel)
}

/* ---------------- L2: 子系统拆解 ---------------- */

function getL2Modules() {
  const d = state.data
  const ts = d.code?.typescript || {}
  const py = d.code?.python || {}
  const fw = d.code?.firmware || {}
  const live = d.live || {}
  const prof = d.profile || {}

  return [
    {
      lane: '端侧硬件与外部渠道',
      badge: `固件 + 飞书`,
      tone: live.esp32?.connected ? 'ok' : 'warn',
      items: [
        {
          id: 'mod-esp32-fw',
          title: 'ESP32 Firmware (AEC + 采集)',
          badge: live.esp32?.connected ? '已连' : '离线',
          tone: live.esp32?.connected ? 'ok' : 'warn',
          desc: '硬件参考回声消除 (ES7210 ref)、PA 起音保护与摄像头 JPEG 采集。',
          details: [
            ['PLAYBACK_NEAR_END_RMS', String(fw.constants?.PLAYBACK_NEAR_END_RMS ?? '-')],
            ['PLAYBACK_AEC_WARMUP_MS', `${fw.constants?.PLAYBACK_AEC_WARMUP_MS ?? '-'} ms`],
            ['PLAYBACK_VOICE_MS', `${fw.constants?.PLAYBACK_VOICE_MS ?? '-'} ms`],
            ['IDLE_NEAR_END_RMS', String(fw.constants?.IDLE_NEAR_END_RMS ?? '-')],
          ],
          files: findFiles(['device_session.c', 'device_hw.c', 'device_voice_gate.h']),
          jump: { label: 'L3 · 查看视觉采集入口', level: 'L3', subtab: 'funnel' },
        },
        {
          id: 'mod-feishu',
          title: 'Feishu Bridge 接入与投递',
          badge: live.feishuBridge?.online ? '在线' : '离线',
          tone: live.feishuBridge?.online ? 'ok' : 'warn',
          desc: '群聊消息实时落盘进入 Inbox，同时承接私聊/群聊提醒与 Worker 工单交付。',
          details: [
            ['Bridge 端口', `HTTP :${d.ports?.bridge}`],
            ['已投递/事件库', `Events ${live.stateCounts?.events ?? 0} / Facts ${live.stateCounts?.facts ?? 0}`],
          ],
          files: findFiles(['inbox.ts', 'inbox-kind.ts', 'inbox-source.ts', 'delivery.ts']),
        },
      ],
    },
    {
      lane: 'dsh-kairos (TypeScript 插件层)',
      badge: `${ts.files?.length ?? 0} 个文件 · ${ts.tools?.length ?? 0} 个工具`,
      tone: 'brand',
      items: [
        {
          id: 'mod-observer',
          title: 'AmbientObserver + Perception',
          badge: prof.ambientEnabled ? `每 ${prof.ambientIntervalSeconds ?? 1}s` : '已停用',
          tone: 'brand',
          desc: `32×24 灰度像素差分 (delta < ${ts.frameDeltaThreshold ?? 0.04}) 过滤静止帧；动作稳定后打包前后双帧，携带动态 focusHint 调 VLM。`,
          details: [
            ['像素差分阈值', `delta < ${ts.frameDeltaThreshold ?? 0.04} (32×24 灰度块)`],
            ['VLM / ASR', `${prof.vlmModel || '-'} / ${prof.asrModel || '-'}`],
            ['当前动态关注实体', (live.memoRsi?.activeEntities || []).slice(0, 6).join('、') || '无'],
          ],
          files: findFiles(['ambient-observer.ts', 'perception.ts', 'observations.ts']),
          jump: { label: 'L3 · 展开四层漏斗详解', level: 'L3', subtab: 'funnel' },
        },
        {
          id: 'mod-bridge',
          title: 'ProactiveBridge & Kairos Tools',
          badge: `${ts.tools?.length ?? 0} tools`,
          tone: 'accent',
          desc: '维护同步账本、跨模态 20s 去重合并，并将 Playbook 注入 Harness calibration 钩子。',
          details: [
            ['注册工具', `${ts.tools?.length ?? 0} 个`],
            ['API 路由', `${ts.apiPaths?.length ?? 0} 个 /kairos/api/*`],
          ],
          extraChips: ts.tools || [],
          extraLabel: '自动扫描到的 kairos_* 工具清单',
          files: findFiles(['proactive-bridge.ts', 'memo-rsi-client.ts', 'tools.ts', 'rsi-tools.ts', 'rsi-panel-api.ts']),
          jump: { label: 'L3 · 查看 Playbook 注入机制', level: 'L3', subtab: 'rsi' },
        },
      ],
    },
    {
      lane: 'MemoProAgent × RSI (Python Sidecar)',
      badge: `${py.files?.length ?? 0} 个模块 · ${py.routes?.length ?? 0} 路由`,
      tone: live.memoRsi?.online ? 'accent' : 'warn',
      items: [
        {
          id: 'mod-memory-gate',
          title: 'MemoryEngine (Hot+Cold) & Gate',
          badge: `${live.memoRsi?.activeSourceCount ?? 0} 条记忆`,
          tone: 'accent',
          desc: '即时热缓冲 + 异步冷图谱 (PPR 检索)，门控结合 Playbook[gate] 决定 SILENT 或 CANDIDATE。',
          details: [
            ['索引版本', `v${live.memoRsi?.memoryIndexVersion ?? 0}`],
            ['活跃实体数', `${live.memoRsi?.activeEntities?.length ?? 0} 个`],
          ],
          extraChips: py.routes || [],
          extraLabel: '自动扫描到的 FastAPI 路由',
          files: findFiles(['memory_engine.py', 'app.py', 'audio_cue.py']),
          jump: { label: 'L3 · 查看记忆与双世界上下文建模', level: 'L3', subtab: 'memory' },
        },
        {
          id: 'mod-rsi-engine',
          title: 'RSIEngine + Playbook + ReplayGate',
          badge: `v${live.memoRsi?.playbook?.version ?? 0}`,
          tone: 'accent',
          desc: '快回路即时更新 Playbook，慢回路经 GEPA 回放回归门禁验证零回归后晋升。',
          details: [
            ['Playbook 槽位', (py.playbookSlots || []).join(' / ')],
            ['生效规则数', `${(live.memoRsi?.playbook?.rules || []).filter(r => r.status === 'active').length} 条`],
          ],
          files: findFiles(['rsi_engine.py', 'playbook.py', 'replay_gate.py', 'trace_store.py']),
          jump: { label: 'L3 · 查看快慢回路机制对比', level: 'L3', subtab: 'rsi' },
        },
      ],
    },
    {
      lane: 'DSH SuperAgent Harness (编排交付)',
      badge: `Router: ${prof.routerModel || '-'}`,
      tone: live.dshServer?.online ? 'ok' : 'warn',
      items: [
        {
          id: 'mod-harness-router',
          title: 'Sessions, Calibration & Router',
          badge: live.dshServer?.online ? '在线' : '离线',
          tone: live.dshServer?.online ? 'ok' : 'warn',
          desc: '每次请求动态拼装 Personal Calibration，决定通知渠道（飞书/语音）或派发后台 Worker。',
          details: [
            ['Router 模型', `${prof.routerProvider || '-'} / ${prof.routerModel || '-'}`],
            ['Harness 路径', d.harness?.linkedPath || '未链接'],
            ['calibration / telemetry', `${Boolean(d.harness?.hasCalibrationSections)} / ${Boolean(d.harness?.hasEmitTelemetry)}`],
          ],
          files: findFiles(['proactive-bridge.ts', 'esp32-kind.ts', 'delivery.ts']),
          jump: { label: 'L3 · 时光机回放 Router 决策', level: 'L3', subtab: 'trace' },
        },
      ],
    },
  ]
}

function renderL2() {
  const lanes = getL2Modules()
  const flat = lanes.flatMap(l => l.items)
  if (!flat.some(m => m.id === state.selectedId)) state.selectedId = flat[0].id

  const header = el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, 'L2 · 子系统拆解：真实代码模块与接口映射'),
    el('p', { className: 'stage-subtitle' }, '模块文件和工具/路由清单由后端实时扫描源码目录自动生成，重命名或增删代码会自动更新。'),
  )

  const grid = el('div', { className: 'lanes-grid' },
    lanes.map(lane => el('div', { className: 'lane-card' },
      el('div', { className: 'lane-head' },
        el('h3', { className: 'lane-title' }, lane.lane),
        pill(lane.badge, lane.tone),
      ),
      el('div', { className: 'module-list' },
        lane.items.map(mod => el('button', {
          type: 'button',
          className: `module-btn${state.selectedId === mod.id ? ' selected' : ''}`,
          onClick: () => { state.selectedId = mod.id; render() },
        },
        el('div', { className: 'module-top' },
          el('span', {}, mod.title),
          pill(mod.badge, mod.tone),
        ),
        el('div', { className: 'module-desc' }, mod.desc))),
      ),
    )),
  )

  stageEl.append(header, grid)
  const sel = flat.find(m => m.id === state.selectedId) || flat[0]
  renderInspectorNode(sel)
}

/* ---------------- L3A: 视觉 Gate 四层漏斗 ---------------- */

function renderL3Funnel() {
  const d = state.data
  const prof = d.profile || {}
  const delta = d.code?.typescript?.frameDeltaThreshold ?? 0.04
  const entities = d.live?.memoRsi?.activeEntities || []
  const gateRules = (d.live?.memoRsi?.playbook?.rules || []).filter(r => r.status === 'active' && r.slot === 'gate')

  const tiers = [
    {
      tier: 1,
      cls: 'funnel-tier-1',
      title: `第 1 层：1Hz 零落盘抓拍与空白/忙线过滤（每 ${prof.ambientIntervalSeconds ?? 1}s）`,
      badge: '0 次大模型调用',
      tone: 'ok',
      desc: '向 ESP32 网关请求内存级单帧（不落盘）；语音前台忙碌、离线或为空白帧直接跳过。',
      codeRef: 'src/ambient-observer.ts · AmbientObserver.tickInMemory()',
      dropCond: 'foregroundBusy / offline / bytes < 1800 -> skipped',
      passCond: '有效画面缓冲进入第 2 层',
    },
    {
      tier: 2,
      cls: 'funnel-tier-2',
      title: `第 2 层：32×24 像素灰度差分 + 动作稳定防抖 (delta < ${delta})`,
      badge: '0 次大模型调用',
      tone: 'ok',
      desc: `解码 JPEG 为 32×24 灰度亮度网格并计算 MAD 与变化块占比（delta < ${delta} 直接拦截），检测到动作后等画面稳定再打包变化前后双帧（5s 冷却）。`,
      codeRef: 'src/ambient-observer.ts · decodeLumaGrid() / frameDeltaScore()',
      dropCond: `delta < ${delta} -> skipped_static / tracking_motion（不调 VLM）`,
      passCond: `动作稳定后落盘 before+after 双帧至 observations/ 送第 3 层`,
    },
    {
      tier: 3,
      cls: 'funnel-tier-3',
      title: `第 3 层：VLM 客观描述 + 运行时动态 focusHint (${prof.vlmModel || 'VLM'})`,
      badge: `动态记忆实体 ${entities.length} 个`,
      tone: 'brand',
      desc: '无任何硬编码物品清单！每次调用 VLM 前从 MemoProAgent 活跃记忆实体与 Playbook[gate] 组装提示线索，让 VLM 只对真实看到的线索精准命名。',
      codeRef: 'src/perception.ts · src/proactive-bridge.ts (visualFocusHint)',
      dropCond: 'VLM 描述与个人记忆无关 -> 在第 4 层静默',
      passCond: '产出客观视觉摘要 obs.summary 送入第 4 层',
    },
    {
      tier: 4,
      cls: 'funnel-tier-4',
      title: `第 4 层：MemoProAgent 检索与个性化 Gate 门控 (${gateRules.length} 条规则生效)`,
      badge: '决定是否唤醒 Router',
      tone: 'accent',
      desc: '检索冷图谱 PPR + 热缓冲记忆，若无相关证据或被 Playbook[gate] 规则判定“非介入时机”则 SILENT 丢弃；仅放行 CANDIDATE 唤醒 Router。',
      codeRef: 'services/memo-rsi-service/memory_engine.py · observe_and_gate()',
      dropCond: 'decision === SILENT（工位拿卡、无关联画面等）',
      passCond: 'decision === CANDIDATE（20s 跨模态去重后入队 DSH Router）',
    },
  ]

  const header = el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, 'L3 · 视觉 Gate 四层漏斗：为什么高频采样也不会“疯狂烧模型”'),
    el('p', { className: 'stage-subtitle' }, '点击任意漏斗层查看拦截条件、源码定位和当前线上活跃聚焦实体。'),
  )

  const stack = el('div', { className: 'funnel-stack' })
  tiers.forEach((t, idx) => {
    if (idx > 0) stack.append(el('div', { className: 'funnel-arrow' }, '↓ 仅变化/有价值帧通过 ↓'))
    stack.append(el('button', {
      type: 'button',
      className: `funnel-tier ${t.cls}${state.funnelTier === t.tier ? ' selected' : ''}`,
      onClick: () => { state.funnelTier = t.tier; render() },
    },
    el('div', { className: 'funnel-row' },
      el('span', { className: 'funnel-name' }, t.title),
      pill(t.badge, t.tone),
    ),
    el('p', { className: 'funnel-desc' }, t.desc)))
  })
  stageEl.append(header, stack)

  const sel = tiers.find(t => t.tier === state.funnelTier) || tiers[0]
  clear(inspectorEl)
  inspectorEl.append(
    el('h2', { className: 'insp-title' }, sel.title),
    el('p', { className: 'insp-desc' }, sel.desc),
    el('div', { className: 'insp-section' },
      el('h3', {}, '流转判定详情'),
      el('ul', { className: 'kv-list' },
        el('li', {}, el('span', { className: 'kv-key' }, '源码锚点'), el('span', { className: 'kv-val' }, sel.codeRef)),
        el('li', {}, el('span', { className: 'kv-key' }, '拦截/静默条件'), el('span', { className: 'kv-val' }, sel.dropCond)),
        el('li', {}, el('span', { className: 'kv-key' }, '放行下游'), el('span', { className: 'kv-val' }, sel.passCond)),
      ),
    ),
    el('div', { className: 'insp-section' },
      el('h3', {}, `当前注入 VLM 的动态实体线索（${entities.length} 个，零硬编码）`),
      entities.length
        ? el('div', { className: 'chip-wrap' }, entities.map(e => el('span', { className: 'code-chip' }, e)))
        : el('p', { className: 'insp-desc' }, '暂无活跃记忆实体，VLM 当前以纯中性基础视图工作。'),
    ),
    el('div', { className: 'insp-section' },
      el('h3', {}, `当前生效的 Playbook[gate] 规则（${gateRules.length} 条）`),
      gateRules.length
        ? el('ul', { className: 'kv-list' }, gateRules.map(r => el('li', {}, el('span', { className: 'kv-val kv-val-left' }, r.text))))
        : el('p', { className: 'insp-desc' }, '当前未配置个人门控规则（基线模式）。'),
    ),
  )
}

/* ---------------- L3B-Memory: 记忆建模与双世界用户上下文 ---------------- */

function renderL3Memory() {
  const d = state.data
  const live = d.live || {}
  const counts = live.stateCounts || {}
  const graph = live.memoryGraph || {}
  const manifest = graph.manifestCounts || {}
  const memoRsi = live.memoRsi || {}
  const sample = live.operationalSample || {}
  const esp = live.esp32 || {}
  const pb = memoRsi.playbook || { version: 0, rules: [] }
  const entities = memoRsi.activeEntities || []
  const memories = memoRsi.activeMemories || []
  const activeRules = (pb.rules || []).filter(r => r.status === 'active')
  const modCounts = graph.modalityCounts || {}

  const header = el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, 'L3 · 记忆建模与双世界用户上下文（物理世界 × 数字世界）'),
    el('p', { className: 'stage-subtitle' }, '展示 ESP32 端侧感知与飞书会话如何分层沉淀为“证据 → 联想图谱 → 确定性状态机 → 瞬时三维上下文”。'),
  )

  const worldBanner = el('div', { className: 'dual-world-grid' },
    el('div', { className: 'world-card' },
      el('div', { className: 'world-card-head' },
        el('span', {}, '📷 物理世界入口（ESP32-S3）'),
        pill(esp.connected ? (esp.autonomous ? '感知 ON' : '在线待机') : '离线', esp.connected ? 'ok' : 'warn'),
      ),
      el('p', { className: 'world-card-desc' }, '1Hz 像素变化跃迁 (vision)、全双工实时语音转写 (voice)、按需多模态 Sense。仅在需要留证时落盘 JPEG/WAV，其余保持零落盘。'),
    ),
    el('div', { className: 'world-card' },
      el('div', { className: 'world-card-head' },
        el('span', {}, '💬 数字世界入口（Feishu Bridge）'),
        pill(live.feishuBridge?.online ? '在线' : '离线', live.feishuBridge?.online ? 'ok' : 'warn'),
      ),
      el('p', { className: 'world-card-desc' }, '飞书群聊/私聊消息经 Inbox 批处理进入系统，携带 chatId / messageId / sender / capturedAt，与物理观察共用同一套长期记忆引擎。'),
    ),
  )

  const layers = [
    {
      id: 1,
      title: '第 1 层 · 多源原始证据层（二进制留硬盘 · 纯文本进上下文）',
      badge: `Obs ${counts.observations ?? 0} 条 · 目录 ${counts.observationDirs ?? 0} 组`,
      tone: 'brand',
      storage: 'data/observations/(ambient-*|sense-*) + data/voice/ + state.json',
      desc: '统一将视觉、语音、飞书原件映射为轻量级纯文本 Observation 指针，不把原始图片直接塞入长期上下文。超过 200 组自动滚动淘汰最旧媒体目录。',
    },
    {
      id: 2,
      title: '第 2 层 · 长时联想记忆图谱（MemoProAgent 热冷双层 + PPR）',
      badge: `Index v${memoRsi.memoryIndexVersion ?? 0} · Hot ${memoRsi.hotBufferCount ?? graph.hotCount ?? 0} / Cold ${graph.coldCount ?? 0}`,
      tone: 'accent',
      storage: 'memo-rsi/memory/ledger.json + indexes/index-vN/ (*.json + *.npy)',
      desc: '每条历史被抽取为「客观摘要 rewrite + 实体 + 情景三元组 + 语义三元组」。新记忆进 Hot Buffer 立即可检，后台原子构建 Cold 图谱；检索融合冷图谱 PPR 多跳扩散 + Passage 向量 + 热向量，瞬间把今天的物理画面连上几周前的飞书讨论。',
    },
    {
      id: 3,
      title: '第 3 层 · 确定性承诺状态机（DSH Kairos 聚合根）',
      badge: `Events ${counts.events ?? 0} · Units ${counts.units ?? 0} · Facts ${counts.facts ?? 0}`,
      tone: 'ok',
      storage: 'data/state.json + orchestrator.sqlite (Outbox)',
      desc: '概率图谱负责“联想到”，确定性状态机负责“绝不漏做/改期即冻结”。EventMemory (eventKey/cues/links/revision) → ProactiveUnit (active/stale/cancelled) → Fact (notify/ticket, dueAt, interruptionPolicy, audience)。',
    },
    {
      id: 4,
      title: '第 4 层 · 推理瞬时三维工作上下文（System 1 × System 2 + Playbook）',
      badge: `Playbook v${pb.version ?? 0} · 实体 ${entities.length} 个`,
      tone: 'brand',
      storage: 'memo-rsi/playbooks/ + DSH calibration 钩子 + 运行时内存态',
      desc: '不在主对话里堆砌聊天记录，而在每次推理那一毫秒按角色拼装所需上下文，并由 activeEntities + Playbook[gate] 反向聚焦 VLM 注意力。',
      extra: el('div', { className: 'context-split' },
        el('div', { className: 'context-card' },
          el('strong', {}, 'System 1 · Omni 实时语音前台'),
          el('div', { className: 'context-card-sub' }, 'voice-front.md + Playbook[action] + 最近 8 条记忆摘要 + 开口瞬间缓存 1 帧画面'),
        ),
        el('div', { className: 'context-card' },
          el('strong', {}, 'System 2 · DSH Router 主动仲裁'),
          el('div', { className: 'context-card-sub' }, '当前观察 + 30 分钟物理状态轨迹 + ESP32 实时忙闲 + 图谱召回证据 + 活跃 Event/Fact + Playbook'),
        ),
      ),
    },
  ]

  const stack = el('div', { className: 'memory-stack' })
  layers.forEach((layer, idx) => {
    if (idx > 0) stack.append(el('div', { className: 'funnel-arrow' }, '↓ 结构化流转 / 按需拼装 ↓'))
    stack.append(el('button', {
      type: 'button',
      className: `memory-layer${state.memoryLayer === layer.id ? ' selected' : ''}`,
      onClick: () => { state.memoryLayer = layer.id; render() },
    },
    el('div', { className: 'funnel-row' },
      el('span', { className: 'funnel-name' }, layer.title),
      pill(layer.badge, layer.tone),
    ),
    el('p', { className: 'funnel-desc' }, layer.desc),
    el('div', { className: 'mini-meta' }, `存储位置：${layer.storage}`),
    layer.extra || null))
  })

  stageEl.append(header, worldBanner, stack)

  const sel = layers.find(l => l.id === state.memoryLayer) || layers[0]
  clear(inspectorEl)
  inspectorEl.append(
    el('h2', { className: 'insp-title' }, sel.title),
    el('p', { className: 'insp-desc' }, sel.desc),
  )

  if (sel.id === 1) {
    const obsList = sample.observations || []
    inspectorEl.append(
      el('div', { className: 'insp-section' },
        el('h3', {}, '物理与数字证据落地统计'),
        el('ul', { className: 'kv-list' },
          el('li', {}, el('span', { className: 'kv-key' }, '视觉/Sense 媒体目录'), el('span', { className: 'kv-val' }, `${counts.observationDirs ?? 0} 组 (上限 200 自动淘汰)`)),
          el('li', {}, el('span', { className: 'kv-key' }, '结构化 Observation 索引'), el('span', { className: 'kv-val' }, `${counts.observations ?? 0} 条`)),
          el('li', {}, el('span', { className: 'kv-key' }, '统一目录约定'), el('span', { className: 'kv-val' }, 'data/observations/(ambient-* | sense-*)')),
        ),
      ),
      el('div', { className: 'insp-section' },
        el('h3', {}, `最近写入的结构化观察（${obsList.length} 条）`),
        obsList.length
          ? obsList.map(o => el('div', { className: 'evidence-card' },
              el('div', {}, el('strong', {}, `${o.modality}${o.trigger ? ` · ${o.trigger}` : ''}`), ` · ${fmtTime(o.capturedAt)}`),
              el('div', {}, o.summary || '(无摘要)'),
            ))
          : el('p', { className: 'insp-desc' }, '暂无 Observation 记录。'),
      ),
      el('div', { className: 'insp-section' },
        el('h3', {}, '对应源码文件'),
        el('ul', { className: 'kv-list' }, findFiles(['ambient-observer.ts', 'observations.ts', 'sense-service.ts', 'inbox.ts']).map(f =>
          el('li', {}, el('span', { className: 'kv-key' }, f.name), el('span', { className: 'kv-val' }, `${f.lines} 行`)),
        )),
      ),
    )
  } else if (sel.id === 2) {
    const modSummary = Object.entries(modCounts).map(([k, v]) => `${modalityLabel(k)} ${v}`).join(' · ') || '暂无'
    inspectorEl.append(
      el('div', { className: 'insp-section' },
        el('h3', {}, `MemoProAgent 图谱实时规模 (Index v${memoRsi.memoryIndexVersion ?? 0})`),
        el('ul', { className: 'kv-list' },
          el('li', {}, el('span', { className: 'kv-key' }, '来源模态分布'), el('span', { className: 'kv-val' }, modSummary)),
          el('li', {}, el('span', { className: 'kv-key' }, '热缓冲 / 冷图谱'), el('span', { className: 'kv-val' }, `Hot ${memoRsi.hotBufferCount ?? graph.hotCount ?? 0} / Cold ${graph.coldCount ?? 0}`)),
          el('li', {}, el('span', { className: 'kv-key' }, '抽取缓存 / 即时墓碑'), el('span', { className: 'kv-val' }, `Cache ${graph.cacheCount ?? 0} / Revoked ${memoRsi.revokedCount ?? graph.revokedCount ?? 0}`)),
          el('li', {}, el('span', { className: 'kv-key' }, '冷图谱元素 (Manifest)'), el('span', { className: 'kv-val' }, `节点 ${manifest.entities ?? 0} · 情景边 ${manifest.triples ?? 0} · 语义 ${manifest.semantic ?? 0}`)),
        ),
      ),
      el('div', { className: 'insp-section' },
        el('h3', {}, `近期长时记忆摘要（展示前 ${Math.min(6, memories.length)} 条）`),
        memories.length
          ? memories.slice(0, 6).map(m => el('div', { className: 'evidence-card' },
              el('div', {}, el('strong', {}, `${modalityLabel(m.modality)} · ${m.actor || '系统'}`), ` · ${fmtTime(m.occurredAt)} · ${m.indexed ? 'Cold' : 'Hot'}`),
              el('div', {}, m.rewrite || m.text),
            ))
          : el('p', { className: 'insp-desc' }, 'Sidecar 离线或当前无活跃记忆。'),
      ),
      el('div', { className: 'insp-section' },
        el('h3', {}, '对应源码与提示词'),
        el('ul', { className: 'kv-list' }, findFiles(['memory_engine.py', 'app.py']).map(f =>
          el('li', {}, el('span', { className: 'kv-key' }, f.name), el('span', { className: 'kv-val' }, `${f.lines} 行`)),
        )),
      ),
      el('div', { className: 'insp-actions' },
        el('button', { type: 'button', className: 'jump-btn', onClick: () => { state.subtab = 'graph'; render() } }, '🕸 打开真实检索图谱与语义点云'),
      ),
    )
  } else if (sel.id === 3) {
    const evList = sample.events || []
    const factList = sample.facts || []
    inspectorEl.append(
      el('div', { className: 'insp-section' },
        el('h3', {}, 'Kairos 确定性状态机规模'),
        el('ul', { className: 'kv-list' },
          el('li', {}, el('span', { className: 'kv-key' }, 'EventMemory (事件根)'), el('span', { className: 'kv-val' }, `${counts.events ?? 0} 个 (活跃 ${counts.activeEvents ?? 0})`)),
          el('li', {}, el('span', { className: 'kv-key' }, 'ProactiveUnit (重审边界)'), el('span', { className: 'kv-val' }, `${counts.units ?? 0} 个`)),
          el('li', {}, el('span', { className: 'kv-key' }, 'Fact (定时/工单动作)'), el('span', { className: 'kv-val' }, `${counts.facts ?? 0} 条 (待到期 ${counts.waitingFacts ?? 0})`)),
        ),
      ),
      el('div', { className: 'insp-section' },
        el('h3', {}, `近期 EventMemory（${evList.length} 条）`),
        evList.length
          ? evList.map(ev => el('div', { className: 'evidence-card' },
              el('div', {}, el('strong', {}, ev.title || ev.eventKey), ` · ${ev.status} (rev ${ev.revision})`),
              el('div', {}, `${ev.time ? `时间 ${fmtTime(ev.time)} · ` : ''}facts=${ev.factsCount} · cues=${ev.cuesCount}`),
            ))
          : el('p', { className: 'insp-desc' }, '暂无 EventMemory 记录。'),
      ),
      el('div', { className: 'insp-section' },
        el('h3', {}, `近期 Fact 执行单（${factList.length} 条）`),
        factList.length
          ? factList.map(f => el('div', { className: 'evidence-card' },
              el('div', {}, el('strong', {}, f.subject), ` · ${f.status} (${f.delivery}/${f.interruptionPolicy})`),
              f.dueAt ? el('div', {}, `到期时间：${fmtTime(f.dueAt)}`) : null,
            ))
          : el('p', { className: 'insp-desc' }, '暂无 Fact 记录。'),
      ),
      el('div', { className: 'insp-section' },
        el('h3', {}, '对应源码文件'),
        el('ul', { className: 'kv-list' }, findFiles(['events.ts', 'units.ts', 'facts.ts', 'memory.ts']).map(f =>
          el('li', {}, el('span', { className: 'kv-key' }, f.name), el('span', { className: 'kv-val' }, `${f.lines} 行`)),
        )),
      ),
    )
  } else {
    inspectorEl.append(
      el('div', { className: 'insp-section' },
        el('h3', {}, '推理瞬间上下文拼装状态'),
        el('ul', { className: 'kv-list' },
          el('li', {}, el('span', { className: 'kv-key' }, 'System 1 实时前台'), el('span', { className: 'kv-val' }, `Omni=${esp.omniRealtime ? '开' : '关'} · 前台快照 ${Math.min(8, memories.length)} 条 + 缓存画面`)),
          el('li', {}, el('span', { className: 'kv-key' }, 'ESP32 实时忙闲'), el('span', { className: 'kv-val' }, esp.foregroundBusy ? '语音忙碌（禁止打断）' : esp.connected ? '在线空闲' : '离线')),
          el('li', {}, el('span', { className: 'kv-key' }, 'System 2 策略版本'), el('span', { className: 'kv-val' }, `Playbook v${pb.version ?? 0} (${activeRules.length} 条生效规则)`)),
        ),
      ),
      el('div', { className: 'insp-section' },
        el('h3', {}, `Top-Down 反向聚焦实体（${entities.length} 个）`),
        entities.length
          ? el('div', { className: 'chip-wrap' }, entities.map(e => el('span', { className: 'code-chip' }, e)))
          : el('p', { className: 'insp-desc' }, '暂无活跃实体，VLM 保持纯中性关注。'),
      ),
      el('div', { className: 'insp-actions' },
        el('button', { type: 'button', className: 'jump-btn', onClick: () => { state.subtab = 'rsi'; render() } }, '查看 Playbook 如何动态注入'),
        el('button', { type: 'button', className: 'jump-btn', onClick: () => { state.subtab = 'trace'; render() } }, '回放真实 Trace 上下文命中'),
      ),
    )
  }
}

/* ---------------- L3B-Graph: 真实记忆图谱与语义点云 (PCA + Force + Trace Overlay) ---------------- */

function destroyActiveGraph() {
  if (activeGraphController) {
    activeGraphController.destroy()
    activeGraphController = null
  }
  activeGraphHostKey = ''
  graphTraceSelectEl = null
}

function currentGraphCacheKey() {
  const m = state.data?.live?.memoRsi || {}
  const g = state.data?.live?.memoryGraph || {}
  return `${m.memoryIndexVersion ?? g.indexVersion ?? 0}:${m.activeSourceCount ?? 0}:${m.revokedCount ?? 0}:${m.hotBufferCount ?? g.hotCount ?? 0}`
}

async function ensureGraphLoaded(force = false) {
  const key = currentGraphCacheKey()
  if (!force && state.graphData && state.graphKey === key) return
  if (state.graphLoading) return
  state.graphLoading = true
  state.graphError = ''
  try {
    const res = await fetch('/api/architecture/graph', { cache: 'no-store', signal: AbortSignal.timeout(10_000) })
    const body = await res.json()
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
    state.graphData = body
    state.graphKey = key
    if (state.level === 'L3' && state.subtab === 'graph') {
      if (activeGraphController) {
        activeGraphController.setData(body)
        syncGraphOverlayAndInspector()
      } else {
        render()
      }
    }
  } catch (err) {
    state.graphError = `加载图谱数据失败：${err instanceof Error ? err.message : String(err)}`
    if (state.level === 'L3' && state.subtab === 'graph') render()
  } finally {
    state.graphLoading = false
  }
}

function populateGraphTraceOptions(selectEl) {
  if (!selectEl) return
  const traces = state.data?.traces || []
  const withEv = traces.filter(t => (t.retrievedEvidence?.length ?? 0) > 0)
  const withoutEv = traces.filter(t => (t.retrievedEvidence?.length ?? 0) === 0)
  const ordered = [...withEv, ...withoutEv]
  clear(selectEl)
  selectEl.append(el('option', { value: '', selected: !state.graphTraceId }, '全局记忆视图（未叠加 Trace 检索高亮）'))
  for (const t of ordered) {
    const evN = t.retrievedEvidence?.length ?? 0
    const tag = t.decision === 'CANDIDATE' ? '★ 介入' : '○ 静默'
    const label = `${tag} | 命中 ${evN} | ${modalityLabel(t.modality)} | ${fmtTime(t.occurredAt)} | ${(t.observationText || '').slice(0, 22)}`
    selectEl.append(el('option', { value: t.traceId, selected: state.graphTraceId === t.traceId }, label))
  }
}

function activeGraphTrace() {
  if (!state.graphTraceId) return null
  return (state.data?.traces || []).find(t => t.traceId === state.graphTraceId) || null
}

function renderGraphInspector() {
  clear(inspectorEl)
  const g = state.graphData
  const sel = state.graphSelected
  const trace = activeGraphTrace()

  if (sel?.node) {
    const node = sel.node
    const kindLabel = ({
      entity: '实体节点 (Entity)',
      semantic: '语义偏好三元组',
      hot: '热缓冲记忆 (Hot Buffer)',
      passage: `冷图谱情景记忆 (${modalityLabel(node.modality)})`,
    })[node.kind] || node.kind

    inspectorEl.append(
      el('div', { className: 'funnel-row' },
        el('h2', { className: 'insp-title' }, node.label),
        pill(kindLabel, node.kind === 'entity' ? 'brand' : node.kind === 'hot' ? 'warn' : 'accent'),
      ),
      el('p', { className: 'insp-desc' }, node.fullText || node.label),
      el('div', { className: 'insp-section' },
        el('h3', {}, '节点元数据'),
        el('ul', { className: 'kv-list' },
          node.sourceId ? el('li', {}, el('span', { className: 'kv-key' }, 'Source ID'), el('span', { className: 'kv-val' }, node.sourceId)) : null,
          node.occurredAt ? el('li', {}, el('span', { className: 'kv-key' }, '发生时间'), el('span', { className: 'kv-val' }, fmtTime(node.occurredAt))) : null,
          el('li', {}, el('span', { className: 'kv-key' }, '图谱连接度'), el('span', { className: 'kv-val' }, `${node.degree ?? 0} 条边`)),
          typeof sel.traceScore === 'number' ? el('li', {}, el('span', { className: 'kv-key' }, '本次 Trace 检索得分'), el('span', { className: 'kv-val' }, sel.traceScore.toFixed(4))) : null,
        ),
      ),
      el('div', { className: 'insp-section' },
        el('h3', {}, `一跳关联边与邻居（${sel.neighbors.length} 条，点击可跳转）`),
        sel.neighbors.length
          ? sel.neighbors.slice(0, 12).map(item => el('button', {
              type: 'button',
              className: 'module-btn',
              onClick: () => activeGraphController?.selectNodeById(item.neighbor.id, true),
            },
            el('div', { className: 'module-top' },
              el('span', {}, item.neighbor.label),
              pill(item.edge.relation || item.edge.kind, item.edge.kind === 'semantic' ? 'accent' : 'brand'),
            ),
            el('div', { className: 'module-desc' }, item.neighbor.fullText.slice(0, 72))))
          : el('p', { className: 'insp-desc' }, '当前视角下无关联边。'),
      ),
      el('div', { className: 'insp-actions' },
        el('button', { type: 'button', onClick: () => { state.graphSelected = null; activeGraphController?.selectNodeById('', false); renderGraphInspector() } }, '取消节点选中'),
      ),
    )
    return
  }

  const stats = g?.stats || {}
  const counts = stats.countsByKind || {}
  inspectorEl.append(
    el('h2', { className: 'insp-title' }, state.graphMode === 'pointcloud' ? '✨ 语义点云空间 (2D PCA)' : '🕸 检索知识图谱 (PPR 拓扑)'),
    el('p', { className: 'insp-desc' }, state.graphMode === 'pointcloud'
      ? '直接读取活跃索引的真实 Embedding 矩阵投影到二维主成分：语义相近的记忆与实体自动聚簇；点击任意点查看原文与关联三元组。'
      : '还原 MemoProAgent 进行 Personalized PageRank 多跳扩散时使用的真实情景/语义图谱；实线为情景边，虚线为长期语义偏好。'),
    el('div', { className: 'insp-section' },
      el('h3', {}, `图谱规模统计 (Index v${g?.indexVersion ?? 0})`),
      el('ul', { className: 'kv-list' },
        el('li', {}, el('span', { className: 'kv-key' }, '总节点 / 总边'), el('span', { className: 'kv-val' }, `${stats.displayedNodes ?? 0} 节点 · ${stats.displayedEdges ?? 0} 边`)),
        el('li', {}, el('span', { className: 'kv-key' }, '节点构成'), el('span', { className: 'kv-val' }, `实体 ${counts.entity ?? 0} · 记忆 ${counts.passage ?? 0} · 语义 ${counts.semantic ?? 0} · Hot ${counts.hot ?? 0}`)),
        g?.embeddingSignature ? el('li', {}, el('span', { className: 'kv-key' }, '向量模型'), el('span', { className: 'kv-val' }, g.embeddingSignature)) : null,
      ),
    ),
  )

  if (trace) {
    const evs = trace.retrievedEvidence || []
    inspectorEl.append(
      el('div', { className: 'insp-section' },
        el('h3', {}, `Trace 高亮叠加：${trace.decision}（命中 ${evs.length} 条）`),
        el('p', { className: 'insp-desc' }, `现场观察：${trace.observationText || '(无)'}`),
        evs.length
          ? evs.map(ev => el('button', {
              type: 'button',
              className: 'module-btn',
              onClick: () => activeGraphController?.selectNodeById(`p:${ev.sourceId}`, true),
            },
            el('div', { className: 'module-top' },
              el('span', {}, ev.sourceId),
              pill(`score=${Number(ev.score ?? 0).toFixed(3)}`, 'accent'),
            ),
            el('div', { className: 'module-desc' }, ev.text)))
          : el('p', { className: 'insp-desc' }, '本次 Trace 未召回冷/热长期证据。'),
      ),
    )
  }
}

function syncGraphOverlayAndInspector() {
  if (!activeGraphController) return
  activeGraphController.setFilters({ ...state.graphFilters, search: state.graphSearch })
  activeGraphController.setTraceOverlay(activeGraphTrace())
  populateGraphTraceOptions(graphTraceSelectEl)
  renderGraphInspector()
}

function renderL3Graph() {
  const header = el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, 'L3 · 真实记忆图谱与 2D 语义点云'),
    el('p', { className: 'stage-subtitle' }, '滚轮缩放 · 拖拽平移 · 点击节点看详情 · 选 Trace 高亮真实检索命中路径。'),
  )

  if (!state.graphData && !state.graphError) {
    stageEl.append(header, el('p', { className: 'insp-desc' }, '正在加载并计算记忆向量 2D PCA 投影…'))
    clear(inspectorEl)
    inspectorEl.append(el('h2', { className: 'insp-title' }, '图谱加载中'), el('p', { className: 'insp-desc' }, '仅在状态进程离线读取本地索引文件，零 API 开销。'))
    void ensureGraphLoaded(false)
    return
  }

  if (state.graphError) {
    stageEl.append(header, el('p', { className: 'banner-error' }, state.graphError))
    clear(inspectorEl)
    return
  }

  if (!state.graphData?.ready || (state.graphData.nodes?.length ?? 0) === 0) {
    stageEl.append(header, el('p', { className: 'insp-desc' }, '当前尚未生成冷图谱索引（ledger.json 为空或尚未写入记忆）。'))
    clear(inspectorEl)
    inspectorEl.append(el('h2', { className: 'insp-title' }, '暂无记忆图谱'), el('p', { className: 'insp-desc' }, '在飞书或 ESP32 对话写入几条记忆后即可在此查看点云与图谱。'))
    return
  }

  const hostKey = `graph:${state.graphKey}`
  if (activeGraphController && activeGraphHostKey === hostKey && document.getElementById('memory-graph-canvas')) {
    populateGraphTraceOptions(graphTraceSelectEl)
    renderGraphInspector()
    void ensureGraphLoaded(false)
    return
  }

  destroyActiveGraph()
  activeGraphHostKey = hostKey

  const selectTrace = el('select', {
    className: 'trace-select',
    onChange: ev => {
      state.graphTraceId = ev.target.value
      activeGraphController?.setTraceOverlay(activeGraphTrace())
      renderGraphInspector()
    },
  })
  graphTraceSelectEl = selectTrace
  populateGraphTraceOptions(selectTrace)

  const filterBtn = (key, label) => {
    const btn = el('button', {
      type: 'button',
      className: `filter-chip${state.graphFilters[key] ? ' active' : ''}`,
      onClick: () => {
        state.graphFilters[key] = !state.graphFilters[key]
        btn.classList.toggle('active', state.graphFilters[key])
        activeGraphController?.setFilters({ ...state.graphFilters, search: state.graphSearch })
      },
    }, label)
    return btn
  }

  const pointBtn = el('button', {
    type: 'button',
    className: `subtab-btn${state.graphMode === 'pointcloud' ? ' active' : ''}`,
    onClick: () => {
      state.graphMode = 'pointcloud'
      pointBtn.classList.add('active')
      topoBtn.classList.remove('active')
      activeGraphController?.setMode('pointcloud')
      renderGraphInspector()
    },
  }, '✨ 语义点云 (PCA)')

  const topoBtn = el('button', {
    type: 'button',
    className: `subtab-btn${state.graphMode === 'topology' ? ' active' : ''}`,
    onClick: () => {
      state.graphMode = 'topology'
      topoBtn.classList.add('active')
      pointBtn.classList.remove('active')
      activeGraphController?.setMode('topology')
      renderGraphInspector()
    },
  }, '🕸 检索拓扑 (PPR)')

  const searchInput = el('input', {
    type: 'search',
    className: 'graph-search',
    placeholder: '搜索实体或记忆内容…',
    value: state.graphSearch,
    onInput: ev => {
      state.graphSearch = ev.target.value
      activeGraphController?.setFilters({ ...state.graphFilters, search: state.graphSearch })
    },
  })

  const toolbar = el('div', { className: 'graph-toolbar' },
    el('div', { className: 'graph-controls-row' },
      pointBtn,
      topoBtn,
      selectTrace,
    ),
    el('div', { className: 'graph-controls-row' },
      filterBtn('showEntities', '实体'),
      filterBtn('showPassages', '记忆原文'),
      filterBtn('showSemantic', '语义偏好'),
      filterBtn('showEdges', '连线'),
      searchInput,
      el('button', { type: 'button', onClick: () => activeGraphController?.focusHighlights() }, '聚焦高亮'),
      el('button', { type: 'button', onClick: () => activeGraphController?.resetView() }, '重置视角'),
    ),
  )

  const canvas = el('canvas', { id: 'memory-graph-canvas', className: 'graph-canvas' })
  const legend = el('div', { className: 'graph-legend' },
    el('span', { className: 'legend-item' }, el('span', { className: 'legend-swatch swatch-entity' }), '实体 (Entity)'),
    el('span', { className: 'legend-item' }, el('span', { className: 'legend-swatch swatch-feishu' }), '飞书记忆'),
    el('span', { className: 'legend-item' }, el('span', { className: 'legend-swatch swatch-voice' }), '语音记忆'),
    el('span', { className: 'legend-item' }, el('span', { className: 'legend-swatch swatch-vision' }), '视觉观察'),
    el('span', { className: 'legend-item' }, el('span', { className: 'legend-swatch swatch-semantic' }), '语义偏好'),
    el('span', { className: 'legend-item' }, el('span', { className: 'legend-swatch swatch-hot' }), 'Hot 热缓冲 / 命中高亮'),
  )

  stageEl.append(
    header,
    toolbar,
    el('div', { className: 'graph-canvas-wrap' }, canvas),
    legend,
  )

  activeGraphController = createMemoryGraphCanvas(canvas, {
    mode: state.graphMode,
    onSelectNode: (node, neighbors, traceScore) => {
      state.graphSelected = node ? { node, neighbors, traceScore } : null
      renderGraphInspector()
    },
  })
  activeGraphController.setData(state.graphData)
  syncGraphOverlayAndInspector()
  void ensureGraphLoaded(false)
}

/* ---------------- L3C: RSI 双回路与改动生效方式 ---------------- */

function renderL3Rsi() {
  const pb = state.data?.live?.memoRsi?.playbook || { version: 0, rules: [] }
  const activeRules = (pb.rules || []).filter(r => r.status === 'active')

  const header = el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, `L3 · RSI 双回路与跨 Session 生效机制 (当前 Playbook v${pb.version ?? 0})`),
    el('p', { className: 'stage-subtitle' }, '点击「快回路」「慢回路」或「双轨生效链路」查看运行机理与当前生效规则。'),
  )

  const cards = el('div', { className: 'loop-grid' },
    el('button', {
      type: 'button',
      className: `loop-card${state.rsiPart === 'fast' ? ' selected' : ''}`,
      onClick: () => { state.rsiPart = 'fast'; render() },
    },
    el('div', { className: 'funnel-row' }, el('h3', {}, '⚡ 快回路（Fast Loop）'), pill('实时生效', 'accent')),
    el('ol', { className: 'loop-steps' },
      el('li', {}, '输入：用户语音或飞书明确反馈（如“工位拿卡别打扰，只发飞书”）'),
      el('li', {}, 'SCOPE + ACE Curator 提炼规则并填入 supersede_ids 消解冲突'),
      el('li', {}, '直接提交新版本 Playbook 并广播 calibration 更新事件'),
    )),
    el('button', {
      type: 'button',
      className: `loop-card${state.rsiPart === 'slow' ? ' selected' : ''}`,
      onClick: () => { state.rsiPart = 'slow'; render() },
    },
    el('div', { className: 'funnel-row' }, el('h3', {}, '🛡 慢回路（Slow Loop + 回放门禁）'), pill('零回归准入', 'brand')),
    el('ol', { className: 'loop-steps' },
      el('li', {}, '输入：Outbox 忽略 (ignored) 或 ESP32 被打断 (barge_in) 等隐式轨迹'),
      el('li', {}, '汇总负向轨迹诊断共性模式并产出候选 Playbook 补丁'),
      el('li', {}, '必须通过 GEPA ReplayRegressionGate 回放校验（修复痛点且零回归），否则拒绝晋升'),
    )),
  )

  const propBox = el('div', {
    className: `propagation-box${state.rsiPart === 'prop' ? ' selected' : ''}`,
    role: 'button',
    tabindex: '0',
    onClick: () => { state.rsiPart = 'prop'; render() },
    onKeydown: ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); state.rsiPart = 'prop'; render() } },
  },
  el('div', { className: 'funnel-row' },
    el('strong', {}, '🎯 Playbook 改动如何生效？（并非改写代码或模型权重，而是 4 槽位版本化动态注入）'),
    pill(`${activeRules.length} 条活跃规则`, 'ok'),
  ),
  el('div', { className: 'slot-branches' },
    el('div', { className: 'slot-branch' },
      el('strong', {}, '路径 A · gate 槽位 → Sidecar 与视觉前哨'),
      el('div', {}, '1) 注入 MemoProAgent /observe Gate System Prompt'),
      el('div', {}, '2) 注入 AmbientObserver VLM 动态 focusHint'),
    ),
    el('div', { className: 'slot-branch' },
      el('strong', {}, '路径 B · agenda / arbitration / action → DSH Harness'),
      el('div', {}, '1) ProactiveBridge.install() 注册 host.calibration 钩子'),
      el('div', {}, '2) SuperAgent Sessions 在每次模型请求时动态拼入 Router System Prompt（新 Session 自动生效，支持一键回滚）'),
    ),
  ))

  stageEl.append(header, cards, propBox)

  clear(inspectorEl)
  const descMap = {
    fast: '快回路入口为 POST /rsi/feedback（也可由 Router 工具 kairos_feedback_record 或语音吐槽触发），特点是零等待即时升版，专门快速修正用户明确不满的习惯。',
    slow: '慢回路入口为 POST /rsi/reflect（可定时或面板手动触发），专门消化长期交互里的隐式负反馈，并靠 ReplayRegressionGate 防止把“正常显式日程提醒”误伤。',
    prop: '所有规则均以结构化 JSON 保存在 PlaybookStore 中，支持 parentVersion 一键回滚。既不需要微调模型，也不会把旧规则写死在静态提示词文件里。',
  }
  const titleMap = { fast: '⚡ 快回路详情', slow: '🛡 慢回路与回放门禁详情', prop: '🎯 跨 Session 双轨生效链路' }
  inspectorEl.append(
    el('h2', { className: 'insp-title' }, titleMap[state.rsiPart]),
    el('p', { className: 'insp-desc' }, descMap[state.rsiPart]),
    el('div', { className: 'insp-section' },
      el('h3', {}, `当前 Playbook 状态 (v${pb.version ?? 0})`),
      el('ul', { className: 'kv-list' },
        el('li', {}, el('span', { className: 'kv-key' }, '最近触发来源'), el('span', { className: 'kv-val' }, pb.triggerType || 'init')),
        el('li', {}, el('span', { className: 'kv-key' }, '可回滚基线'), el('span', { className: 'kv-val' }, pb.parentVersion !== null && pb.parentVersion !== undefined ? `v${pb.parentVersion}` : '已是初始版本')),
        el('li', {}, el('span', { className: 'kv-key' }, '最近变更摘要'), el('span', { className: 'kv-val' }, pb.changeSummary || '默认基线策略')),
      ),
    ),
    el('div', { className: 'insp-section' },
      el('h3', {}, `全部活跃策略规则（${activeRules.length} 条）`),
      activeRules.length
        ? activeRules.map(r => el('div', { className: 'evidence-card' },
            el('div', {}, el('strong', {}, slotLabel(r.slot)), ` · ${r.kind} · conf=${r.confidence}`),
            el('div', {}, r.text),
          ))
        : el('p', { className: 'insp-desc' }, '当前暂无自定义个人规则。'),
    ),
  )
}

/* ---------------- L3C: 真实 Trace 时光机回放 ---------------- */

function renderL3Trace() {
  const traces = state.data?.traces || []
  if (!state.traceId || !traces.some(t => t.traceId === state.traceId)) {
    state.traceId = pickDefaultTrace(traces)
    state.traceStep = 0
  }
  const trace = traces.find(t => t.traceId === state.traceId)

  const header = el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, 'L3 · 真实 Trace 时光机单步回放'),
    el('p', { className: 'stage-subtitle' }, '直接读取 traces.json 中的真实历史轨迹，答辩演示不依赖临场硬件。'),
  )

  if (!trace) {
    stageEl.append(header, el('p', { className: 'insp-desc' }, '当前数据目录尚无 Trace 记录，在 ESP32 或飞书触发一次观察即可生成。'))
    clear(inspectorEl)
    inspectorEl.append(el('h2', { className: 'insp-title' }, '暂无轨迹'), el('p', { className: 'insp-desc' }, '等待采集到至少一条观察记录后即可逐步回放。'))
    return
  }

  const select = el('select', {
    className: 'trace-select',
    onChange: ev => { state.traceId = ev.target.value; state.traceStep = 0; state.replayPlaying = false; render() },
  }, traces.map(t => {
    const label = `${t.decision === 'CANDIDATE' ? '★ 触发建议' : '○ 保持静默'} | ${modalityLabel(t.modality)} | ${fmtTime(t.occurredAt)} | ${(t.observationText || '').slice(0, 26)}`
    return el('option', { value: t.traceId, selected: t.traceId === trace.traceId }, label)
  }))

  const toolbar = el('div', { className: 'trace-toolbar' },
    select,
    el('button', {
      type: 'button',
      disabled: state.traceStep <= 0,
      onClick: () => { state.replayPlaying = false; state.traceStep = Math.max(0, state.traceStep - 1); render() },
    }, '上一步'),
    el('button', {
      type: 'button',
      disabled: state.traceStep >= 4,
      onClick: () => { state.replayPlaying = false; state.traceStep = Math.min(4, state.traceStep + 1); render() },
    }, '下一步'),
    el('button', {
      type: 'button',
      className: state.replayPlaying ? 'util-btn active' : '',
      onClick: () => {
        state.replayPlaying = !state.replayPlaying
        if (state.replayPlaying && state.traceStep >= 4) state.traceStep = 0
        render()
      },
    }, state.replayPlaying ? '暂停自动回放' : '自动步进播放'),
  )

  const evCount = trace.retrievedEvidence?.length ?? 0
  const isCandidate = trace.decision === 'CANDIDATE'
  const routerText = trace.routerDecision
    ? `${trace.routerDecision.outcome || '已处理'}${trace.routerDecision.ticketId ? ` (ticket=${trace.routerDecision.ticketId})` : ''}`
    : (isCandidate ? '等待记录 Router 结果' : '已在第 3 步被 Gate 拦截，未唤醒 Router')
  const reactionText = trace.reactions?.length
    ? `${trace.reactions.length} 条反应 (${trace.reactions.map(r => `${r.kind}:${r.polarity}`).join(', ')})`
    : '暂无显式/隐式反馈（或等待慢回路反思）'

  const steps = [
    {
      title: `1. 现场感知输入 (${modalityLabel(trace.modality)})`,
      badge: fmtTime(trace.occurredAt),
      tone: 'brand',
      body: trace.observationText || '(无观察文本)',
    },
    {
      title: `2. MemoProAgent 记忆召回 (Index v${trace.memoryIndexVersion ?? 0})`,
      badge: `命中 ${evCount} 条证据`,
      tone: evCount > 0 ? 'ok' : 'warn',
      body: evCount > 0
        ? `最高相似度分数 ${(trace.retrievedEvidence[0].score ?? 0).toFixed(3)}，来源 ${trace.retrievedEvidence[0].sourceId}`
        : '未检索到高相关性未撤回记忆',
    },
    {
      title: `3. 个性化 Gate 门控判定 (Playbook v${trace.playbookVersionAtGate ?? 0})`,
      badge: isCandidate ? 'CANDIDATE 放行' : 'SILENT 静默',
      tone: isCandidate ? 'accent' : 'warn',
      body: trace.gateReason || trace.candidate?.rationale || 'Gate 未提供额外理由',
    },
    {
      title: '4. DSH Router 最终仲裁与动作',
      badge: isCandidate ? (trace.routerDecision?.outcome || '已唤醒') : '未唤醒',
      tone: isCandidate ? 'ok' : '',
      body: routerText,
      dropped: !isCandidate,
    },
    {
      title: '5. 反馈信号与 RSI 演进闭环',
      badge: trace.reflected ? '已纳入反思' : '待反馈',
      tone: trace.reactions?.length ? 'accent' : '',
      body: reactionText,
    },
  ]

  const timeline = el('div', { className: 'timeline' },
    steps.map((s, idx) => el('button', {
      type: 'button',
      className: `timeline-step${state.traceStep === idx ? ' selected' : ''}${s.dropped ? ' dropped' : ''}`,
      onClick: () => { state.replayPlaying = false; state.traceStep = idx; render() },
    },
    el('div', { className: 'timeline-step-head' }, el('span', {}, s.title), pill(s.badge, s.tone)),
    el('p', { className: 'timeline-step-body' }, s.body))),
  )

  stageEl.append(header, toolbar, timeline)

  const cur = steps[state.traceStep] || steps[0]
  clear(inspectorEl)
  inspectorEl.append(
    el('h2', { className: 'insp-title' }, cur.title),
    el('p', { className: 'insp-desc' }, `Trace ID: ${trace.traceId} · 模态: ${modalityLabel(trace.modality)}`),
    el('div', { className: 'insp-section' },
      el('h3', {}, '当前步骤详情'),
      el('p', { className: 'insp-desc' }, cur.body),
    ),
    trace.candidate ? el('div', { className: 'insp-section' },
      el('h3', {}, 'Gate 生成的介入建议 (Candidate)'),
      el('ul', { className: 'kv-list' },
        el('li', {}, el('span', { className: 'kv-key' }, '意图 / 动作'), el('span', { className: 'kv-val' }, `${trace.candidate.intent} (${trace.candidate.suggestedAction})`)),
        el('li', {}, el('span', { className: 'kv-key' }, '摘要'), el('span', { className: 'kv-val' }, trace.candidate.summary)),
      ),
    ) : null,
    el('div', { className: 'insp-section' },
      el('h3', {}, `召回的历史证据（${evCount} 条）`),
      evCount
        ? trace.retrievedEvidence.map(ev => el('div', { className: 'evidence-card' },
            el('div', {}, el('strong', {}, ev.sourceId), ` · score=${ev.score ?? '-'} · ${ev.kind || 'memory'}`),
            el('div', {}, ev.text),
          ))
        : el('p', { className: 'insp-desc' }, '本条观察无召回证据。'),
    ),
    el('div', { className: 'insp-actions' },
      el('button', {
        type: 'button',
        className: 'jump-btn',
        onClick: () => { state.subtab = 'graph'; state.graphTraceId = trace.traceId; state.graphSelected = null; render() },
      }, '🔍 在记忆图谱中高亮本次检索命中'),
    ),
  )
}

function renderInspectorNode(node) {
  clear(inspectorEl)
  inspectorEl.append(
    el('div', { className: 'funnel-row' },
      el('h2', { className: 'insp-title' }, node.title),
      pill(node.badge, node.tone),
    ),
    el('p', { className: 'insp-desc' }, node.summary || node.desc),
    node.details?.length ? el('div', { className: 'insp-section' },
      el('h3', {}, '真实配置与实时指标'),
      el('ul', { className: 'kv-list' }, node.details.map(([k, v]) =>
        el('li', {}, el('span', { className: 'kv-key' }, k), el('span', { className: 'kv-val' }, v)),
      )),
    ) : null,
    node.extraChips?.length ? el('div', { className: 'insp-section' },
      el('h3', {}, node.extraLabel || '接口清单'),
      el('div', { className: 'chip-wrap' }, node.extraChips.map(c => el('span', { className: 'code-chip' }, c))),
    ) : null,
    node.files?.length ? el('div', { className: 'insp-section' },
      el('h3', {}, '对应源码文件（自动扫描）'),
      el('ul', { className: 'kv-list' }, node.files.map(f =>
        el('li', {}, el('span', { className: 'kv-key' }, f.name), el('span', { className: 'kv-val' }, `${f.lines} 行`)),
      )),
    ) : null,
    node.jump ? el('div', { className: 'insp-actions' },
      el('button', {
        type: 'button',
        className: 'jump-btn',
        onClick: () => {
          state.level = node.jump.level
          if (node.jump.subtab) state.subtab = node.jump.subtab
          if (node.jump.selectedId) state.selectedId = node.jump.selectedId
          render()
        },
      }, node.jump.label),
    ) : null,
  )
}

function render() {
  renderHeader()
  if (!state.data) {
    destroyActiveGraph()
    clear(stageEl)
    stageEl.append(el('p', { className: 'insp-desc' }, '正在加载架构自省快照…'))
    return
  }
  if (state.level === 'L3' && state.subtab === 'graph' && activeGraphController && document.getElementById('memory-graph-canvas')) {
    renderL3Graph()
    return
  }
  destroyActiveGraph()
  clear(stageEl)
  if (state.level === 'L1') renderL1()
  else if (state.level === 'L2') renderL2()
  else if (state.subtab === 'funnel') renderL3Funnel()
  else if (state.subtab === 'memory') renderL3Memory()
  else if (state.subtab === 'graph') renderL3Graph()
  else if (state.subtab === 'rsi') renderL3Rsi()
  else renderL3Trace()
}

async function fetchSnapshot() {
  try {
    const res = await fetch('/api/architecture', { cache: 'no-store', signal: AbortSignal.timeout(8000) })
    const body = await res.json()
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
    state.data = body
    errorEl.hidden = true
    render()
  } catch (err) {
    errorEl.hidden = false
    errorEl.textContent = `加载实时快照失败：${err instanceof Error ? err.message : String(err)}`
  }
}

for (const btn of document.querySelectorAll('.depth-btn')) {
  btn.addEventListener('click', () => {
    state.level = btn.dataset.level
    state.replayPlaying = false
    render()
  })
}
for (const btn of document.querySelectorAll('.subtab-btn')) {
  btn.addEventListener('click', () => {
    state.subtab = btn.dataset.subtab
    state.replayPlaying = false
    render()
  })
}
toggleLiveBtn.addEventListener('click', () => { state.autoLive = !state.autoLive; renderHeader() })
refreshBtn.addEventListener('click', () => { void fetchSnapshot(); if (state.level === 'L3' && state.subtab === 'graph') void ensureGraphLoaded(true) })

setInterval(() => {
  if (state.autoLive) void fetchSnapshot()
}, 5000)

setInterval(() => {
  if (state.level === 'L3' && state.subtab === 'trace' && state.replayPlaying) {
    if (state.traceStep < 4) {
      state.traceStep += 1
      render()
    } else {
      state.replayPlaying = false
      renderHeader()
    }
  }
}, 2200)

void fetchSnapshot()
