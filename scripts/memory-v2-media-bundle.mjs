import { lstat, mkdtemp, open, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { createSemanticExtractor } from '../src/memory-v2/extractor.ts'
import { createPerception } from '../src/perception.ts'
import { sourceTimestamp } from '../src/source-time.ts'
import { replayRecordedBundle, validateRecordedBundle } from './memory-v2-recorded-bundle.mjs'

const mib = 1024 * 1024
const manifestSize = mib
const maxBytes = 64 * mib
const maxAudioBytes = 30 * mib
const maxImageBytes = 15 * mib
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u)
const timestamp = z.string().refine(value => sourceTimestamp(value) !== undefined)
const localPath = z.string().min(1).max(240)
const excerpt = {
  id: identifier,
  sourceId: identifier,
  capturedFrom: timestamp,
  capturedTo: timestamp.optional(),
  receivedAt: timestamp.optional(),
}
const frame = z.strictObject({ path: localPath, capturedAt: timestamp.optional() })
const mediaSchema = z.looseObject({
  dialogue: z.array(z.strictObject({
    ...excerpt, capturedTo: timestamp, audioPath: localPath, speakerId: identifier, addresseeId: identifier, episodeId: identifier.optional(),
  })).max(200).default([]),
  observations: z.array(z.union([
    z.strictObject({ ...excerpt, episodeId: identifier, frames: z.array(frame).min(1).max(8) }),
    z.strictObject({ ...excerpt, episodeId: identifier, text: z.string().trim().min(1).max(4000) }),
  ])).max(1000).default([]),
})

export function validateMediaBundle(raw) {
  const parsed = mediaSchema.safeParse(raw)
  if (!parsed.success) {
    const fields = parsed.error.issues.map(issue => issue.path.join('.') || '<bundle>')
    throw new Error(`Invalid media bundle fields: ${[...new Set(fields)].join(', ')}`)
  }
  const { dialogue, observations, ...manifest } = parsed.data
  const structured = validateRecordedBundle({
    ...manifest,
    dialogue: dialogue.map(({ audioPath, ...item }) => ({ ...item, text: 'Reviewed audio clip' })),
    observations: observations.map(item => {
      if (!('frames' in item)) return item
      const { frames, ...info } = item
      return { ...info, text: 'Reviewed image frames' }
    }),
  })
  const sources = new Map(structured.sources.map(source => [source.id, source.kind]))
  for (const [index, item] of observations.entries()) {
    if (('frames' in item ? 'vlm' : 'connector') !== sources.get(item.sourceId)) {
      throw new Error(`Media and source kind disagree in observations[${index}]`)
    }
    if (!('frames' in item)) continue
    const start = Date.parse(sourceTimestamp(item.capturedFrom))
    const end = item.capturedTo ? Date.parse(sourceTimestamp(item.capturedTo)) : start + 1
    let earliest = start
    for (const image of item.frames) {
      if (!image.capturedAt) continue
      const capturedAt = Date.parse(sourceTimestamp(image.capturedAt))
      if (capturedAt < earliest || capturedAt >= end) throw new Error(`Invalid frame time in observations[${index}]`)
      earliest = capturedAt
    }
  }
  if (!dialogue.length && !observations.some(item => 'frames' in item)) {
    throw new Error('A media bundle requires at least one reviewed WAV or image frame')
  }
  return { ...structured, dialogue, observations }
}

export async function loadMediaBundle(path) {
  const manifest = await realpath(path)
  const bytes = await readBoundedFile(manifest, manifestSize)
  let raw
  try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw new Error('Expected a valid UTF-8 media bundle') }
  return { bundle: validateMediaBundle(raw), baseDir: dirname(manifest) }
}

function pathParts(value) {
  const parts = value.split(/[\\/]/u)
  if (parts.some(part => !part || part === '.' || part === '..' || /[:\u0000]/u.test(part))) {
    throw new Error('Media paths must be relative to the bundle directory')
  }
  return parts
}

