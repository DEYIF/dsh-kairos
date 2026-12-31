// Keep the owner's read-only group history out of the assistant chat and its composer.
export function createFeishu({ api, main, esc, btn, icon, date, day, clock, empty, markup, nearEnd }) {
  let current
  const clear = () => { current = undefined }
  main.addEventListener('scroll', () => {
    if (current && nearEnd()) current.latest.hidden = true
  })

  function show(tabs) {
    main.innerHTML = `<div class="content feishu">
      <div class="feishu-head">
        <div class="tabs">${tabs}</div>
        <label hidden class="feishu-select">${icon('chat')}
          <select id="feishu-group" aria-label="飞书授权群"></select>${icon('go')}
        </label>
        <div class="row"><small></small>${btn('feishu-latest','最新消息 ↓','','text')}</div>
      </div>
      <div class="feishu-log" aria-label="群聊记录"></div>
    </div>`
    const head = main.querySelector('.feishu-head')
    const select = head.querySelector('select')
    const latest = head.querySelector('button[data-act=feishu-latest]')
    const list = main.querySelector('.feishu-log')
    function open(group) {
      // Switching groups also invalidates any older pending response.
      current = { head, select, list, latest, group, messages: [] }
      latest.hidden = true
      head.querySelector('small').textContent = ''
      markup(list, empty('正在读取群聊…'))
      main.scrollTop = 0
      void refresh()
    }
    select.onchange = () => open(select.value)
    open()
  }

  function message(m) {
    const name = m.sender || '群成员'
    return `<article class="feishu-message" data-key="${esc(m.id)}">
      <span aria-hidden="true">${esc(Array.from(name)[0])}</span>
      <div class="grow"><div class="row"><strong>${esc(name)}</strong><time>${clock(m.at)}</time></div>
      <p dir="auto">${esc(m.text)}</p></div></article>`
  }

  function render(view, data, older) {
    const { head, select, list, latest } = view
    const selected = data.groups.find(g => g.id === data.group)
    const changed = view.group !== data.group
    const follow = changed || !view.messages.length || !older && nearEnd()
    const edge = head.getBoundingClientRect().bottom
    const visible = !follow && [...list.querySelectorAll('article')].find(n => n.getBoundingClientRect().bottom > edge)
    const offset = visible && visible.getBoundingClientRect().top
    const last = view.messages.at(-1)?.id
    markup(select, data.groups.map(g => `<option value="${esc(g.id)}">${esc(g.name)} · ${esc(g.count)} 条</option>`).join(''))
    select.parentElement.hidden = !selected
    if (selected) select.value = selected.id
    head.querySelector('small').textContent = `只读 · 仅含近 ${data.days} 天收到的群文字消息`

    // A refresh replaces the latest page. Retain older rows only when that page
    // overlaps them, so a burst during sleep never leaves a silent gap.
    const rows = data.messages
    const kept = changed ? [] : view.messages.filter(m => m.at >= data.since)
    const overlap = data.nextBefore && rows.length ? kept.findIndex(m => m.id === rows[0].id) : -1
    if (older && !changed) {
      const ids = new Set(kept.map(m => m.id))
      view.messages = [...rows.filter(m => !ids.has(m.id)), ...kept]
    } else view.messages = overlap > 0 ? [...kept.slice(0, overlap), ...rows] : rows
    if (changed || older || overlap <= 0) view.before = data.nextBefore
    view.group = data.group
    let previous
    const html = view.messages.map(m => {
      const mark = day(m.at) === previous ? '' : `<div class="date">${date(m.at)}</div>`
      previous = day(m.at)
      return mark + message(m)
    }).join('')
    markup(list, (view.before ? btn('feishu-older','查看更早消息','','text') : '') +
      (html || empty(selected ? '这个群暂时没有收到文字消息' : '还没有授权飞书群')))
    if (follow) main.scrollTop = main.scrollHeight
    else if (visible) {
      const next = [...list.querySelectorAll('article')].find(n => n.dataset.key === visible.dataset.key)
      if (next) main.scrollTop += next.getBoundingClientRect().top - offset
    }
    if (nearEnd()) latest.hidden = true
    else if (!older && last !== view.messages.at(-1)?.id) latest.hidden = false
  }

  async function refresh(older = false) {
    const view = current
    if (!view || view.busy || older && !view.before) return
    view.busy = true
    const more = view.list.querySelector('[data-act=feishu-older]')
    if (older && more) {
      more.disabled = true
      more.textContent = '正在读取…'
    }
    const params = new URLSearchParams()
    if (view.group) params.set('group', view.group)
    if (older) params.set('before', view.before)
    try {
      const query = params.toString()
      const result = await api('feishu' + (query ? '?' + query : ''))
      if (view === current) render(view, result, older)
    } catch (error) {
      if (view !== current) return
      view.group = view.before = undefined
      view.messages = []
      view.latest.hidden = true
      markup(view.select, '')
      view.select.parentElement.hidden = true
      view.head.querySelector('small').textContent = ''
      markup(view.list, btn('feishu-retry',esc(error.message)+' · 重试','','line'))
    } finally {
      if (older && more?.isConnected) {
        more.disabled = false
        more.textContent = '查看更早消息'
      }
      view.busy = false
    }
  }
  return { show, refresh, clear }
}
