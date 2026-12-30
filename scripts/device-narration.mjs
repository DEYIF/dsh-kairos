import { Readable } from 'node:stream'
import { createOmniNarrator } from './qwen-omni-realtime.mjs'

export const MAX_NARRATION_SECONDS = 240
export const MAX_NARRATION_TEXT = 600
const MAX_PART = 80
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })

// Retain punctuation, spacing and Unicode clusters. Prefer sentence endings,
// then clauses and word breaks, even for a single long paragraph.
export function narrationParts(text) {
  if (text.length <= MAX_PART) return [text]
  const chars = Array.from(graphemes.segment(text), item => item.segment)
  const parts = []
  while (chars.length > MAX_PART) {
    let sentence = 0
    let clause = 0
    let word = 0
    for (let i = 0; i < MAX_PART; i++) {
      const char = chars[i]
      if (/[。！？!?\r\n]/u.test(char) || (char === '.' && /\s/u.test(chars[i + 1]))) sentence = i + 1
      else if (/[，、；：;]/u.test(char) || (char === ',' && /\s/u.test(chars[i + 1]))) clause = i + 1
      else if (/\s/u.test(char)) word = i + 1
    }
    let end = sentence || clause || word || MAX_PART
    while (end < chars.length && /[”’」』》）)\s]/u.test(chars[end])) end++
    parts.push(chars.splice(0, end).join(''))
  }
  if (chars.length) parts.push(chars.join(''))
  return parts.filter(part => part.trim())
}

// The model's foreground conversation must remain untouched by /say.
export async function* narrateOmni(config, text, signal) {
  const narrator = createOmniNarrator(config)
  signal.addEventListener('abort', narrator.close, { once: true })
  try {
    const turn = await narrator.speak(text, signal)
    yield* turn.audioStream
    if (turn.status !== 'completed') throw new Error('Omni narration incomplete')
  } finally {
    signal.removeEventListener('abort', narrator.close)
    narrator.close()
  }
}

// Run one synthesizer at a time. Reading a few seconds ahead lets it start
// the next sentence while the device drains the previous sentence's audio.
// The complete narration shares one speaker, one play ID and one receipt.
export function narrationStream(text, signal, synthesize) {
  async function* render() {
    for (const part of narrationParts(text)) {
      signal.throwIfAborted()
      const audio = await synthesize(part, signal)
      let bytes = 0
      for await (const chunk of audio) {
        signal.throwIfAborted()
        bytes += chunk.length
        yield chunk
      }
      if (!bytes || bytes % 2) throw new Error('speech audio is empty or malformed')
    }
  }
  const audio = Readable.from(render(), { objectMode: false, signal, highWaterMark: 3 * 16_000 * 2 })
  // An abort may arrive before the gateway has started reading the stream.
  audio.on('error', () => {})
  return audio
}
