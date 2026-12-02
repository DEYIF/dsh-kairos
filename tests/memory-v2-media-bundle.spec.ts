import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSemanticExtractor, type SemanticExtractionInput } from '../src/memory-v2/extractor.ts'
import { createMediaReplayPerception, replayMediaBundle } from '../scripts/memory-v2-media-bundle.mjs'
import { syntheticHouseholdBundle, syntheticRecordedExtractor } from '../scripts/memory-v2-recorded-bundle.mjs'

const dirs: string[] = []
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X1ioAAAAASUVORK5CYII=', 'base64')

function quietWav(): Buffer {
  const dataBytes = 3200
  const wav = Buffer.alloc(44 + dataBytes)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16_000, 24)
  wav.writeUInt32LE(32_000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(dataBytes, 40)
  return wav
}

async function mediaFixture() {
  const baseDir = await mkdtemp(join(tmpdir(), 'kairos-media-bundle-'))
  dirs.push(baseDir)
  const wav = quietWav()
  await Promise.all([
    writeFile(join(baseDir, 'agreement.wav'), wav),
    writeFile(join(baseDir, 'desk.png'), png),
  ])
  const structured = syntheticHouseholdBundle()
  const [speech] = structured.dialogue
  const [desk, phone] = structured.observations
  const { text: transcript, ...dialogueMetadata } = speech!
  const { text: summary, ...visualMetadata } = desk!
  const bundle = {
    ...structured,
    dialogue: [{ ...dialogueMetadata, capturedTo: '2026-12-01T10:00:00.100+08:00', audioPath: 'agreement.wav' }],
    observations: [{ ...visualMetadata, frames: [{ path: 'desk.png' }] }, phone!],
  }
  return { baseDir, bundle, transcript, summary, wav }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('reviewed raw media household replay', () => {
  it('sends original media through the Kairos ASR and VLM adapters before scoped extraction', async () => {
    const { baseDir, bundle, transcript, summary, wav } = await mediaFixture()
    const requests: Array<{ url?: string; body: Buffer; contentType?: string }> = []
    const seenEvidence: SemanticExtractionInput['evidence'] = []
    const chatResponse = (content: string) => ({ choices: [{ message: { content } }] })
    const server = createServer(async (request, response) => {
      try {
        const body = Buffer.concat(await Array.fromAsync(request))
        requests.push({ url: request.url, body, contentType: request.headers['content-type'] })
        let payload: object
        if (request.url === '/asr/v1/audio/transcriptions') {
          payload = { text: transcript }
        } else if (request.url === '/vlm/v1/chat/completions') {
          payload = chatResponse(JSON.stringify({ summary, confidence: 0.91 }))
        } else if (request.url === '/semantic/v1/chat/completions') {
          const { messages } = JSON.parse(body.toString('utf8'))
          const input = JSON.parse(messages[1].content) as SemanticExtractionInput
          seenEvidence.push(...input.evidence)
          payload = chatResponse(JSON.stringify(await syntheticRecordedExtractor(input)))
        } else {
          response.writeHead(404).end()
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
      } catch {
        response.writeHead(500).end()
      }
    })
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Test server has no TCP address')
      const origin = `http://127.0.0.1:${address.port}`
      const perception = createMediaReplayPerception({
        asrUrl: `${origin}/asr/v1`, asrModel: 'test-asr', vlmUrl: `${origin}/vlm/v1`, vlmModel: 'test-vlm',
      }, { env: {} })
      const extractor = createSemanticExtractor({ endpoint: `${origin}/semantic/v1`, model: 'test-semantics' })
      const result = await replayMediaBundle(bundle, { baseDir, perception, extractor })

      const asr = requests.find(item => item.url === '/asr/v1/audio/transcriptions')
      expect(asr?.contentType).toContain('multipart/form-data')
      expect(asr?.body.includes(wav)).toBe(true)
      const vlm = requests.find(item => item.url === '/vlm/v1/chat/completions')
      expect(vlm?.body.toString('utf8')).toContain(`data:image/png;base64,${png.toString('base64')}`)
      expect(seenEvidence[0]).toMatchObject({ text: transcript, speakerPersonId: 'guardian', addresseePersonId: 'child' })
      expect(seenEvidence[1]).toMatchObject({ text: summary })
      expect(result.signals[0]?.receivedAt - result.signals[0]?.capturedFrom).toBe(100)
      expect(result.signals[1]?.decisions).toMatchObject([{ kind: 'observe', reason: 'evidence_missing' }])
      expect(result.signals[2]?.decisions).toMatchObject([{ kind: 'deliver', evidenceIds: ['clip:desk', 'clip:phone'] }])
      expect(result.actions).toMatchObject([{ recipientId: 'child', status: 'queued' }])
      expect(JSON.stringify(result)).not.toContain(transcript)
      expect(JSON.stringify(result)).not.toContain(summary)
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })

  it('validates the entire media bundle before submitting any bytes to model providers', async () => {
    const { baseDir, bundle } = await mediaFixture()
    const transcribeAudio = vi.fn()
    const describeImages = vi.fn()
    const visual = bundle.observations[0]!
    const invalid = { ...bundle, observations: [{ ...visual, frames: [{ path: '../private.png' }] }, bundle.observations[1]!] }
    await expect(replayMediaBundle(invalid, { baseDir, perception: { transcribeAudio, describeImages }, extractor: vi.fn() }))
      .rejects.toThrow()
    expect(transcribeAudio).not.toHaveBeenCalled()
    expect(describeImages).not.toHaveBeenCalled()
  })

  it('uses replay-only credentials and suppresses raw service errors', async () => {
    const { baseDir, bundle } = await mediaFixture()
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('provider echoed private evidence', { status: 400 }))
    const perception = createMediaReplayPerception({
      asrUrl: 'http://127.0.0.1/asr/v1', asrModel: 'test-asr',
      vlmUrl: 'http://127.0.0.1/vlm/v1', vlmModel: 'test-vlm',
    }, { env: { KAIROS_REPLAY_ASR_API_KEY: 'test-key', KAIROS_ASR_API_KEY: 'unused-key' }, fetchImpl })
    await expect(replayMediaBundle(bundle, { baseDir, perception, extractor: vi.fn() }))
      .rejects.toThrow(/^ASR could not process a reviewed audio clip$/u)
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error', headers: { authorization: 'Bearer test-key' } })
  })
})
