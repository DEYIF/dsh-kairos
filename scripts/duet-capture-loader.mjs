/** Expose capture time in the matching Duet gateway at load time, without editing its checkout. */
import { realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const helper = JSON.stringify(new URL('./duet-capture-time.mjs', import.meta.url).href)
const replacements = [
  ["import { LocalVad } from './vad.mjs'", `import { LocalVad } from './vad.mjs'\nimport { capturedDuetRequestId, DuetCaptureTime } from ${helper}`],
  ['    this.utterance = null\n    this.startupTimer', '    this.utterance = null\n    this.captureTime = new DuetCaptureTime()\n    this.startupTimer'],
  ["    switch (event.type) {\n      case 'input_audio_buffer.speech_started':", "    const capturedAt = this.captureTime.event(event, this.vad !== null)\n    switch (event.type) {\n      case 'input_audio_buffer.speech_started':"],
  ['this.forwardUtterance(text)', 'this.forwardUtterance(text, capturedAt)'],
  ["    if (event.type === 'speech-end') {\n      this.utterance = null", "    if (event.type === 'speech-end') {\n      const capturedAt = this.utterance?.at\n      this.utterance = null"],
  ['      this.qwen.commitAudio()', '      this.captureTime.commit(capturedAt)\n      this.qwen.commitAudio()'],
  ['  forwardUtterance(text) {', '  forwardUtterance(text, capturedAt) {'],
  ['    const requestId = `utt-${Date.now().toString(36)}-${this.callSeq}`', '    const requestId = capturedDuetRequestId(capturedAt) ?? `utt-${Date.now().toString(36)}-${this.callSeq}`'],
]

function addCaptureTime(original) {
  let updated = original.replaceAll('\r\n', '\n')
  for (const [from, to] of replacements) {
    if (updated.indexOf(from) < 0 || updated.indexOf(from) !== updated.lastIndexOf(from)) {
      return undefined
    }
    updated = updated.replace(from, to)
  }
  return updated
}

const source = resolve('src', 'bridge.mjs')
try {
  const target = pathToFileURL(realpathSync(source)).href
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context)
      if (url !== target || result.format !== 'module' || result.source == null) return result
      const original = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8')
      const updated = addCaptureTime(original)
      if (updated === undefined) {
        console.warn('[kairos] Duet gateway version does not match capture-time compatibility. The gateway will report unknown capture times.')
        return result
      }
      console.log('[kairos] Duet gateway capture times enabled')
      return { ...result, source: updated }
    },
  })
} catch (error) {
  if (error?.code !== 'ENOENT') throw error
}
