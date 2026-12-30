import { describe, expect, it, vi } from 'vitest'
import { renderItem, timeline } from '../config/home/timeline.js'
import { clueSource, createServices, serviceClues } from '../config/home/services.js'

const esc = (text: string) => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;')
const ui = {
  esc, icon: () => '', logo: '', clock: () => '11:00',
  btn: (act: string, body: string, value: string, cls: string) =>
    `<button data-act="${act}" data-value="${esc(value)}" class="${cls}">${body}</button>`,
}
const message = (fields: Record<string, unknown>) =>
  renderItem({ kind:'message', role:'assistant', at:1, text:'已添加「阅读」', ...fields }, ui)

describe('Home household cards', () => {
  it('shows one service entry until execution and keeps manual replies as ordinary bubbles', () => {
    const home = { turns:[], runs:[] }
    const request = { role:'user', text:'帮我安排阅读', at:1 }
    const reply = { role:'assistant', text:'已安排阅读', serviceId:'read', at:2 }
    const notice = { ...reply, proactive:true, at:3 }
    const messages = [request,reply,notice,{ ...notice,at:4 },{...notice,serviceId:'other', at:5}]
    const before = timeline(home,messages)
    expect(before.map(i=>i.serviceId)).toEqual([undefined,'read','other'])
    const started = timeline({ ...home,runs:[{id:'r',agreement:'read',start:6}] },messages)
    expect(started.map(i=>i.kind)).toEqual(['message','message','message','run'])
    expect(started[0]).toMatchObject(request)
    expect(renderItem(started[1],ui)).toContain(reply.text)
    expect(renderItem(started[1],ui)).not.toContain('open-service')
    expect(started[2].serviceId).toBe('other')
    expect(reply.serviceId).toBe('read')
  })

  it('combines study setup notifications from Home and the family group with the first run', () => {
    const home = { turns:[], runs:[] }
    const reply = { role:'assistant', text:'我来陪他', serviceId:'study', at:2 }
    const messages = [{role:'user',text:'孩子写作业总分心',at:1},reply,{...reply,proactive:true,at:3}]
    const study = { id:'a', at:1, installed:true, enabled:true, clues:[{from:'home'}], runs:[] }
    const cards = (data:object) => timeline(home,messages,data).filter(i=>i.kind==='study'||i.serviceId==='study')
    expect(cards(study)).toMatchObject([reply])
    const group = { ...study, clues:[{from:'feishu'}] }
    expect(cards(group)).toMatchObject([{kind:'study',foot:'来自家庭群'}])
    const run = { id:'r', start:4, events:[], turns:[], elapsed:0, leaves:0, played:0, wrong:0 }
    for (const data of [study,group]) {
      expect(cards({...data,runs:[run]})).toMatchObject([{kind:'study',run:'r',at:4}])
    }
  })

  it('links installed services only by their real agreement id, without a second confirmation', () => {
    const html = message({ serviceId:'rule-2', text:'已更新「<阅读>」' })
    expect(html).toContain('data-act="open-service" data-value="rule-2"')
    expect(html).toContain('已更新「&lt;阅读>」')
    expect(html).not.toContain('proposal')
    expect(message({ serviceId:'rule-2', proactive:true })).toContain('Kairos 主动安排')
    expect(message({ serviceId:' ' })).not.toContain('open-service')
  })

  it('preserves the original suggestion for the existing proposal editor, without applying it on click', () => {
    const suggestion = '下次阅读时提醒我看 "<远方>"'
    const html = message({ proactive:true, suggestion, text:'有一项安排可以考虑。' })
    expect(html).toContain(`data-act="proposal" data-value="${esc(suggestion)}"`)
    expect(html).toContain('尚未启用')
    expect(html).toContain('Kairos 主动建议')
    expect(html).not.toContain('open-service')
    expect(html).not.toContain('<远方>')
    const api = vi.fn(), modal = vi.fn()
    const services = createServices({ api, modal, ...ui })
    services.handle('proposal',suggestion)
    expect(api).not.toHaveBeenCalled()
    expect(modal).toHaveBeenCalledWith('确认建议',expect.stringContaining(`>${esc(suggestion)}</textarea>`))
  })

  it('distinguishes proactive text from ordinary replies and preserves legacy proposals', () => {
    const note = message({ proactive:true, text:'要不要先休息一会儿？' })
    expect(note).toContain('Kairos 主动消息')
    expect(note).not.toContain('button')
    expect(message({ text:'好' })).not.toContain('delivery-tag')
    expect(message({ proposal:'先听完再回答' })).toContain('data-act="proposal" data-value="先听完再回答"')
    expect(message({ role:'user', proactive:true, serviceId:'a', suggestion:'建议', proposal:'原文' })).not.toMatch(/button|delivery-tag/)
  })

  it('attributes parent messages and discoveries separately while retaining the original source text', () => {
    const premise = { kind:'premise', channel:'home', homeIntent:'request', text:'午后想听点音乐' }
    const found = { kind:'created', channel:'home', homeIntent:'discovery', text:'连续两次提出午后想听音乐' }
    const data = { cluesByAgreement:{ a:[premise,found] } }
    const items = serviceClues({ key:'a' },data,{ turns:[] })
    expect(items).toEqual([premise,found])
    expect(items.map(clueSource)).toEqual([
      { author:'家长 · APP', channel:'家长的 APP 原话' },
      { author:'Kairos', channel:'Kairos 主动发现', discovery:true },
    ])
    expect(clueSource({ channel:'home' }).author).toBe('手机设置')
    expect(clueSource({ ...found, channel:'feishu', nickname:'小张' }).author).toBe('小张')
  })

  it('keeps a stable anchor when rolling history refreshes and disambiguates simultaneous messages', () => {
    const home = { turns:[], runs:[] }
    const messages = [1,2,2,3].map((at,i) => ({ role:'assistant', text:String(i), at }))
    const before = timeline(home,messages.slice(0,3)).map(i=>i.key)
    const after = timeline(home,messages.slice(1)).map(i=>i.key)
    expect(new Set(after).size).toBe(3)
    expect(after.slice(0,2)).toEqual(before.slice(1))
  })
})
