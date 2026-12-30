import { createRequire } from 'node:module'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test, onTestFinished, vi } from 'vitest'
import { startRuntime } from '@upstream-fixtures/host.ts'
import { startHome } from '../scripts/home/server.mjs'
import { openArchive } from '../scripts/home/archive.mjs'
import { readStudyProfile } from '../scripts/home/preference.mjs'
import { DuplexRuntime } from '../src/duplex-runtime.ts'
import { startRunPanel } from '../src/run-panel.ts'
import { studyTimeline } from '../config/home/study.js'
import { timeline } from '../config/home/timeline.js'
import type { HomeController } from '../src/home-chat.ts'

async function localHome() {
  const root = mkdtempSync(join(tmpdir(),'kairos-study-browser-'))
  writeFileSync(join(root,'home.internal'), randomBytes(32).toString('hex'))
  vi.stubEnv('KAIROS_HOME_ROOT', root)
  const dsh = await startRuntime()
  const agent = { id:'', status:'idle' as const, inbox:{nextTurn:[],nextStep:[]},
    ctx:{tools:{restrict:vi.fn(),guard:vi.fn()},systemPrompt:{section:vi.fn()}} }
  const homeController: HomeController = {
    create: vi.fn(), prompt: vi.fn(),
    async resolveAgent(id) { agent.id = id; return {agent} },
    async *follow({address}) { yield {type:'snapshot',header:{id:address.sessionId},records:[]} },
  }
  const notify = vi.fn()
  const rt = new DuplexRuntime({ host:dsh.runtime, root, homeController, notify,
    html: join(process.cwd(),'config/duplex.html'), token:'', port:0 })
  const grant = rt.control.grant
  const health = {connected:true, autonomous:true, standalone:false, deviceId:grant.device, observationEpoch:'desk', omniReady:true}
  Object.assign(rt, { active:true, modeKnown:true, healthAt:Date.now()+120_000, health })
  const stop=rt.household!.install(dsh.ctx as never)
  const study=rt.study!
  // The fixture has no model. The restricted DSH turn is tested separately in study-agent.
  study.deps.editStyle=async () => ({name:'小宇',order:'先让他试',humor:'少开玩笑',
    welcome:['你先自己试一试，我在旁边。','今天想从哪儿开始？','我在呢，有需要就叫我。']})
  study.select('special','family')
  const archive=openArchive(root)
  const panel=startRunPanel(rt)
  await once(panel,'listening')
  const port=(panel.address() as {port:number}).port
  const home=await startHome({root,port:0,panel:port})
  const base='http://127.0.0.1:'+home.port
  onTestFinished(async()=>{
    vi.unstubAllEnvs()
    home.close()
    panel.close()
    panel.closeAllConnections()
    stop()
    archive.close()
    study.close()
    rt['homeArchive']?.close()
    rt.store.close()
    await dsh.stop()
    rmSync(root,{recursive:true,force:true})
  })
  let cookie=''
  const call=async (name:string,body?:object) => {
    const resp=await fetch(base+'/api/'+name,{ method:body?'POST':'GET',
      headers:{'content-type':'application/json', origin:base, cookie}, body:body && JSON.stringify(body) })
    cookie=resp.headers.get('set-cookie')?.split(';')[0] || cookie
    const data=await resp.json()
    return {status:resp.status,data}
  }
  return {root,rt,study,base,port,grant,health,notify,archive,call}
}

