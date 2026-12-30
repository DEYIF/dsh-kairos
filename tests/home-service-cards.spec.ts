import { expect, it } from 'vitest'
import { executionFacts, serviceCards, serviceClues, serviceSnapshot } from '../config/home/services.js'

const rule = { id:'a', title:'练习', seconds:900, requirements:[], goals:[],
  context:[{ kind:'created', channel:'voice', turnId:'v1', at:1 },{kind:'edited', channel:'home', text:'改成15分钟',at:3}] }
const run = { id:'r1', agreement:'a', title:'练习', start:2, targetSeconds:600, goals:[] }
const data = {
  agreements:[rule, { ...rule, id:'b' }],
  services:[{ runId:'r1', kind:'active' },{ runId:'r1', kind:'queued' },
    { kind:'conditional', agreementId:'b' }, { kind:'queued', runId:'unavailable' }],
  runContexts:{ r1:{ title:'练习', seconds:600, requirements:[], context:[rule.context[0]] } },
}
const voice = { kind:'voice', id:'v1', device:'书房', text:'请帮我计时十分钟', at:1 }
const home = {
  device:'书房', observe:true, turns:[voice],
  runs:[run, { ...run, id:'r2', start:0, end:1, agreement:'past' }, { ...run, id:'r3', start:3, end:4, agreement:'past' }],
}

it('merges active, pending and historical records only by agreement and never by title', () => {
  const cards = serviceCards(data,home)
  expect(cards.map(c=>c.key)).toEqual(['a','b','past'])
  expect(cards[0].queue).toHaveLength(1)
  expect(cards[0].current.kind).toBe('active')
  expect(cards[1].live).toBeUndefined()
  expect(cards[2].historyOnly).toBe(true)
  expect(cards[2].rule).toBeUndefined()
  expect(cards[2].runs.map(r=>r.id)).toEqual(['r3','r2'])
})

it('uses the immutable run snapshot as the basis for a copy when a service is read only', () => {
  const [card] = serviceCards(data,home)
  expect(serviceSnapshot(card,data).seconds).toBe(600)
  expect(card.rule.seconds).toBe(900)
  expect(serviceSnapshot(card,{...data,runContexts:{}})).toMatchObject({seconds:600,title:'练习'})
})

it('resolves the creation request only on its originating device and never treats a start as a clue', () => {
  const [card] = serviceCards(data,home)
  const linked = { ...data, cluesByAgreement:{ a:[...rule.context,{ kind:'started',channel:'voice',turnId:voice.id }] } }
  expect(serviceClues(card,linked,home).map(i=>i.text)).toEqual([voice.text,'改成15分钟'])
  for (const turns of [[],[{...voice,device:'其他'}],[{...voice,id:'another'}],[{...voice,kind:'say'}]]) {
    expect(serviceClues(card,linked,{...home,turns})).toEqual([rule.context[1]])
  }
})

it('shows the linked group premises and original messages, independent of device edits or starts', () => {
  const [card] = serviceCards(data,home)
  const premise = { kind:'premise',channel:'feishu',text:'排练时总被打断',nickname:'老师',excerpt:'总被打断' }
  const created = { kind:'created',channel:'feishu',text:'每次请帮忙计时' }
  const edited = { ...created,kind:'edited',text:'调到三十分钟' }
  const linked = { ...data,cluesByAgreement:{ a:[premise,created,...rule.context,edited] } }
  expect(serviceClues(card,linked,home)).toEqual([premise,created,edited])
  expect(serviceClues({...card,rule:{...card.rule,group:true}},data,home)).toEqual([])
})

it('connects only actual events from this device and run, counting playback on confirmed receipts only', () => {
  const turn = { ...voice,run:run.id,at:12 }
  const observation = { id:'seen', device:home.device,run:run.id,kind:'observation',at:10,text:'提醒',playback:'played' }
  const interrupted = { ...observation,kind:'say',id:'alert',playback:'interrupted',at:11 }
  const events = [interrupted,observation,{...observation,run:'other'},{...observation,device:'别处'},{...observation,kind:'report'}]
  const turns = [turn,{...turn,run:'other'},{...turn,device:'别处'},{...turn,kind:'say'}]
  expect(executionFacts(run,{...home,events,turns})).toEqual({
    observations:1, played:1, turns:1, list:[observation,interrupted,turn],
  })
})

it('shows mixed authorized premises and drops withdrawn observations and reports', () => {
  const obs = { channel:'voice', source:'observation', kind:'premise', eventId:'ev', runId:run.id, text:'观察' }
  const report = { channel:'voice', source:'report', kind:'premise', runId:run.id, text:'报告' }
  const parent = { channel:'home', source:'parent', kind:'premise', text:'最近的需求' }
  const message = { channel:'feishu', source:'feishu', kind:'premise', nickname:'老师', text:'群内约定' }
  const items = [obs,report,parent,message]
  const card = { key:'x' }
  const linked = { cluesByAgreement:{ x:items } }
  const events = [{ id:'ev', kind:'observation', device:home.device, run:run.id }]
  expect(serviceClues(card,linked,{...home,events})).toEqual(items)
  expect(serviceClues(card,linked,{...home,events,observe:false})).toEqual([report,parent,message])
  expect(serviceClues(card,linked,{...home,events,runs:[]})).toEqual([parent,message])
})