async function readBoundedFile(path, limit) {
  const expected = await lstat(path)
  if (!expected.isFile() || expected.size < 1 || expected.size > limit) throw new Error('File is empty, non-regular or exceeds the input limit')
  const file = await open(path, 'r')
  try {
    const opened = await file.stat()
    if (!opened.isFile() || (expected.dev !== opened.dev || expected.ino !== opened.ino)
      || opened.size < 1 || opened.size > limit) throw new Error('File changed while opening or exceeds the input limit')

    const bytes = Buffer.alloc(opened.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== opened.size) throw new Error('File size changed while reading')
    return bytes.subarray(0, offset)
  } finally {
    await file.close()
  }
}

function mediaFormat(path, kind) {
  const extension = extname(path).toLowerCase()
  if (kind === 'asr' && extension === '.wav') return { extension, contentType: 'audio/wav' }
  if (kind === 'vlm' && (extension === '.jpg' || extension === '.jpeg')) return { extension, contentType: 'image/jpeg' }
  if (kind === 'vlm' && extension === '.png') return { extension, contentType: 'image/png' }
  throw new Error('Reviewed audio must be WAV and image frames must be JPEG or PNG')
}

function checkSignature(bytes, format) {
  const { contentType } = format
  const matches = contentType === 'audio/wav'
    ? bytes.length >= 44 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE'
    : contentType === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8
  if (!matches) throw new Error('Media header does not match the declared format')
}

async function withStagedMedia(bundle, baseDir, useMedia) {
  if (typeof baseDir !== 'string' || !baseDir) throw new Error('Supply the local media bundle directory')
  const root = await realpath(baseDir)
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected a local media bundle directory')
  const stage = await mkdtemp(join(tmpdir(), 'kairos-reviewed-media-'))
  const staged = new Map()
  const files = []
  let remaining = maxBytes
  async function stageFile(path, kind) {
    const parts = pathParts(path)
    const key = kind + ':' + parts.join('/')
    const existing = staged.get(key)
    if (existing) {
      if (existing.byteLength > remaining) throw new Error('Reviewed media exceeds the bundle input limit')
      remaining -= existing.byteLength
      return
    }
    const format = mediaFormat(path, kind)
    try {
      const name = await realpath(resolve(root, ...parts))
      const inside = relative(root, name)
      if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
        throw new Error('Media path resolves outside the bundle directory')
      }
      const limit = kind === 'asr' ? maxAudioBytes : maxImageBytes
      const bytes = await readBoundedFile(name, Math.min(limit, remaining))
      checkSignature(bytes, format)
      const filename = join(stage, String(files.length + 1) + format.extension)
      files.push(filename)
      await writeFile(filename, bytes, { flag: 'wx', mode: 0o600 })
      remaining -= bytes.length
      staged.set(key, { byteLength: bytes.length, input: { path: filename, contentType: format.contentType } })
    } catch (error) {
      if (error?.code) throw new Error('A reviewed media file could not be read')
      throw error
    }
  }
  try {
    for (const item of bundle.dialogue) await stageFile(item.audioPath, 'asr')
    for (const item of bundle.observations) {
      for (const image of item.frames ?? []) await stageFile(image.path, 'vlm')
    }
    return await useMedia((path, kind) => staged.get(kind + ':' + pathParts(path).join('/')).input)
  } finally {
    for (const filename of files) await rm(filename, { force: true })
    await rmdir(stage)
  }
}

function usableExcerpt(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('Model did not return a usable media excerpt')
  return text.trim().slice(0, 4000)
}

