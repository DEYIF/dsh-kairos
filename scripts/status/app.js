const title = document.getElementById('title')
const stateText = document.getElementById('state')
const errorText = document.getElementById('error')
const buttons = {
  refresh: document.getElementById('refresh'),
  start: document.getElementById('start'),
  stop: document.getElementById('stop'),
  open: document.getElementById('open'),
}
const serviceRows = ['server', 'feishu', 'voice', 'esp32']
const supervisorLabels = { starting: '启动中', running: '运行中', stopping: '停止中', stopped: '已停止', error: '异常' }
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
  const name = status?.profile === 'kairos-dev' ? 'Kairos Dev' : 'Kairos'
  title.textContent = document.title = name + ' Status'
  buttons.start.textContent = '启动 ' + name
  buttons.stop.textContent = '停止 ' + name
  buttons.open.textContent = '打开 ' + name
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
    else if (service?.enabled === false) text = '未启用'
    else if (service) text = service.alive ? '运行中' : '未就绪'
    document.getElementById(name).textContent = text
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
  if (name === 'stop' && !window.confirm(buttons.stop.textContent + '？正在运行的任务可能中断。可在这里重新启动。')) return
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
void refresh()
