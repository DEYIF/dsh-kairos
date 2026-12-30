// The household chat is a projection. No copied transcripts or synthetic DSH messages.
import { studyTimeline } from './study.js'
export function timeline(home, messages, study) {
  const runs = new Map(home.runs.map(r => [r.id, {
    kind:'run', key:'run-'+r.id, run:r.id, activity:r, at:r.start, observations:0,
  }]))
  const studyCards = studyTimeline(study)
  const stream = [...runs.values(), ...studyCards]
  const studyRuns = study?.installed ? study.runs : []
  const studyIds = new Set(studyRuns.map(r=>r.id))
  const turns = new Map(home.turns.map(t=>[t.id,t]))
  // The two feeds can be a snapshot apart. Match explicit references first.
  // Only unassigned device speech within a known study interval can fall back
  // to time. Parent messages and their photos never enter this path.
  function inSession(entry) {
    if (entry.run) return runs.has(entry.run) || studyIds.has(entry.run)
    if (entry.purpose==='study') return true
    if (!['voice','say'].includes(entry.kind) || entry.device!==home.device || !home.device) return false
    return studyRuns.some(r=>r.start<=entry.at && entry.at<=(r.end ?? Infinity))
  }
  const services = new Set(home.runs.map(r=>r.agreement).filter(Boolean))
  if (studyCards.length) services.add('study')
  // Keep the reader's anchor when a new message rolls the oldest one out.
  const occurrences = new Map()
  messages.forEach((m, index) => {
    const number = occurrences.get(m.at) || 0
    occurrences.set(m.at,number+1)
    const item = { ...m, index, kind:'message', key:'m-'+m.at+'-'+number }
    const service = m.role==='assistant' && !m.imageId && typeof m.serviceId==='string' && m.serviceId.trim()
    if (service) {
      // Keep replies to the parent in the conversation. The service itself
      // needs just one entry point until there is an actual session.
      if (services.has(service)) {
        if (m.proactive) return
        delete item.serviceId
      } else {
        services.add(service)
        item.key = 'service-'+service
      }
    }
    stream.push(item)
  })
  for (const t of home.turns) {
    if (t.kind !== 'voice' || inSession(t) || !(t.text || t.answer || t.imageId)) continue
    stream.push(t)
  }
  for (const event of home.events || []) {
    const card = runs.get(event.run)
    if (card) {
      if (event.kind==='observation') card.observations++
      continue
    }
    const turn = turns.get(event.turnId)
    if (event.kind==='report' || inSession(event) || turn && inSession(turn)) continue
    stream.push({ ...event, key:'e-'+event.id })
  }
  const items = []
  let batch
  const sameDay = (a,b) => new Date(a).toDateString() === new Date(b).toDateString()
  for (const item of stream.sort((a,b) => a.at - b.at)) {
    const announcement = item.kind==='say' && !item.run && turns.get(item.turnId)
    const spoken = announcement?.kind==='say' ? announcement : item.kind==='voice' ? item : undefined
    if (!spoken) {
      batch = undefined
      items.push(item)
      continue
    }
    const last = batch?.turns.at(-1)
    if (!last || last.device !== spoken.device || last.run !== spoken.run ||
        item.at - last.at > 300000 || !sameDay(item.at,last.at)) {
      batch = { kind:'bundle', key:announcement ? item.key : 'v-'+item.id, at:item.at, device:spoken.device,
        turns:[], firstAnnouncement:announcement ? item : undefined }
      items.push(batch)
    }
    batch.turns.push(spoken)
    // Omni attaches frames to ordinary speech too. Only explicit inspection
    // or a question recorded by the planner merits a separate large card.
    if (item.imageId && (item.topic || item.imageKind === 'inspect')) {
      items.push({ kind:'photo', key:'p-'+item.id, at:item.at, turn:item })
    }
  }
  return items.map(item=>item.firstAnnouncement && item.turns.length===1 ? item.firstAnnouncement : item)
}

