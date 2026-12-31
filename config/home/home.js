import { timeline, renderItem } from './timeline.js'
import { createServices } from './services.js'
import { createStudy } from './study.js'
import { createFeishu } from './feishu.js'

const $ = s => document.querySelector(s)
const header = $('header'), main = $('main'), nav = $('nav'), sheet = $('#sheet')
const composer = $('#composer'), message = $('#message'), send = $('#send')
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])
const icons = {
  history:'M3 4v5h5M3 9a9 9 0 1 1 .7 8M12 7v5l3 2',
  eye:'M2 12q10-15 20 0-10 15-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  expand:'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  bell:'M4 16q2-2 2-5v-1a6 6 0 0 1 12 0v1q0 3 2 5v1H4zM10 20q2 2 4 0M12 2v2',
  gear: 'M4 7h5m4 0h7M4 17h8m4 0h4M9 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0m3 10a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  chat:'M21 11.5a9 8.5 0 0 1-9 8.5 10 10 0 0 1-4-.8L3 21l1.6-4.9A8.5 8.5 0 0 1 3 11.5a9 8.5 0 1 1 18 0ZM8 11h.1m3.9 0h.1m3.9 0h.1',
  activity:'M4 5q0-2 2-2h12q2 0 2 2v14q0 2-2 2H6q-2 0-2-2zM8 8h8m-8 4h8m-8 4h4',
  up:'M12 19V5M5.5 11.5 12 5l6.5 6.5',plus:'M5 12h14M12 5v14',back:'M15 5l-7 7 7 7',go:'M9 5l7 7-7 7',
  image:'M3 5q0-2 2-2h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2zM3 17l5-5 4 4 3-3 6 6M14 8a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  device:'M4 6q0-2 2-2h12q2 0 2 2v9q0 2-2 2H6q-2 0-2-2zM12 17v3m-4 0h8M8 9v2m8-2v2',
  close:'M6 6l12 12M6 18 18 6',search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  sparkle:'M10 3q1 9 8 10-7 1-8 9-1-8-8-9 7-1 8-10ZM19 2v6m-3-3h6',
  quote:'M11 6H5q-2 0-2 2v5h5q0 4-4 5m17-12h-6q-2 0-2 2v5h5q0 4-4 5',
  book:'M3 4q4-1 9 2 5-3 9-2v15q-4-1-9 2-5-3-9-2zM12 6v15',
}
const icon = name => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name]}"/></svg>`
const btn = (act, html, value='', cls='', label='') => `<button type="button" class="${cls}" data-act="${act}" data-value="${esc(value)}" ${label ? 'aria-label="'+esc(label)+'"' : ''}>${html}</button>`
const glyph = (act, name, label) => btn(act, icon(name), '', 'round', label)
const logo = '<img class="logo" src="/icon-192.png" alt="">'
const avatar = '<img class="logo" src="/chat-profile.png" alt="Kairos">'
const clock = ms => new Date(ms).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})
const day = ms => new Date(ms).toLocaleDateString('sv-SE')
const date = ms => day(ms) === day(Date.now()) ? '今天' : new Date(ms).toLocaleDateString('zh-CN',{month:'long',day:'numeric'})
const stamp = ms => date(ms) + ' ' + clock(ms)
const duration = s => s >= 60 ? Math.floor(s/60)+' 分钟'+(s%60?' '+s%60+' 秒':'') : s+' 秒'
const states = {running:'进行中',paused:'暂停中',extended:'已延长',due:'已达时长',closed:'已结束'}
const labels = {question:'对话画面',inspect:'精读画面',observation:'主动观察'}
const playback = {played:'已播完',interrupted:'已打断 · 生成内容未完整播出',uncertain:'未确认播放',pending:'未收到播放回执',failed:'播放失败',silent:'未播报'}
let home, chat = {messages:[]}, chatError = '', ref, pending, posting, gallery, toastTimer, stream, updateTimer
let page = 'chat', runId = '', tab = 'runs', kind = '', selectedTurn = '', search = '', selectedDay = ''
let fetching = false, chatFetching = false, locked = true, revision = 0, feedUpdate
const run = () => home.runs.find(r => r.id === runId)
const turn = id => home.turns.find(t => t.id === id)
const picture = id => '/api/picture/' + encodeURIComponent(id)
const empty = text => `<div class="blank">${icon('sparkle')}${esc(text)}</div>`
const setFocus = el => el.focus({ preventScroll:true })
const toast = text => {
  const n = $('#toast')
  clearTimeout(toastTimer)
  n.textContent = text
  n.hidden = false
  toastTimer = setTimeout(() => { n.hidden = true }, 3400)
}
function modal(title, html, wide = false) {
  sheet.className = wide ? 'viewer' : ''
  sheet.innerHTML = `<div class="sheet-head"><h2>${esc(title)}</h2>${glyph('close','close','关闭')}</div>${html}`
  if (!sheet.open) sheet.showModal()
  sheet.scrollTop = 0
}
function close() { sheet.close(); sheet.replaceChildren() }
sheet.addEventListener('cancel', e => { e.preventDefault(); close() })
sheet.addEventListener('click', e => { if(e.target === sheet && e.clientY < sheet.getBoundingClientRect().top) close() })
async function api(path, data) {
  const result = await fetch('/api/' + path, {
    method: data ? 'POST' : 'GET', cache:'no-store', signal: AbortSignal.timeout(30000),
    headers:data ? {'content-type':'application/json'} : {}, body:data && JSON.stringify(data),
  }).catch(() => { throw new Error('连接中断，请检查家庭服务和网络') })
  const body = await result.json()
  if (!result.ok) {
    if ((result.status === 401 || result.status === 403) && path !== 'pair') lock(body.error)
    throw Object.assign(new Error(body.error || '暂时无法完成'), { status:result.status, local:body.local })
  }
  return body
}
const services = createServices({ api, main, esc, btn, icon, duration, stamp, modal, close, sheet, focus:setFocus, toast,
  getHome:()=>home, getStudy:()=>study.data, picture, playback })
