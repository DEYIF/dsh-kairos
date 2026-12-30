const fields = {
  persona: {
    title:'Kairos 人设', name:'sparkle', hint:'用几句话描述你希望 Kairos 扮演的角色和说话风格。清空保存即可恢复默认。',
    options:[['温暖陪伴','像亲切的家人，说话自然温和。留意细小进步，给出具体的肯定。'],
      ['沉稳简洁','像一位冷静可靠的伙伴，先说重点，少用感叹词，不催促。'],
      ['启发引导','像一位耐心的引导者，先听思路，用小问题引导对方自己发现答案。']],
  },
  preference: {
    title:'交流偏好', name:'chat', hint:'写下称呼、解释方式或提醒时的措辞。清空保存即可恢复默认。',
    options:[['先听再答','先听对方讲完思路，再给一个提示，不要一开始就给答案。'],
      ['简短回应','优先用一两句话回答。需要更多细节时，先问对方想了解哪一部分。'],
      ['温和提醒','提醒时先说观察到的情况，给一个具体建议，避免评价和责备。']],
  },
  preview: {
    title:'新建约定', hint:'写清开始条件、时长或需要留意的事情。先预览，确认后生效。',
    options:[['学习陪伴','每次我说开始学习时，计时 30 分钟。发现我在玩手机就提醒我放下手机。'],
      ['阅读计时','每次我说开始阅读时，帮我计时 20 分钟。'],
      ['乐器练习','每次我说开始练琴时，帮我计时 15 分钟。']],
  },
}

// A service is identified by the agreement, never its display name. A run
// snapshots the terms in force at that time, independent of the next version.
export function serviceCards(data, home) {
  const cards = new Map()
  const byRun = new Map()
  function ensure(key) {
    if (!cards.has(key)) cards.set(key,{ key, runs:[], services:[] })
    return cards.get(key)
  }
  for (const rule of data.agreements) ensure(rule.id).rule = rule
  for (const run of home.runs) {
    const card = ensure(run.agreement || 'run-'+run.id)
    card.runs.push(run)
    byRun.set(run.id,card)
  }
  for (const s of data.services) {
    const card = s.runId ? byRun.get(s.runId) : cards.get(s.agreementId)
    if (card) card.services.push(s)
  }
  for (const c of cards.values()) {
    c.runs.sort((a,b)=>b.start-a.start)
    c.live = c.runs.find(r=>!r.end)
    c.queue = c.services.filter(s=>s.kind==='queued')
    c.current = c.services.find(s=>s.kind==='active')
    c.historyOnly = !c.live && !c.rule && !c.queue.length
    c.priority = c.live || c.queue.length ? 0 : c.rule ? 1 : 2
  }
  return [...cards.values()].sort((a,b)=>a.priority-b.priority || (b.runs[0]?.start||0)-(a.runs[0]?.start||0))
}

export function serviceSnapshot(card, data) {
  const run = card.live || card.runs[0]
  return data.runContexts?.[run.id] || {
    title:run.title, clock:run.clock, seconds:run.targetSeconds, requirements:(run.goals||[]).map(label=>({label})),
  }
}

// Only explicitly linked formation evidence belongs above a service.
// Starting an existing agreement is an execution, never a premise.
export function serviceClues(card, data, home) {
  const linked = data.cluesByAgreement?.[card.key] || card.rule?.context || []
  const items = linked.filter(c=>['created','edited','premise'].includes(c.kind))
  const group = items.filter(c=>c.channel==='feishu' && !c.source && c.text)
  if (group.length || card.rule?.group) return group
  return items.flatMap(c=>{
    if (c.source==='feishu' && c.channel==='feishu' && c.text) return [c]
    if (c.channel==='home' && c.text) return [c]
    if (c.runId && !home.runs?.some(r=>r.id===c.runId)) return []
    if (c.source==='observation') return home.observe && c.eventId && home.events?.some(e=>
      e.kind==='observation' && e.id===c.eventId && e.run===c.runId && e.device===home.device) ? [c] : []
    if (c.source==='report' || c.source==='run') return c.runId && c.text ? [c] : []
    if (c.source==='say') return c.text && home.events?.some(e=>
      e.kind==='say' && e.turnId===c.turnId && e.device===home.device && e.at===c.at) ? [c] : []
    if (c.channel!=='voice') return []
    const t = home.turns.find(t=>t.id===c.turnId && t.kind==='voice' && t.device===home.device)
    return t && (t.text || t.answer) ? [{...c,text:t.text || t.answer}] : []
  })
}

