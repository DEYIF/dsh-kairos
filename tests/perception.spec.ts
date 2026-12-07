import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPerception, parseJsonObject } from '../src/perception.ts'

const dirs: string[] = []

async function fixture(name: string, bytes: Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-perception-'))
  dirs.push(dir)
  const path = join(dir, name)
  await writeFile(path, bytes)
  return path
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('perception adapter', () => {
  it('returns undefined when no provider is configured', () => {
    expect(createPerception({}, {})).toBeUndefined()
  })

  it('parses fenced JSON and falls back to plain summary', () => {
    expect(parseJsonObject('```json\n{"summary":"桌上有水","tags":["水"],"confidence":0.8}\n```')).toEqual({
      summary: '桌上有水',
      tags: ['水'],
      confidence: 0.8,
    })
    expect(parseJsonObject('只有一句普通描述')).toEqual({ summary: '只有一句普通描述' })
  })

  it('describes an image through an OpenAI-compatible endpoint', async () => {
    const path = await fixture('frame.jpg', Buffer.from([1, 2, 3, 4]))
    let capturedUrl = ''
    let capturedBody: Record<string, unknown> = {}
    let capturedAuth = ''
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url)
      capturedAuth = String((init?.headers as Record<string, string> | undefined)?.authorization)
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify({
        choices: [{ message: { content: '```json\n{"summary":"桌面上有一杯水","tags":["水杯"],"confidence":0.9}\n```' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const provider = createPerception(
      { vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' },
      { KAIROS_VLM_API_KEY: 'vlm-secret' },
      fakeFetch,
    )
    const result = await provider?.describeImage?.({ path, contentType: 'image/jpeg' })

    expect(capturedUrl).toBe('http://127.0.0.1:9000/v1/chat/completions')
    expect(capturedAuth).toBe('Bearer vlm-secret')
    expect(capturedBody.model).toBe('vision-test')
    expect(JSON.stringify(capturedBody)).toContain('data:image/jpeg;base64,')
    expect(result).toMatchObject({ summary: '桌面上有一杯水', tags: ['水杯'], confidence: 0.9, model: 'vision-test' })
  })

  it('sends multiple frames in one VLM request and parses changes', async () => {
    const first = await fixture('frame-1.jpg', Buffer.from([1, 2, 3]))
    const second = await fixture('frame-2.jpg', Buffer.from([4, 5, 6]))
    let capturedBody: Record<string, unknown> = {}
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          summary: '桌面上有一杯水，随后有人把杯子拿起来',
          tags: ['水杯'],
          changes: ['杯子从桌面被拿起'],
          entities: ['杯子', '人'],
          uncertain: ['人物身份不可见'],
          confidence: 0.7,
        }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const provider = createPerception(
      { vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' },
      {},
      fakeFetch,
    )
    const result = await provider?.describeImages?.({
      frames: [
        { path: first, contentType: 'image/jpeg', capturedAt: '2026-11-28T01:00:00Z' },
        { path: second, contentType: 'image/jpeg', capturedAt: '2026-11-28T01:00:01Z' },
      ],
    })

    const content = (capturedBody.messages as Array<{ content: unknown[] }>)[0]!.content
    expect(content.filter(part => (part as { type?: string }).type === 'image_url')).toHaveLength(2)
    expect(JSON.stringify(capturedBody)).toContain('第 1 帧')
    expect(result).toMatchObject({
      summary: '桌面上有一杯水，随后有人把杯子拿起来',
      changes: ['杯子从桌面被拿起'],
      entities: ['杯子', '人'],
      uncertain: ['人物身份不可见'],
      confidence: 0.7,
      model: 'vision-test',
    })
  })

  it('labels current and previous raw frames separately from fallible task history', async () => {
    const previous = await fixture('previous.jpg', Buffer.from([1, 2, 3]))
    const current = await fixture('current.jpg', Buffer.from([4, 5, 6]))
    const previousAt = '2026-12-04T03:38:43Z'
    const currentAt = '2026-12-04T03:38:52Z'
    const provider = createPerception({ vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' }, {}, async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] }
      expect(messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('历史摘要可能出错') })
      expect(messages[1]).toMatchObject({
        role: 'user',
        content: [
          { type: 'text', text: expect.stringContaining('待核实的旧观察') },
          { type: 'text', text: JSON.stringify({ frame: '上一轮原图', id: 'prior', capturedAt: previousAt }) },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AQID' } },
          { type: 'text', text: JSON.stringify({ frame: '当前帧', capturedAt: currentAt }) },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BAUG' } },
        ],
      })
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        summary: '标记仍在指定区域内', verdict: 'complete', evidenceIds: ['prior'],
      }) } }] })
    })
    await expect(provider?.observeTask?.({
      path: current,
      contentType: 'image/jpeg',
      capturedAt: currentAt,
      goal: '观察标记位置',
      completionCondition: '连续看见标记位于指定区域内',
      recent: [{ id: 'history', observedAt: previousAt, summary: '待核实的旧观察' }],
      previousFrame: { id: 'prior', path: previous, contentType: 'image/jpeg', capturedAt: previousAt },
    })).resolves.toEqual({ summary: '标记仍在指定区域内', verdict: 'complete', evidenceIds: ['prior'] })
  })


  it('requires affirmative, quoted text-only confirmation before requesting a first observation', async () => {
    let output = '{"start":true,"quote":"该浇花了","person":"柚子"}'
    let status = 200
    let calls = 0
    const context = ['雨已经停了。', '黄色围裙是柚子的。']
    const provider = createPerception({ vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' }, {}, async (url, init) => {
      calls++
      expect(String(url)).toBe('http://127.0.0.1:9000/v1/chat/completions')
      const body = JSON.parse(String(init?.body))
      expect(body).toMatchObject({ model: 'vision-test', temperature: 0 })
      expect(body.messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('将来的安排') })
      expect(body.messages[0].content).toContain('句首称呼通常指受话人')
      expect(body.messages[1]).toMatchObject({ role: 'user', content: expect.any(String) })
      expect(JSON.parse(body.messages[1].content)).toMatchObject({
        context, personName: '柚子', personAliases: ['小柚'], personDescription: '黄色围裙', goal: '观察柚子浇花',
      })
      return Response.json({ choices: [{ message: { content: output } }] }, { status })
    })
    const input = {
      message: '小柚，该浇花了。', context, personName: '柚子', personAliases: ['小柚'],
      personDescription: '黄色围裙', goal: '观察柚子浇花',
    }
    const assess = provider?.assessObservationStart
    expect(assess).toBeDefined()
    await expect(assess!(input)).resolves.toBe(true)
    await expect(assess!({ ...input, message: '以后浇花时记得关水龙头。' })).resolves.toBe(false)
    output = '{"start":true,"quote":"该浇花了","person":"小柚"}'
    await expect(assess!(input)).resolves.toBe(true)
    output = '{"start":true,"quote":"我现在去浇花","person":"大明"}'
    await expect(assess!({ ...input, message: '柚子，我是大明，我现在去浇花。' })).resolves.toBe(false)
    output = '{"start":false,"quote":"","person":""}'
    await expect(assess!(input)).resolves.toBe(false)
    output = '{"start":true,"quote":"该浇花了","person":"柚子","unrecognized":true}'
    await expect(assess!(input)).resolves.toBe(false)
    output = 'malformed reply'
    await expect(assess!(input)).resolves.toBe(false)
    output = '{"start":true,"quote":"该浇花了","person":"柚子"}'
    status = 503
    await expect(assess!(input)).resolves.toBe(false)
    await expect(assess!({ ...input, signal: AbortSignal.abort() })).resolves.toBe(false)
    expect(calls).toBe(8)
  })

  it('checks the person to whom a proposed standing agreement applies', async () => {
    const message = '今后大明浇完花都要关水龙头。'
    const provider = createPerception({ vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' }, {}, async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body))
      expect(messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('长期约定对以后反复进行的活动有效') })
      expect(messages[0].content).toContain('该规则实际适用的人')
      return Response.json({ choices: [{ message: { content: JSON.stringify({ start: true, quote: message, person: '大明' }) } }] })
    })
    const input = { mode: 'agreement' as const, message, context: [], personDescription: '', goal: '浇完花后关水龙头' }
    await expect(provider?.assessObservationStart?.({ ...input, personName: '大明' })).resolves.toBe(true)
    await expect(provider?.assessObservationStart?.({ ...input, personName: '柚子' })).resolves.toBe(false)
  })

  it('links an eligible standing agreement or requires a quoted ongoing request', async () => {
    const agreements = [
      { id: 'rule-1', activity: '做烘焙', condition: '烤箱的计时器归零' },
      { id: 'rule-2', activity: '手工缝纫', condition: '缝纫机上缺少护罩' },
    ]
    const basis = '我现在要做小饼干了'
    let result = { start: true, quote: basis, person: '周周', agreementId: 'rule-1' as string | null, serviceQuote: '' }
    const provider = createPerception({ vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' }, {}, async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body))
      expect(messages[0].content).toContain('允许同义表述')
      expect(messages[0].content).toContain('当前消息本身还必须支持提案中的持续服务')
      expect(JSON.parse(messages[1].content).agreements).toEqual(agreements)
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] })
    })
    const input = {
      agreements, message: `我是周周，${basis}。`, context: [], personName: '周周', personDescription: '', goal: '观察做饼干',
    }
    await expect(provider?.assessObservationPlan?.(input)).resolves.toEqual({ agreementId: 'rule-1' })
    result = { ...result, agreementId: 'not-eligible' }
    await expect(provider?.assessObservationPlan?.(input)).resolves.toBeUndefined()
    result = { ...result, agreementId: null }
    await expect(provider?.assessObservationPlan?.(input)).resolves.toBeUndefined()

    const service = '面团醒好之前帮我注意碗盖有没有合严'
    result = { ...result, serviceQuote: service }
    await expect(provider?.assessObservationPlan?.(input)).resolves.toBeUndefined()
    await expect(provider?.assessObservationPlan?.({ ...input, message: input.message + service })).resolves.toEqual({})
  })

  it('checks activity and intervention separately using only relevant semantic context', async () => {
    const path = await fixture('garden.jpg', Buffer.from([1, 2, 3]))
    let result = { summary: '水壶刚被拿起', activity: 'not_started', intervention: 'detected', evidenceIds: [] as string[] }
    const provider = createPerception({ vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' }, {}, async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] }
      expect(messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('物件出现不等于正在使用') })
      const userInput = JSON.stringify(messages[1])
      expect(userInput).toContain('花园工具标识')
      expect(userInput).toContain('水龙头仍在出水')
      expect(userInput).not.toContain('feishu-internal-')
      expect(userInput).not.toContain('提醒水龙头')
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] })
    })
    const task = {
      path, contentType: 'image/jpeg', goal: '浇水', completionCondition: '收好工具',
      recent: [],
      inferred: {
        conversation: 'feishu-internal-group', sourceMessageId: 'feishu-internal-message', personId: 'feishu-internal-person',
        personDescription: '花园工具标识', activityStartCondition: '用水壶浇水',
        intervention: { agreementId: 'rule', agreementRevision: 'v1', condition: '水龙头仍在出水', speech: '提醒水龙头' },
      },
    }
    await expect(provider?.observeTask?.(task)).resolves.toMatchObject({ activity: 'not_started', intervention: 'unknown' })
    result = { ...result, activity: 'started' }
    await expect(provider?.observeTask?.(task)).resolves.toMatchObject({ activity: 'started', intervention: 'detected' })
    result = { ...result, activity: 'ended' }
    await expect(provider?.observeTask?.(task)).resolves.toMatchObject({ activity: 'unknown', intervention: 'unknown' })
    await expect(provider?.observeTask?.({ ...task, activityStarted: true })).resolves.toMatchObject({
      activity: 'ended', intervention: 'unknown', verdict: 'complete',
    })
    result = { ...result, activity: 'started', evidenceIds: ['unknown-prior'] }
    await expect(provider?.observeTask?.(task)).resolves.toEqual({ summary: result.summary, verdict: 'unknown', evidenceIds: [] })
  })

  it('checks a proposed end against the first confirmed active frame independently of recent history', async () => {
    const reference = await fixture('working.jpg', Buffer.from([1, 3, 5]))
    const current = await fixture('current.jpg', Buffer.from([2, 4, 6]))
    let mainDecision = 'clear'
    let endProof = { ended: true, summary: '围栏已扣紧，工具已挂回原处', subjectEvidence: '目标在围栏旁，戴着同一副手套' }
    let checks = 0
    const provider = createPerception({ vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' }, {}, async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body))
      let response: Record<string, unknown> = {
        activity: 'started', summary: '目标仍在工作区域', intervention: mainDecision, evidenceIds: ['recent'],
      }
      if (messages[0].content.includes('停止一次观察任务')) {
        checks++
        expect(messages[1].content).toEqual([
          { type: 'text', text: JSON.stringify({ personDescription: '戴绿色手套的人', completionCondition: '扣好围栏并挂回工具' }) },
          { type: 'text', text: '第一张：确认活动进行中' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AQMF' } },
          { type: 'text', text: '第二张：当前' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AgQG' } },
        ])
        response = endProof
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] })
    })
    const input = {
      path: current, contentType: 'image/jpeg', goal: '收拾庭院', completionCondition: '扣好围栏并挂回工具',
      recent: [{ id: 'recent', observedAt: '2026-12-07T09:00:00+08:00', summary: '历史摘要把围栏记为打开' }],
      activityReferenceFrame: { id: 'first-active', path: reference, contentType: 'image/jpeg' },
      inferred: {
        conversation: 'garden', sourceMessageId: 'plan', personId: 'gardener', personDescription: '戴绿色手套的人',
        activityStartCondition: '正在整理工具',
        intervention: { agreementId: 'rule', agreementRevision: '1', condition: '工具置于通道上', speech: '请收好工具' },
      },
    }
    await expect(provider?.observeTask?.({ ...input, activityStarted: true })).resolves.toEqual({
      activity: 'ended', verdict: 'complete', intervention: 'unknown', evidenceIds: ['first-active'],
      summary: '目标在围栏旁，戴着同一副手套。围栏已扣紧，工具已挂回原处',
    })
    endProof = { ...endProof, subjectEvidence: '' }
    await expect(provider?.observeTask?.({ ...input, activityStarted: true })).resolves.toMatchObject({
      activity: 'started', intervention: 'clear', evidenceIds: ['recent'],
    })
    mainDecision = 'detected'
    await expect(provider?.observeTask?.({ ...input, activityStarted: true })).resolves.toMatchObject({
      activity: 'started', intervention: 'detected', evidenceIds: ['recent'],
    })
    await expect(provider?.observeTask?.(input)).resolves.toMatchObject({ activity: 'started', intervention: 'detected' })
    expect(checks).toBe(2)
  })

  it('transcribes audio through an OpenAI-compatible endpoint', async () => {
    const path = await fixture('clip.wav', Buffer.from('RIFFtest'))
    let capturedUrl = ''
    let capturedForm: FormData | undefined
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url)
      capturedForm = init?.body as FormData
      return new Response(JSON.stringify({ text: '下午三点开会', language: 'zh' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const provider = createPerception(
      { asrUrl: 'http://127.0.0.1:9000/v1', asrModel: 'asr-test' },
      {},
      fakeFetch,
    )
    const result = await provider?.transcribeAudio?.({ path, contentType: 'audio/wav' })

    expect(capturedUrl).toBe('http://127.0.0.1:9000/v1/audio/transcriptions')
    expect(capturedForm?.get('model')).toBe('asr-test')
    expect(capturedForm?.get('file')).toBeInstanceOf(Blob)
    expect(result).toMatchObject({ transcript: '下午三点开会', language: 'zh', model: 'asr-test' })
  })

  it('transcribes audio through Qwen chat completions with input_audio', async () => {
    const path = await fixture('clip.wav', Buffer.from('RIFFtest'))
    let capturedUrl = ''
    let capturedBody: Record<string, unknown> = {}
    let capturedAuth = ''
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url)
      capturedAuth = String((init?.headers as Record<string, string> | undefined)?.authorization)
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify({
        choices: [{ message: { content: '下午三点开会' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const provider = createPerception(
      {
        asrUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
        asrModel: 'qwen3-asr-flash',
      },
      { KAIROS_ASR_API_KEY: 'asr-secret' },
      fakeFetch,
    )
    const result = await provider?.transcribeAudio?.({ path, contentType: 'audio/wav' })

    expect(capturedUrl).toBe('https://maas.qianwenaiapi.com/compatible-mode/v1/chat/completions')
    expect(capturedAuth).toBe('Bearer asr-secret')
    expect(capturedBody.model).toBe('qwen3-asr-flash')
    expect(JSON.stringify(capturedBody)).toContain('input_audio')
    expect(JSON.stringify(capturedBody)).toContain('data:audio/wav;base64,')
    expect(JSON.stringify(capturedBody)).not.toContain('"format"')
    expect(result).toMatchObject({ transcript: '下午三点开会', model: 'qwen3-asr-flash' })
  })
})