const study = createStudy({ api, main, sheet, modal, close, esc, btn, icon, picture, stamp, toast, playback,
  currentPage:()=>locked?'':page, onChange:()=>{
    if (locked) return
    if (page==='chat') drawChat()
    if (page==='services') services.redraw()
  } })
const ui = { esc, icon, logo:avatar, btn, picture, clock, duration, playback, states }
const latestButton = document.createElement('button')
latestButton.dataset.act = 'latest'
latestButton.hidden = true
latestButton.innerHTML = '有新消息' + icon('up')
composer.prepend(latestButton)
const nearEnd = () => main.scrollHeight - main.scrollTop - main.clientHeight < 90
const feishu = createFeishu({ api, main, esc, btn, icon, date, day, clock, empty, markup, nearEnd })
main.addEventListener('scroll',()=>{ if (nearEnd()) latestButton.hidden = true })
let feedItems = new Map(), lastEntry = '', returnTo
function lock(reason) {
  stopStream()
  feedUpdate = undefined
  services.clear()
  study.clear()
  feishu.clear()
  latestButton.hidden = true
  feedItems.clear()
  lastEntry = ''
  returnTo = undefined
  revision++
  locked = true
  home = gallery = pending = ref = undefined
  chat = { messages:[] }
  message.value = ''
  close()
  markup(header,'')
  markup(nav,'')
  composer.hidden = true
  main.innerHTML = `<div class="pair"><div class="scene"></div><section>${logo}<h1>Kairos 家庭助手</h1>
    <p>在电脑的 Kairos 设置里生成配对码，连接这台手机。</p>
    <form id="pair"><input autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" required placeholder="8 位配对码" aria-label="配对码">
    <button class="primary">连接家庭</button></form><small id="fault">${esc(reason)}</small></section></div>`
  $('#pair').onsubmit = async e => {
    e.preventDefault()
    const code = $('#pair input').value
    try { await api('pair', { code }); await boot() } catch (err) { $('#fault').textContent = err.message }
  }
}
async function boot() {
  try {
    const data = await api('home').catch(async err => {
      if (!err.local) throw err
      await api('pair', {})
      return api('home')
    })
    locked = false
    home = data
    page = 'chat'
    top()
    if (home.local && home.lan && location.hash === '#pair') {
      history.replaceState(null, '', '/')
      navigate('settings')
      $('[data-act=pair-code]').click()
    } else openGroupLink()
    startStream()
    if (page==='chat') await refreshFeed(true)
    else void study.refresh()
  } catch (e) {
    if (e.status !== 401) {
      lock(e.message)
      $('#pair').outerHTML = btn('retry', '重新连接', '', 'primary')
    }
  }
}
function status() {
  const h = home.health
  return h.unavailable ? '工作台离线' : !h.connected ? '设备离线' : h.standalone ? '仅对话模式' :
    !h.active ? '设备待机' : !h.ready ? '语音连接中' : '设备在线'
}
function markup(element, html) {
  if (element.markup===html) return
  element.innerHTML = html
  element.markup = html
}
function top() {
  const back = page === 'detail' || page === 'settings' || page === 'study'
  const name = { chat:'Kairos', family:'家庭动态', services:'主动服务', study:'家庭伴学', settings:'家庭设置', detail:run()?.title ?? '活动详情' }[page]
  markup(header, (back ? glyph('back','back','返回') : page === 'chat' ? logo : '') +
    `<strong>${esc(name)}</strong>` + (back ? '' : btn(page==='chat'?'device':'settings', `<b class="dot ${status()==='设备在线'?'on':''}"></b>${status()}`,'','status',page==='chat'?'设备 · '+status():'家庭设置') + glyph('settings','gear','设置')))
  markup(nav, btn('chat',icon('chat')+'Kairos','',page==='chat'?'active':'') +
    btn('services',icon('bell')+'主动服务','',page==='services'?'active':'') +
    btn('family',icon('activity')+'家庭动态','',page==='family'?'active':''))
  nav.hidden = back
  composer.hidden = page !== 'chat'
  $('#composer [data-act="new-rule"]').innerHTML = icon('plus')
  send.innerHTML = icon('up')
  updateComposer()
}
function updateComposer() {
  markup($('#reference'),ref ? icon('quote')+`<span>${esc(ref.title)}</span>`+glyph('unref','close','取消引用') : '')
  send.disabled = !message.value.trim() || posting || chat.busy || !!pending
}
const card = r => btn('detail',`<span class="row"><span class="badge">${icon('book')}</span><span class="grow">
  <strong>${esc(r.title)}</strong><small>${stamp(r.start)}${r.end?' – '+clock(r.end):''}</small></span>
  <span class="state ${!r.end?'live':''}">${states[r.state]||'已结束'}</span></span>
  <span class="facts"><span>${icon('clock')}${duration(r.elapsedSeconds)}</span><span>${icon('chat')}${r.turnCount} 条互动</span>
  <span>${icon('image')}${r.imageCount} 张</span></span>
  <span class="card-foot">${r.report?'查看活动报告':'查看活动过程'}${icon('go')}</span>`,r.id,'card')
