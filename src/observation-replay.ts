export interface ReplayPrediction {
  recipient: string | null
  evidence: readonly string[]
}

export interface ReplayRound {
  id: string
  capturedAt: string
  frame: string
  transcript: string
  expected: ReplayPrediction
}

export interface ReplayUsage {
  input: number
  output: number
  cached: number
}

export interface ReplayResult extends ReplayPrediction {
  elapsedMs: number
  usage?: ReplayUsage
  cost?: number
}

export async function runObservationReplay(
  rounds: readonly ReplayRound[],
  predict: (round: ReplayRound, earlier: readonly ReplayRound[]) => Promise<ReplayResult>,
) {
  let wrongNamed = 0
  let missedReminder = 0
  let invalidEvidence = 0
  let incompleteEvidence = 0
  let failed = 0
  let billedRounds = 0
  let cost: number | undefined
  const usage: ReplayUsage = { input: 0, output: 0, cached: 0 }
  const latencies: number[] = []
  const results: ({ id: string; capturedAt: string; result: ReplayResult } | { id: string; capturedAt: string; failed: true })[] = []
  let lastCapture = -Infinity
  const seen = new Set<string>()
  for (const [index, round] of rounds.entries()) {
    const capture = Date.parse(round.capturedAt)
    if (seen.has(round.id) || !Number.isFinite(capture) || capture < lastCapture) {
      throw new Error('Replay requires unique evidence IDs in capture order')
    }
    seen.add(round.id)
    lastCapture = capture
    if (round.expected.evidence.some(id => !seen.has(id))) throw new Error('Expected evidence must exist at the time of the round')
    let result: ReplayResult
    try {
      result = await predict(round, rounds.slice(0, index))
    } catch {
      failed++
      results.push({ id: round.id, capturedAt: round.capturedAt, failed: true })
      continue
    }
    if (result.recipient !== null && result.recipient !== round.expected.recipient) wrongNamed++
    if (result.recipient === null && round.expected.recipient !== null) missedReminder++
    if (result.evidence.some(id => !seen.has(id))) invalidEvidence++
    if (round.expected.evidence.some(id => !result.evidence.includes(id))) incompleteEvidence++
    latencies.push(result.elapsedMs)
    if (result.usage !== undefined) {
      billedRounds++
      usage.input += result.usage.input
      usage.output += result.usage.output
      usage.cached += result.usage.cached
    }
    if (result.cost !== undefined) cost = (cost ?? 0) + result.cost
    results.push({ id: round.id, capturedAt: round.capturedAt, result })
  }
  latencies.sort((a, b) => a - b)
  return { sampleCount: rounds.length, wrongNamed, missedReminder, invalidEvidence, incompleteEvidence, failed,
    p95Ms: latencies.at(Math.ceil(latencies.length * 0.95) - 1), billedRounds, usage, cost, rounds: results }
}