export function clueSource(item) {
  if (item.channel==='feishu') return { author:item.nickname || '群昵称未知', channel:'飞书群聊' }
  if (item.source==='parent') return { author:'家长 · APP', channel:'家长的 APP 原话' }
  if (item.source==='service') return { author:'已有约定', channel:'主动服务' }
  if (item.source==='run') return { author:'活动记录', channel:'活动记录' }
  if (item.source==='report') return { author:'活动报告', channel:'活动报告' }
  if (item.source==='observation') return { author:item.uncertain?'待核实的观察':'现场观察', channel:'观察记录' }
  if (item.source==='say') return { author:'Kairos 播报', channel:'现场播报' }
  if (item.channel!=='home') return { author:'现场语音', channel:'现场语音' }
  if (item.homeIntent==='request') return { author:'家长 · APP', channel:'家长的 APP 原话' }
  if (item.homeIntent==='discovery') return { author:'Kairos', channel:'Kairos 主动发现', discovery:true }
  return { author:'手机设置', channel:'手机确认的设置' }
}

export function executionFacts(run, home) {
  const events = (home.events || []).filter(e=>e.run===run.id && e.device===home.device && ['say','observation'].includes(e.kind))
  const turns = home.turns.filter(t=>t.run===run.id && t.device===home.device && t.kind==='voice' && (t.text||t.answer||t.imageId))
  const list = [...events,...turns].sort((a,b)=>a.at-b.at)
  return { list, observations:events.filter(e=>e.kind==='observation').length,
    played:events.filter(e=>e.text && e.playback==='played').length, turns:turns.length }
}

