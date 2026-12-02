import { captureEsp32VisionFrame } from '../esp32-kind.ts'
import type { PerceptionProvider } from '../perception.ts'
import { sourceTimestamp } from '../source-time.ts'
import type { CaptureVision } from './capture-schedule.ts'

export function createScheduledVision(
  perception: PerceptionProvider,
  bridge: { url: string; token?: string },
  capture = captureEsp32VisionFrame,
): CaptureVision {
  return async ({ endpointId, current }) => {
    if (!current()) return
    const frame = await capture({ bridgeUrl: bridge.url, token: bridge.token, deviceId: endpointId })
    if (!current() || !frame || frame.deviceId !== endpointId) return
    const capturedFrom = sourceTimestamp(frame.capturedAt)
    if (!capturedFrom) return
    // A single frame shows no wall-clock context. Keep the time on the resulting evidence.
    const image = { bytes: frame.bytes, contentType: 'image/jpeg' }
    const analysis = perception.describeImage
      ? await perception.describeImage(image)
      : await perception.describeImages?.({ frames: [image] })
    if (!analysis?.summary.trim() || !current()) return
    return {
      source: 'esp32-sense', endpointId, externalId: frame.sessionId, kind: 'vlm', mode: 'ambient',
      text: analysis.summary, capturedFrom,
    }
  }
}