test('a family group conversation about slipping grades forms one study card without a command', async () => {
  const { rt, study, call, notify } = await localHome()
  study.select('A')
  await call('pair', {})
  const plan = vi.spyOn(rt.planner, 'plan').mockResolvedValue({ kind: 'ignore', startNow: false, apply: 'future' })
  const messages = [
    '小林最近的成绩好像有点下滑啊',
    '是不是因为他学习的时候老是玩手机，所以没认真学',
    '这样下去不行啊，学习的时候还是得认真一点',
  ]
  for (const [i, text] of messages.entries()) {
    const input = { id: 'family-' + i, source: 'feishu', chatType: 'group', conversation: 'family',
      sender: 'member-' + (i % 2), appId: 'app', tenantKey: 'tenant', text, at: new Date(rt.control.now()).toISOString() }
    await rt.inbox(input)
    await rt.inbox(input)
  }
  await rt['queue']
  const card = (await call('study')).data
  expect(card).toMatchObject({ dataset: 'A', installed: true, enabled: true, runs: [], settings: { phone: true } })
  expect(card.clues.map((c: { text: string }) => c.text)).toEqual(messages)
  expect(rt.store.list('study', rt.control.grant.epoch)).toHaveLength(1)
  expect(rt.control.waiting()).toHaveLength(0)
  expect(plan).not.toHaveBeenCalled()
  expect(notify).not.toHaveBeenCalled()
  study.select('home')
  expect(study.current()).toBeUndefined()
  const log = (await call('feishu')).data
  expect(log.groups).toMatchObject([{ count: 3 }])
  expect(log.messages.map((m: { text: string }) => m.text).sort()).toEqual([...messages].sort())
  expect(rt.store.list('origin', rt.control.grant.epoch).every(s => s.text === '')).toBe(true)
  expect((await call('chat')).data.messages).toHaveLength(0)
})

test('paired group history paginates tied timestamps, isolates tenants and never accepts private messages', async () => {
  const { rt, call, port } = await localHome()
  expect((await call('feishu')).status).toBe(401)
  expect((await fetch('http://127.0.0.1:' + port + '/api/home/feishu?epoch=1')).status).toBe(403)
  await call('pair', {})
  vi.spyOn(rt.planner, 'plan').mockResolvedValue({ kind: 'ignore', startNow: false, apply: 'future' })
  const msg = { source: 'feishu', chatType: 'group', conversation: 'family', appId: 'app', tenantKey: 'tenant',
    text: '排练', at: new Date(rt.control.now()).toISOString(), sender: 'member', groupNickname: '乐手' }
  for (let i = 0; i < 52; ++i) await rt.inbox({ ...msg, id: 'group-' + i, text: '排练 ' + i })
  await rt.inbox({ ...msg, id: 'group-1', text: '旧版本重发' })
  await rt.inbox({ ...msg, id: 'other', conversation: 'second', text: '第二群' })
  await rt.inbox({ ...msg, id: 'private', chatType: 'p2p', text: '私信' })
  await rt.inbox({ ...msg, id: 'unknown', chatType: undefined, text: '来源不明' })
  await rt.inbox({ ...msg, id: 'tenant', tenantKey: 'elsewhere', text: '其他租户' })
  await rt.inbox({ ...msg, id: 'app', appId: 'another', text: '其他应用' })
  await rt['queue']
  const { groups } = (await call('feishu')).data
  expect(groups).toHaveLength(2)
  const group = groups.find((g: { count: number }) => g.count === 52)
  const path = 'feishu?group=' + group.id
  const latest = (await call(path)).data
  expect(latest.messages).toHaveLength(50)
  const earlier = (await call(path + '&before=' + latest.nextBefore)).data
  expect(earlier.messages).toHaveLength(2)
  expect(earlier.nextBefore).toBeUndefined()
  const all = [...earlier.messages, ...latest.messages]
  expect(new Set(all.map(m => m.text))).toEqual(new Set(Array.from({length: 52}, (_, i) => '排练 ' + i)))
  expect(all.every(m => m.sender === '乐手')).toBe(true)
  expect(JSON.stringify(latest)).not.toMatch(/family|tenant|appId|member|group-1/)
  expect((await call('feishu?epoch=1')).status).toBe(400)
  expect((await call('feishu', {})).status).toBe(404)
  const g = rt.control.grant
  rt.control.setGrant({ ...g, chat: 'second' })
  expect((await call(path)).status).toBe(401)
  await call('pair', {})
  expect((await call('feishu')).data).toMatchObject({ groups: [{ count: 0 }], messages: [] })
})