export function createServices({ api, main, esc, btn, icon, duration, stamp, modal, close, sheet, focus, toast, getHome, getStudy, picture, playback }) {
  const $ = s => sheet.querySelector(s)
  let data, draft, generation = 0, nextPoll = 0
  const expandedServices = new Set(), expandedRuns = new Set()
  const allFacts = new Set(), allRuns = new Set()
  let followFrame
  function clear() {
    generation++
    draft = data = undefined
    nextPoll = 0
    cancelAnimationFrame(followFrame)
    expandedServices.clear()
    expandedRuns.clear()
    allRuns.clear()
    allFacts.clear()
  }
  const clockLabel = r => (r.clock === 'observed' ? '有效计时 ' : '计时 ') + duration(r.seconds)
  const badge = name => `<span class="badge">${icon(name)}</span>`
  function profiles() {
    return ['persona','preference'].map(key=>{
      const f = fields[key]
      const hint = data[key] || (key==='persona' ? data.defaultPersona : '跟随默认风格，可设置称呼和回应方式')
      return btn('profile',`${badge(f.name)}<span class="grow"><strong>${f.title}</strong>
        <small>${esc(hint)}</small></span>${icon('go')}`,key,'service-link')
    }).join('')
  }

  const clueNames = { created:'提出要求', edited:'补充要求', premise:'参考线索' }
  const clueTypes = { created:'提出', edited:'修改', premise:'前提' }
  const cardsNow = () => serviceCards(data,getHome())
  function clues(items) {
    const channels = new Set()
    const nodes = items.map((item,i)=>{
      const { author:caption, channel, discovery } = clueSource(item)
      channels.add(channel)
      const direct = item.channel==='voice' && (!item.source || item.source==='voice')
      const content = `<span class="leaf-author"><i>${esc(Array.from(caption)[0])}</i><b>${esc(caption)}</b>${icon('go')}</span>
        <span class="leaf-body">${esc(item.excerpt || item.text)}</span>
        <small><b>${discovery?'发现':clueTypes[item.kind]}</b>${stamp(item.at)}</small>`
      return `<div class="clue-branch">${btn(direct?'source':'show-clue',content,direct?item.turnId:i,'clue-node')}</div>`
    })
    const source = channels.size===1 ? [...channels][0] : '服务由来'
    const heading = items.length ? source+' · '+items.length+' 条线索' : '暂无可回看的形成线索'
    const partial = items[0]?.channel==='feishu' && !items[0].source && !items.some(c=>c.kind==='created')
    return `<div class="map-clues"><div class="map-label">${icon('chat')}${heading}</div>
      ${partial?'<p class="clue-gap">最初的约定不在可见范围内，以下是后续修改。</p>':''}
      ${nodes.length?`<div class="leaf-grid">${nodes.join('')}</div>`:''}</div>`
  }
  function showClue(el,index) {
    const card = cardsNow().find(c=>c.key===el.closest('.service-map').dataset.key)
    const item = card && serviceClues(card,data,getHome())[Number(index)]
    if (!item) return toast('这条线索已不可用')
    const { author, channel, discovery } = clueSource(item)
    const link = item.source==='observation' ? btn('service-observation','查看当时的画面与记录',item.eventId,'primary')
      : item.source==='service' && item.agreementId ? btn('open-service','回看相关服务',item.agreementId,'primary')
      : item.runId ? btn('detail',item.source==='report'?'查看完整报告':'回看这次活动',item.runId,'primary') : ''
    const receipt = item.playback ? '<small>'+esc(playback[item.playback] || '未确认播放')+'</small>' : ''
    modal(channel,`<section class="clue-original"><strong>${esc(author)}</strong>
      <small>${stamp(item.at)} · ${discovery?'主动发现':clueNames[item.kind]}</small><p>${esc(item.text)}</p>${receipt}</section>${link}
      ${item.excerpt && item.excerpt!==item.text?`<h3>Kairos 引用的片段</h3><p>${esc(item.excerpt)}</p>`:''}`)
  }
  function serviceNode(card, clueCount) {
    const rule = card.rule
    const spec = rule || serviceSnapshot(card,data)
    const status = card.live ? (rule?'进行中':'本次活动中') : rule ? '待触发' : '历史服务'
    const facts = [spec.seconds?clockLabel(spec):'',...(spec.requirements||[]).map(g=>g.label+(g.notify===false?'（只记录）':''))]
    const conditions = card.services.filter(s=>s.purpose==='cheer')
    const notices = [...card.queue,...conditions].map(s=>`<small>${icon('bell')}${esc(s.title)} · ${esc(s.detail)}</small>`).join('')
    const reading = card.current ? `<small>${esc(card.current.detail)}${card.current.at?' · 预计 '+stamp(card.current.at)+' 达标':''}</small>` : ''
    const key = esc(card.key)
    const button = `<div class="service-center">
      <button type="button" class="service-core" data-act="toggle-service" data-value="${key}"
        aria-expanded="false" aria-controls="clues-${key} history-${key}">
        <span class="core-heading">${icon('sparkle')}<strong>${esc(spec.title)}</strong></span>
        <span class="core-facts">${rule && card.live?'下次 · ':''}${esc(facts.join(' · ') || spec.startWhen || '查看这项服务的安排')}</span>
        <span class="core-start"><i></i>${status}${rule?.startWhen?' · '+esc(rule.startWhen):''}</span>
        <span class="core-summary">
          <span>${icon('chat')}${clueCount} 条线索</span><span>${icon('history')}${card.runs.length} 次执行</span>
          <span class="fold-action"><span>展开</span>${icon('go')}</span>
        </span>
      </button>
      ${btn(rule?'edit-rule':'copy-service',icon(rule?'gear':'plus')+(rule?'改预设':'参考新建'),card.key,'edit-mark')}
    </div>`
    return button + (notices||reading?`<div class="service-notices">${reading}${notices}</div>`:'')
  }
  function factNode(item) {
    const voice = item.kind==='voice'
    const seen = item.kind==='observation'
    const label = seen ? item.label : voice ? (item.topic?'现场提问':'现场对话') : '现场播报'
    const text = seen ? item.text || item.reason : voice ? item.answer || item.text : item.text
    const photo = item.imageId ? `<img loading="lazy" alt="相关画面" src="${picture(item.imageId)}">` : ''
    const receipt = playback[item.playback]
    const status = receipt ? ' · '+receipt : seen ? ' · 已记录' : ''
    return btn(seen?'service-observation':'source',`${photo}<span class="grow">
      <strong>${esc(label)}</strong><small>${stamp(item.at)}${esc(status)}</small>
      ${text?`<span class="fact-copy">${esc(text)}</span>`:''}</span>${icon('go')}`,seen||voice?item.id:item.turnId,'moment')
  }
  function executionHistory(run) {
    const { list } = executionFacts(run,getHome())
    if (!list.length) return ''
    return `<section class="service-map"><strong>现场动态 · ${list.length} 条</strong>
      <div class="execution-body">${list.map(factNode).join('')}</div></section>`
  }
  function execution(run) {
    const { list, observations, played, turns } = executionFacts(run,getHome())
    const isOpen = expandedRuns.has(run.id)
    const count = [observations?observations+' 次观察事件':'',played?played+' 条播报已播完':'',turns?turns+' 轮对话':''].filter(Boolean)
    const status = run.end ? (run.report?'报告已生成':'已结束') : run.state==='paused'?'已暂停':'进行中'
    const result = count.join(' · ') || status
    let branch = ''
    if (isOpen) {
      const details = btn('detail',icon('activity')+(run.report?'查看本次报告':'查看活动详情')+icon('go'),run.id,'run-result')
      const more = list.length>5 && !allFacts.has(run.id)
      const items = (more?list.slice(0,5):list).map(factNode).join('')
      const extra = more ? btn('all-facts','再看 '+(list.length-5)+' 条记录',run.id,'text') : ''
      const target = run.targetSeconds ? '目标 '+duration(run.targetSeconds)+' · ' : ''
      branch = `<div class="execution-body"><small>${target}${esc(status)}</small>
        ${items}${extra}${details}</div>`
    }
    return `<div class="execution"><button type="button" class="execution-title" data-act="toggle-execution" data-value="${esc(run.id)}" aria-expanded="${isOpen}">
        <span class="grow"><strong>${stamp(run.start)} · ${duration(run.elapsedSeconds)}</strong>
        <small>${esc(result)}</small></span>${icon('go')}</button>${branch}</div>`
  }
  function historyTree(card) {
    const count = card.runs.length
    const more = count>3 && !allRuns.has(card.key)
    const rows = more ? card.runs.slice(0,3) : card.runs
    return `<div class="map-history"><div class="map-label">${icon('history')}执行记录 · ${count} 次</div>
      ${count ? `<div class="history-branches">${rows.map(execution).join('')}
        ${more?btn('all-runs','查看其余 '+(count-3)+' 次执行',card.key,'text'):''}</div>` :
        '<small class="no-runs">还没有执行记录</small>'}</div>`
  }
  function tile(card) {
    const items = serviceClues(card,data,getHome())
    const key = esc(card.key)
    return `<article class="service-map" data-key="${key}">
      <div id="clues-${key}" class="service-fold" inert><div>${clues(items)}</div></div>
      ${serviceNode(card,items.length)}
      <div id="history-${key}" class="service-fold" inert><div>${historyTree(card)}</div></div>
    </article>`
  }
  function setExpanded(button, open) {
    button.setAttribute('aria-expanded',String(open))
    button.querySelector('.fold-action span').textContent = open ? '收起' : '展开'
    for (const fold of button.closest('.service-map').querySelectorAll('.service-fold')) {
      fold.toggleAttribute('inert',!open)
    }
  }
  function toggleService(button, key) {
    const open = !expandedServices.has(key)
    if (open) expandedServices.add(key)
    else expandedServices.delete(key)
    setExpanded(button,open)
    // A tall set of clues can push the tapped card out of the viewport.
    // Follow only while the upper branch changes height, leaving room on both sides.
    const branch = button.closest('.service-map').querySelector('.service-fold')
    cancelAnimationFrame(followFrame)
    function keepVisible() {
      if (!button.isConnected) return
      const bounds = main.getBoundingClientRect(), rect = button.getBoundingClientRect()
      const gap = Math.min(112,Math.max(0,(bounds.height-rect.height)/2))
      if (rect.bottom > bounds.bottom-gap) main.scrollTop += rect.bottom-bounds.bottom+gap
      else if (rect.top < bounds.top+gap) main.scrollTop -= bounds.top+gap-rect.top
      if (branch.getAnimations().length) followFrame = requestAnimationFrame(keepVisible)
    }
    keepVisible()
  }
  function render(box) {
    const cards = cardsNow()
    const study = getStudy?.()
    const companion = study?.installed ? `<section class="service-map study-card" data-key="study"><div class="service-center">
      ${btn('study',`<span class="core-heading">${icon('book')}<strong>家庭伴学</strong></span>
        <span class="core-facts">写作业时我来陪他。坐到桌前我就开始，遇到难题陪他一步步想。</span>
        <span class="core-facts">手机 · 坐姿 · 停笔关怀 · 主动陪伴 · 个人提醒 · 错题本</span>
        <span class="core-start"><i></i>${esc(study.status)}${study.live?' · '+duration(Math.floor(study.elapsed/1000)):''}</span>
        <span class="core-summary"><span>${icon('chat')}${study.clues.length} 条线索</span><span>${icon('history')}${study.runs.length} 场</span>
        <span class="fold-action">查看详情${icon('go')}</span></span>`,'','service-core')}
      </div></section>`:''
    const html = `<section class="service-list">${profiles()}</section>
      <div class="service-heading"><h2>我的服务</h2>${btn('new-rule',icon('plus')+'新建服务','','text')}</div>
      ${companion}${cards.map(tile).join('')}
      ${cards.length||companion?'':`<section class="no-service">${badge('bell')}<strong>让 Kairos 记住一件事</strong>
        <p>设置开始条件、计时或提醒。之后可以在这里查看每项服务的由来和执行记录。</p>
        ${btn('new-rule','从预设创建服务','','primary')}</section>`}`
    if (box.markup===html) return
    const active = box.contains(document.activeElement) ? document.activeElement : null
    const anchor = [...box.querySelectorAll('.service-map')].find(a=>a.getBoundingClientRect().bottom>main.getBoundingClientRect().top)
    const top = anchor?.getBoundingClientRect().top
    box.innerHTML=html
    box.markup=html
    for (const button of box.querySelectorAll('.service-core')) {
      if (expandedServices.has(button.dataset.value)) setExpanded(button,true)
    }
    const current = [...box.querySelectorAll('.service-map')].find(n=>n.dataset.key===anchor?.dataset.key)
    if (current) main.scrollTop += current.getBoundingClientRect().top - top
    if (active) {
      const key = active.closest('.service-map')?.dataset.key
      const button = [...box.querySelectorAll('button')].find(b=>b.dataset.act===active.dataset.act &&
        b.dataset.value===active.dataset.value && b.closest('.service-map')?.dataset.key===key)
      if (button) focus(button)
    }
  }
  function redraw() {
    const box = main.querySelector('#services')
    if (box && !box.targetService && data) render(box)
  }
  async function refresh(force = false) {
    const box = main.querySelector('#services')
    if (!box || (!force && (sheet.open || Date.now()<nextPoll))) return
    const id = ++generation
    nextPoll = Date.now()+8000
    try {
      const next = await api('agreements')
      if (id !== generation || !box.isConnected) return
      data = next
      // Resolve a chat link once against fresh authorized services. Subsequent
      // polling must respect the reader's scroll position and manual collapse.
      const target = box.targetService
      if (target) expandedServices.add(target)
      render(box)
      if (target) {
        box.targetService = ''
        const button = [...box.querySelectorAll('.service-core')].find(b=>b.dataset.value===target)
        if (!button) {
          expandedServices.delete(target)
          return toast('这项服务已停用或暂时无法查看')
        }
        button.scrollIntoView({ block:'center' })
        focus(button)
      }
    } catch(e) {
      if (id === generation && box.isConnected) {
        box.markup = ''
        box.innerHTML = btn('refresh-services',esc(e.message)+' · 重试','','line')
      }
    }
  }
  function show(serviceId='') {
    main.innerHTML = '<div class="content" id="services"><div class="blank">正在查看服务安排…</div></div>'
    main.querySelector('#services').targetService = serviceId
    redraw()
    void refresh(true)
  }
  function observation(id) {
    const e = getHome().events.find(e=>e.kind==='observation' && e.id===id)
    if (!e) return toast('该观察已不可用')
    const image = e.imageId ? `<img class="large" alt="观察画面" src="${picture(e.imageId)}">` : ''
    modal(e.label,`${image}<small>${stamp(e.at)} · ${esc(e.device)}</small>
      <p>${esc(e.reason||'已记录该观察，未留存详细说明。')}</p>
      ${e.text ? `<p>${esc(e.text)}</p><small>${esc(playback[e.playback]||'未确认播放')}</small>` : ''}
      ${btn('detail','查看本次活动',e.run,'primary')}`)
  }
  function editor(state) {
    draft = state
    const { action, target, text, suggestion } = state
    const cfg = fields[action]
    const options = target?.requirements.length ? [
      ['仅记录','所有观察项都只做记录，不出声提醒。'],
      ['温和提醒','保留观察条件，把提醒语改得温和、简短。'],
    ] : cfg?.options || []
    const preset = options.map(([name,value])=>btn('preset',esc(name),value,'idea')).join('')
    const prior = target ? `<section class="rule-details"><strong>${esc(target.title)}</strong>
      <small>${esc(target.startWhen)} · ${target.seconds?clockLabel(target):'不计时'}</small>
      ${target.requirements.map(g=>`<p>${esc(g.label)} · ${esc(g.condition)}
      <small>${g.thresholdSeconds?'持续 '+duration(g.thresholdSeconds)+' · ':''}${g.notify?'提醒「'+esc(g.reminder)+'」':'仅记录'}</small></p>`).join('')}</section>
      ${target.group?'<p class="group-policy">仅调整本设备下次执行的预设。原群消息、报告接收人和当前活动不变。</p>':''}
      <label class="minutes">目标时长<input type="number" min="0" max="1440" step="any" inputmode="decimal" id="minutes" value="${esc(state.minutes)}">分钟</label>
      <p class="hint">可单独改时长，或写下其他修改。仅影响下次活动。</p>` : ''
    const choices = suggestion ? `<div class="tabs">${[['preview','活动约定'],['preference','交流偏好'],['persona','人设']].map(([a,title])=>
      btn('suggestion',title,a,action===a?'selected':'')).join('')}</div>` : ''
    const profile = action === 'persona' || action === 'preference'
    modal(target?'修改服务预设':state.copy?'参考记录新建服务':suggestion?'确认建议':cfg.title,`${choices}${prior}
      ${cfg?`<p class="hint">${state.long?'原设置较长，草稿仅保留标题和目标时长。请补充触发条件和提醒要求。':
        state.copy?'草稿根据可见记录生成。请核对开始条件和提醒内容，确认后才会创建自己的约定。':cfg.hint}</p>`:''}
      ${preset ? `<div class="presets">${preset}</div>` : ''}
      <textarea id="rule" rows="${target?3:5}" maxlength="${action==='persona'?800:500}" aria-label="要求"
        placeholder="${target?'例如，改为只记录，不出声提醒。':esc(action==='persona'?data?.defaultPersona:cfg.options[0][1])}">${esc(text)}</textarea>
      ${profile ? `<div class="row"><small>现场语音会在联合模式空闲时更新。</small>${btn('reset-style','恢复默认','','text')}</div>`:''}
      ${btn('rule-submit',profile?'保存'+(action==='persona'?'人设':'偏好'):'预览约定','','primary')}
      ${target && !target.group ? btn('disable-rule','停用这条约定','','stop-rule') : ''}<p id="rule-error" role="alert"></p>`)
  }
  async function save(button, act, value) {
    const action = act === 'confirm' ? 'confirm' : act === 'disable-rule' ? 'disable' : draft.action
    const target = draft.target
    const body = { action }
    const original = button.textContent
    try {
      if (action === 'confirm') body.id = value
      else {
        draft.text = $('#rule').value.trim()
        if (action !== 'disable') body.text = draft.text
        if (target) {
          body.target = target.id
          body.revision = target.revision
          draft.minutes = $('#minutes').value
          if (action === 'edit') {
            const seconds = Math.round(Number(draft.minutes)*60)
            if (!draft.minutes || !Number.isFinite(seconds) || seconds < 0 || seconds > 86400) throw new Error('请填写 0 到 1440 之间的分钟数')
            if (seconds !== target.seconds) body.seconds = seconds
            if (body.seconds === undefined && !body.text) throw new Error('请修改时长或填写修改要求')
          }
        }
        if (action === 'preview' && !body.text) return focus($('#rule'))
      }
      sheet.querySelectorAll('button:not([data-act=close]),textarea,input').forEach(n=>{ n.disabled=true })
      button.textContent = '正在处理…'
      const result = await api('agreements',body)
      if (draft?.copy && result.prior) throw new Error('这次预览会修改已有约定，请换一个名称重新预览。')
      if (!result.ok) throw new Error(result.summary || '请检查约定内容')
      if (['confirm','persona','preference'].includes(action)) {
        if (button.isConnected) {
          close()
          toast(result.summary || '已保存')
        }
        await refresh(true)
        return
      }
      if (!button.isConnected) return
      const disabling = action === 'disable'
      modal(disabling?'确认停用':'确认今后的约定', `<h2>${disabling?'':result.prior?'修改':'新建'}「${esc(result.title)}」</h2>
        <p>${esc(result.startWhen)}${result.seconds?' · '+clockLabel(result):''}</p>
        ${disabling ? '' : result.goals.map(g=>`<p>${esc(g.label)}${g.condition?' · '+esc(g.condition):''}<small>${g.thresholdSeconds?'持续 '+duration(g.thresholdSeconds)+' · ':''}${g.reminder?'提醒「'+esc(g.reminder)+'」':'仅记录'}</small></p>`).join('')}
        <p class="hint">${disabling?'停用后不再自动开始这项活动。':'下次开始生效。'}正在进行的活动保持原样。</p>
        ${btn('confirm',disabling?'确认停用':'确认保存',result.id,'primary')}${btn('back-rule','返回修改','','line')}<p id="rule-error" role="alert"></p>`)
    } catch(e) {
      if (!button.isConnected) return
      $('#rule-error').textContent = e.message
      sheet.querySelectorAll('button,textarea,input').forEach(n=>{ n.disabled=false })
      button.textContent = original
    }
  }
  function handle(act, value, el) {
    if (act==='toggle-service') return toggleService(el,value)
    if (act==='toggle-execution') {
      if (expandedRuns.has(value)) expandedRuns.delete(value)
      else expandedRuns.add(value)
      return redraw()
    }
    if (act==='all-facts') { allFacts.add(value); return redraw() }
    if (act==='all-runs') { allRuns.add(value); return redraw() }
    if (act==='show-clue') return showClue(el,value)
    if (act==='service-observation') return observation(value)
    if (act==='copy-service') {
      const card = cardsNow().find(c=>c.key===value)
      if (!card || card.rule) return
      const spec = serviceSnapshot(card,data)
      const name = spec.originKind==='device' ? spec.title : '我的'+spec.title
      const start = spec.startWhen || '我说“开始'+name+'”'
      const text = '新建「'+name+'」。开始条件为「'+start+'」。' +
        (spec.seconds?'目标'+duration(spec.seconds)+'。':'')+
        (spec.clock==='observed'?'只计入'+(spec.activity||'实际活动')+'的时间。':'') +
        spec.requirements.map(g=>'留意'+(g.condition||g.label)+(g.thresholdSeconds?'，持续 '+duration(g.thresholdSeconds)+' 后':'')+
          (g.notify===false?'，只记录':g.reminder?'，提醒「'+g.reminder+'」':g.notify?'，请提醒我':'')+'。').join('')
      const brief = '新建「'+name+'」。'+(spec.seconds?'目标 '+duration(spec.seconds)+'。':'')
      return editor({action:'preview',copy:true,text:text.length<=500?text:brief,long:text.length>500})
    }
    if (act === 'refresh-services') return refresh(true)
    if (act === 'profile') editor({action:value, text:data[value]})
    if (act === 'new-rule' || act === 'proposal') editor({action:'preview',text:value,suggestion:act==='proposal'})
    if (act === 'suggestion') editor({...draft,action:value,text:$('#rule').value})
    if (act === 'edit-rule') {
      const target = data.agreements.find(a=>a.id === value)
      if (!target) return refresh(true)
      editor({action:'edit',target,text:'',minutes:Number((target.seconds/60).toFixed(3))})
    }
    if (act === 'back-rule') editor(draft)
    if (act === 'preset' || act === 'reset-style') {
      $('#rule').value = value
      if (act === 'preset') focus($('#rule'))
    }
    if (['rule-submit','disable-rule','confirm'].includes(act)) return save(el,act,value)
  }
  return { show, refresh, redraw, handle, clear, executionHistory }
}
