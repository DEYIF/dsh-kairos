import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { basename, resolve } from 'node:path'
import { renderItem, timeline } from '../config/home/timeline.js'
import { createServices } from '../config/home/services.js'

const at = new Date(2026, 10, 1, 16).getTime()
const voice = (i: number) => ({ id:'t'+i, device:'桌面', kind:'voice', run:'r', at:at+i*1000, text:'开始', answer:'好的' })
const run = { id:'r', start:at, title:'阅读', elapsedSeconds:6, turnCount:5, imageCount:4, agreement:'a' }
const ui = {
  esc: (text: string) => text.replaceAll('<','&lt;'), icon: () => '', logo:'<img src="/chat-profile.png">',
  clock: () => '16:00', stamp: () => '16:00', duration: (n:number) => n+' 秒', picture: (id:string) => '/img/'+id,
  btn: (action:string, body:string, value:string) => `<button data-act="${action}" value="${value}">${body}</button>`,
  playback:{ played:'已播完' }, states:{ paused:'暂停中' },
}

describe('Home timeline projections', () => {
  it('keeps one stable card per run while frames, voice, observations and a report arrive', () => {
    const input = {
      device:'桌面', runs:[{ ...run, state:'paused' }], turns:[
        { ...voice(6), imageKind:'inspect', imageId:'inspect' },
        { ...voice(5), kind:'say' },
        { ...voice(4), imageId:'q', topic:'问题' },
        { ...voice(2), imageKind:'question', imageId:'automatic' },voice(1),
      ],
      events:[
        { id:'look', device:'桌面', kind:'observation', at:at+5000, run:'r', label:'出现书本', imageId:'observed' },
        { id:'say', device:'桌面', kind:'say', at:at+5100, run:'r', turnId:'t5', text:'提醒', playback:'played' },
      ],
    }
    const messages = [{ role:'user', text:'家里如何', at:at+3000 }]
    const result = timeline(input,messages)
    expect(result.map(i=>i.kind)).toEqual(['run','message'])
    expect(result[0]).toMatchObject({ key:'run-r', at, observations:1, run:'r' })
    const html = renderItem(result[0],ui)
    expect(html).toContain('chat-profile.png')
    expect(html).toContain('data-act="detail" value="r"')
    expect(html).toContain('暂停中')
    expect(html).toContain('1 次观察 · 4 张画面')
    const report = { ...run, report:'活动小结\n• <阅读>完成。', end:at+7000 }
    const finished = timeline({ ...input, runs:[report],
      events:[...input.events,{ id:'end', kind:'report', run:'r', at:at+8000 }] },messages)
    expect(finished.map(i=>[i.key,i.at])).toEqual(result.map(i=>[i.key,i.at]))
    expect(renderItem(finished[0],ui)).toContain('&lt;阅读>完成')
    const history = createServices({ ...ui, getHome:()=>input }).executionHistory(run)
    expect(history).toContain('现场动态 · 6 条')
    expect(history).toContain('data-act="service-observation" value="look"')
    expect(history).toContain('data-act="source" value="t5"')
    expect(history).toContain('已播完')
    for (const id of ['q','inspect','observed','automatic']) expect(history).toContain('/img/'+id)
    expect(history.indexOf('value="t1"')).toBeLessThan(history.indexOf('value="t6"'))
  })

  it('keeps different sessions of one agreement separate and preserves unassociated messages and photos', () => {
    const loose = { ...voice(6), run:undefined, imageKind:'inspect', imageId:'inspect' }
    const result = timeline({
      runs:[{...run,id:'next',start:at+10000},run], turns:[loose,voice(2)],
      events:[{ id:'say', kind:'say', at:at+7000 }],
    },[{ role:'assistant', imageId:'f'.repeat(32), at:at+8000 }])
    expect(result.map(i=>i.kind)).toEqual(['run','bundle','photo','say','message','run'])
    expect(result[2].turn).toBe(loose)
    expect(new Set(result.map(i=>i.key)).size).toBe(result.length)
    expect(renderItem(result[4],ui)).toContain('data-act="snapshot"')
  })

  it('does not split an uninterrupted exchange at eight turns, but respects time, day, device and run boundaries', () => {
    const turns = [...Array.from({ length:9 },(_,i)=>voice(i)),voice(400),{ ...voice(401),device:'书房' },
      { ...voice(402),device:'书房',run:'r2' },
      { ...voice(403),at:new Date(2026,10,1,23,59).getTime() },
      { ...voice(404),at:new Date(2026,10,2,0,1).getTime() }]
    const result = timeline({ runs:[], turns, events:[{id:'no-report',kind:'report',run:'r',at}] },[])
    expect(result.map(i=>i.turns.length)).toEqual([9,1,1,1,1,1])
  })

  it('folds unlinked same-device speech and delayed playback into the study session, leaving parent chat and independent exchanges', () => {
    const session = { id:'study-1', start:at, turns:[], events:[], elapsed:3000, leaves:0, played:0, wrong:0 }
    const study = { installed:true, runs:[session], status:'伴学中' }
    const loose = { ...voice(2), run:undefined, imageKind:'inspect', imageId:'page' }
    const spoken = { ...loose, kind:'say', id:'s', imageId:undefined, at:at+3000 }
    const home = {
      device:'桌面', runs:[], turns:[loose,spoken,{ ...loose, id:'q', run:session.id, at:at+8000 }],
      events:[{ kind:'say', id:'e', turnId:'s', at:at+9000, device:'桌面' }],
    }
    const messages = [{ role:'user', text:'家长问题', at:at+1000 },{ role:'assistant', imageId:'a'.repeat(32), at:at+2000 }]
    const live = timeline(home,messages,study)
    expect(live.map(i=>i.kind)).toEqual(['study','message','message'])
    const ended = timeline({ ...home,turns:[...home.turns,{...voice(6),run:undefined},{...voice(2),run:undefined,device:'客厅'}] },
      messages,{...study,runs:[{...session,end:at+4000}]})
    expect(ended.map(i=>i.kind)).toEqual(['study','message','message','bundle','bundle'])
    expect(ended[0].key).toBe(live[0].key)
    expect(ended[3].turns[0].device).toBe('客厅')
    expect(ended[4].turns[0].at).toBe(at+6000)
  })

  it('keeps a lone announcement available, then merges interleaved voice and playback with the same anchor', () => {
    const say = { id:'s', kind:'say', device:'桌面', at, answer:'先休息一下', playback:'played' }
    const event = { ...say, turnId:'s', text:say.answer }
    const home = { device:'桌面',runs:[],turns:[say],events:[event] }
    const single = timeline(home,[])
    expect(single.map(i=>i.kind)).toEqual(['say'])
    const next = { ...say,id:'next',at:at+2500 }
    const messages = timeline({ ...home,turns:[say,{...voice(2),run:undefined},next],
      events:[event,{...event,turnId:'next',id:'next',at:next.at}] },[])
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({key:single[0].key,kind:'bundle',at})
    expect(messages[0].turns.map(t=>t.id)).toEqual(['s','t2','next'])
    const html = renderItem(messages[0],ui)
    expect(html).toContain('共 4 条')
    expect(html).not.toContain('未取得转写')
  })
})

