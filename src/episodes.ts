import type { Episode, Point, Run, Track, Vote } from './agreements.ts'
import { elapsedMs } from './agreements.ts'
import type { Sample } from './run-store.ts'

export function tickAt(run: Run, at: number) {
  return Math.floor(elapsedMs(run, at) / 1000)
}

export function eligible(run: Run, at: number) {
  return !run.end && run.state !== 'paused' && run.start <= at &&
    !run.pauses.some(p => at >= p.start && at < (p.end ?? Infinity))
}

export function openEpisode(track: Track) {
  const prior = track.episodes.at(-1)
  return prior?.end === undefined ? prior : undefined
}

export function finishTrack(track: Track, at: number) {
  const ep = openEpisode(track)
  if (ep) ep.end = Math.max(ep.start, at)
  track.recent = []
  delete track.onset
}

export function recordVote(track: Track, p: Point, corroboration?: { at: number; value: Vote }): Episode | undefined {
  const recent = track.recent
  const last = recent.at(-1)
  if (last && (p.at <= last.at || p.tick <= last.tick)) return
  track.recent = recent.filter(x => x.tick >= p.tick - 2).concat(p)
  let current = openEpisode(track)
  if (current && track.lastSeen && p.at - track.lastSeen > 5000) current.uncertain = true
  if (p.value === 'unknown') {
    track.gapSince ??= p.at
    return
  }
  track.lastSeen = p.at
  delete track.gapSince
  delete track.gapNotice
  if (p.value === 'no') {
    if (last?.value === 'no' && last.tick === p.tick - 1) {
      if (current) current.end = Math.max(last.at, current.start)
      track.lastClear = p.at
      delete track.onset
    }
    return
  }
  const votes = track.recent.filter(x => x.value === 'yes')
  const fast = corroboration && corroboration.value === 'yes' && p.at - corroboration.at >= 200 &&
    p.at - corroboration.at < 1000 && corroboration.at >= track.from && (!last || last.at < corroboration.at)
  if (!current && (votes.length > 1 || fast)) {
    current = { start: fast ? Math.min(votes[0]!.at, corroboration!.at) : votes[0]!.at, confirmedAt: p.at }
    track.episodes.push(current)
  }
  if (current && !current.action && p.at - current.start >= track.goal.thresholdSeconds * 1000) return current
}

export function coverage(run: Run, t: Track, data: Sample[], now: number) {
  const from = tickAt(run, t.from)
  const to = Math.max(from, Math.floor(elapsedMs(run, t.until ?? run.end ?? now) / 1000))
  // Empty or partial last seconds do not manufacture a full second of coverage.
  const total = to - from
  let visible = 0, last = from - 1, longest = 0
  for (const s of data) {
    if (s.tick < from || s.tick >= to || s.value === 'unknown' || s.tick <= last) continue
    longest = Math.max(longest, s.tick - last - 1)
    last = s.tick
    visible++
  }
  longest = Math.max(longest, to - last - 1)
  return { visible, elapsed: total, unknown: total - visible, longest, rate: total ? visible / total : 0 }
}