function hero() {
  const h = new Date().getHours()
  const hello = h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好'
  return `<div class="scene"><h1>${hello}</h1><p>家里的近况，随时问我。</p></div>
    <div class="intro">${btn('family',icon('activity')+'查看家庭动态'+icon('go'),'','line')}
    <div class="ideas">${['今天家里有什么新动态？','最近都聊了些什么？'].map(q=>btn('idea',icon('sparkle')+q,q,'idea')).join('')}</div></div>`
}
// Keep the actual button, avatar and focus in place as the clock, counters or
// receipt change. A new report or photo may add a child to an existing card.
function updateCard(current, next) {
  const before = [...current.childNodes], after = [...next.childNodes]
  for (let i=0; i<Math.max(before.length, after.length); i++) {
    const a=before[i], b=after[i]
    if (!b) a.remove()
    else if (!a) current.append(b)
    else if (a.isEqualNode(b)) continue
    else if (a.nodeType===3 && b.nodeType===3) a.nodeValue=b.nodeValue
    else if (a.nodeType===1 && b.nodeType===1 && a.nodeName===b.nodeName &&
      a.attributes.length===b.attributes.length && [...a.attributes].every(v=>b.getAttribute(v.name)===v.value)) updateCard(a,b)
    else a.replaceWith(b)
  }
}
function drawChat(jump=false, withdrawn=false) {
  if (feedUpdate && !jump && !withdrawn) return
  const items = timeline(home,chat.messages,study.data)
  const signature = items.at(-1)?.key || ''
  const incoming = !!signature && signature !== lastEntry && !feedItems.has(signature)
  const follow = jump || incoming && nearEnd()
  feedItems = new Map(items.map(i=>[i.key,i]))
  const hasHistory = items.length || pending || chat.busy
  const head = hasHistory ? '' : hero()
  if (!$('.chat')) main.innerHTML = '<div id="chat-head"></div><div class="chat"></div>'
  const list = $('.chat')
  const visible = follow ? null : [...list.children].find(n=>n.getBoundingClientRect().bottom>main.getBoundingClientRect().top)
  const anchor = visible?.getBoundingClientRect().top
  markup($('#chat-head'),head)
  let previous
  const rows = items.map(item=>{
    const mark = !previous || day(previous)!==day(item.at) || item.at-previous>300000 ?
      `<div class="date">${stamp(item.at)}</div>` : ''
    previous = item.at
    return [item.key,mark + renderItem(item,ui)]
  })
  if (pending) rows.push(['pending','<article class="bubble mine"><div>'+esc(pending.text)+'</div></article>'])
  if (chat.busy || pending) rows.push(['busy','<article class="bubble">'+avatar+'<div class="thinking">正在思考…</div></article>'])
  if (chatError) rows.push(['retry',btn('reload-chat',esc(chatError)+' · 重试','','warning')])
  // Reuse the original DOM for unchanged cards (in particular, private photos
  // served with no-store). Keep the reader's position when history is updated.
  const keys = new Set(rows.map(([key])=>key))
  const nodes = new Map()
  for (const el of [...list.children]) {
    if (keys.has(el.dataset.key)) nodes.set(el.dataset.key,el)
    else el.remove()
  }
  let cursor = list.firstElementChild
  for (const [key,html] of rows) {
    const el = nodes.get(key) || document.createElement('div')
    if (el.markup !== html) {
      el.dataset.key = key
      if (el.markup && feedItems.has(key)) {
        const template = document.createElement('template')
        template.innerHTML = html
        updateCard(el,template.content)
        el.markup = html
      } else markup(el,html)
    }
    if (el !== cursor) list.insertBefore(el,cursor)
    cursor = el.nextElementSibling
  }
  if (follow) {
    if (hasHistory) main.scrollTop = main.scrollHeight
    latestButton.hidden = true
  } else {
    const shift = visible?.isConnected ? visible.getBoundingClientRect().top - anchor : 0
    if (shift) main.scrollTop += shift
    if (lastEntry && incoming) latestButton.hidden = false
  }
  lastEntry = signature
  updateComposer()
}
function openPhoto(key) {
  const item = feedItems.get(key)
  if (!item) return
  const t = item.turn
  const source = t || item
  const title = t ? (t.topic || '精读画面') : item.label
  modal(title,`<img class="large" alt="${esc(title)}" src="${picture(source.imageId)}">
    <p>${stamp(item.at)} · ${esc(source.device)}</p>
    <p>${esc(t ? t.text : item.reason)}</p>
    <div class="row">${t ? btn('turn-images','全部画面',t.id,'text') : btn('detail','查看活动',item.run,'text')}
    ${t ? btn('ask-turn','追问这一轮',t.id,'text') : btn('ask-run','追问这次活动',item.run,'text')}</div>`,true)
}
function quote(item, isTurn) {
  if (!item) { close(); return toast('该记录已不可用') }
  ref = isTurn ? { turnId:item.id, title:stamp(item.at)+' · '+(item.text||item.answer||'现场互动') } :
    { run:item.id, title:stamp(item.start)+' · '+item.title }
  close()
  navigate('chat')
  setFocus(message)
}
function turnCard(t) {
  const img = t.imageId ? btn('turn-images', `<img loading="lazy" alt="本轮画面" src="${picture(t.imageId)}"><span>${t.imageCount} 张画面 ${icon('go')}</span>`,t.id,'preview') : ''
  const title = t.kind === 'say' ? '主动播报' : t.device
  return `<article class="turn"><div class="row"><small class="grow">${stamp(t.at)}　${esc(title)}</small>
    ${btn('ask-turn',icon('quote')+'追问', t.id,'text')}</div>
    ${t.kind === 'say' ? '' : '<p>'+esc(t.text || '未取得转写')+'</p>'}${img}
    <div class="reply">${avatar}<div><strong>Kairos</strong><small>${esc(playback[t.playback] || '播放状态未知')}</small>
    ${t.answer?'<p>'+esc(t.answer)+'</p>':''}</div></div></article>`
}
function grouped(items, render, at) {
  let prev
  return items.map(item => {
    const when = at(item)
    const mark = day(when) === prev ? '' : `<h3>${date(when)}</h3>`
    prev = day(when)
    return mark + render(item)
  }).join('')
}
const tabs = (items, active, action) => items.map(([id, title]) => btn(action,title,id,id===active?'selected':'')).join('')
function records() {
  feishu.clear()
  const r = run()
  if (page === 'detail' && !r) return navigate('family')
  const choose = r ? [['report','活动详情'],['turns','互动记录'],['images','画面']] :
    [['runs','活动'],['turns','互动记录'],['images','画面'],['feishu','飞书群聊']]
  if (tab === 'feishu') return feishu.show(tabs(choose, tab, 'tab'))
  main.innerHTML = `<div class="content">
    ${r ? `<div class="summary"><small>${stamp(r.start)}${r.end?' – '+clock(r.end):' · '+states[r.state]}</small>
     <h2>${duration(r.elapsedSeconds)}</h2><span>${r.turnCount} 条互动　·　${r.imageCount} 张画面</span></div>` : ''}
    <div class="tabs">${tabs(choose, tab, 'tab')}</div>
    ${tab==='images' ? `<div class="filters">${tabs([['','全部'],['interaction','互动看图'],['observation','主动观察']],kind,'kind')}</div>` :
      tab==='report' ? '' : `<div class="lookup">${icon('search')}<input type="search" placeholder="搜索活动或对话" aria-label="搜索" value="${esc(search)}">
      <input type="date" aria-label="筛选日期" value="${esc(selectedDay)}"></div>`}
    <div id="list"></div></div>`
  if (tab === 'images') return loadGallery()
  if (tab === 'report') {
    const lines = r.report?.split('\n').filter(Boolean) || []
    const topics = home.turns.filter(t=>t.run === r.id && t.topic)
    const report = home.events?.find(e=>e.run===r.id && e.kind==='report')
    $('#list').innerHTML = `<section class="report"><div class="row">${logo}<strong>${r.end?'活动总结':'活动进度'}</strong></div>
      ${report && r.report ? '<small>'+stamp(report.at)+' 生成报告</small>' : ''}
      ${lines.length ? lines.map(l=>{
        const match = topics.find(t=>l.includes(t.topic))
        return match ? btn('source',esc(l)+icon('go'),match.id,'source') : '<p>'+esc(l)+'</p>'
      }).join('') : `<p>${r.end?'暂无完整报告，可查看互动和画面。':'活动结束后会自动生成报告。'}</p>
        ${r.targetSeconds?'<p>目标时长 '+duration(r.targetSeconds)+'</p>':''}
        ${r.goals?.map(t=>'<p>'+esc(t)+'</p>').join('')||''}`}
      ${btn('ask-run',icon('chat')+' 就这次活动问 Kairos', r.id,'primary')}
      ${r.agreement ? btn('open-service',icon('bell')+' 查看主动服务'+icon('go'),r.agreement,'line') : ''}</section>
      ${services.executionHistory(r)}`
    return
  }
  $('.lookup input[type=search]').oninput = e => { search = e.target.value; listRecords() }
  $('.lookup input[type=date]').oninput = e => { selectedDay = e.target.value; listRecords() }
  listRecords()
}
function listRecords() {
  const test = (at, text) => (!selectedDay || selectedDay===day(at)) && text.toLowerCase().includes(search.trim().toLowerCase())
  const results = tab === 'runs'
    ? grouped(home.runs.filter(r=>test(r.start, r.title+' '+(r.report||''))),card,r=>r.start)
    : grouped(home.turns.filter(t=>(!runId || t.run===runId) && test(t.at, [t.text,t.answer,t.topic,t.device].join(' '))),turnCard,t=>t.at)
  $('#list').innerHTML = results || empty(search||selectedDay?'没有匹配的记录':'暂无记录')
}
async function loadGallery(append=false) {
  const params = new URLSearchParams({ limit:'36' })
  if (runId) params.set('run', runId)
  if (kind) params.set('kind', kind)
  if (selectedTurn) params.set('turnId', selectedTurn)
  if (append) params.set('before', gallery.nextBefore)
  const id = ++revision
  const list = $('#list')
  if (!append) list.innerHTML = empty('正在读取画面…')
  try {
    const result = await api('gallery?'+params)
    if (revision !== id || !list.isConnected) return
    gallery = { ...result, images: append ? gallery.images.concat(result.images) : result.images }
    list.innerHTML = (selectedTurn ? btn('all-images','当前互动 · 查看全部画面','','text') : '') +
      `<p class="hint">共 ${gallery.imageCount} 张 · 保留 ${home.days} 天</p>` +
      (gallery.images.length ? `<div class="gallery">${gallery.images.map((img,i)=>btn('view',
        `<img alt="${labels[img.kind]}" loading="lazy" src="${picture(img.id)}"><small>${stamp(img.at)}</small><span>${labels[img.kind]}</span>`,i,'tile')).join('')}</div>` : empty('暂时没有画面')) +
      (result.nextBefore ? btn('more','加载更多','','line') : '')
  } catch (e) { if(list.isConnected) list.innerHTML = btn('kind',esc(e.message)+' · 重试',kind,'line') }
}
function viewImage(i) {
  const img = gallery.images[i]
  const item = turn(img.turnId)
  const title = labels[img.kind] + ' · ' + (i+1) + ' / ' + gallery.images.length
  modal(title, `<img class="large" alt="${title}" src="${picture(img.id)}"><p>${stamp(img.at)} · ${esc(img.device)}</p>
    <div class="row">${i ? btn('view','上一张',i-1,'text') : ''}
      ${item ? btn('source','查看相关互动',item.id,'text') : img.run ? btn('detail','查看活动',img.run,'text') : ''}
      ${i+1<gallery.images.length ? btn('view','下一张',i+1,'text') : ''}</div>`,true)
}
function source(id) {
  const t = turn(id)
  if (t) modal('现场互动',turnCard(t))
}
function syncDevicePanel() {
  const form = $('#shout')
  if (!form || form.dataset.posting) return
  const h = home.health
  const ready = h.connected && h.active && !h.standalone
  const note = !h.connected ? '请先连接 ESP32。' : h.standalone ? '请在电脑工作台切回联合模式。' :
    !h.active ? '请先按一下 ESP32 上的按键，开启自主交互。' : '只播报这一次。现场正在说话时，最多等待 20 秒。'
  $('#device-note').textContent = note
  $('#device-status').textContent = status()
  $('#device-photo').textContent = home.observe && h.video ? '拍一张照片发到对话，保留 '+home.days+' 天。' : '设备未开启画面观察。'
  const input = $('#shout input')
  input.disabled = !ready
  $('#shout button').disabled = !ready || !input.value.trim()
  $('[data-act=capture]').disabled = !ready || !home.observe || !h.video
}
function devicePanel() {
  modal('现场设备', `<section>
    <div class="row"><span class="badge">${icon('device')}</span><div class="grow">
      <strong>${esc(home.device)}</strong><small id="device-status"></small></div></div>
    <p class="hint" id="device-note"></p>
    <form id="shout"><input maxlength="140" aria-label="喊话内容" placeholder="输入希望 ESP32 说的话" required>
    <button class="primary" disabled>${icon('bell')}立即喊话</button></form>
  </section>
  <section><div class="row"><div><strong>现场画面</strong>
    <small id="device-photo"></small></div>
    ${btn('capture',icon('image')+'拍一张','','capture')}</div></section>`)
  const input = $('#shout input')
  const submit = $('#shout button')
  input.oninput = syncDevicePanel
  $('#shout').onsubmit = e => {
    e.preventDefault()
    if (!submit.disabled) void deviceCommand('/喊话 ' + input.value.trim(), submit)
  }
  syncDevicePanel()
  void refreshHome()
}

