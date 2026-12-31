import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildMemoryGraph, parseNpyFloat32, projectPca2d } from '../scripts/memory-graph.mjs'

function makeNpyFloat32(rows: number[][]): Buffer {
  const r = rows.length
  const c = rows[0]?.length ?? 0
  const hdrText = `{'descr': '<f4', 'fortran_order': False, 'shape': (${r}, ${c}), }\n`
  const pad = (16 - ((10 + hdrText.length) % 16)) % 16
  const hdr = Buffer.from(hdrText.slice(0, -1) + ' '.repeat(pad) + '\n', 'latin1')
  const buf = Buffer.alloc(10 + hdr.length + r * c * 4)
  buf[0] = 0x93
  buf.write('NUMPY', 1, 'latin1')
  buf[6] = 1
  buf[7] = 0
  buf.writeUInt16LE(hdr.length, 8)
  hdr.copy(buf, 10)
  let off = 10 + hdr.length
  for (const row of rows) {
    for (const v of row) {
      buf.writeFloatLE(v, off)
      off += 4
    }
  }
  return buf
}

describe('Memo-RSI operator graph', () => {
  it('parses .npy matrices, projects orthogonal clusters via 2D PCA, and projects the local ledger without revoked items', async () => {
    const vectors = [
      Float32Array.from([1, 0, 0, 0]),
      Float32Array.from([0.9, 0.1, 0, 0]),
      Float32Array.from([0, 0, 1, 0]),
      Float32Array.from([0, 0, 0.9, 0.1]),
    ]
    const npyBuf = makeNpyFloat32(vectors.map(v => [...v]))
    const parsed = parseNpyFloat32(npyBuf)
    expect(parsed).toMatchObject({ rows: 4, cols: 4 })
    const coords = projectPca2d(parsed!.vectors)
    expect(coords).toHaveLength(4)
    for (const [x, y] of coords) {
      expect(Number.isFinite(x)).toBe(true)
      expect(Number.isFinite(y)).toBe(true)
      expect(Math.abs(x)).toBeLessThanOrEqual(1)
      expect(Math.abs(y)).toBeLessThanOrEqual(1)
    }
    const distSame = Math.hypot(coords[0]![0] - coords[1]![0], coords[0]![1] - coords[1]![1])
    const distDiff = Math.hypot(coords[0]![0] - coords[2]![0], coords[0]![1] - coords[2]![1])
    expect(distSame).toBeLessThan(distDiff)

    const dir = await mkdtemp(join(tmpdir(), 'kairos-arch-graph-'))
    try {
      const idxDir = join(dir, 'memo-rsi', 'memory', 'indexes', 'index-v1')
      await mkdir(idxDir, { recursive: true })
      await writeFile(join(dir, 'memo-rsi', 'memory', 'ledger.json'), JSON.stringify({
        formationVersion: 2, indexVersion: 1,
        activeIndexDir: 'index-v1',
        hotIds: ['voice:hot_1'],
        coldSourceIds: ['feishu:om_1', 'feishu:revoked_1'],
        revoked: { 'feishu:revoked_1': { reason: 'forgotten' } },
        sources: {
          'feishu:om_1': { modality: 'feishu', actor: 'ou_alice', occurredAt: '2026-12-10T08:00:00Z', revision: '1', text: '带门禁卡' },
          'feishu:revoked_1': { modality: 'feishu', actor: 'ou_bob', occurredAt: '2026-12-10T07:00:00Z', revision: '1', text: '不该出现' },
          'voice:hot_1': { modality: 'voice', actor: 'lckfb-szpi', occurredAt: '2026-12-11T09:00:00Z', revision: '1', text: '桌上有耳机' },
        },
        cache: {
          'feishu:om_1@1': { sourceId: 'feishu:om_1', revision: '1', decision: 'write', rewrite: '评审会记得带门禁卡' },
          'voice:hot_1@1': { sourceId: 'voice:hot_1', revision: '1', decision: 'write', rewrite: '桌上有耳机', entities: ['耳机'], embedding: [0.1, 0.9, 0, 0] },
        },
      }))
      await writeFile(join(idxDir, 'kairos_owner.manifest.json'), JSON.stringify({ embedding_signature: 'qwen:test-emb' }))
      await writeFile(join(idxDir, 'kairos_owner.entity_list.json'), JSON.stringify(['门禁卡', '评审会']))
      await writeFile(join(idxDir, 'kairos_owner.episodic.json'), JSON.stringify({
        events: [
          { idx: 0, episode_id: 'feishu:om_1', title: 'feishu', day: '2026-12-10', start: '08:00:00', rewrite: '评审会记得带门禁卡', entities: ['门禁卡'], semantic: [['lckfb-szpi', '提醒偏好', '出门时提醒带门禁卡']], triples: [['门禁卡', '用于', '评审会']] },
          { idx: 1, episode_id: 'feishu:revoked_1', title: 'feishu', day: '2026-12-10', start: '07:00:00', rewrite: '已遗忘记忆', triples: [['旧秘密', '属于', '测试']] },
        ],
      }))
      await writeFile(join(idxDir, 'kairos_owner.semantic.json'), JSON.stringify({
        triples: [['lckfb-szpi', '提醒偏好', '出门时提醒带门禁卡']],
      }))
      await writeFile(join(idxDir, 'kairos_owner.passages_emb.npy'), makeNpyFloat32([[1, 0, 0, 0], [0, 1, 0, 0]]))
      await writeFile(join(idxDir, 'kairos_owner.entity_emb.npy'), makeNpyFloat32([[0.9, 0.1, 0, 0], [0.8, 0.2, 0, 0]]))
      await writeFile(join(idxDir, 'kairos_owner.semantic_emb.npy'), makeNpyFloat32([[0, 0, 1, 0]]))
      const graph = await buildMemoryGraph({ memoDir: join(dir, 'memo-rsi') })
      expect(graph.ready).toBe(true)
      expect(graph.indexVersion).toBe(1)
      expect(graph.embeddingSignature).toBe('qwen:test-emb')
      expect(graph.stats.hasEmbeddings).toBe(true)
      expect(graph.nodes.map(n => n.kind)).toEqual(expect.arrayContaining(['passage', 'hot', 'semantic', 'entity']))
      expect(JSON.stringify(graph)).not.toMatch(/旧秘密|已遗忘|revoked_1|voice:hot|ou_alice/)
      for (const n of graph.nodes) {
        expect(Number.isFinite(n.pcaX)).toBe(true)
        expect(Number.isFinite(n.pcaY)).toBe(true)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
