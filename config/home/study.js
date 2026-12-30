const groups = [
  ['入座与离座', [
    ['自动开场与坐稳','autoStart','seat'],['离座暂停','autoPause','leave'],['离座起自动小结','autoEnd','end'],['看不清提示','','unclear'],
  ]],
  ['观察与提醒', [
    ['操作手机','phone','phoneSeconds'],['明显趴低','posture','postureSeconds'],['清楚可见的停笔','idle','idleSeconds'],
    ['正常恢复','','reset'],['同类最短间隔','','cooldown'],['自动开口最短间隔','','gap'],
  ]],
  ['主动陪伴', [
    ['开场问候','welcome'],['邀请提问','invite','inviteSeconds'],['阶段鼓励','cheer','cheerSeconds'],
    ['休息关怀','stretch','stretchSeconds'],['累计时间目标','goal','goalSeconds'],
  ]],
  ['讲题和便签', [['本场个人提醒','notes'],['引导讲题','tutoring'],['错题记录','workbook']]],
]
const fieldName = key => groups.flatMap(g=>g[1]).find(row=>row.slice(1).includes(key))?.[0] || '设置'
const two = n => String(n).padStart(2,'0')
const time = ms => ms ? new Date(ms).toLocaleTimeString('zh-CN',{ hour12:false }) : '尚无'
const timer = ms => two(Math.floor(ms/60000))+':'+two(Math.floor(ms/1000)%60)
const names = { special:'专项', A:'第一轮 A', B:'第二、三轮 B' }
const sec = ms => (ms/1000).toFixed(1).replace(/\.0$/,'')+' 秒'
const tabs = { events:'现场记录', book:'学习记录', reports:'历次小结', preferences:'伴学设置' }

export function studyTimeline(data) {
  if (!data?.installed) return []
  if (!data.runs.length) {
    if (data.clues[0]?.from!=='feishu') return []
    return [{ key:'study-start-'+data.id, kind:'study', at:data.at, title:data.enabled?'已启用':'已停用',
      body:data.enabled?'坐到桌前我就开始陪伴。手机、坐姿、停笔和讲题都已安排。':'可以在详情里重新启用。', foot:'来自家庭群' }]
  }
  return data.runs.map(r => {
    const interactions = r.turns.filter(t=>!t.feedback).length
    const count = r.events.length + interactions
    const metrics = [['累计时间',timer(r.elapsed)],['离座',r.leaves+' 次'],['播完',r.played+' 次'],['错题',r.wrong+' 道']]
    return { key:'study-run-'+r.id, kind:'study', at:r.start, run:r.id,
      title:r.end?'本场小结':data.status || '进行中', metrics,
      foot:(r.end ? time(r.end)+' 结束' : '现场更新')+' · '+count+' 条记录' }
  })
}

