import { createMemoryGraphCanvas } from './graph-canvas.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

const state = {
  level: location.hash === '#vision' ? 'L3' : 'L1',
  subtab: 'funnel',
  selectedId: 'pillar-kairos',
  serviceId: '',
  visionMinutes: 30,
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
      summary: '支持局域网或公网 TCP 透传 WSS 接入、NVS 多热点记忆与 BOOT 3s 网页配网，提供双工语音、1Hz/按需视觉采集与按需 MJPEG 实时流。',
      details: [
        ['设备 ID', live.esp32?.deviceId || '未连接'],
        ['采集与语音', `轮询间隔 ${prof.ambientIntervalSeconds ?? 1}s / Opus=${live.esp32?.opus ? '开' : '关'} / Omni=${live.esp32?.omniRealtime ? '开' : '关'}`],
        ['视频流与隧道', `MJPEG=${live.esp32?.videoStream ? (live.esp32.videoStreaming ? `推流中(${live.esp32.videoViewers})` : '按需就绪') : '无'} / ${d.tunnel?.publicUrl || '局域网直连'}`],
        ['网关端口', `WSS :${ports.esp32Gateway} -> HTTP :${ports.esp32Bridge}`],
      ],
      files: findFiles(['device_session.c', 'device_hw.c', 'device_wifi.c', 'esp32-kind.ts', 'device-api.ts']),
      jump: { label: '查看视觉采样与 VLM 结果', level: 'L3', subtab: 'funnel' },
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
      title: 'Kairos · 感知与服务编排',
      sub: `视觉 · ${prof.vlmModel || '未配置'}`,
      badge: `插件 (${d.code?.typescript?.files?.length ?? 0} TS)`,
      tone: 'brand',
      summary: '常驻视觉先在本地筛选，旁听语音记录说话者与受话者线索。Kairos 结合群聊和现场证据创建服务，跟踪触发条件并安排交付。',
      details: [
        ['视觉模型 (VLM)', prof.vlmModel || '未配置'],
        ['语音模型 (ASR)', prof.asrModel || '未配置'],
        ['注册工具数', `${d.code?.typescript?.tools?.length ?? 0} 个 kairos_* 工具`],
        ['本地事件 / 观察', `Events ${live.stateCounts?.events ?? 0} · Obs ${live.stateCounts?.observations ?? 0}`],
      ],
      files: findFiles(['ambient-observer.ts', 'perception.ts', 'proactive-bridge.ts', 'index.ts']),
      jump: { label: '查看感知与模型统计', level: 'L3', subtab: 'funnel' },
    },
    {
      id: 'pillar-memo-rsi',
      x: 576, y: 36, w: 230, h: 104,
      title: 'MemoProAgent × RSI',
      sub: `FastAPI Sidecar :${ports.memoRsi}`,
      badge: live.memoRsi?.online ? `Playbook v${live.memoRsi.playbook?.version ?? 0}` : '离线',
      tone: live.memoRsi?.online ? 'accent' : 'warn',
      summary: '热记忆与冷图谱检索为服务发现提供证据。按人、服务和动作记录反馈，结合回放决定策略更新。',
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
      summary: '处理明确委托和后台 Worker。直接提醒经 Fact 与 Outbox 投递，渠道回执与服务动作关联。',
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
    el('h2', { className: 'stage-title' }, 'Kairos · 从感知到主动交付'),
    el('p', { className: 'stage-subtitle' }, '点击节点查看实时状态与源码。下方可直接查看视觉分析、服务和交付记录。'),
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
    { d: 'M 504 150 C 540 150, 540 88, 576 88', label: state.data.profile.emergentEnabled ? '发现服务' : '/observe', cls: 'animated', lx: 506, ly: 102 },
    { d: 'M 504 194 C 540 194, 540 248, 576 248', label: '任务投递', cls: 'animated', lx: 505, ly: 232 },
    { d: 'M 691 140 L 691 204', label: '策略与回执', cls: 'rsi', lx: 698, ly: 176 },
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

  const { vision, emergent } = state.data.live
  const tile = (subtab, label, info) => el('button', { type: 'button', onClick: () => {
    state.level = 'L3'
    state.subtab = subtab
    render()
  } }, el('span', {}, label + ' →'), el('strong', {}, info))
  const total = vision?.windows.find(w => w.minutes === 30)?.count
  const services = emergent?.services ?? []
  const actions = emergent?.actions ?? []
  stageEl.append(header, el('div', { className: 'svg-wrap' }, svg),
    el('div', { className: 'arch-shortcuts' },
      tile('funnel', 'VLM 成功分析', '近 30 分钟 · ' + (total ?? '—') + ' 次'),
      tile('services', '涌现服务', services.filter(s => s.state === 'active').length + ' 运行中 / ' + services.length + ' 项'),
      tile('trace', '服务动作回执', actions.filter(a => a.deliveredAt).length + ' 已交付 / 最近 ' + actions.length + ' 条')))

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
          title: 'ESP32 Firmware (AEC + 配网 + 音视频)',
          badge: live.esp32?.connected ? '已连' : '离线',
          tone: live.esp32?.connected ? 'ok' : 'warn',
          desc: '硬件参考回声消除与近端语音检测。' + (live.esp32?.connected ? (live.esp32.audioStream ? '已协商连续音频上行。' : '按设备话段上传音频。') + (live.esp32.frameClock ? 'JPEG 带板端时钟。' : 'JPEG 使用网关接收时间。') : '设备离线，以下参数来自固件源码。'),
          details: [
            ['PLAYBACK_NEAR_END_RMS', String(fw.constants?.PLAYBACK_NEAR_END_RMS ?? '-')],
            ['源码单帧时长', `${fw.frameMs ?? '-'} ms`],
            ['PLAYBACK_VOICE_MS', `${fw.constants?.PLAYBACK_VOICE_MS ?? '-'} ms`],
            ['IDLE_NEAR_END_RMS', String(fw.constants?.IDLE_NEAR_END_RMS ?? '-')],
          ],
          files: findFiles(['device_session.c', 'device_hw.c', 'device_wifi.c', 'device_voice_gate.h']),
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
          jump: { label: 'L3 · 查看视觉采样与 VLM', level: 'L3', subtab: 'funnel' },
        },
        {
          id: 'mod-services',
          title: '服务发现与工作流',
          badge: prof.emergentEnabled ? 'C 级自主' : '已关闭',
          tone: 'brand',
          desc: '从自然约定和重复需求创建服务。先编排通用步骤，固化后复用通过测试的计算工具。',
          details: [
            ['服务定义', String(live.emergent?.services?.length ?? 0)],
            ['工作流', String(live.emergent?.workflows?.length ?? 0)],
            ['计算工具', String(live.emergent?.tools?.length ?? 0)],
          ],
          files: findFiles(['discovery.py', 'emergent-services.ts', 'workflow.ts', 'service-delivery.ts']),
          jump: { label: 'L3 · 查看涌现服务', level: 'L3', subtab: 'services' },
        },
        {
          id: 'mod-bridge',
          title: 'ProactiveBridge & Kairos Tools',
          badge: `${ts.tools?.length ?? 0} tools`,
          tone: 'accent',
          desc: '同步群聊和语音来源，向服务发现提供现场摘要。显式委托和服务反馈分别路由。',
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
          desc: '即时热缓冲与冷图谱 PPR 检索。长期实体先通过写入筛选，按当前场景检索相关证据。',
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
          desc: '显式反馈可修订策略。隐式信号按接收人、服务和动作归因，候选策略经回放检验。',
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
          desc: '明确委托进入 Router，材料制作可交给 Worker。提醒可直接进 Outbox，语音在播放前再次核对动作。',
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

/* ---------------- L3A: 常驻视觉与模型结果 ---------------- */

function visionState(d) {
  const device = d.live.esp32
  if (!d.profile?.ambientEnabled) return '常驻配置关闭'
  if (!d.live.dshServer.online) return 'Host 不可达'
  if (!device.connected) return '设备离线'
  if (!device.autonomous) return '设备待机'
  if (device.foregroundBusy) return '前台占用'
  return '常驻开启'
}

function visionActivity(d) {
  const { vision } = d.live
  const row = vision?.windows.find(w => w.minutes === state.visionMinutes)
  const head = el('div', { className: 'vision-heading' },
    el('strong', {}, '常驻视觉 · VLM 成功分析'),
    pill(visionState(d), visionState(d) === '常驻开启' ? 'ok' : 'warn'))
  const box = el('div', { className: 'vision-panel' }, head)
  if (!row) {
    box.append(el('p', { className: 'insp-desc' }, '暂时无法读取本地观察记录。'))
    return box
  }
  head.append(el('div', { className: 'vision-options', role: 'group', 'aria-label': '统计时段' },
    vision.windows.map(w => el('button', { type: 'button', 'aria-pressed': String(row === w),
      onClick: () => { state.visionMinutes = w.minutes; render() } }, w.minutes + ' 分钟'))))
  const series = svgEl('svg', { class: 'vision-series', viewBox: '0 0 600 72', preserveAspectRatio: 'none',
    role: 'img', 'aria-label': '每分钟成功结果数，过去 ' + row.minutes + ' 分钟共 ' + row.count + ' 次' })
  const peak = Math.max(1, ...row.bins)
  const step = 600 / row.minutes
  row.bins.forEach((count, i) => {
    const height = count ? 70 * count / peak : 2
    const label = (row.minutes - i) + ' 至 ' + (row.minutes - i - 1) + ' 分钟前 · ' + count + ' 次'
    series.append(svgEl('rect', { x: step * i + 1.5, y: 72 - height, width: step - 3, height,
      rx: 2, class: count ? 'vision-fill' : 'vision-empty' }, svgEl('title', {}, label)))
  })
  const metric = (value, label) => el('div', {}, el('b', {}, value), el('span', {}, label))
  box.append(el('div', { className: 'vision-metrics' },
    metric(row.count + ' 次', '近 ' + row.minutes + ' 分钟'),
    metric(row.medianMs === null ? '—' : (row.medianMs / 1000).toFixed(1) + ' 秒', '相邻结果间隔中位数'),
    metric(vision.latest ? fmtTime(new Date(vision.latest.time).toISOString()) : '—', '最近一次成功')),
    series,
    el('div', { className: 'vision-axis' }, el('span', {}, row.minutes + ' 分钟前'),
      el('span', {}, '每柱 1 分钟 · 峰值 ' + Math.max(...row.bins) + ' 次'), el('span', {}, '现在')),
    el('p', { className: 'vision-note' }, '按本地记录创建时间统计。待机、离线和重启时间也在窗口内。未记录请求失败数、全部抓帧数或计费量。'))
  return box
}

function renderL3Funnel() {
  const d = state.data
  const prof = d.profile || {}
  const { vision, emergent } = d.live
  const delta = d.code?.typescript?.frameDeltaThreshold ?? 0.04
  const timers = (emergent?.services || []).filter(s => s.state === 'active'
    && ['continuous', 'cumulative'].includes(s.spec?.mode))
  const recheck = timers.length ? Math.min(...timers.map(s => s.spec.maxGapSeconds / 2)) : null
  const tiers = [
    ['01', '设备可用时取一帧', '本地 · ' + (prof.ambientIntervalSeconds ?? 1) + ' 秒轮询',
      '逐轮等待上次处理结束。设备待机、离线、前台语音忙或处于普通冷却期时跳过抓拍。小于 1,800 字节的 JPEG 也会跳过。',
      'src/ambient-observer.ts · tickInMemory'],
    ['02', '比较亮度，等待动作稳定', '本地 · 阈值 ' + delta,
      '首帧建立基线。比较 32 × 24 亮度网格，低于阈值就更新基线。发现变化后，等下一帧稳定或等待达到 1.8 秒，再取变化前后画面。',
      'src/ambient-observer.ts · frameDeltaScore'],
    ['03', '保存画面，合并送入 VLM', prof.vlmModel || '视觉模型',
      '先写入 ambient 目录，再将前后两张图放进同一次请求。模型返回有效描述后记录摘要，普通路径从分析结束起冷却 5 秒。计时复查可以只送一张图。',
      'src/perception.ts · requestImages'],
    ['04', prof.emergentEnabled ? '按已安装服务的条件判断是否触发' : '检索记忆并判断是否介入',
      prof.emergentEnabled ? 'DSH Agent · /traces/agent' : '/observe',
      prof.emergentEnabled
        ? 'DSH Agent 建立服务，视觉模型直接给出观察结果。Kairos 跟踪状态、投递和播放回执。侧车只记录本次观察。'
        : '涌现服务已关闭。旧路径用记忆和策略判断是否唤醒 DSH Router。',
      'src/proactive-bridge.ts · observeAndRoute'],
  ]
  const header = el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, '从镜头到主动服务'),
    el('p', { className: 'stage-subtitle' }, '采样、落盘、模型分析和提醒各有自己的触发条件。'))
  const stack = el('div', { className: 'funnel-stack' })
  for (const [num, title, badge, desc, file] of tiers) {
    stack.append(el('div', { className: 'funnel-tier' },
      el('div', { className: 'funnel-row' }, el('span', { className: 'funnel-name' }, num + '　' + title),
        pill(badge, num < '03' ? 'ok' : 'brand')),
      el('p', { className: 'funnel-desc' }, desc), el('code', { className: 'vision-ref' }, file)))
  }
  stageEl.append(header, visionActivity(d), stack)
  const group = (title, row) => el('div', { className: 'insp-section' },
    el('h3', {}, title),
    row ? el('div', { className: 'folder-totals' },
      el('strong', {}, (row.matched ?? '—') + ' / ' + row.groups + ' 组'),
      el('span', {}, (row.images ?? '—') + ' 张图片')) : null,
    el('p', { className: 'insp-desc' }, !row ? '目录不可读' : row.matched == null ? '观察记录不可读'
      : '有模型结果的目录 / 当前保留目录。未匹配 ' + (row.groups - row.matched) + ' 组。'))
  clear(inspectorEl)
  inspectorEl.append(
    el('h2', { className: 'insp-title' }, '磁盘上的 observations'),
    group('常驻观察 · ambient', vision?.ambient),
    group('按需采集 · sense', vision?.sense),
    el('div', { className: 'insp-section' },
      el('h3', {}, '如何核对'),
      el('p', { className: 'insp-desc' }, '按图片所在目录关联带模型名和摘要的图像记录。先写图再请求，未匹配可能是处理中、调用失败或记录缺失。'),
      el('p', { className: 'insp-desc' }, '两类目录合计默认最多保留 200 组。记录中累计有 ' + (vision?.recorded ?? '—') + ' 条常驻分析结果，已清理的图片也可能留下记录。'),
      el('p', { className: 'insp-desc' }, 'Sense 可同时采集多帧与音频。语音识别、Omni 对话附图和后续文本推理另计。')),
    el('div', { className: 'insp-section' },
      el('h3', {}, '计时服务复查'),
      el('p', { className: 'insp-desc' }, recheck === null ? '当前无活跃计时服务。' : timers.length + ' 项计时服务，最短复查间隔 ' + recheck + ' 秒。'),
      el('p', { className: 'insp-desc' }, '连续或累计计时取允许缺测时长的一半作为复查间隔。到期可跳过静止判断和普通冷却，仍需设备可用。'),
      el('button', { type: 'button', onClick: () => { state.subtab = 'services'; render() } }, '查看涌现服务 →')))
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
      el('p', { className: 'world-card-desc' }, '常驻视觉在本地做变化检测，待分析帧先落盘再送模型。语音转写、按需 Sense 和常驻视觉分开记录。'),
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
      desc: '来源记录先进入热缓冲。写入冷图谱前筛选实体和关系，过滤临时描述与已撤回来源。检索综合 PPR、段落向量与热记忆证据。',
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
      desc: '语音前台与服务发现各自使用所需上下文。视觉分析还可利用活跃实体与策略提示。',
      extra: el('div', { className: 'context-split' },
        el('div', { className: 'context-card' },
          el('strong', {}, 'System 1 · Omni 实时语音前台'),
          el('div', { className: 'context-card-sub' }, '可附最近一帧画面。Host 先判断是否在对助手说话，旁听时抑制回答。'),
        ),
        el('div', { className: 'context-card' },
          el('strong', {}, '服务发现与条件判定'),
          el('div', { className: 'context-card-sub' }, '当前观察 + 对话与现场历史 + 可用记忆证据 + 已有服务和明确委托 + Playbook'),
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
    const tag = t.decision === 'CANDIDATE' ? '★ 候选' : '○ 静默'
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
    el('h2', { className: 'insp-title' }, state.graphMode === 'pointcloud' ? '✨ 语义点云空间 (2D PCA)' : '情景与实体关联图'),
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
  }, '情景与实体')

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