export async function materializeMediaBundle(raw, { baseDir, perception } = {}) {
  const bundle = validateMediaBundle(raw)
  const visual = bundle.observations.filter(item => 'frames' in item)
  if (bundle.dialogue.length && typeof perception?.transcribeAudio !== 'function') {
    throw new Error('Configure ASR for reviewed audio clips')
  }
  if (visual.some(item => item.frames.length > 1) && typeof perception?.describeImages !== 'function') {
    throw new Error('Configure a VLM that supports multiple image frames')
  }
  if (visual.length && typeof perception?.describeImages !== 'function' && typeof perception?.describeImage !== 'function') {
    throw new Error('Configure VLM for reviewed image frames')
  }

  return withStagedMedia(bundle, baseDir, async stagedFile => {
    const dialogue = []
    for (const { audioPath, ...item } of bundle.dialogue) {
      let result
      try { result = await perception.transcribeAudio(stagedFile(audioPath, 'asr')) }
      catch { throw new Error('ASR could not process a reviewed audio clip') }
      dialogue.push({ ...item, text: usableExcerpt(result?.transcript) })
    }
    const observations = []
    for (const item of bundle.observations) {
      if (!('frames' in item)) {
        observations.push(item)
        continue
      }
      const { frames, ...info } = item
      const images = frames.map(({ path, capturedAt }) => ({
        ...stagedFile(path, 'vlm'), ...(capturedAt === undefined ? {} : { capturedAt: sourceTimestamp(capturedAt) }),
      }))
      let result
      try {
        result = perception.describeImages
          ? await perception.describeImages({ frames: images })
          : await perception.describeImage(images[0])
      } catch { throw new Error('VLM could not process a reviewed image clip') }
      observations.push({ ...info, text: usableExcerpt(result?.summary) })
    }
    return validateRecordedBundle({ ...bundle, dialogue, observations })
  })
}

export function createMediaReplayPerception(options, { env = process.env, fetchImpl = fetch } = {}) {
  for (const value of [options.asrUrl, options.vlmUrl]) {
    if (value === undefined) continue
    let url
    try { url = new URL(value) } catch { throw new Error('Configure a valid ASR or VLM URL') }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Media replay requires HTTP(S) endpoints without URL credentials')
    }
  }
  return createPerception(options, {
    KAIROS_ASR_API_KEY: env.KAIROS_REPLAY_ASR_API_KEY,
    KAIROS_VLM_API_KEY: env.KAIROS_REPLAY_VLM_API_KEY,
  }, (input, init) => fetchImpl(input, { ...init, redirect: 'error' }))
}

export async function replayMediaBundle(raw, { baseDir, perception, extractor } = {}) {
  if (typeof extractor !== 'function') throw new Error('Configure semantic extraction for the media replay')
  const structured = await materializeMediaBundle(raw, { baseDir, perception })
  return replayRecordedBundle(structured, {
    async extractor(input) {
      try { return await extractor(input) }
      catch { throw new Error('Semantic extraction could not process a reviewed excerpt') }
    },
  })
}

async function main() {
  const { values } = parseArgs({ options: {
    bundle: { type: 'string' }, 'asr-url': { type: 'string' }, 'asr-model': { type: 'string' },
    'vlm-url': { type: 'string' }, 'vlm-model': { type: 'string' },
    endpoint: { type: 'string' }, model: { type: 'string' },
  } })
  if (!values.bundle) throw new Error('Supply --bundle with the reviewed media manifest path')
  const { bundle, baseDir } = await loadMediaBundle(values.bundle)
  const providers = [
    [values['asr-url'], values['asr-model']], [values['vlm-url'], values['vlm-model']], [values.endpoint, values.model],
  ]
  if (providers.some(([url, model]) => Boolean(url) !== Boolean(model))) throw new Error('Provide a URL and model together')
  if (!providers.some(([url]) => url)) {
    await withStagedMedia(bundle, baseDir, () => undefined)
    console.log(JSON.stringify({ bundleId: bundle.id, valid: true, clips: bundle.dialogue.length + bundle.observations.length }))
    return
  }
  if (!values.endpoint || !values.model) throw new Error('Supply --endpoint and --model to replay the media bundle')
  const perception = createMediaReplayPerception({
    asrUrl: values['asr-url'], asrModel: values['asr-model'], vlmUrl: values['vlm-url'], vlmModel: values['vlm-model'],
  })
  const extractor = createSemanticExtractor({ endpoint: values.endpoint, model: values.model, apiKey: process.env.KAIROS_REPLAY_API_KEY })
  console.log(JSON.stringify(await replayMediaBundle(bundle, { baseDir, perception, extractor }), null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Media bundle replay failed')
    process.exitCode = 1
  })
}
