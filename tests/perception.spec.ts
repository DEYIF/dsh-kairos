import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
    expect(content).toMatchObject([
      { type: 'text', text: expect.stringContaining('summary 只写末帧可见状态') },
      { type: 'text', text: '第 1 帧，拍摄于 2026-11-28T01:00:00Z' },
      { type: 'image_url' },
      { type: 'text', text: '第 2 帧，拍摄于 2026-11-28T01:00:01Z' },
      { type: 'image_url' },
    ])
    expect(JSON.stringify(capturedBody)).toContain('本次共 2 帧')
    expect(JSON.stringify(capturedBody)).not.toContain('5 秒内按顺序采集的 5 帧')
    expect(result).toMatchObject({
      summary: '桌面上有一杯水，随后有人把杯子拿起来',
      changes: ['杯子从桌面被拿起'],
      entities: ['杯子', '人'],
      uncertain: ['人物身份不可见'],
      confidence: 0.7,
      model: 'vision-test',
    })
  })

  it('reads all scheduled checks in one request, using only the final frame for the current vote', async () => {
    const path = await fixture('sensor.jpg', Buffer.from([1, 2, 3]))
    const frames = [1, 2].map(() => ({ path, contentType: 'image/jpeg' }))
    const prompts: string[] = []
    const provider = createPerception({ vlmUrl: 'http://example.invalid/v1', vlmModel: 'test' }, {}, async (_, init) => {
      prompts.push(JSON.parse(String(init?.body)).messages[0].content[0].text)
      const samples = [
        { serviceId: 'stopped', frameValues: ['yes', 'yes'], reason: 'unrequested' },
        { serviceId: 'b', frameValues: ['unknown', 'yes'], reason: 'visible' },
        { serviceId: 'a', value: 'yes', frameValues: ['yes', 'no'], reason: 'absent at end' },
        { serviceId: 'c', frameValues: ['yes'], reason: 'wrong length' },
        { serviceId: 'd', frameValues: ['yes', 'yes'], reason: 'first' },
        { serviceId: 'd', frameValues: ['yes', 'no'], reason: 'second' },
        { serviceId: 'e', frameValues: ['no', 'maybe'], reason: 'invalid' },
        { serviceId: 'f', frameValues: ['no', 'yes'], reason: '  ' },
        { serviceId: 'g', frameValues: ['no', 'unknown'], reason: 'occluded' },
      ]
      const content = JSON.stringify({ summary: 'two frames', visualSamples: samples })
      return Response.json({ choices: [{ message: { content } }] })
    })
    const visualChecks = Array.from('abcdefgh', serviceId => ({ serviceId, condition: 'check ' + serviceId, mode: 'once' }))
    const result = await provider!.describeImages!({ frames, visualChecks })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('check a')
    expect(prompts[0]).toContain('check h')
    expect(result.visualSamples).toEqual([
      { serviceId: 'a', value: 'no', frameValues: ['yes', 'no'], reason: 'absent at end' },
      { serviceId: 'b', value: 'yes', frameValues: ['unknown', 'yes'], reason: 'visible' },
      { serviceId: 'g', value: 'unknown', frameValues: ['no', 'unknown'], reason: 'occluded' },
    ])
    expect((await provider!.describeImages!({ frames })).visualSamples).toBeUndefined()
    expect(prompts[1]).not.toContain('visualSamples')
  })

  it('distinguishes a single-frame reading from a missing scheduled response', async () => {
    const path = await fixture('single.jpg', Buffer.from([3]))
    const answers = [{ summary: 'ok', visualSamples: [{ serviceId: 'a', reason: 'clear', value: 'yes' }] }, { summary: 'ok' }]
    const provider = createPerception({ vlmUrl: 'http://example.invalid/v1', vlmModel: 'test' }, {}, async () =>
      Response.json({ choices: [{ message: { content: JSON.stringify(answers.shift()) } }] }))
    const input = { path, contentType: 'image/jpeg', visualChecks: [{ serviceId: 'a', condition: 'clear', mode: 'continuous' }] }
    expect((await provider!.describeImage!(input)).visualSamples).toEqual([
      { serviceId: 'a', value: 'yes', frameValues: ['yes'], reason: 'clear' },
    ])
    expect((await provider!.describeImage!(input)).visualSamples).toEqual([])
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

  it('keeps baseline IMAGE_PROMPT free of hardcoded objects and appends runtime focusHint when provided', async () => {
    const path = await fixture('frame.jpg', Buffer.from([1, 2, 3, 4]))
    const prompts: string[] = []
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: Array<{ type: string; text?: string }> }> }
      const textPart = body.messages[0]!.content.find(part => part.type === 'text')?.text ?? ''
      prompts.push(textPart)
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ summary: '桌面上放着笔记本和卡片', confidence: 0.9 }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const provider = createPerception(
      { vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' },
      {},
      fakeFetch,
    )

    await provider?.describeImage?.({ path, contentType: 'image/jpeg' })
    await provider?.describeImage?.({
      path,
      contentType: 'image/jpeg',
      focusHint: '近期活跃记忆实体（MemoProAgent）：门禁卡、会议材料',
    })

    expect(prompts).toHaveLength(2)
    expect(prompts[0]).not.toContain('门禁卡')
    expect(prompts[0]).not.toContain('钥匙')
    expect(prompts[0]).not.toContain('雨伞')
    expect(prompts[0]).not.toContain('药盒')
    expect(prompts[0]).not.toContain('动态关注线索')
    expect(prompts[1]).toContain('动态关注线索')
    expect(prompts[1]).toContain('近期活跃记忆实体（MemoProAgent）：门禁卡、会议材料')
  })

  it('hot-loads perception-image.md override from configDir and still appends focusHint', async () => {
    const path = await fixture('frame.jpg', Buffer.from([1, 2, 3, 4]))
    const configDir = await mkdtemp(join(tmpdir(), 'kairos-cfg-'))
    dirs.push(configDir)
    await mkdir(join(configDir, 'prompts'), { recursive: true })
    await writeFile(join(configDir, 'prompts', 'perception-image.md'), 'CUSTOM_PERCEPTION_BASE', 'utf8')

    let sentPrompt = ''
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: Array<{ type: string; text?: string }> }> }
      sentPrompt = body.messages[0]!.content.find(part => part.type === 'text')?.text ?? ''
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ summary: '桌面画面', confidence: 0.9 }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const provider = createPerception(
      { vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test', configDir },
      {},
      fakeFetch,
    )
    await provider?.describeImage?.({ path, contentType: 'image/jpeg', focusHint: '动态实体A' })
    expect(sentPrompt).toContain('CUSTOM_PERCEPTION_BASE')
    expect(sentPrompt).toContain('动态实体A')
  })
})