function renderL3Services() {
  const { services = [], workflows = [], tools = [], actions = [], audit = [] } = state.data?.live?.emergent ?? {}
  const activeTools = tools.filter(t => t.status === 'active')
  const selected = services.find(s => s.serviceId === state.serviceId) || services[0]
  const states = { active: '运行中', paused: '暂停', stopped: '停用', skipped: '本次已跳过', completed: '本次已触发' }
  const modes = { once: '单次', continuous: '连续计时', cumulative: '累计计时', count: '计次' }
  const channels = { voice: '语音', message: '消息', report: '报告' }
  const labels = { create: '创建服务', revise: '修订条件', sample: '观察', reuse: '复用流程', resume: '恢复', skip: '跳过本次',
    stop: '停用', reduce: '降低频率', paused: '暂停', generated: '工具已生成', adopt: '已采用', crystallize: '固化' }
  const select = id => { state.serviceId = id; render() }
  clear(inspectorEl)
  stageEl.append(el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, 'L3 · 涌现服务'),
    el('span', { className: 'stage-subtitle' }, services.length + ' 项服务 · ' + workflows.length + ' 个流程 · ' +
      activeTools.length + ' 个固化工具')))
  if (!selected) {
    stageEl.append(el('p', { className: 'insp-desc' }, '当前快照没有服务。首次创建后，这里会展示服务的来源、执行进度与实际交付。'))
    inspectorEl.append(el('h2', { className: 'insp-title' }, '近期发现记录'),
      audit.length ? el('div', {}, audit.slice(-8).reverse().map(a => el('p', { className: 'insp-desc' }, a.reason)))
        : el('p', { className: 'insp-desc' }, '暂无记录'))
    return
  }
  const s = selected
  const workflow = workflows.find(w => w.workflowId === s.workflowId)
  const currentTool = activeTools.find(t => t.toolId === (s.toolId || s.progress?.toolId))
  stageEl.append(el('div', { className: 'service-list' }, services.map(item =>
    el('button', { type: 'button', className: 'service-option', 'aria-pressed': String(item === s),
      onClick: () => select(item.serviceId) },
      el('strong', {}, item.goal), el('span', {}, item.subject + ' · ' + (states[item.state] || item.state) + ' · v' + item.revision)))))
  const rows = audit.filter(a => a.serviceId === s.serviceId).map(a =>
    ({ at: a.at, label: labels[a.kind] || a.kind, text: a.reason, traceId: a.traceId }))
  for (const a of actions.filter(a => a.serviceId === s.serviceId)) {
    rows.push({ at: a.deliveredAt || a.createdAt, label: a.cancelled ? '已取消' : a.deliveredAt ? '交付已确认' : '执行记录',
      text: [a.status, a.adopted ? '已采用' : '', a.runId, ...(a.outboxIds || []), ...(a.messageIds || [])].filter(Boolean).join(' · '),
      traceId: a.traceId })
  }
  rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  stageEl.append(el('h3', {}, '执行与反馈'),
    el('ol', { className: 'service-log' }, rows.slice(0, 36).map(row => {
      const hasTrace = row.traceId && state.data.traces?.some(t => t.traceId === row.traceId)
      return el('li', {}, el('time', {}, fmtTime(row.at)), el('div', {},
        el('strong', {}, row.label), el('p', {}, row.text), hasTrace && el('button', { type: 'button', onClick: () => {
          state.traceId = row.traceId
          state.traceStep = 0
          state.subtab = 'trace'
          render()
        } }, '查看决策轨迹')))
    })))
  if (!rows.length) stageEl.append(el('p', { className: 'insp-desc' }, '近期快照中没有此服务的执行记录。'))
  const fields = [
    ['来源', s.origin === 'latent' ? '推断需求' : '自然约定'], ['对象', s.subject],
    ['接收者', s.actor], ['动作', channels[s.action] || s.action], ['触发方式', modes[s.spec?.mode]],
    ['触发条件', s.condition], ['成功信号', s.success], ['创建依据', s.reason],
    ['执行步骤', workflow?.steps?.join(' → ')], ['流程 ID', s.workflowId],
    ['证据 ID', s.evidenceIds?.join('、')], ['当前运行', 'v' + s.revision + ' · 第 ' + s.run + ' 次'],
    ['最近执行方式', !s.progress ? '等待观察' : s.progress.engine === 'generated' ? '使用固化工具' : '工作流编排'],
  ]
  if (s.cooldownUntil) fields.push(['冷却截止', fmtTime(s.cooldownUntil)])
  if (currentTool) fields.push(['固化工具', currentTool.toolId], ['工具版本', 'v' + currentTool.version],
    ['差异测试', currentTool.testsPassed + ' 项通过'])
  inspectorEl.append(el('h2', { className: 'insp-title' }, s.goal))
  if (s.progress) {
    const unit = ['continuous', 'cumulative'].includes(s.spec?.mode) ? ' 秒' : ' 次'
    inspectorEl.append(el('p', { className: 'insp-desc' },
      '已确认 ' + Number(s.progress.progress.toFixed(1)) + ' / ' + s.progress.threshold + unit),
    el('progress', { className: 'service-progress', 'aria-label': '已确认进度', max: s.progress.threshold, value: s.progress.progress }))
  }
  inspectorEl.append(el('ul', { className: 'kv-list' }, fields.map(([label, value]) =>
    el('li', {}, el('span', { className: 'kv-key' }, label), el('span', { className: 'kv-val' }, value || '—')))))
}

