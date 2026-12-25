const stateText = document.getElementById('state')
const errorText = document.getElementById('error')
const buttons = {
  refresh: document.getElementById('refresh'),
  start: document.getElementById('start'),
  stop: document.getElementById('stop'),
  open: document.getElementById('open'),
}
const serviceRows = ['server', 'memoRsi', 'feishu', 'voice', 'esp32', 'tunnel']
const videoToggle = document.getElementById('video-toggle')
const videoImg = document.getElementById('esp32-video')
const videoNote = document.getElementById('video-note')
let streaming = false
const supervisorLabels = { starting: '启动中', running: '运行中', stopping: '停止中', stopped: '已停止', error: '异常', orphaned: '服务在运行，Supervisor 已退出' }
let status
let refreshInFlight
let pendingAction
let pollTimer
let error = ''

async function request(path, options) {
  const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(20_000), ...options })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || 'HTTP ' + response.status)
  return body
}

function render() {
  const working = status?.operation?.state === 'running'
  const taskState = status?.supervisor?.taskState
  const serviceReady = status?.services?.server?.ready
  let label = '正在读取状态…'
  if (working) label = status.operation.action === 'start' ? '正在启动…' : '正在停止…'
  else if (taskState === 'NotInstalled') label = 'Supervisor 未安装'
  else if (status) label = supervisorLabels[status.supervisor?.status] || (serviceReady ? '运行中' : '已停止')
  else if (error) label = '状态未知'
  stateText.textContent = label

  const disabled = Boolean(pendingAction || working || error)
  buttons.start.disabled = disabled || !status?.canStart
  buttons.stop.disabled = disabled || !status?.canStop
  buttons.open.disabled = disabled || !status?.canOpenKairos
  buttons.refresh.disabled = Boolean(refreshInFlight || pendingAction)

  for (const name of serviceRows) {
    const service = status?.services?.[name]
    let text = error ? '状态未知' : '等待检查'
    if (service?.ready) text = '就绪'
    else if (name === 'tunnel' && service?.enabled === false && service?.publicUrl) text = '外部隧道已配置'
    else if (service?.enabled === false) text = '未启用'
    else if (service) text = service.alive ? '运行中' : '未就绪'
    const rowEl = document.getElementById(name)
    if (rowEl) rowEl.textContent = text
  }
  errorText.textContent = error || status?.operation?.error || ''
  errorText.hidden = !errorText.textContent

  clearTimeout(pollTimer)
  if (working && !refreshInFlight && !pendingAction) {
    pollTimer = setTimeout(() => { void refresh() }, 1500)
  }
}

function refresh() {
  if (refreshInFlight) return refreshInFlight
  refreshInFlight = request('/api/status')
    .then(result => { status = result; error = '' })
    .catch(cause => { error = cause.message })
    .finally(() => { refreshInFlight = undefined; render() })
  render()
  return refreshInFlight
}

async function action(name) {
  if (name === 'stop' && !window.confirm('停止 Kairos？正在运行的任务可能中断。可在这里重新启动。')) return
  pendingAction = name
  render()
  try {
    await refreshInFlight
    const result = await request('/api/' + name, {
      method: 'POST',
      headers: { 'X-Kairos-CSRF': status.csrfToken },
    })
    if (name === 'open-kairos') {
      window.location.assign(result.url)
      return
    }
    status = { ...status, operation: result.operation }
    await refresh()
  } catch (cause) {
    error = cause.message
  } finally {
    pendingAction = undefined
    render()
  }
}

buttons.refresh.addEventListener('click', () => { void refresh() })
buttons.start.addEventListener('click', () => { void action('start') })
buttons.stop.addEventListener('click', () => { void action('stop') })
buttons.open.addEventListener('click', () => { void action('open-kairos') })
if (videoToggle && videoImg && videoNote) {
  const stopPreview = message => {
    streaming = false
    videoImg.removeAttribute('src')
    videoImg.hidden = true
    videoToggle.textContent = '开启实时预览'
    videoNote.textContent = message || '按需拉流（12fps MJPEG），关闭后 ESP32 自动停止推流。'
  }
  videoToggle.addEventListener('click', () => {
    if (streaming) {
      stopPreview()
      return
    }
    streaming = true
    videoToggle.textContent = '停止预览'
    videoNote.textContent = '正在连接 ESP32 实时画面…'
    videoImg.hidden = false
    videoImg.src = `/api/esp32/stream?fps=12&quality=60&t=${Date.now()}`
  })
  videoImg.addEventListener('load', () => {
    if (streaming) videoNote.textContent = '实时预览中（12fps MJPEG），点击“停止预览”即释放带宽。'
  })
  videoImg.addEventListener('error', () => {
    if (streaming) stopPreview('无法拉取画面：请确认 ESP32 已上线且网关已启动。')
  })
}
void refresh()