export function renderItem(item, ui) {
  const { esc, icon, logo, btn, picture, clock, duration, playback } = ui
  const wrap = content => `<article class="delivery">${logo}<div class="delivery-body">${content}</div></article>`
  const foot = (hint, action) => `<span class="delivery-foot"><span>${esc(hint)}</span><b>${action}${icon('go')}</b></span>`
  const label = (name, text, at=item.at) => `<span class="delivery-tag">${icon(name)}${esc(text)}<time>${clock(at)}</time></span>`
  if (item.kind === 'study') return wrap(btn('study',`${label('book','家庭伴学 · '+item.title)}
    ${item.metrics ? `<span class="study-metrics">${item.metrics.map(([name,value])=>`<span><strong>${esc(value)}</strong>${esc(name)}</span>`).join('')}</span>` :
      `<span class="service-copy">${esc(item.body)}</span>`}${foot(item.foot,'查看详情')}`,item.run || '','delivery-card service-note'))
  if (item.kind === 'message') {
    const mine = item.role === 'user'
    const assistant = item.role === 'assistant'
    if (assistant && /^[0-9a-f]{32}$/.test(item.imageId)) {
      const frame = btn('snapshot',`<img loading="lazy" alt="现场画面，点按查看大图" src="${picture(item.imageId)}">${icon('expand')}`,item.key,'frame')
      return wrap(`<div class="delivery-card photo-card">${label('image','ESP32 现场画面')}${frame}</div>`)
    }
    if (assistant && typeof item.serviceId === 'string' && item.serviceId.trim()) {
      return wrap(btn('open-service',`${label('sparkle',item.proactive?'Kairos 主动安排':'主动服务')}
        <span class="service-copy">${esc(item.text)}</span>${foot('线索与执行记录','查看服务')}`,item.serviceId,'delivery-card service-note'))
    }
    if (assistant && typeof item.suggestion === 'string' && item.suggestion.trim()) {
      const intro = item.text && item.text!==item.suggestion ? `<small>${esc(item.text)}</small>` : ''
      return wrap(btn('proposal',`${label('sparkle',item.proactive?'Kairos 主动建议':'服务建议')}${intro}
        <span class="service-copy">${esc(item.suggestion)}</span>${foot('尚未启用','编辑建议')}`,item.suggestion,'delivery-card suggestion-card'))
    }
    const tag = assistant && item.proactive ? label('sparkle','Kairos 主动消息') : ''
    const proposal = !mine && item.proposal ? btn('proposal',esc(item.proposal)+'<strong>查看并确认 '+icon('go')+'</strong>',item.proposal,'proposal') : ''
    return `<article class="bubble ${mine?'mine':''}">${mine?'':logo}<div>${tag}${esc(item.text)}${proposal}</div></article>`
  }
  if (item.kind === 'bundle') {
    const ts = item.turns
    const end = clock(ts.at(-1).at)
    const period = clock(item.at) + (end === clock(item.at) ? '' : ' – ' + end)
    const lines = ts.flatMap(t => t.kind==='say' ? [['Kairos', t.answer]] : [
      ['现场', t.text || (t.imageId ? '［画面］' : '未取得转写')],
      ['Kairos', t.answer],
    ].filter(([,text])=>text))
    const excerpts = lines.slice(0,3).map(([speaker,text])=>`<span class="excerpt"><b>${speaker}</b>　${esc(text)}</span>`).join('')
    const image = ts.find(t => t.imageId && !t.topic && t.imageKind !== 'inspect')
    return wrap(btn('bundle',`<strong>${esc(item.device)} 与 Kairos 的聊天记录</strong>
      <span class="snippets"><span class="grow">${excerpts}</span>${image?`<img loading="lazy" alt="对话画面" src="${picture(image.imageId)}">`:''}</span>
      ${foot(period,'共 '+lines.length+' 条')}`,item.key,'delivery-card forwarded'))
  }
  if (item.kind === 'run') {
    const r = item.activity
    const brief = r.report?.split('\n').find(l=>/^• |^相关提问/.test(l))?.replace(/^• /,'').split('。')[0]
    const status = r.report ? '活动报告' : '活动 · '+(ui.states?.[r.state] || (r.end?'已结束':'进行中'))
    const details = [item.observations && item.observations+' 次观察',r.imageCount && r.imageCount+' 张画面'].filter(Boolean)
    return wrap(btn('detail',`${label('activity',status)}
      <strong>${esc(r.title)}</strong>
      <span class="metrics"><span>${icon('clock')}${duration(r.elapsedSeconds)}</span><span>${icon('chat')}${r.turnCount} 条互动</span></span>
      ${brief?`<span class="brief">${esc(brief)}</span>`:''}
      ${foot(details.join(' · ') || (r.end?clock(r.end)+' 结束':'现场更新'),'查看详情')}`,r.id,'delivery-card report-card'))
  }
  if (item.kind === 'say') {
    const title = {reminder:'现场提醒',companion:'陪伴鼓励',end:'结束提示',start:'开始提示',due:'计时提醒',gap:'观察中断提示'}[item.purpose] || '现场播报'
    return wrap(btn('source',`${label('device',title)}<span class="speech">${esc(item.text)}</span>
      ${foot(playback[item.playback] || '未确认播放','查看记录')}`,item.turnId,'delivery-card'))
  }
  const question = item.kind === 'photo'
  const source = question ? item.turn : item
  const name = question ? (source.topic ? '提问画面' : '精读画面') : '主动观察'
  const title = question ? source.topic || source.text || '查看现场画面' : source.label
  const desc = question ? (source.topic ? source.text : '') : source.reason
  const shot = source.imageId ? btn('photo',`<img loading="lazy" alt="${name}，点按查看大图" src="${picture(source.imageId)}">${icon('expand')}`,item.key,'frame') : '<small>这次记录没有可对应的画面</small>'
  const more = question ? btn('source',foot(source.imageCount+' 张画面','查看问答'),source.id,'photo-link') :
    btn('detail',foot(item.activity?.title || '现场活动','查看活动'),item.run,'photo-link')
  const reminder = !question && item.text ?  btn('source',icon('device')+`<span>${esc(item.text)}<small>${esc(playback[item.playback])}</small></span>`,item.turnId,'heard') :
    !question ? '<small>已记录画面 · 暂无现场播报回执</small>' : ''
  return wrap(`<div class="delivery-card photo-card">${label(question?'image':'sparkle',name)}
    <strong>${esc(title)}</strong>${shot}${desc?`<span class="brief">${esc(desc)}</span>`:''}${reminder}${more}</div>`)
}