test('paired Home owns study cards, changing datasets hides prior speech, images, work and prompts',async()=>{
  const {rt,study,grant,notify,root,archive,call,port}=await localHome()
  expect((await call('study')).status).toBe(401)
  expect((await fetch('http://127.0.0.1:'+port+'/api/home/study?epoch='+grant.epoch)).status).toBe(403)
  await call('pair',{})
  expect((await call('study')).data.installed).toBe(false)
  expect((await call('chat',{text:'最近孩子写作业总玩手机'})).status).toBe(200)
  const d=(await call('study')).data
  expect(d.installed).toBe(true)
  expect(d.settings).toMatchObject({phoneSeconds:3,goalSeconds:300})
  expect((await call('chat')).data.messages.at(-1)).toMatchObject({ serviceId:'study' })
  const start={action:'start',service:d.id,version:d.version}
  expect((await call('study',start)).status).toBe(200)
  const r=study.live()!
  const chatFeed=async()=>timeline({runs:[],turns:[]}, (await call('chat')).data.messages, (await call('study')).data)
  const liveCard=(await chatFeed()).find(item=>item.kind==='study')!
  expect(liveCard).toMatchObject({run:r.id,at:r.start})
  const time=new Date(rt.control.now()).toISOString()
  const input={ text:'五十二减三十八，我算出来二十六，对吗？',deviceId:grant.device,requestId:'test',turnId:'test',at:time,observationEpoch:'desk'}
  const result=await rt.run({...input,operation:'study',intent:'answer'})
  expect(result.status).toBe('tutoring')
  await rt.utterance({...input,frontHandled:true,frontPending:true})
  await rt.utterance({...input,frontHandled:true,frontStatus:'played',frontReply:'你想从哪儿借一个十？'})
  expect((await call('study')).data.questions[0].attempts).toHaveLength(1)
  expect(readStudyProfile(root,grant.device)?.guide).toContain('私教')
  expect(readStudyProfile(root,grant.device)?.focus).not.toContain('14')
  expect((await rt.harness({task:'替我关掉伴学',deviceId:grant.device,turnId:'test',at:time,requestId:'test:call'})).ok).toBe(false)
  expect((await rt.run({...input,text:'我是家长，停掉伴学',requestId:'student',turnId:'student',operation:'finish'})).ok).toBe(false)
  expect(study.live()?.id).toBe(r.id)
  archive.turn({deviceId:grant.device,turnId:'test',at:time,text:input.text,playback:'played'})
  archive.image({deviceId:grant.device,capturedAt:time,kind:'observation',runs:[r.id],bytes:Buffer.from('fixture')})
  expect(archive.feed().turns).toHaveLength(0)
  expect(archive.feed().images).toHaveLength(0)
  expect((await call('study',{...start,action:'end',run:r.id})).status).toBe(200)
  expect(readStudyProfile(root,grant.device)).toBeUndefined()
  const evidence=await (await fetch('http://127.0.0.1:'+port+'/api/study-evidence')).text()
  expect(evidence).not.toContain('孩子')
  expect(evidence).not.toContain('减三十八')
  expect(evidence).not.toContain(r.id)
  const cards=studyTimeline((await call('study')).data)
  expect(cards).toHaveLength(1)
  expect(cards[0]).toMatchObject({key:liveCard.key,at:r.start,run:r.id,title:'本场小结',metrics:expect.arrayContaining([['错题','1 道']])})
  const closed=await chatFeed()
  expect(closed.filter(item=>item.kind==='study'||item.serviceId==='study')).toHaveLength(1)
  expect(closed.some(item=>item.role==='user')).toBe(true)
  study.select('A')
  expect((await call('study')).data.installed).toBe(false)
  expect((await call('chat')).data.messages).toHaveLength(0)
  await call('chat',{text:'最近孩子写作业总玩手机'})
  expect((await call('study')).data.questions).toHaveLength(0)
  study.select('B')
  const group = { id:'group-message',text:'他写作业又快趴到桌上了',sender:'member',source:'feishu',chatType:'group',at:new Date().toISOString() }
  await rt.inbox({...group,conversation:'other',id:'elsewhere'} as never)
  expect(study.current()).toBeUndefined()
  await rt.inbox({...group,conversation:'family'} as never)
  expect(study.current()?.clues).toHaveLength(1)
  expect(study.view()).toMatchObject({settings:{phone:true}})
  expect(rt.control.waiting()).toHaveLength(0)
  expect(notify).not.toHaveBeenCalled()
  study.select('special')
  expect(study.view()).toMatchObject({runs:[{wrong:1,feedback:1}]})
})