async function deviceCommand(text, button) {
  if (!button.isConnected || button.disabled) return
  const form = $('#shout')
  form.dataset.posting = 'true'
  for (const el of sheet.querySelectorAll('#shout input, #shout button, .capture')) el.disabled = true
  button.textContent = '正在提交…'
  try {
    await api('chat',{ text })
    if (form.isConnected) close()
    await refreshChat(true)
  } catch {
    if (form.isConnected) close()
    if (!locked) toast('未收到确认，请先核对对话记录。')
  }
}

function settings() {
  main.innerHTML = `<div class="content">
   <section><div class="row"><span class="badge">${icon('device')}</span><div><strong>${esc(home.device)}</strong>
    <small>${status()} · ${home.observe && home.health.video ? '已允许观察' : '观察未开启'}</small></div></div>
    <p class="hint">语音按设备记录，不区分说话人。互动和主动观察的画面滚动保留 ${home.days} 天。设备待机时，按板上按键开启自主模式。</p>
    ${home.health.recordingError?'<p class="warning">最近一次画面保存失败，请检查工作台。</p>':''}
   </section>
   <section>${btn('services','主动服务与陪伴设置'+icon('go'),'','line')}</section>
   <h3>手机访问</h3>
   <section>${home.local ? home.lan ? btn('pair-code','生成手机配对码'+icon('go'),'','line')+btn('logout','断开已配对的手机','','line') :
    '<p>当前仅允许本机访问。</p>' : btn('logout','退出这台手机','','line')}
    <p class="hint">在系统浏览器菜单选择「添加到主屏幕」。如果要求重新配对，请从主屏幕打开后再输入配对码。</p></section>
   </div>`
}
function draw(serviceId='') {
  revision++
  feishu.clear()
  top()
  if (page === 'chat') drawChat(true)
  else if (page === 'settings') settings()
  else if (page === 'services') services.show(serviceId)
  else if (page === 'study') study.show(serviceId)
  else records()
}
function navigate(next, id='', mode='runs', selected='') {
  if (sheet.open) close()
  if (['settings','detail','study'].includes(next) && !['settings','detail','study'].includes(page)) {
    returnTo = { page, tab, scroll:main.scrollTop, kind, selectedDay, search }
    history.pushState({next},'')
  } else if (returnTo && !['settings','detail','study'].includes(next)) {
    returnTo = undefined
    history.back()
  }
  page=next
  tab=mode
  selectedTurn=selected
  kind=selected?'interaction':''
  runId=next==='detail'?id:''
  selectedDay=search=''
  main.scrollTop=0
  draw(next==='services'||next==='study'?id:'')
  if (next==='chat') void refreshFeed()
  if (next==='services') void study.refresh()
}
function openGroupLink() {
  if (locked || location.hash !== '#feishu') return
  history.replaceState(history.state, '', location.pathname + location.search)
  navigate('family','','feishu')
}
window.addEventListener('hashchange', openGroupLink)
window.addEventListener('popstate',()=>{
  if (locked || !returnTo) return
  ;({ page, tab, kind, selectedDay, search } = returnTo)
  const y = returnTo.scroll
  returnTo = undefined
  runId = selectedTurn = ''
  if (sheet.open) close()
  draw()
  main.scrollTop = y
  if (page==='chat') void refreshFeed()
})
let lastFetch = 0, lastChat = 0
// One visible projection per update, even when the archive responds before
// the matching study/session record. Revocations still take effect immediately.
async function refreshFeed(initial=false) {
  if (locked || page!=='chat' || feedUpdate) return
  if (initial) lastFetch=Date.now()
  const generation = revision
  const batch = Promise.all([initial ? undefined : refreshHome(), refreshChat(), study.refresh()])
  feedUpdate = batch
  try { await batch }
  finally {
    if (feedUpdate===batch) {
      feedUpdate=undefined
      if (!locked && page==='chat') drawChat(initial && generation===revision)
    }
  }
}
async function refreshChat(jump=false) {
  if (locked || chatFetching || posting) return
  chatFetching = true
  lastChat = Date.now()
  const generation = revision
  try {
    const result = await api('chat')
    if (locked || generation !== revision) return
    const changed = JSON.stringify(chat)!==JSON.stringify(result) || !!chatError || !!pending
    chat = result
    if (pending && chat.messages.some(m=>m.role==='user' && m.text===pending.text && m.at>=pending.since)) pending = undefined
    if (pending && Date.now()-pending.posted > 45000) {
      pending = undefined
      chatError = '暂未收到提交确认'
    } else chatError = ''
    if (changed && page==='chat') drawChat(jump)
  } catch(e) {
    if (!locked) {
      chatError = e.message
      if (page==='chat') drawChat()
    }
  } finally { chatFetching = false }
}
async function refreshHome() {
  if (locked || fetching) return
  fetching = true
  lastFetch = Date.now()
  if (page==='family' && tab==='feishu') void feishu.refresh()
  try {
    const data = await api('home')
    if (locked) return
    const changed = JSON.stringify(home)!==JSON.stringify(data)
    let withdrawn = false
    if (changed) {
      const visibleRuns = new Set(data.runs.map(r=>r.id))
      const visibleTurns = new Set(data.turns.map(t=>t.id))
      if (ref && (ref.run && !visibleRuns.has(ref.run) || ref.turnId && !visibleTurns.has(ref.turnId))) ref = undefined
      withdrawn = (home.observe && !data.observe) || home.runs.some(r=>!visibleRuns.has(r.id)) || home.turns.some(t=>!visibleTurns.has(t.id))
      if (withdrawn) {
        if (sheet.open && !$('#rule') && !$('.code')) close()
        gallery = undefined
      }
    }
    const newImages = home.images?.[0]?.id !== data.images?.[0]?.id || home.imageCount !== data.imageCount
    home = data
    if (!changed) return
    top()
    syncDevicePanel()
    if (page==='study' || page==='family' && tab==='feishu') return
    if (page === 'chat') drawChat(false,withdrawn)
    else if (page === 'services') {
      services.redraw()
      await services.refresh(withdrawn)
    }
    else if (page !== 'settings' && withdrawn) records()
    else if (page !== 'settings' && tab==='images' && newImages && main.scrollTop < 30) await loadGallery()
    else if (page !== 'settings' && tab!=='images' && !main.contains(document.activeElement)) {
      const pos = main.scrollTop
      records()
      main.scrollTop = pos
    }
  } catch(e) { if (!locked) toast(e.message) }
  finally { fetching=false }
}
message.oninput = () => { updateComposer(); message.rows=Math.min(4, Math.max(1,message.value.split('\n').length,Math.ceil(message.value.length/23))) }
message.onkeydown = e => {
  if (!e.isComposing && e.key==='Enter' && !e.shiftKey) { e.preventDefault(); if(!send.disabled) composer.requestSubmit() }
}
composer.onsubmit = async e => {
  e.preventDefault()
  if (send.disabled) return
  const text = message.value.trim()
  const oldRef = ref
  posting=true
  const previous = chat.messages.at(-1)
  pending = { text, since:previous ? previous.at+1 : 0, posted:Date.now() }
  ref = undefined
  message.value = ''
  message.oninput()
  drawChat(true)
  try {
    const result = await api('chat',{text, run:oldRef?.run,turnId:oldRef?.turnId})
    if (result.completed) {
      pending=undefined
      if (!locked && page==='chat') drawChat(true)
    }
    void study.refresh(true)
    chatError=''
  } catch(e) {
    pending=undefined
    if (!locked) {
      if (!message.value) { message.value=text; ref=oldRef }
      chatError=e.message
      if (page==='chat') drawChat()
    }
  } finally {
    posting=false
    updateComposer()
    if (pending || !chatError) await refreshChat()
  }
}
document.addEventListener('click', async event=>{
  const el = event.target.closest('[data-act]')
  if (!el) return
  const {act, value} = el.dataset
  try {
    if(act==='close') close()
    else if(act==='retry') await boot()
    else if(act==='chat' || act==='family' || act==='services' || act==='settings') { navigate(act); if(act!=='chat') await refreshHome() }
    else if(act==='device') devicePanel()
    else if(act==='capture') await deviceCommand('/看现场',el)
    else if(act==='snapshot') {
      const item = feedItems.get(value)
      if (item?.imageId) modal('ESP32 现场画面', `<img class="large" alt="现场画面" src="${picture(item.imageId)}">
        <p>${stamp(item.at)} · ${esc(home.device)}</p>`,true)
    }
    else if(act==='study' || act==='open-service' && value==='study') navigate('study',act==='study'?value:'')
    else if(act.startsWith('study-')) await study.handle(act,value,el)
    else if(act==='open-service') { navigate('services',value); await refreshHome() }
    else if(act==='feishu-older') await feishu.refresh(true)
    else if(act==='feishu-retry') await feishu.refresh()
    else if(act==='feishu-latest') main.scrollTop=main.scrollHeight
    else if(act==='back') history.back()
    else if(act==='detail') navigate('detail',value,'report')
    else if(act==='tab') { tab=value; selectedTurn=kind=''; records(); main.scrollTop=0 }
    else if(act==='kind' || act==='all-images') { kind=value; selectedTurn=''; records() }
    else if(act==='turn-images') {
      const id = runId || turn(value)?.run
      navigate(id?'detail':'family',id,'images',value)
    }
    else if(act==='bundle') {
      const group = feedItems.get(value)
      if (group) modal(group.device+' 与 Kairos 的聊天记录',group.turns.map(turnCard).join(''))
    }
    else if(act==='photo') openPhoto(value)
    else if(act==='latest') {main.scrollTop = main.scrollHeight; latestButton.hidden = true}
    else if(act==='more') await loadGallery(true)
    else if(act==='view') viewImage(Number(value))
    else if(act==='source') source(value)
    else if(act==='ask-turn') quote(turn(value),true)
    else if(act==='ask-run') quote(home.runs.find(r=>r.id===value),false)
    else if(act==='unref') { ref=undefined; updateComposer() }
    else if(act==='idea') { message.value=value; message.oninput(); setFocus(message) }
    else if(act==='reload-chat') {pending=undefined; await refreshChat(true)}
    else if(act==='pair-code') {
      const p = await api('code',{})
      modal('连接手机', `<p>同一 Wi-Fi 下，用手机浏览器打开</p><strong class="url">${esc(p.url)}</strong>
        <p class="code">${esc(p.code)}</p><p>5 分钟内有效，仅可使用一次。</p>
        <p class="hint">测试入口使用自签证书。请核对地址和证书指纹，若不匹配请停止连接。</p><small class="hash">${esc(p.fingerprint)}</small>`)
    } else if(act==='logout') {
      await api('logout',{})
      if (home.local) toast('已断开手机并撤销配对码')
      else lock('')
    } else await services.handle(act,value,el)
  } catch (e) { if (sheet.open) close(); toast(e.message) }
})
function stopStream() {
  stream?.close()
  stream = undefined
  clearTimeout(updateTimer)
  updateTimer = undefined
}
function startStream() {
  if (stream || document.hidden || locked || !window.EventSource) return
  stream = new EventSource('/api/changes')
  stream.onmessage = () => {
    if (updateTimer || document.hidden || locked) return
    updateTimer = setTimeout(()=>{
      updateTimer = undefined
      if (document.hidden || locked) return
      if (page === 'chat') return void refreshFeed()
      void refreshHome()
      if (page === 'services') void study.refresh()
      if (page === 'services') void services.refresh(true)
    }, Math.max(80,2000 - (Date.now()-Math.max(lastFetch,page==='chat'?lastChat:0))))
  }
}
setInterval(() => {
  if (document.hidden || locked) return
  if (page==='chat') {
    if (Date.now()-lastFetch > 8000) void refreshFeed()
    else if ((chat.busy || pending) && Date.now()-lastChat > 950) void refreshChat()
    return
  }
  if (page==='study') void study.refresh()
  if (page==='services') void services.refresh()
  if (Date.now()-lastFetch > 8000) void refreshHome()
}, 1000)
function resume() {
  if (locked || document.hidden) return
  startStream()
  if (page==='chat') return void refreshFeed()
  void study.refresh()
  void refreshHome()
  void refreshChat()
  if (page==='services') void services.refresh(true)
}
window.addEventListener('pagehide',stopStream)
window.addEventListener('pageshow',resume)
document.addEventListener('visibilitychange',()=>document.hidden?stopStream():resume())
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(()=>{})
void boot()
