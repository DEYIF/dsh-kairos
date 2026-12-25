const el = id => document.getElementById(id)
const set = (id, value) => { el(id).textContent = value ?? '' }
const make = (tag, label) => {
  const node = document.createElement(tag)
  node.textContent = label
  return node
}
const clock = date => new Date(date).toLocaleTimeString('zh-CN', { hour12: false })
const frameClock = date => clock(date) + '.' + String(new Date(date).getMilliseconds()).padStart(3, '0')
const timestamp = date => new Date(date).toLocaleString('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})
const shorten = (text, n) => text?.length > n ? text.slice(0, n - 1) + '…' : text
const sources = { feishu: '飞书消息', voice: '现场语音', vision: '画面观察', audio_cue: '声音线索', memory: '记忆', other: '其他来源' }
const memoryTypes = { history: '近期历史', hot_buffer: '记忆缓冲', cold_graph: '图谱召回', cold_vector: '向量召回', memory: '检索引用' }
const kinds = {
  observe: '收到观察', create: '提出服务', revise: '修改服务', sample: '核对条件', stop: '停止服务',
  skip: '跳过本次', resume: '恢复服务', adopt: '采纳反馈', crystallize: '固化流程', other: '记录判断',
}
const values = { yes: '条件满足', no: '条件未满足', unknown: '尚不确定' }
const decisions = { schedule: '安排执行', wait: '继续等待', ignore: '本次不执行', control: '处理服务变更', other: '查看记录' }
let since = Date.now()
let reveal = false
let paused = false
let current
let events = []
let session
let refreshTimer

function filtered() {
  const service = el('service').value
  if (!service) return events
  const cited = new Set(events.filter(e => e.service === service).flatMap(e => e.evidence.map(item => item.observation)))
  return events.filter(e => e.service === service || (!e.service && cited.has(e.observation)))
}

function listServices() {
  const select = el('service')
  const selected = select.value
  const services = new Map()
  for (const e of events) {
    if (e.service) services.set(e.service, e.goal || services.get(e.service))
  }
  const options = [new Option('全部服务与观察', '')]
  if (selected && !services.has(selected)) options.push(new Option('已选服务 · 范围内暂无记录', selected))
  for (const [id, goal] of services) {
    options.push(new Option('服务 ' + id.slice(0, 5) + (goal ? ' · ' + shorten(goal, 18) : ''), id))
  }
  select.replaceChildren(...options)
  select.value = selected
}

function milestone(id, label, kind = '') {
  set(id, label)
  el(id).className = 'milestone ' + kind
}

function played(action) {
  return action?.channel === 'voice' && action.status === 'played' && action.outbox.length > 0 && !!action.deliveredAt
}

function showDelivery(e) {
  const action = e.delivery
  milestone('schedule', action ? '已安排' : e.decision === 'schedule' ? '待核实动作' : '本次未安排', action ? 'done' : '')
  milestone('outbox', action?.outbox.length ? 'Outbox 已关联' : '无 Outbox 关联', action?.outbox.length ? 'done' : '')
  if (!action) return milestone('receipt', '无回执')
  const time = action.deliveredAt ? ' · ' + clock(action.deliveredAt) : ''
  if (played(action)) {
    return milestone('receipt', '板端已播完 · played' + time, 'done')
  }
  if (action.cancelled || action.status === 'cancelled') return milestone('receipt', '已取消', 'attention')
  if (action.status === 'sent' && ['message', 'report'].includes(action.channel) && action.deliveredAt) {
    return milestone('receipt', '渠道已发送' + time, 'done')
  }
  const statuses = {
    failed: '交付失败', offline: '设备离线', interrupted: '播放被打断', disabled: '设备未开启',
    stale: '已过期', withdrawn: '已撤回', channelGone: '渠道不可用', channelIgnored: '渠道已忽略',
  }
  milestone('receipt', statuses[action.status] || (action.channel === 'voice' ? '未确认播完' : '未确认送达'), 'attention')
}

function showReferences(evidence, offset = 0) {
  set('memory-heading', evidence.length ? '引用 ' + evidence.length + ' 条历史依据' : '未记录历史引用')
  const references = el('references')
  references.replaceChildren()
  for (const item of evidence.slice(offset, offset + 2)) {
    const ref = document.createElement('div')
    const label = [item.at && timestamp(item.at), memoryTypes[item.kind], sources[item.modality]].filter(Boolean).join(' · ')
    ref.append(make('time', label))
    if (item.text) ref.append(make('p', shorten(item.text, 42)))
    references.append(ref)
  }
  if (evidence.length > 2) {
    const more = make('button', '切换引用　' + (offset / 2 + 1) + ' / ' + Math.ceil(evidence.length / 2))
    more.onclick = () => showReferences(evidence, offset + 2 < evidence.length ? offset + 2 : 0)
    references.append(more)
  }
}

function showEvent(e) {
  const hidden = !reveal ? '文字已隐藏' : e.restricted ? '含范围外或已撤回的引用，隐藏文字' : ''
  const service = e.service ? '服务 ' + e.service.slice(0, 5) : '观察'
  set('context', service + '　/　' + kinds[e.kind] + '　/　' + timestamp(e.at))
  set('goal', shorten(e.goal, 30) || (e.service ? decisions[e.decision] : sources[e.modality] + ' · ' + kinds[e.kind]))
  set('source-time', clock(e.at))
  set('modality', sources[e.modality])
  set('observation', shorten(e.text, 94) || hidden || '未记录内容')
  set('frames', e.frameTimes.length ? e.frameTimes.length + ' 帧　' + e.frameTimes.map(frameClock).join(' → ') : '')
  showReferences(e.evidence)
  set('model-heading', [kinds[e.kind], values[e.modelValue]].filter(Boolean).join(' · '))
  set('reason', shorten(e.reason, 76) || hidden || '未记录模型理由')
  set('condition', e.condition && '条件　' + shorten(e.condition, 64))
  set('harness-heading', decisions[e.decision])
  set('harness', shorten(e.harness, 96) || hidden || '未记录执行依据')
  set('watch', e.visualWatch && '关注　' + shorten(e.visualWatch, 62))
  showDelivery(e)
}

function showFilm(items, index) {
  set('count', (index + 1) + ' / ' + items.length)
  el('prev').disabled = index === 0
  el('next').disabled = index === items.length - 1
  const film = el('film')
  const offset = Math.max(0, Math.min(index - 3, items.length - 7))
  const clips = items.slice(offset, offset + 7).map(e => {
    const clip = make('button', '')
    const label = played(e.delivery) ? '板端已播完' : e.delivery ? '交付记录' : e.kind === 'observe' ? sources[e.modality] : kinds[e.kind]
    clip.append(make('time', clock(e.at)), make('span', label))
    clip.setAttribute('aria-current', String(e.id === current))
    clip.onclick = () => freeze(e.id)
    return clip
  })
  film.replaceChildren(...clips)
  const active = clips[index - offset]
  film.scrollLeft = active.offsetLeft - film.offsetLeft + (active.offsetWidth - film.clientWidth) / 2
}

function render() {
  const items = filtered()
  const index = paused ? items.findIndex(e => e.id === current) : items.length - 1
  const e = items[index]
  set('range', since ? clock(since) + ' 起' : '最近记录')
  set('mode', reveal ? '摘要可见' : '文字隐藏')
  el('mode').classList.toggle('revealed', reveal)
  set('reveal', reveal ? '隐藏摘要' : '显示摘要')
  showPauseState()
  el('download').disabled = !items.length
  el('picture').disabled = !e
  el('delivery-event').disabled = !items.some(item => item.delivery)
  el('blank').hidden = !!e
  el('stage').hidden = !e
  if (!e) {
    for (const id of ['goal', 'observation', 'reason', 'condition', 'harness', 'watch', 'references']) set(id, '')
    set('blank-title', paused ? '已定格 · 暂无可见记录' : since ? '等待新的观察' : '暂无近期记录')
    set('blank-detail', '此页只读本地记录，不启用摄像头或麦克风。')
    return
  }
  current = e.id
  showEvent(e)
  showFilm(items, index)
  document.body.classList.remove('compact')
  if (el('stage').getBoundingClientRect().bottom > innerHeight) document.body.classList.add('compact')
}

function showPauseState() {
  set('pause', paused ? '继续跟随' : '定格')
  set('following', paused ? '画面定格' : '跟随记录')
  el('following').classList.toggle('paused', paused)
}

function freeze(id) {
  clearTimeout(refreshTimer)
  session?.abort()
  paused = true
  if (current === id) {
    showPauseState()
  } else {
    current = id
    render()
  }
}

function togglePause() {
  if (!paused) return freeze(current)
  paused = false
  render()
  refresh()
}

function move(delta) {
  const items = filtered()
  const item = items[items.findIndex(e => e.id === current) + delta]
  if (item) freeze(item.id)
}

async function refresh() {
  clearTimeout(refreshTimer)
  session?.abort()
  const request = new AbortController()
  session = request
  try {
    const response = await fetch('/api/story?since=' + since, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
      headers: reveal ? { 'X-Kairos-Story': 'excerpts' } : {},
    })
    if (!response.ok) throw new Error('unavailable')
    const snapshot = await response.json()
    if (request.signal.aborted) return
    el('error').hidden = true
    reveal = snapshot.excerpts
    const count = snapshot.openOfferCount
    el('offers').hidden = !count
    const hint = count ? '有 ' + count + ' 项主动建议待处理，请到 DSH 的 Kairos 面板「涌现服务」中查看。' : ''
    if (el('offers').textContent !== hint) set('offers', hint)
    if (JSON.stringify(events) !== JSON.stringify(snapshot.events)) {
      events = snapshot.events
      listServices()
      render()
    }
  } catch {
    if (!request.signal.aborted) {
      el('offers').hidden = true
      set('error', '本地记录读取失败，画面可能已过期。请检查 Kairos 状态。')
      el('error').hidden = false
    }
  } finally {
    if (!request.signal.aborted && !paused) refreshTimer = setTimeout(refresh, 1500)
  }
}