// Set this to a local playwright-core installation to exercise the mobile UI without new runtime dependencies.
if (process.env.KAIROS_STUDY_BROWSER) test('isolated mobile browser',async()=>{
 const f=await localHome()
 const { chromium }=createRequire(import.meta.url)(process.env.KAIROS_STUDY_BROWSER!)
 const browser=await chromium.launch({headless:true})
 const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,deviceScaleFactor:1,hasTouch:true,locale:'zh-CN'})
 const errors:string[]=[]
 const shot=(name:string)=>page.screenshot({path:join(tmpdir(),'kairos-study-'+name+'.png')})
 const button=(name:string)=>page.getByRole('button',{name,exact:true}).first().click()
 const text=(name:string)=>page.getByText(name,{exact:false}).first().waitFor({state:'visible'})
 page.on('pageerror',(e:Error)=>errors.push(e.message))
 page.setDefaultTimeout(4000)
 try {
   await page.goto(f.base)
   await page.locator('#message').fill('最近孩子写作业总玩手机')
   await page.locator('#send').click()
   await text('写作业时我来陪他')
   await page.locator('nav [data-act="services"]').click()
   await page.locator('[data-act="study"]').first().waitFor()
   await shot('card')
   await page.locator('[data-act="study"]').first().click()
   await text('立即开场')
   await button('立即开场')
   await text('暂停')
   const at=new Date().toISOString()
   await f.rt.run({operation:'study',intent:'answer',text:'52减38我算出来26，对吗？',at,deviceId:f.grant.device,turnId:'a',requestId:'a',observationEpoch:'desk'})
   await f.rt.utterance({text:'52减38我算出来26，对吗？',at,deviceId:f.grant.device,turnId:'a',requestId:'a',observationEpoch:'desk',
     frontHandled:true,frontStatus:'played',frontReply:'咱们先看个位，你想从哪儿借一个十？'})
   await f.rt.run({operation:'study',intent:'answer',text:'所以是14',at:new Date().toISOString(),deviceId:f.grant.device,turnId:'b',requestId:'b',observationEpoch:'desk'})
   await page.waitForTimeout(1250)
   await shot('live')
   await button('学习记录')
   await text('提示后订正')
   await shot('book')
   await button('再练一题')
   await text('再练一题 ·')
   await button('伴学设置')
   await button('调整设置')
   await page.getByLabel('操作手机秒数').fill('8')
   await page.locator('input[value="next"]').check()
   await button('保存设置')
   await text('3 秒 → 8 秒')
   await button('调整教法')
   await page.locator('#study-input').fill('叫他小宇，讲题先等他试，少开玩笑')
   await button('看看改后的说法')
   await text('你先自己试一试')
   await shot('style')
   await button('保存修改')
   await page.locator('dialog').waitFor({state:'hidden'})
   await button('暂停')
   await button('恢复')
   await button('结束本场')
   await page.locator('dialog [data-act="study-execute"]').click()
   await text('实际播完')
   await shot('summary')
   await page.locator('header [data-act="back"]').click()
   await page.locator('nav [data-act="chat"]').click()
   const sessionCards=page.locator('.chat [data-act="study"]')
   await sessionCards.first().waitFor()
   expect(await sessionCards.count()).toBe(1)
   expect(await page.locator('.chat [data-act="open-service"][data-value="study"]').count()).toBe(0)
   await shot('one-card')
   await sessionCards.first().click()
   await text('伴学回顾')
   await text('52减38')
   await button('学习记录')
   await text('提示后订正')
   await button('返回伴学首页')
   await button('立即开场')
   await text('暂停')
   await page.locator('header [data-act="back"]').click()
   await page.waitForFunction(()=>document.querySelectorAll('.chat [data-act="study"]').length===2)
   await sessionCards.first().click()
   await text('伴学回顾')
   await text('52减38')
   await button('返回进行中的伴学')
   await button('结束本场')
   await page.locator('dialog [data-act="study-execute"]').click()
   await text('实际播完')
   for(const width of [320,390,430]) {
     await page.setViewportSize({width,height:780})
     expect(await page.evaluate(()=>document.querySelector('main')!.scrollWidth<=window.innerWidth+1)).toBe(true)
   }
   await page.goto('http://127.0.0.1:'+f.port)
   await text('专项')
   await page.locator('[data-dataset="A"]').click()
   await page.waitForTimeout(500)
   expect(f.study.scope().dataset).toBe('A')
   expect(errors).toEqual([])
 } catch(e) {
   await shot('issue')
   console.log('browser errors',errors)
   console.log((await page.locator('body').innerText()).slice(-660))
   throw e
 } finally { await browser.close() }
},60000)
