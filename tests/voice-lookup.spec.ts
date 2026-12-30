import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { HarnessBridge } from '../src/harness-bridge.ts'
import type { HarnessTelemetryEvent, RuntimeLike } from '../src/contracts.ts'
import { recallTask, voiceTasks } from '../src/voice-task.ts'
import { searchWeb } from '../src/voice-lookup.ts'
import { setup } from './run-fixture.ts'

describe('same-device voice results', () => {
  it('rejoins an interrupted ticket after a different conversation, across a restart', async () => {
    const h = setup({}, true)
    let emit!: (e: HarnessTelemetryEvent) => void
    const host = { masterId:'router', sessions:{ prompt: async () => {} },
      telemetry:{ subscribe: (fn: typeof emit) => { emit=fn; return () => {} } } } as unknown as RuntimeLike
    const bridge = new HarnessBridge(host,h.control,()=>h.now)
    onTestFinished(bridge.start())
    const at = new Date(h.now).toISOString()
    const query = '查一个季度的销量增幅'
    const input = { task: query, deviceId: h.grant.device, turnId:'t1', requestId:'t1:c1', at }
    await bridge.delegate(input)
    const lookup = () => recallTask(h.store, h.grant, h.now, '刚才销量的增长百分比')
    expect(lookup().status).toBe('running')
    h.advance(20_000)
    emit({ type:'engine.event', at, event:{ type:'ticket.reported', ticketId:'testing', report:{ state:'done', summary:'增长约百分之八。' } } })
    await expect.poll(() => lookup().status).toBe('completed')
    const a = h.store.list('action',h.grant.epoch)[0]!
    h.store.save('action',{ ...a, phase:'cancelled', result:'interrupted' })
    h.advance(20_000)
    h.store.save('origin',h.source('voice','今天天气怎么样',{answer:'晴天'}))
    h.control.queue({ purpose:'response',content:'无关的播报' },'different')
    h.restart()
    expect(lookup()).toMatchObject({ ok:true, answer:'增长约百分之八。', playback:'interrupted' })
    expect(voiceTasks(h.store,h.grant,h.now)).toHaveLength(1)
    expect(voiceTasks(h.store,{...h.grant,device:'different'},h.now)).toEqual([])
    expect(voiceTasks(h.store,{...h.grant,active:false},h.now)).toEqual([])
    expect(voiceTasks(h.store,{...h.grant,epoch:2},h.now)).toEqual([])
    h.advance(7*86400_000)
    expect(lookup().ok).toBe(false)
    h.store.expire(h.now-7*86400_000)
    expect(h.store.list('voice_task',h.grant.epoch)).toHaveLength(0)
  })
  it('matches only attributable legacy voice completions and never selects a random recent announcement', () => {
    const h=setup()
    const at=h.now
    h.store.save('origin',h.source('voice','上周比赛结果',{id:'voice:board:match',outcome:{ok:true,status:'delegated',summary:''}}))
    h.store.log(h.grant.epoch,at,'harness_task','match:c1','上周比赛结果')
    h.control.queue({purpose:'response',content:'普通播报'},'unrelated')
    expect(voiceTasks(h.store,h.grant,h.now)).toEqual([])
    h.advance(1000)
    h.control.queue({purpose:'response',content:'两队战平'},'harness:match:c1')
    expect(recallTask(h.store,h.grant,h.now,'刚才那个')).toMatchObject({answer:'两队战平'})
    expect(recallTask(h.store,h.grant,h.now,'去年的航班票价').ok).toBe(false)
    expect(recallTask(h.store,h.grant,h.now,'刚才那个航班票价是多少').ok).toBe(false)
  })
  it('hides a task from an unshared activity and never reuses an old live grant', () => {
    const h=setup()
    const id=h.start()
    h.store.save('voice_task',{id:'v',turnId:'t',device:h.grant.device,epoch:h.grant.epoch,at:h.now,query:'查询',status:'completed',answer:'成功'})
    expect(voiceTasks(h.store,h.grant,h.now)).toHaveLength(1)
    h.store.log(h.grant.epoch,h.now,'unshare',id)
    expect(voiceTasks(h.store,h.grant,h.now)).toHaveLength(0)
    h.control.setGrant({...h.grant,active:false})
    expect(voiceTasks(h.store,h.grant,h.now)).toHaveLength(0)
  })
})

describe('DSH search without a ticket', () => {
  it('uses the selected provider and returns bounded source evidence', async () => {
    const search=vi.fn(async (_request: unknown) => ({sources:[
      {url:'https://example.com/match',title:'赛果',summary:'甲队以 2 比 1 获胜',publishedAt:'2026-12-28'},
      {url:'file:///private',title:'bad',snippet:'not allowed'},
    ]}))
    const ctx={get:()=>({search,searchReady:async()=>true}),agents:{get:()=>({model:{current:()=>({provider:'deepseek-account'})}})}}
    const result=await searchWeb(ctx as never,'main','昨天比赛结果',new AbortController().signal)
    expect(search.mock.calls[0]?.[0]).toMatchObject({query:'昨天比赛结果',llmProvider:'deepseek-account'})
    expect(result).toMatchObject({ok:true,sources:['example.com']})
    expect(result.answer).toContain('2 比 1')
    expect(result.answer).not.toContain('not allowed')
  })
  it('returns on cancellation even if the provider is still checking readiness', async () => {
    const controller = new AbortController()
    const search = vi.fn()
    const ctx = { get: () => ({ searchReady: () => new Promise(() => {}), search }) }
    const pending = searchWeb(ctx as never, 'main', '决赛结果', controller.signal)
    controller.abort()
    expect(await pending).toMatchObject({ ok: false })
    expect(search).not.toHaveBeenCalled()
  })
  it('does not claim an answer on provider failure, cancellation or empty results', async () => {
    for(const search of [async()=>{throw new Error('private')},async()=>({sources:[]}),async()=>({sources:[{url:'https://example.com',title:'title only'}]})]) {
      const r=await searchWeb({get:()=>({search})} as never,'main','一个事实',new AbortController().signal)
      expect(r.ok).toBe(false)
      expect(JSON.stringify(r)).not.toContain('private')
    }
  })
})