function changeRange(from) {
  since = from
  paused = false
  el('service').value = ''
  current = undefined
  changePrivacy(false)
}

function changePrivacy(visible) {
  reveal = visible
  el('offers').hidden = true
  events = []
  listServices()
  render()
  refresh()
}

function download(blob, extension) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = 'kairos-story-' + new Date().toISOString().replace(/\D/g, '').slice(0, 17) + '.' + extension
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 2000)
}

// Render the visible take, not the viewport or the data source. No display/camera permission,
// remote resources or external fonts are used. The PNG carries the same privacy state as the UI.
async function savePicture() {
  freeze(current)
  try {
    const view = document.querySelector('main').cloneNode(true)
    view.querySelectorAll('.operator, [hidden]').forEach(node => node.remove())
    const css = Array.from(document.styleSheets[0].cssRules, rule => rule.cssText).join('\n')
    const style = document.createElement('style')
    style.textContent = css
    const container = document.createElement('div')
    container.className = 'still clean'
    container.append(style, view)
    const markup = new XMLSerializer().serializeToString(container)
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080">' +
      '<foreignObject width="100%" height="100%">' + markup + '</foreignObject></svg>'
    const image = new Image()
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = 1920
    canvas.height = 1080
    canvas.getContext('2d').drawImage(image, 0, 0)
    const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
    if (!png) throw new Error('PNG unavailable')
    download(png, 'png')
  } catch {
    set('error', '保存图片失败。可用系统截图工具截取净屏画面。')
    el('error').hidden = false
  }
}

