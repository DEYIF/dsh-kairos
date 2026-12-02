import { afterEach, describe, expect, it, vi } from 'vitest'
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

  it('sends path and memory frames in order in one VLM request and parses changes', async () => {
    const first = await fixture('frame-1.jpg', Buffer.from([1, 2, 3]))
    const second = new Uint8Array([0, 4, 5, 6, 0]).subarray(1, 4)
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
        { bytes: second, contentType: 'image/jpeg', capturedAt: '2026-11-28T01:00:01Z' },
      ],
    })

    const content = (capturedBody.messages as Array<{ content: unknown[] }>)[0]!.content
    expect(content.slice(1)).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AQID' } },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BAUG' } },
    ])
    expect(content[0]).toMatchObject({ text: expect.stringContaining('第 1 帧，拍摄于 2026-11-28T01:00:00Z；第 2 帧，拍摄于 2026-11-28T01:00:01Z') })
    expect(result).toMatchObject({
      summary: '桌面上有一杯水，随后有人把杯子拿起来',
      changes: ['杯子从桌面被拿起'],
      entities: ['杯子', '人'],
      uncertain: ['人物身份不可见'],
      confidence: 0.7,
      model: 'vision-test',
    })
  })

  it('sends a single memory frame and its capture time without a path', async () => {
    const fakeFetch = vi.fn<typeof fetch>(async () => Response.json({
      choices: [{ message: { content: '桌上有一杯水' } }],
    }))
    const provider = createPerception({ vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' }, {}, fakeFetch)
    const result = await provider?.describeImage?.({
      bytes: new Uint8Array([7, 8, 9]), contentType: 'image/png', capturedAt: '2026-11-28T01:00:00Z',
    })
    expect(result).toEqual({ summary: '桌上有一杯水', model: 'vision-test' })
    const body = JSON.parse(String(fakeFetch.mock.calls[0]?.[1]?.body))
    expect(body.messages[0].content[0].text).toContain('拍摄于 2026-11-28T01:00:00Z')
    expect(body.messages[0].content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,BwgJ' } })
  })

  it('rejects empty and oversized memory frames before calling the provider', async () => {
    const fakeFetch = vi.fn<typeof fetch>()
    const provider = createPerception({ vlmUrl: 'http://127.0.0.1:9000/v1', vlmModel: 'vision-test' }, {}, fakeFetch)
    const contentType = 'image/jpeg'
    await expect(provider?.describeImage?.({ bytes: new Uint8Array(), contentType })).rejects.toThrow('perception image is empty')
    await expect(provider?.describeImage?.({ bytes: new Uint8Array(15 * 1024 * 1024 + 1), contentType }))
      .rejects.toThrow('perception input is too large')
    expect(fakeFetch).not.toHaveBeenCalled()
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
