import { captureEsp32VisionFrame, captureEsp32VisionFrames, SCHEDULED_VISION_TIMEOUT_MS } from '../esp32-kind.ts'
import type { PerceptionProvider } from '../perception.ts'
import { sourceTimestamp } from '../source-time.ts'
import type { CaptureVision } from './capture-schedule.ts'

export function createScheduledVision(
  perception: PerceptionProvider,
  bridge: { url: string; token?: string },
  capture = captureEsp32VisionFrame,
  captureFrames = captureEsp32VisionFrames,
): CaptureVision {
  return async ({ endpointId, signal, current, mediaCurrent, frameCount = 1, captureWindow }) => {
    if (!current()) return
    const remaining = captureWindow ? captureWindow.endsAt - Date.now() : SCHEDULED_VISION_TIMEOUT_MS
    if (remaining <= 0) return
    const timeout = AbortSignal.timeout(Math.min(remaining, SCHEDULED_VISION_TIMEOUT_MS))
    const options = { bridgeUrl: bridge.url, token: bridge.token, deviceId: endpointId, current,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
    const source = { source: 'esp32-sense', endpointId, kind: 'vlm', mode: 'ambient' } as const
    if (frameCount > 1) {
      if (!perception.describeImages || !captureWindow) return
      const burst = await captureFrames({ ...options, frameCount })
      if (!current() || !burst || burst.deviceId !== endpointId || burst.frames.length !== frameCount) return
      const first = sourceTimestamp(burst.frames[0]?.capturedAt)
      const last = sourceTimestamp(burst.frames.at(-1)?.capturedAt)
      if (!first || !last) return
      const start = Date.parse(first)
      const end = Date.parse(last)
      if (start < captureWindow.startsAt || end <= start || end >= captureWindow.endsAt || end > Date.now()) return
      const frames = []
      let previous = start - 1
      for (const frame of burst.frames) {
        const time = sourceTimestamp(frame.capturedAt)
        const at = time ? Date.parse(time) : NaN
        if (!Number.isFinite(at) || at <= previous || at > end) return
        frames.push({ bytes: frame.bytes, contentType: 'image/jpeg', elapsedMs: at - start })
        previous = at
      }
      if (mediaCurrent?.(start, end) === false) return
      const analysis = await perception.describeImages({ frames })
      if (!analysis.summary.trim() || !current() || mediaCurrent?.(start, end) === false) return
      const text = [analysis.summary, ...(analysis.changes ?? []), ...(analysis.uncertain ?? []).map(item => `不确定：${item}`)].join('\n')
      return { ...source, text, externalId: burst.sessionId, capturedFrom: first, capturedTo: last }
    }
    const frame = await capture(options)
    if (!current() || !frame || frame.deviceId !== endpointId) return
    const capturedFrom = sourceTimestamp(frame.capturedAt)
    if (!capturedFrom) return
    const capturedAt = Date.parse(capturedFrom)
    if (mediaCurrent?.(capturedAt, capturedAt) === false) return
    // A single frame shows no wall-clock context. Keep the time on the resulting evidence.
    const image = { bytes: frame.bytes, contentType: 'image/jpeg' }
    const analysis = perception.describeImage
      ? await perception.describeImage(image)
      : await perception.describeImages?.({ frames: [image] })
    if (!analysis?.summary.trim() || !current() || mediaCurrent?.(capturedAt, capturedAt) === false) return
    return { ...source, externalId: frame.sessionId, text: analysis.summary, capturedFrom }
  }
}
