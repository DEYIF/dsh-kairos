/** Carries gateway capture time through the existing opaque Duet request ID. */
import { randomUUID } from 'node:crypto'

export class DuetCaptureTime {
  #waiting = []
  #items = new Map()
  #manualUncertain = false

  commit(at) {
    // A missing acknowledgement makes later manual commits impossible to attribute safely.
    if (this.#waiting.length === 0) this.#waiting.push(at)
    else this.#manualUncertain = true
  }

  event(event, localVad) {
    if (event.type === 'error' && this.#waiting.length > 0) this.#manualUncertain = true
    if (typeof event.item_id !== 'string' || event.item_id.length === 0) return undefined
    const { item_id: id } = event
    if (event.type === 'input_audio_buffer.committed' && localVad) {
      const at = this.#waiting.shift()
      if (!this.#manualUncertain) this.#record(id, at)
    }
    if (event.type === 'conversation.item.input_audio_transcription.failed') this.#items.delete(id)
    if (event.type === 'conversation.item.input_audio_transcription.completed') {
      const at = this.#items.get(id)
      this.#items.delete(id)
      return at
    }
    return undefined
  }

  #record(id, at) {
    if (!Number.isSafeInteger(at)) return
    this.#items.set(id, at)
    if (this.#items.size > 64) this.#items.delete(this.#items.keys().next().value)
  }
}

export function capturedDuetRequestId(at) {
  return Number.isSafeInteger(at) && String(at).length === 13 ? `utt-cap-${at}-${randomUUID()}` : undefined
}
