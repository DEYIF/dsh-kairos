import { senseOnEsp32 } from '../esp32-kind.ts'
import type { PerceptionProvider } from '../perception.ts'
import { sourceTimestamp } from '../source-time.ts'
import type { CaptureVision } from './capture-schedule.ts'

export function createScheduledVision(
  perception: PerceptionProvider,
  bridge: { url: string; token?: string },
  sense = senseOnEsp32,
): CaptureVision {
  return async ({ endpointId, current }) => {
    if (!current()) return
    const raw = await sense({
      bridgeUrl: bridge.url, token: bridge.token, device: endpointId, captureMode: 'scheduled-vision',
    })
    if (!current() || raw === 'gone' || raw.device !== endpointId || raw.status !== 'ok') return
    if (raw.frames.length !== 1 || raw.audio !== null) return
    const frame = raw.frames[0]!
    const capturedFrom = sourceTimestamp(frame.capturedAt)
    if (!capturedFrom || frame.likelyBlank) return
    const image = { path: frame.path, contentType: frame.contentType, capturedAt: capturedFrom }
    const analysis = perception.describeImage
      ? await perception.describeImage(image)
      : await perception.describeImages?.({ frames: [image] })
    if (!analysis?.summary.trim() || !current()) return
    return {
      source: 'esp32-sense', endpointId, externalId: raw.sessionId, kind: 'vlm', mode: 'ambient',
      text: analysis.summary, capturedFrom,
    }
  }
}