export function createStudy({ api, main, sheet, modal, close, esc, btn, icon, picture, stamp, toast, playback, currentPage, onChange }) {
  for (const element of [main,sheet]) element.addEventListener('error',event=>{
    const img=event.target
    if (img.tagName!=='IMG' || currentPage()!=='study') return
    const label=document.createElement('small')
    label.textContent='图片已过期或暂不可用'
    ;(img.closest('.study-image')||img).replaceWith(label)
  },true)
  let data, tab='events', selected='', filter='', editing, generation=0, busy=false, loading=false, target='', draft
  const b = (act,label,value='',cls='')=>btn('study-'+act,label,value,cls)
  const action = (act,label,cls='')=>b('command',label,act,cls)
  const image = (id,caption) => b('image',`<img src="${picture(id)}" loading="lazy" alt="${esc(caption)}"><span>${icon('expand')}</span>`,id,'study-image')
  const row = (title,value) => `<div class="st-row"><span>${esc(title)}</span><b>${esc(value)}</b></div>`
  const empty = label => `<p class="st-empty">${label}</p>`
  const current = () => data?.runs?.find(r=>r.id===data.live)
  const active = () => data?.runs?.find(r=>r.id===selected) || current() || data?.runs?.[0]
  const mode = () => data.live ? `<fieldset class="st-mode"><legend>什么时候应用</legend>
    <label><input type="radio" name="when" value="now" checked>立即应用</label>
    <label><input type="radio" name="when" value="next">下场生效</label></fieldset>` : ''
  function top() {
    const r=current(), d=data
    const history = selected && d.runs.find(item=>item.id===selected && item.end)
    if (history && (tab==='events'||tab==='book')) return `<div class="st-hero">
      <div class="st-split"><strong>伴学回顾</strong><span>${stamp(history.start)}</span></div>
      <div class="st-time">${timer(history.elapsed)}<small> · 已结束</small></div>
      <small>播完 ${history.played} 次 · 反馈 ${history.feedback} 条 · 错题 ${history.wrong} 道</small></div>
      <div class="st-tools">${b('current',r?'返回进行中的伴学':'返回伴学首页','','st-main')}${b('summary','本场小结',history.id)}</div>`
    const last = d.lastValid ? '最近有效观测 '+time(d.lastValid) : '等待有效画面'
    const cfg = d.activeSettings || d.settings
    const evidence = { yes:'桌前有人', no:'已离开桌前', unknown:'画面不确定' }[d.evidence]
    const threshold = d.evidence==='yes' && ((!r && cfg.autoStart) || d.pause==='away') ? cfg.seat :
      d.evidence==='no' && r && !d.pause && cfg.autoPause ? cfg.leave :
      d.evidence==='unknown' && !d.unclear ? cfg.unclear : undefined
    const count = threshold && d.continuousMs!=null && d.continuousMs<threshold*1000 ? ' · '+sec(d.continuousMs)+' / '+threshold+' 秒' : ''
    const finish = d.left!=null && d.pause!=='parent' ? ' · '+sec(d.left)+' 后小结' : ''
    const goal = d.activeSettings?.goal ?? d.settings.goal
    const progress = Math.min(100,Math.floor((d.elapsed||0)/(d.goal*10)))
    const suffix = d.live ? (d.pause==='parent'?'家长暂停':d.pause?'离座暂停':'计时中') : ''
    const controls = !d.enabled ? action('enable','重新启用','st-main') : !r ? action('start','立即开场','st-main') :
      (d.pause ? action('resume','恢复','st-main') : action('pause','暂停','st-main')) + action('end','结束本场')
    return `<div class="st-hero"><div class="st-split"><strong>${esc(d.status)}</strong>
      <span>${esc(names[d.dataset]||'家庭')}${r?' · '+suffix:''}</span></div>
      <div class="st-time">${timer(d.elapsed||0)}<small>${goal?' / '+timer(d.goal*1000):' 累计时间'}</small></div>
      ${goal?`<progress aria-label="目标进度" max="100" value="${progress}"></progress>`:''}
      <small>${esc(d.reason || (evidence ? evidence+count+finish : d.enabled ? '等待新画面' : '已停止观察'))}</small>
      ${d.viewReason ? `<small>${esc(d.viewReason)}</small>` : ''}
      ${d.lastValid || d.latency!=null ? `<small>${esc(last)}${d.latency!=null?' · 判断延迟 '+sec(d.latency):''}</small>` : ''}</div>
      <div class="st-tools">${controls}${d.enabled?b('command',icon('image')+'拍一张','photo')+b('say',icon('device')+'喊话'):''}</div>
      <div class="st-state">${d.online?'在线':'离线'} · ${d.camera?'摄像头有新图':d.reason||'等待摄像头出图'} · ${d.ready?(d.busy?'正在问答':'语音就绪'):'语音未就绪'}</div>
      ${d.live?`<div class="st-state">本场 v${d.activeVersion} · 下场 v${d.version} · ${r?.pending?'人设待应用':d.voiceApplied?'实时语音已加载':'实时语音待确认'}</div>`:''}`
  }
  function events(r) {
    if (!r) return empty('入座后，开场、提醒和问答会出现在这里。')
    const feedback = new Map(r.turns.filter(t=>t.feedback).map(t=>[t.at,t]))
    const items = r.events.filter(e=>!filter || e.kind===filter).map(e=>({
      at:e.at, id:e.id, html:`<article class="st-entry"><div class="st-split"><strong>${esc(e.title)}</strong><time>${time(e.at)}</time></div>
        <p>${esc(e.body)}</p>${e.reason?`<small>${esc(e.reason)}</small>`:''}
        ${e.kind==='feedback' && feedback.get(e.at)?.answer?`<p class="st-answer">Kairos　${esc(feedback.get(e.at).answer)}</p>`:''}
        ${e.image?image(e.image,e.title):''}
        ${e.due?`<small>预计 ${time(e.due)} 提醒</small>`:''}
        ${e.receipt?`<div class="st-split"><b class="st-result ${e.played?'done':''}">${esc(e.receipt)}</b>${e.cancellable?b('cancel','取消提醒',e.id):''}</div>`:''}
        ${e.start || e.queued ? `<small class="st-trace">${[[e.start,'首帧'],[e.at,'确认'],[e.decided,'判断'],[e.queued,'入队'],[e.sent,'下发'],[e.started,'发送音频'],[e.deviceStarted,'设备开口'],[e.settled,'回执']].filter(a=>a[0]).map(a=>a[1]+' '+time(a[0])).join(' · ')}</small>` : ''}
      </article>`
    }))
    if (!filter) for (const t of r.turns.filter(t=>!t.feedback)) items.push({at:t.at,id:t.id,html:`<article class="st-entry">
      <div class="st-split"><strong>现场问答</strong><time>${time(t.at)}</time></div><p>${esc(t.text)}</p>
      ${t.answer?`<p class="st-answer">Kairos　${esc(t.answer)}</p>`:''}<small>${esc(playback[t.playback]||'等待回复')}</small></article>`})
    return (filter ? b('all','显示全部记录','','text') : '') + (items.sort((a,b)=>b.at-a.at).map(i=>`<div data-study-id="${esc(i.id)}">${i.html}</div>`).join('') || empty('暂无记录'))
  }
  function question(q) {
    const attempts = (list,again=false) => list.map((a,i)=>
      `<div class="st-attempt"><span>${again?'再练':i?'订正':'首答'}　<b>${a.value}</b>　${a.correct ? (again&&a.independent?'本次独立答对':'正确') : '需订正'}</span><time>${time(a.at)}</time></div>
      ${a.hint?`<small>提示　${esc(a.hint)}</small>`:''}`).join('')
    const practice = q.practice
    return `<article class="st-entry"><div class="st-split"><b>${esc(q.status)}</b><time>${stamp(q.at)}</time></div>
      <strong class="st-math">${esc(q.prompt)}</strong><small>${esc(q.source)}${q.verified && q.math?' · 正确答案 '+q.math.answer:''}</small>
      ${attempts(q.attempts)}${!q.attempts.length&&q.hint?'提示　'+esc(q.hint):''}
      ${practice?`<h3>再练一题 · ${time(practice.at)}</h3><strong>${esc(practice.math.text)}</strong>${attempts(practice.attempts,true)}`:
        q.attempts[0]?.correct===false && data.live===q.run ? b('practice','再练一题',q.id,'primary') : ''}
      <div class="st-actions">${data.runs.some(r=>r.id===q.run)?b('run','回看本场',q.run):'<small>场次已过期</small>'}
        ${b('correct','更正题面',q.id)}${b('remove','删除',q.id,'st-delete')}</div></article>`
  }
  function book() {
    const list = data.questions.filter(q=>!selected || q.run===selected)
    return `<div class="st-block-title">错题本 · ${list.filter(q=>q.attempts[0]?.correct===false).length} 道</div>` +
      (list.map(question).join('') || empty('说出题目和自己的答案后，可在这里回看。'))
  }
  function report(r) {
    const metric=(label,value,kind)=>b('metric',`<b>${value}</b><small>${label}</small>`,r.id+'/'+kind)
    const counts = [...new Set(r.events.filter(e=>e.receipt && e.kind!=='close').map(e=>e.kind))]
    return `<article class="st-entry"><div class="st-split"><strong>${stamp(r.start)}</strong><time>${r.end?time(r.end)+' 结束':'本场进行中'}</time></div>
      <small>${r.method==='auto'?'入座开场':'家长开场'} · ${esc(r.reason||'实时统计')} · v${r.version}</small>
      <div class="st-grid">${metric('累计计时',timer(r.elapsed),'')+metric('离座',r.leaves,'leave')+metric('实际播完',r.played,'')+
        metric('学生反馈',r.feedback,'feedback')+metric('错题 · 订正',r.wrong+' · '+r.corrected,'book')+metric('待帮助 · 核实',r.help+' · '+r.verify,'book')}</div>
      ${row('可见在座',sec(r.coverage.present))}${row('可见离座',sec(r.coverage.away))}${row('缺测或不确定',sec(r.coverage.unknown))}
      ${counts.map(k=>{
        const group=r.events.filter(e=>e.kind===k)
        return b('metric',`<span>${esc(group[0].title)}</span><b>${group.length} 次 · 播完 ${group.filter(e=>e.played).length} 次</b>${icon('go')}`,r.id+'/'+k,'st-row')
      }).join('')}
      ${b('run','回看本场记录'+icon('go'),r.id,'text')}</article>`
  }
  function preferences() {
    const a=data.activeSettings,d=data.settings
    const pending=Object.keys(d).filter(k=>a && a[k]!==d[k])
    const display = v=>typeof v==='boolean'?(v?'开':'关'):v+' 秒'
    return `<article class="st-entry"><div class="st-split"><strong>现在的陪伴方式</strong>${b('style','调整教法')}</div>
      <p>${esc(data.activeStyle||data.style)}</p>
      ${data.activeStyle && data.activeStyle!==data.style?`<small>下场　${esc(data.style)}</small>`:''}
      <div class="st-actions">${data.undo?b('restore','撤销上次修改','undo'):''}${b('restore','恢复默认教法','reset')}</div></article>
      <article class="st-entry"><div class="st-split"><strong>服务设置 · v${data.version}</strong>${b('rules','调整设置')}</div>
      ${pending.length?`<small>以下项目已保存，下场生效</small>${pending.map(k=>row(fieldName(k),display(a[k])+' → '+display(d[k]))).join('')}`:''}
      ${groups.map(([title,fields])=>`<h3>${title}</h3>${fields.map(([title,flag,number])=>row(title,flag && !d[flag]?'已关闭':number?display(d[number]):'已开启')).join('')}`).join('')}
      </article><article class="st-entry"><strong>服务由来</strong>${data.clues.map(c=>`<p>${esc(c.text)}</p><small>${c.from==='home'?'家庭应用':'指定家庭群'} · ${stamp(c.at)}</small>`).join('')}
      <p>默认补充入座和离座检测、手机与坐姿提醒、停笔关怀、阶段陪伴、个人提醒和错题本。</p>
      <small>学生的反馈只会留在家庭应用里。家庭群不能查询、控制或接收报告。</small></article>
      ${data.enabled?b('confirm','停用长期服务','disable','st-danger'):action('enable','重新启用','primary')}`
  }
  function editor() {
    editing=data
    const body=groups.map(([title,fields])=>`<h3>${title}</h3>${fields.map(([name,flag,n])=>`<div class="st-row">
      <label>${flag?`<input type="checkbox" name="${flag}" ${data.settings[flag]?'checked':''}>`:''}${name}</label>
      ${n?`<label><input aria-label="${name}秒数" type="number" inputmode="numeric" name="${n}" min="1" max="86400" step="1" value="${data.settings[n]}"> 秒</label>`:''}
      </div>`).join('')}`).join('')
    modal('调整伴学设置',`<form class="st-form" id="study-rules"><small>只修改本次变更的项目。学习目标到达后继续计时。</small>
      ${body}${mode()}${b('save','保存设置','','primary')}</form>`)
    sheet.querySelector('form').onsubmit=e=>e.preventDefault()
  }
  function replace(el, markup) {
    if (el && el.markup!==markup) { el.innerHTML=markup; el.markup=markup }
  }
  function render() {
    if (currentPage()!=='study') return
    if (!data?.installed) {
      main.innerHTML=empty(data?'当前未启用家庭伴学。':'正在读取伴学记录…')
      return
    }
    if (!main.querySelector('#study-top')) main.innerHTML=`<div class="content study-page"><section id="study-top"></section>
      <div class="st-tabs"></div><div id="study-filter"></div><div id="study-detail"></div></div>`
    const get=selector=>main.querySelector(selector)
    const before=main.scrollTop
    const anchor=[...main.querySelectorAll('[data-study-id]')].find(el=>el.getBoundingClientRect().bottom>main.getBoundingClientRect().top)
    const y=anchor?.getBoundingClientRect().top
    replace(get('#study-top'),top())
    replace(get('.st-tabs'),Object.entries(tabs).map(([k,v])=>b('tab',v,k,k===tab?'chosen':'')).join(''))
    const r=active()
    const filters = (tab==='book'||tab==='events') && data.runs.length ?
      `<select aria-label="筛选场次" id="study-session">${tab==='book'?'<option value="">全部场次</option>':''}
      ${data.runs.map(s=>`<option value="${esc(s.id)}" ${s.id===(selected || (tab==='events'?r?.id:''))?'selected':''}>${stamp(s.start)} · ${s.end?'已结束':'本场'}</option>`).join('')}</select>`:''
    replace(get('#study-filter'),filters)
    if (get('#study-session')) get('#study-session').onchange=e=>{selected=e.target.value;filter='';render()}
    replace(get('#study-detail'),tab==='events'?events(r):tab==='book'?book():tab==='reports'?
      (selected && r ? report(r)+b('tab','查看历次小结','reports','text') : data.runs.map(report).join('')||empty('还没有已结束的场次。')):preferences())
    const same=anchor && [...main.querySelectorAll('[data-study-id]')].find(el=>el.dataset.studyId===anchor.dataset.studyId)
    main.scrollTop=before+(same && before>260?same.getBoundingClientRect().top-y:0)
  }
  async function refresh(force=false) {
    if (!force && (busy || loading || sheet.open && currentPage()==='study')) return
    const id=++generation
    loading=true
    try {
      const next=await api('study')
      if (id!==generation) return
      if (data?.id!==next.id) { selected='';filter='' }
      data=next
      render()
      onChange()
    } catch (err) {
      if (id===generation && currentPage()==='study') {
        data=undefined
        main.innerHTML=empty(esc(err.message))+b('refresh','重试','','line')
      }
    } finally { if (id===generation) loading=false }
  }
  function show(id='') {
    selected=id
    filter=''
    tab='events'
    render()
    void refresh(true)
  }
  function clear() {
    generation++
    data=editing=draft=undefined
    selected=filter=target=''
    loading=busy=false
    tab='events'
  }
  const when=()=>sheet.querySelector('input[name=when]:checked')?.value || 'now'
  async function send(action, fields={}, origin=data) {
    if (!origin || busy) return
    busy=true
    generation++
    loading=false
    try {
      const result=await api('study',{action,service:origin.id,version:origin.version,run:origin.live,...fields})
      if (action==='preview') return result
      if (sheet.open) close()
      if (result.image) modal('本次新图',`<img class="large" alt="现场照片" src="${picture(result.image)}">`,true)
      if (action==='start') {selected=filter='';tab='events'}
      if (action==='end'||action==='disable') {selected=filter='';tab='reports'}
      if (action==='announce') {selected=filter='';tab='events'}
      if (!result.image) toast(result.inChat?'请在聊天页查看喊话结果':result.queued?'已受理，请查看现场回执':fields.when==='next'?'已保存，下场生效':action==='apply'?'已保存，实时语音在对话间隙加载':'操作已生效')
      await refresh(true)
    } finally { busy=false }
  }
  async function handle(act, value, el) {
    if (busy) return
    const doAction=async()=>{
      if (act==='study-refresh') return refresh(true)
      if (act==='study-current') {show();return}
      if (act==='study-summary') {tab='reports';selected=value;filter='';render();return}
      if (act==='study-tab') {
        tab=value
        if (tab!=='book' && tab!=='events') selected=''
        filter=''
        render()
        return
      }
      if (act==='study-all') {filter='';render();return}
      if (act==='study-metric' || act==='study-run') {
        const parts=value.split('/')
        selected=parts[0]
        filter=parts[1]||''
        tab=filter==='book'?'book':'events'
        render()
        main.querySelector('.st-tabs')?.scrollIntoView({block:'start'})
        return
      }
      if (act==='study-image') return modal('现场画面',`<img class="large" alt="现场画面" src="${picture(value)}">`,true)
      if (act==='study-command' && value!=='end') return send(value)
      if (act==='study-command'||act==='study-confirm'||act==='study-remove'||act==='study-restore') {
        editing=data
        const key=act==='study-remove'?'delete':value
        target=value
        const label={end:'结束本场',disable:'停用长期服务',delete:'删除这道题',reset:'恢复默认教法',undo:'撤销上次修改'}[key]
        const hint={end:data.settings.autoStart ? `保留本场小结。桌前仍有人时，重新计满 ${data.settings.seat} 秒会自动开新场。如不想继续，请在伴学设置里停用长期服务。` :
          '保留本场小结。自动开场已关闭，你可以随时手动开新场。',disable:'结束本场并取消待播，保留设置和历史。只有你可以重新启用。',
          delete:'删除错题本中的题目、首答与复练。短期现场问答按原保留期限清理。',reset:'只重置称呼、语气和教法。',undo:'仅回退上一次改动涉及的选项。'}[key]
        return modal(label,`<p>${hint}</p>${['reset','undo'].includes(key)?mode():''}${b('execute',label,key,'primary')}`)
      }
      if (act==='study-execute') return send(value,{when:when(),...(value==='delete'&&{target})},editing)
      if (act==='study-rules') return editor()
      if (act==='study-save') {
        const form=sheet.querySelector('form')
        if (!form.reportValidity()) return
        const changes={}
        for (const [name,old] of Object.entries(editing.settings)) {
          const input=form.elements.namedItem(name)
          const next=typeof old==='boolean'?input.checked:input.valueAsNumber
          if (next!==old) changes[name]=next
        }
        return send('settings',{changes,when:when()},editing)
      }
      if (act==='study-say' || act==='study-style' || act==='study-correct') {
        editing=data
        target=value
        const [title,example,label,next]=act==='study-say'?['输入短句喊话','写完这页就休息一下','发送到现场','announce']:
          act==='study-correct'?['更正题面','52 − 38','核对并保存','correct']:['说说你想怎么改','严肃一点，算错时先让他自己找出错在哪一步','看看改后的说法','preview']
        return modal(title,`<div class="st-form">${next==='preview'?`<small>现在的陪伴方式</small><p>${esc(data.style)}</p>`:''}
          <textarea id="study-input" aria-label="${title}" rows="3" maxlength="${next==='announce'?140:300}" placeholder="${example}"></textarea>
          ${b('submit',label,next,'primary')}</div>`)
      }
      if (act==='study-submit') {
        const text=sheet.querySelector('#study-input').value.trim()
        if (!text) throw new Error('请输入内容。')
        if (value!=='preview') return send(value,{text,...(value==='correct'&&{target})},editing)
        const label=el.textContent
        sheet.querySelector('.st-error')?.remove()
        el.textContent='Kairos 正在改写…'
        let result
        try { result=await send('preview',{text},editing) }
        finally { el.textContent=label }
        if (!result || !sheet.open || !el.isConnected) return
        draft=result.draft
        modal('看看改后的说法',`<div class="st-form"><p>${esc(result.summary)}</p><h3>之前</h3><p>${esc(result.before)}</p>
          <h3>调整后</h3><p>${esc(result.after)}</p>${Object.entries(result.changes).map(([key,v])=>row(fieldName(key),editing.settings[key]+' 秒 → '+v+' 秒')).join('')}
          ${mode()}${b('apply','保存修改','','primary')}</div>`)
        return
      }
      if (act==='study-apply') return send('apply',{draft,when:when()},editing)
      if (act==='study-practice'||act==='study-cancel') return send(act.slice(6),{target:value})
    }
    el.disabled=true
    try { await doAction() } catch(e) {
      if (sheet.open) {
        const box=sheet.querySelector('.st-error')||document.createElement('p')
        box.className='st-error'
        box.textContent=e.message
        sheet.append(box)
        box.scrollIntoView({block:'nearest'})
      } else toast(e.message)
    } finally { el.disabled=false }
  }
  return { show,refresh,handle,clear, get data(){return data} }
}