function renderL3Rsi() {
  const live = state.data?.live
  const pb = live?.memoRsi?.playbook || {}
  const activeRules = (pb.rules || []).filter(r => r.status === 'active')
  const actions = live?.emergent?.actions || []
  const confirmed = actions.filter(a => a.deliveredAt).length
  const interrupted = actions.filter(a => a.interrupted).length
  const adopted = actions.filter(a => a.adopted).length
  const version = live?.memoRsi?.online ? 'v' + (pb.version ?? 0) : '离线'

  const header = el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, 'L3 · 反馈如何改变下一次服务'),
    el('p', { className: 'stage-subtitle' },
      `本次快照含 ${actions.length} 条服务动作 · 确认交付 ${confirmed} · 被打断 ${interrupted} · 已采用 ${adopted}`),
  )

  const cards = el('div', { className: 'loop-grid' },
    el('button', {
      type: 'button',
      className: `loop-card${state.rsiPart === 'fast' ? ' selected' : ''}`,
      onClick: () => { state.rsiPart = 'fast'; render() },
    },
    el('div', { className: 'funnel-row' }, el('h3', {}, '快回路 · 明确反馈'), pill('按范围处理', 'accent')),
    el('ol', { className: 'loop-steps' },
      el('li', {}, '明确叫停时停止对应服务，撤回尚未交付的动作。'),
      el('li', {}, '对单项服务的偏好按接收人、服务和动作分别记录。'),
      el('li', {}, '通用反馈由 SCOPE 与规则整理器处理，规则有变化才更新 Playbook。'),
    )),
    el('button', {
      type: 'button',
      className: `loop-card${state.rsiPart === 'slow' ? ' selected' : ''}`,
      onClick: () => { state.rsiPart = 'slow'; render() },
    },
    el('div', { className: 'funnel-row' }, el('h3', {}, '慢回路 · 轨迹反思'), pill('先回放再更新', 'brand')),
    el('ol', { className: 'loop-steps' },
      el('li', {}, '按交付回执匹配反馈，分开统计各项服务的采用与打断。'),
      el('li', {}, '安装者明确驳回通用提醒后，才评估全局 Gate 规则。'),
      el('li', {}, '用正反两类样本对照新旧规则，目标有改善且零回归才更新。'),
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
    el('strong', {}, '单项服务怎样调整频率、保留流程？'),
    pill('同一服务版本', 'brand'),
  ),
  el('div', { className: 'slot-branches' },
    el('div', { className: 'slot-branch' },
      el('strong', {}, '语音打断'),
      el('div', {}, '单次打断结束本次播放，连续两次进入 30 分钟冷却。'),
      el('div', {}, '连续三次被打断且都未采用，暂停该服务。'),
    ),
    el('div', { className: 'slot-branch' },
      el('strong', {}, '确认采用'),
      el('div', {}, '播完或发出只说明交付完成，采用需要另有记录。'),
      el('div', {}, '两次确认采用或明确要求固化后，生成并测试可复用工具。'),
    ),
  ))

  stageEl.append(header, cards, propBox)

  clear(inspectorEl)
  const descMap = {
    fast: '服务启停由 Host 直接执行。/rsi/feedback 接收偏好更正，限定到具体服务的反馈只对相应接收人和动作生效。通用规则由 Playbook 保存，供服务发现、视觉提示和 Router 使用。',
    slow: '/rsi/reflect 用已交付、能唯一归因的反馈做回放。明确驳回是负例，采用或确认是正例。未读、单次打断和技术性失败不会直接变成全局负例。Gate 回放只验证门控决策。',
    prop: '查看涌现服务的执行记录，可以分别核对交付、冷却、暂停与工具固化。打断只影响对应的服务。单项服务的变化可以独立于 Playbook 版本发生。',
  }
  const titleMap = { fast: '明确反馈的作用范围', slow: '哪些反馈能改变全局规则？', prop: '服务调整与工作流固化' }
  inspectorEl.append(el('div', {},
    el('h2', { className: 'insp-title' }, titleMap[state.rsiPart]),
    el('p', { className: 'insp-desc' }, descMap[state.rsiPart]),
    el('div', { className: 'insp-section' },
      el('h3', {}, 'Playbook · ' + version),
      live?.memoRsi?.online && el('ul', { className: 'kv-list' },
        el('li', {}, el('span', { className: 'kv-key' }, '最近触发来源'), el('span', { className: 'kv-val' }, pb.triggerType || 'init')),
        el('li', {}, el('span', { className: 'kv-key' }, '可回滚基线'), el('span', { className: 'kv-val' }, pb.parentVersion !== null && pb.parentVersion !== undefined ? `v${pb.parentVersion}` : '已是初始版本')),
        el('li', {}, el('span', { className: 'kv-key' }, '最近变更摘要'), el('span', { className: 'kv-val' }, pb.changeSummary || '默认基线策略')),
      ),
    ),
    live?.memoRsi?.online && el('div', { className: 'insp-section' },
      el('h3', {}, `全部活跃策略规则（${activeRules.length} 条）`),
      activeRules.length
        ? activeRules.map(r => el('div', { className: 'evidence-card' },
            el('div', {}, el('strong', {}, slotLabel(r.slot)), ` · ${r.kind} · conf=${r.confidence}`),
            el('div', {}, r.text),
          ))
        : el('p', { className: 'insp-desc' }, '当前暂无自定义个人规则。'),
    ),
  ))
}

