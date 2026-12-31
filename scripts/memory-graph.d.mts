export function buildMemoryGraph(config?: { memoDir?: string }): Promise<{
  ready: boolean
  nodes: { id: string; label: string; fullText: string; kind: string; pcaX: number; pcaY: number }[]
  edges: { source: string; target: string; relation: string }[]
  stats: { hasEmbeddings: boolean; totalNodes: number; totalEdges: number }
  indexVersion: number
  embeddingSignature: string
}>
export function parseNpyFloat32(input: Buffer): { vectors: Float32Array[]; rows: number; cols: number } | undefined
export function projectPca2d(vectors: Float32Array[]): number[][]