if (process.env.KAIROS_STUDY_BROWSER) it('preserves a mobile study card when archive, SSE and polling responses arrive separately', async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.KAIROS_STUDY_BROWSER!)
  const browser = await chromium.launch({headless:true})
  try {
    const page = await browser.newPage({viewport:{width:375,height:812},isMobile:true,hasTouch:true,serviceWorkers:'block'})
    page.setDefaultTimeout(4000)
    const errors:string[] = []
    page.on('pageerror',(e:Error)=>errors.push(e.message))
    await page.clock.install()
    await page.addInitScript(() => {
      window.EventSource = class {
        constructor() { window.dispatchUpdate=()=>this.onmessage() }
        close() {}
      }
    })
    let count=0
    const device='桌面'
    const messages=Array.from({length:35},(_,i)=>({role:'user',at:at-50000+i*1000,text:'家长留言 '+i}))
    await page.route('**/*',async (route:any)=>{
      const url=new URL(route.request().url()).pathname
      const turns=Array.from({length:count},(_,i)=>({id:'t'+i,kind:'voice',text:'提问 '+i,answer:'答复 '+i,device,at:at+i*1000}))
      if (url==='/api/home') return route.fulfill({json:{device,health:{},runs:[],turns,
        events:turns.map(t=>({kind:'say',id:'e'+t.id,at:t.at,text:'现场播报',device}))}})
      if (url==='/api/chat') return route.fulfill({json:{messages}})
      if (url==='/api/study') {
        await new Promise(resolve=>setTimeout(resolve,75))
        return route.fulfill({json:{installed:true,enabled:true,id:'service',live:'session',status:'伴学中',
          settings:{autoStart:true,seat:3},runs:[{id:'session',start:at,turns,events:[],elapsed:count*1000,leaves:0,played:count,wrong:0}]}})
      }
      return route.fulfill({path:resolve('config/home',url==='/'?'index.html':basename(url))})
    })
    await page.goto('http://kairos.test/')
    const card=page.locator('.chat [data-act=study]')
    await card.waitFor()
    const y=await page.evaluate(()=>{
      const main=document.querySelector('main')
      window.card=document.querySelector('.chat [data-act=study]')
      window.avatar=document.querySelector('.delivery .logo')
      window.card.focus({preventScroll:true})
      main.scrollTop=main.scrollHeight-main.clientHeight-45
      return main.scrollTop
    })
    expect(y).toBeGreaterThan(0)
    for (const n of [1,10]) {
      count=n
      if (n===1) await page.evaluate(()=>window.dispatchUpdate())
      await page.clock.fastForward(n===1?2300:9200)
      await card.getByText('现场更新 · '+n+' 条记录').waitFor()
      expect(await page.locator('.chat .delivery').count()).toBe(1)
      expect(await page.evaluate(()=>window.card===document.activeElement && window.avatar.isConnected)).toBe(true)
      expect(await page.locator('main').evaluate((el:HTMLElement)=>el.scrollTop)).toBe(y)
      expect(await page.locator('[data-act=latest]').isVisible()).toBe(false)
    }
    await card.click()
    await page.locator('#study-detail').getByText('答复 9').waitFor()
    await page.locator('[data-act=study-command][data-value=end]').click()
    await page.locator('dialog').getByText('重新计满 3 秒').waitFor()
    expect(errors).toEqual([])
  } finally { await browser.close() }
},15000)