/* ---------------- L3C: 真实 Trace 时光机回放 ---------------- */

function renderL3Trace() {
  const traces = state.data?.traces || []
  const { actions = [], audit = [], services = [] } = state.data?.live?.emergent || {}
  const mode = t => t.gateReason === 'workflow observation' ? '条件判断'
    : t.gateReason === 'service discovery' || Array.isArray(t.candidate?.changes) ? '服务发现' : 'Gate'
  const labels = { create: '创建', revise: '修订', sample: '判断', stop: '停用', skip: '本次跳过',
    resume: '恢复', adopt: '采用', crystallize: '固化', unbound: '接收者未绑定', rejected: '已拒绝', reuse: '复用' }
  const values = { yes: '满足', no: '不满足', unknown: '证据不足' }
  const describeChange = change => [labels[change.kind] || change.kind, values[change.value]].filter(Boolean).join(' · ')
  if (!state.traceId || !traces.some(t => t.traceId === state.traceId)) {
    state.traceId = traces.find(t => actions.some(a => a.traceId === t.traceId))?.traceId || pickDefaultTrace(traces)
    state.traceStep = 0
  }
  const trace = traces.find(t => t.traceId === state.traceId)

  const header = el('div', { className: 'stage-header' },
    el('h2', { className: 'stage-title' }, 'L3 · 从观察到交付'),
    el('p', { className: 'stage-subtitle' }, '按轨迹 ID 关联模型判断、Host 执行记录和渠道回执。点击步骤查看依据。'),
  )

  if (!trace) {
    stageEl.append(header, el('p', { className: 'insp-desc' }, '当前数据目录尚无 Trace 记录，在 ESP32 或飞书触发一次观察即可生成。'))
    clear(inspectorEl)
    inspectorEl.append(el('h2', { className: 'insp-title' }, '暂无轨迹'), el('p', { className: 'insp-desc' }, '等待采集到至少一条观察记录后即可逐步回放。'))
    return
  }

  const select = el('select', {
    className: 'trace-select',
    'aria-label': '选择决策轨迹',
    onChange: ev => { state.traceId = ev.target.value; state.traceStep = 0; state.replayPlaying = false; render() },
  }, traces.map(t => {
    const action = actions.find(a => a.traceId === t.traceId)
    const result = action?.status || (t.candidate?.changes?.[0] ? describeChange(t.candidate.changes[0])
      : t.decision === 'CANDIDATE' ? '候选' : '静默')
    const label = `${mode(t)} · ${result} | ${modalityLabel(t.modality)} | ${fmtTime(t.occurredAt)} | ${(t.observationText || '').slice(0, 26)}`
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

  const evidence = trace.retrievedEvidence || []
  const evCount = trace.retrievedEvidenceCount ?? evidence.length
  const isService = mode(trace) !== 'Gate'
  const changes = trace.candidate?.changes || []
  const executions = actions.filter(a => a.traceId === trace.traceId)
  const events = audit.filter(a => a.traceId === trace.traceId)
  const receipts = trace.deliveryOutcomes || []
  const actionStatuses = executions.length ? executions.map(a => a.status) : receipts.map(r => r.status)
  const linkedServices = services.filter(s => [...executions, ...events, ...changes].some(c => c.serviceId === s.serviceId))
  const isCandidate = trace.decision === 'CANDIDATE'
  const outcome = trace.routerDecision?.outcome
  const executionSummary = executions.length ? executions.map(a => {
    const goal = services.find(s => s.serviceId === a.serviceId)?.goal || '服务动作'
    return [goal, a.status, a.deliveredAt && fmtTime(a.deliveredAt)].filter(Boolean).join(' · ')
  }).join('，') : receipts.length ? '渠道记录了 ' + receipts.length + ' 条回执'
    : events.length ? 'Host 已记录' + events.map(a => labels[a.kind] || a.kind).join('、') + '，本条轨迹未关联交付。'
      : trace.routerDecision?.rationale || (outcome ? '已记录执行决策，暂无渠道回执。' : '本条轨迹未关联执行记录。')
  const reactionText = trace.reactions?.length
    ? trace.reactions.map(r => {
      const kind = { barge_in: '打断', material_used: '采用', post_intervention_observation: '干预后观察',
        explicit_feedback: '明确反馈', dismissed: '驳回', acknowledged: '确认' }[r.kind] || r.kind
      return [kind, { positive: '正向', negative: '负向', neutral: '中性' }[r.polarity]].filter(Boolean).join(' · ')
    }).join('，')
    : '暂无关联反馈。仅凭播放或发送回执无法确认用户采用。'

  const steps = [
    {
      title: `1. 现场感知输入 (${modalityLabel(trace.modality)})`,
      badge: fmtTime(trace.occurredAt),
      tone: 'brand',
      body: trace.observationText || '(无观察文本)',
    },
    {
      title: `2. MemoProAgent 记忆召回 (Index v${trace.memoryIndexVersion ?? 0})`,
      badge: `召回 ${evCount} 条`,
      tone: evCount > 0 ? 'ok' : 'warn',
      body: mode(trace) === '条件判断' ? '本轮模型只比对当前观察和既有服务条件，召回记录未输入判别模型。'
        : evidence.length ? '首条来源 ' + evidence[0].sourceId : '本次没有召回长期记忆。',
    },
    {
      title: `3. ${mode(trace)} (Playbook v${trace.playbookVersionAtGate ?? 0})`,
      badge: isService ? (changes.length ? describeChange(changes[0]) : '无变更') : trace.decision,
      tone: isCandidate ? 'accent' : 'warn',
      body: isService ? changes[0]?.reason || '本次未提出服务变更。'
        : trace.gateReason || trace.candidate?.rationale || 'Gate 未提供额外理由',
    },
    {
      title: isService ? '4. 工作流执行与渠道回执' : '4. Router 决策与渠道回执',
      badge: [...new Set(actionStatuses)].join(' · ') || outcome || '无交付记录',
      tone: actionStatuses.length && actionStatuses.every(s => ['sent', 'played', 'delivered'].includes(s)) ? 'ok' : '',
      body: executionSummary,
      dropped: !isCandidate && !actionStatuses.length,
    },
    {
      title: '5. 反馈信号与 RSI 演进闭环',
      badge: trace.reflected ? '已纳入反思' : trace.reactions?.length ? '已记录反馈' : '无反馈',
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
  inspectorEl.append(el('div', {},
    el('h2', { className: 'insp-title' }, cur.title),
    el('p', { className: 'insp-desc' }, `Trace ID: ${trace.traceId} · 模态: ${modalityLabel(trace.modality)}`),
    el('div', { className: 'insp-section' },
      el('h3', {}, '当前步骤详情'),
      el('p', { className: 'insp-desc' }, cur.body),
    ),
    changes.length ? el('div', { className: 'insp-section' },
      el('h3', {}, '服务判断与依据'),
      changes.map(c => el('div', { className: 'evidence-card' },
        el('strong', {}, [describeChange(c), c.definition?.goal].filter(Boolean).join(' · ')),
        el('div', {}, c.reason),
        c.definition?.actor && el('div', {}, '接收人 · ' + c.definition.actor),
        c.definition?.condition && el('div', {}, '条件 · ' + c.definition.condition),
      )),
    ) : !isService && trace.candidate ? el('div', { className: 'insp-section' },
      el('h3', {}, 'Gate 生成的介入建议 (Candidate)'),
      el('ul', { className: 'kv-list' },
        el('li', {}, el('span', { className: 'kv-key' }, '意图 / 动作'), el('span', { className: 'kv-val' }, [trace.candidate.intent, trace.candidate.suggestedAction].filter(Boolean).join(' · ') || '—')),
        el('li', {}, el('span', { className: 'kv-key' }, '摘要'), el('span', { className: 'kv-val' }, trace.candidate.summary)),
      ),
    ) : null,
    linkedServices.map(s => el('button', { type: 'button', className: 'jump-btn',
      onClick: () => { state.replayPlaying = false; state.serviceId = s.serviceId; state.subtab = 'services'; render() },
    }, '查看服务 · ' + s.goal)),
    el('div', { className: 'insp-section' },
      el('h3', {}, `召回的历史证据（展示 ${evidence.length} / ${evCount}）`),
      evidence.length
        ? evidence.map(ev => el('div', { className: 'evidence-card' },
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
  ))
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
  else if (state.subtab === 'services') renderL3Services()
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