function exportEvidence() {
  // Positive allowlist even when the operator has enabled excerpt display.
  const records = filtered().map(({ id, at, recordedAt, observation, trace, service, action, modality, kind,
    decision, modelValue, frameTimes, evidence, delivery }) => ({
    id, at, recordedAt, observation, trace, service, action, modality, kind, decision, modelValue, frameTimes,
    evidence: evidence.map(({ observation, at, modality, kind }) => ({ observation, at, modality, kind })),
    delivery,
  }))
  const now = new Date().toISOString()
  const payload = { exportedAt: now, since: since ? new Date(since).toISOString() : null, records }
  download(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), 'json')
}

el('begin').onclick = () => changeRange(Date.now())
el('recent').onclick = () => changeRange(0)
el('service').onchange = () => {
  el('service').blur()
  paused = false
  render()
  refresh()
}
el('pause').onclick = el('following').onclick = togglePause
el('prev').onclick = () => move(-1)
el('next').onclick = () => move(1)
el('delivery-event').onclick = () => {
  const event = filtered().findLast(item => item.delivery)
  if (event) freeze(event.id)
}
el('download').onclick = exportEvidence
el('picture').onclick = savePicture
el('reveal').onclick = () => {
  if (reveal) return changePrivacy(false)
  el('consent').returnValue = ''
  el('consent').showModal()
}
el('consent').onclose = () => { if (el('consent').returnValue === 'allow') changePrivacy(true) }
el('clean').onclick = () => document.body.classList.toggle('clean')
el('restore').onclick = () => document.body.classList.remove('clean')
document.addEventListener('keydown', event => {
  if (event.altKey || event.ctrlKey || event.metaKey || el('consent').open || event.target.tagName === 'SELECT') return
  if (event.key === 'Escape') document.body.classList.remove('clean')
  if (event.key.toLowerCase() === 'f') el('clean').click()
  if (event.key.toLowerCase() === 'p' && !event.repeat) el('picture').click()
  if (event.key === 'ArrowLeft') move(-1)
  if (event.key === 'ArrowRight') move(1)
  if (event.key === ' ' && event.target.tagName !== 'BUTTON') {
    event.preventDefault()
    togglePause()
  }
})
render()
refresh()
