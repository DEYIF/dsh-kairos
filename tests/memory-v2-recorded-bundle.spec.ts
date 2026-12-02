import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  loadRecordedBundle, replayRecordedBundle, syntheticHouseholdBundle, syntheticRecordedExtractor, validateRecordedBundle,
} from '../scripts/memory-v2-recorded-bundle.mjs'

describe('recorded household bundle', () => {
  it('loads explicit excerpts and uses original offset timestamps on the real projection path', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kairos-recorded-bundle-'))
    const file = join(path, 'recorded.json')
    try {
      const synthetic = syntheticHouseholdBundle()
      synthetic.dialogue[0]!.receivedAt = '2026-12-01T10:01:00+08:00'
      await writeFile(file, JSON.stringify(synthetic), 'utf8')
      const bundle = await loadRecordedBundle(file)
      const extractor = vi.fn(syntheticRecordedExtractor)
      const replay = await replayRecordedBundle(bundle, { extractor })
      expect(extractor.mock.calls[0]?.[0].evidence[0]).toMatchObject({
        speakerPersonId: 'guardian', addresseePersonId: 'child',
        occurredAt: Date.parse('2026-12-01T02:00:00Z'),
      })
      expect(replay.signals[0]).toMatchObject({
        capturedFrom: Date.parse('2026-12-01T02:00:00Z'),
        receivedAt: Date.parse('2026-12-01T02:01:00Z'),
        intents: [{ state: 'active' }],
      })
      expect(replay.signals[1]?.decisions).toMatchObject([{ kind: 'observe', reason: 'evidence_missing' }])
      expect(replay.signals[2]?.decisions).toMatchObject([{
        kind: 'deliver', evidenceIds: ['clip:desk', 'clip:phone'],
      }])
      expect(replay.actions).toMatchObject([{ recipientId: 'child', status: 'queued' }])
      expect(JSON.stringify(replay)).not.toContain(synthetic.dialogue[0]?.text)
    } finally {
      await rm(file, { force: true })
      await rmdir(path)
    }
  })

  it('validates scope-local references, acquisition sources, and original capture bounds', () => {
    const original = syntheticHouseholdBundle()
    const dialogue = original.dialogue[0]!
    const observations = original.observations
    expect(() => validateRecordedBundle({ ...original, productionPath: 'not-a-fixture-field' })).toThrow('Invalid recorded bundle fields')
    expect(() => validateRecordedBundle({ ...original, dialogue: [{ ...dialogue, speakerId: 'not-enrolled' }] }))
      .toThrow('Invalid room participants')
    expect(() => validateRecordedBundle({ ...original, dialogue: [{ ...dialogue, sourceId: 'camera' }] }))
      .toThrow('Invalid source')
    expect(() => validateRecordedBundle({ ...original, observations: [{ ...observations[0], episodeId: 'missing' }] }))
      .toThrow('Invalid episode association')
    expect(() => validateRecordedBundle({ ...original, observations: [{ ...observations[0], capturedTo: '2026-12-01T16:00:01+08:00' }] }))
      .toThrow('Invalid episode association')
    expect(() => validateRecordedBundle({ ...original, dialogue: [{ ...dialogue, receivedAt: '2026-12-01T09:59:59+08:00' }] }))
      .toThrow('Invalid capture or receipt time')
  })

  it('does not count two transcriptions from one acquisition root as independent evidence', async () => {
    const original = syntheticHouseholdBundle()
    const sources = original.sources.map(source => source.kind === 'asr' ? source : { ...source, acquisitionRoot: 'same-device' })
    const replay = await replayRecordedBundle({ ...original, sources }, { extractor: syntheticRecordedExtractor })
    expect(replay.actions).toEqual([])
    expect(replay.signals.at(-1)?.decisions).toMatchObject([{ kind: 'observe', reason: 'independent_sources_missing' }])
  })
})
