import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'

// Only transport metadata leaves this function. No user text, payloads or IDs.
// An OFF re-handshake is useful evidence, but cannot prove the button was pressed.
export function checkTrial(raw) {
  const events = raw.split(/\r?\n/).flatMap(line => {
    const start = line.indexOf('{')
    if (start < 0) return []
    try {
      const v = JSON.parse(line.slice(start))
      return v && typeof v.event === 'string' && Number.isFinite(Date.parse(v.at)) ? [v] : []
    } catch { return [] }
  })
  let active = false
  let off = false
  let on = false
  let dropped = 0
  let restarted = 0
  let discarded = 0
  let lastBoot
  let continuedAfterOff = 0
  let images = 0
  let inputs = 0
  const results = { played: 0, interruptedBeforeAudio: 0, interruptedAfterAudio: 0, silent: 0, other: 0 }
  for (const row of events) {
    if (row.linkRole === 'video') continue
    if (row.event === 'device.connected' || row.event === 'device.mode') {
      if (lastBoot && row.bootTag && row.bootTag !== lastBoot && active) restarted++
      if (row.bootTag) lastBoot = row.bootTag
      if (row.autonomous === true) { active = true; on = true; off = false }
      if (row.autonomous === false && on) { active = false; off = true }
    }
    if (active && row.event === 'device.disconnected' && row.reason !== 'shutdown') dropped++
    if (row.event === 'omni.disconnected' && row.reason === 'input discarded') discarded++
    if (row.event === 'duplex.start') inputs++
    if (row.event === 'duplex.image') images++
    if (off && ['duplex.image','duplex.start','video.first'].includes(row.event)) continuedAfterOff++
    if (row.event !== 'duplex.done') continue
    if (row.status === 'played') results.played++
    else if (row.status === 'interrupted' && row.bytes === 0) results.interruptedBeforeAudio++
    else if (row.status === 'interrupted') results.interruptedAfterAudio++
    else if (row.status === 'silent') results.silent++
    else results.other++
  }
  return { on, off, dropped, restarted, discarded, continuedAfterOff, images, inputs, ...results,
    singleQuestionTrial: !on || !inputs ? 'incomplete' :
      dropped || restarted || discarded || continuedAfterOff || results.interruptedBeforeAudio ||
      results.interruptedAfterAudio || results.other || !results.played ? 'failed' :
      !off ? 'incomplete' : 'inspect-audible-result' }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length < 3) throw new Error('Provide one or more gateway log paths')
  for (const path of process.argv.slice(2)) {
    const result = checkTrial(readFileSync(path, 'utf8'))
    console.log(basename(path), JSON.stringify(result))
    if (result.singleQuestionTrial !== 'inspect-audible-result') process.exitCode = 1
  }
}
