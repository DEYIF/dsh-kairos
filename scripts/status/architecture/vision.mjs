import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

// Read names only. Never open images or follow paths supplied by the observation ledger.
export async function scanVisionFolders(dataDir) {
  const root = join(dataDir, 'observations')
  const entries = await readdir(root, { withFileTypes: true }).catch(() => null)
  if (!entries) return null
  const folders = entries.filter(e => e.isDirectory() && /^(ambient|sense)-/.test(e.name))
  return Promise.all(folders.map(async ({ name }) => {
    const files = await readdir(join(root, name), { withFileTypes: true }).catch(() => null)
    return { name, images: files?.filter(f => f.isFile() && /\.jpe?g$/i.test(f.name)).length ?? null }
  }))
}

function distribution(rows, now, minutes) {
  const bins = Array(minutes).fill(0)
  const times = []
  for (const row of rows) {
    const age = (now - row.time) / 60000
    if (!(age >= 0 && age < minutes)) continue
    bins[minutes - 1 - Math.floor(age)]++
    times.push(row.time)
  }
  const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b)
  const middle = Math.floor(gaps.length / 2)
  const medianMs = gaps.length ? (gaps[middle] + gaps[Math.floor((gaps.length - 1) / 2)]) / 2 : null
  return { minutes, bins, count: times.length, medianMs }
}

export function summarizeVision(state, folders, now = Date.now()) {
  const records = []
  const matched = new Set()
  for (const [key, item] of Object.entries(state ?? {})) {
    if (!key.startsWith('kairos-memory:observation:') || item?.modality !== 'image'
      || !item.model?.trim?.() || !item.summary?.trim?.()) continue
    const name = String(item.artifactPath || '').split(/[\\/]/).at(-2)
    if (name) matched.add(name)
    if (item.trigger === 'ambient') {
      records.push({ time: Date.parse(item.createdAt), model: item.model })
    }
  }
  const timed = records.filter(r => Number.isFinite(r.time) && r.time <= now).sort((a, b) => a.time - b.time)
  function retained(prefix) {
    if (!folders) return null
    const groups = folders.filter(row => row.name.startsWith(prefix))
    return {
      groups: groups.length,
      images: groups.some(row => row.images === null) ? null : groups.reduce((n, row) => n + row.images, 0),
      matched: state ? groups.filter(row => matched.has(row.name)).length : null,
    }
  }
  return {
    ambient: retained('ambient-'), sense: retained('sense-'),
    recorded: state ? records.length : null,
    latest: timed.at(-1) ?? null,
    windows: state ? [10, 30, 60].map(minutes => distribution(timed, now, minutes)) : [],
  }
}
