import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { scanVisionFolders, summarizeVision } from '../scripts/status/architecture/vision.mjs'

const now = Date.parse('2026-12-15T15:00:00+08:00')
const record = (path: string, age: number) => ({
  artifactPath: path, trigger: 'ambient', modality: 'image', summary: 'test', model: 'test-vlm',
  createdAt: new Date(now - age * 1000).toISOString(),
})

it('separates on-disk image groups from successful results and handles recording gaps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vision-count-'))
  try {
    for (const [dir, files] of Object.entries({
      'ambient-a': ['before.jpg', 'after.jpg'], 'ambient-pending': ['after.jpg'],
      'sense-b': ['frame-0.jpg', 'audio.wav'], other: ['image.jpg'],
    })) {
      const path = join(root, 'observations', dir)
      await mkdir(path, { recursive: true })
      for (const file of files) await writeFile(join(path, file), '')
    }
    const folders = await scanVisionFolders(root)
    const snap = summarizeVision({
      'kairos-memory:observation:1': record('C:\\observations\\ambient-a\\after.jpg', 2),
      'kairos-memory:observation:2': { ...record('/observations/sense-b/frame-0.jpg', 1), trigger: 'router' },
      'kairos-memory:observation:3': { ...record('ambient-pending/after.jpg', 3), model: '' },
      'kairos-memory:observation:4': { ...record('ambient-pending/audio.wav', 5), modality: 'audio' },
      'kairos-memory:observation:5': record('ambient-pruned/after.jpg', 92),
      'kairos-memory:observation:6': record('ambient-old/after.jpg', 600),
    }, folders, now)
    expect(snap.ambient).toEqual({ groups: 2, images: 3, matched: 1 })
    expect(snap.sense).toEqual({ groups: 1, images: 1, matched: 1 })
    expect(snap.recorded).toBe(3)
    expect(snap.windows[0]).toMatchObject({ minutes: 10, count: 2, medianMs: 90000 })
    expect(snap.windows[0].bins.slice(-2)).toEqual([1, 1])
    expect(snap.windows[1]).toMatchObject({ minutes: 30, count: 3, medianMs: 299000 })
    expect(JSON.stringify(snap)).not.toContain('after.jpg')
    expect(summarizeVision(null, folders, now).ambient.matched).toBeNull()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps missing sources distinct from an empty observation window', () => {
  expect(summarizeVision(null, null, now)).toMatchObject({ windows: [], recorded: null, ambient: null })
  expect(summarizeVision({}, [], now).windows[0]).toMatchObject({ count: 0, medianMs: null })
})
