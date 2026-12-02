import type { Esp32Listen, Esp32Sense } from './esp32-kind.ts'
import type { Observation, ObservationFrame, ObservationStore } from './observations.ts'
import type { PerceptionProvider } from './perception.ts'
import type { PerceptionSession, PerceptionSessionStore, PerceptionTrigger } from './perception-sessions.ts'
import { observationSourceTime, sourceTimestamp } from './source-time.ts'

export interface NativeObservationEvidence {
  observationId: string
  source: 'duet' | 'esp32-voice' | 'esp32-sense'
  deviceId: string
  externalId: string
  sessionId?: string
  kind: 'asr' | 'vlm'
  mode: 'addressed_to_agent' | 'ambient'
  text: string
  /** Original capture timestamp. An approximate session start can bound a multi-second capture. */
  capturedFrom?: string
  /** End of the available capture interval, when the source provides a usable bound. */
  capturedTo?: string
  recordedAt: string
}

export type NativeObservationObserver = (evidence: NativeObservationEvidence) => void | Promise<void>

interface NativeObservationRoute {
  source: NativeObservationEvidence['source']
  deviceId?: string
  externalId: string
  mode: NativeObservationEvidence['mode']
  capturedTo?: string
}

/** Emit just the bounded text and source metadata after the legacy observation is durable. */
export function emitNativeObservation(
  observe: NativeObservationObserver | undefined,
  observation: Observation,
  route: NativeObservationRoute,
): void {
  const { source, deviceId, externalId, mode } = route
  if (observe === undefined || deviceId === undefined || !/^[A-Za-z0-9_.:-]{1,80}$/.test(deviceId)) return
  const kind = observation.modality === 'audio' ? 'asr' : 'vlm'
  const text = (kind === 'asr' ? observation.transcript : observation.summary)?.slice(0, 4000).trim()
  if (!text) return
  const capturedFrom = observationSourceTime(observation)
  const capturedTo = sourceTimestamp(route.capturedTo)
  const evidence: NativeObservationEvidence = {
    observationId: observation.id,
    source,
    deviceId,
    externalId,
    ...(observation.sessionId === undefined ? {} : { sessionId: observation.sessionId }),
    kind,
    mode,
    text,
    ...(capturedFrom === undefined ? {} : { capturedFrom }),
    ...(capturedFrom && capturedTo && capturedTo > capturedFrom ? { capturedTo } : {}),
    recordedAt: observation.createdAt,
  }
  void Promise.resolve().then(() => observe(evidence)).catch(() => {
    // Secondary ingestion must not block a voice reply or change the capture result.
  })
}

export interface SenseDependencies {
  observations: ObservationStore
  sessions: PerceptionSessionStore
  perception?: PerceptionProvider
  onObservation?: NativeObservationObserver
}

export interface SenseOutcome {
  session: PerceptionSession
  observations: Observation[]
  status: PerceptionSession['status']
  message: string
}

function framesOf(sense: Esp32Sense): ObservationFrame[] {
  return sense.frames.map(frame => ({
    path: frame.path,
    bytes: frame.bytes,
    contentType: frame.contentType,
    capturedAt: frame.capturedAt,
    likelyBlank: frame.likelyBlank,
  }))
}

function usableAudio(audio: Esp32Listen | null): audio is Esp32Listen {
  return audio !== null && audio.audioBytes > 320 && audio.path.length > 0
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Turn one raw Sense window into text-only observations plus a session index.
 * Raw media is already on disk; this layer never invents content when the VLM/ASR is absent or the frame is blank.
 */
export async function runSense(
  trigger: PerceptionTrigger,
  sense: Esp32Sense,
  deps: SenseDependencies,
): Promise<SenseOutcome> {
  const frames = framesOf(sense)
  const stopped = sense.status === 'disabled' || sense.status === 'offline' || sense.status === 'interrupted'
  const visibleFrames = stopped ? [] : frames.filter(frame => frame.likelyBlank !== true)
  const hasVisibleFrame = visibleFrames.length > 0
  const audio = stopped ? null : sense.audio
  const hasAudio = usableAudio(audio)
  const observations: Observation[] = []
  const errors = sense.error === undefined ? [] : [sense.error]
  let visualEnd: string | undefined

  if (hasVisibleFrame && deps.perception !== undefined) {
    try {
      const analyzedTogether = deps.perception.describeImages !== undefined
      const analysis = deps.perception.describeImages !== undefined
        ? await deps.perception.describeImages({ frames: visibleFrames.map(frame => ({
          path: frame.path,
          contentType: frame.contentType,
          ...(frame.capturedAt === undefined ? {} : { capturedAt: frame.capturedAt }),
        })) })
        : await deps.perception.describeImage?.({
          path: visibleFrames[0]!.path,
          contentType: visibleFrames[0]!.contentType,
        })
      if (analysis !== undefined) {
        const first = visibleFrames[0]!
        if (analyzedTogether) {
          visualEnd = visibleFrames.map(frame => sourceTimestamp(frame.capturedAt))
            .filter(at => at !== undefined).sort().at(-1)
        }
        observations.push(deps.observations.record({
          modality: 'image',
          capturedAt: first.capturedAt,
          ...(sense.device === undefined ? {} : { device: sense.device }),
          trigger,
          sessionId: sense.sessionId,
          summary: analysis.summary,
          ...(analysis.tags === undefined ? {} : { tags: analysis.tags }),
          ...(analysis.changes === undefined ? {} : { changes: analysis.changes }),
          ...(analysis.entities === undefined ? {} : { entities: analysis.entities }),
          ...(analysis.uncertain === undefined ? {} : { uncertain: analysis.uncertain }),
          ...(analysis.confidence === undefined ? {} : { confidence: analysis.confidence }),
          ...(analysis.model === undefined ? {} : { model: analysis.model }),
          frames,
          artifactPath: first.path,
          artifactBytes: first.bytes,
          contentType: first.contentType,
        }))
      }
    } catch (error) {
      errors.push(`vision: ${errorText(error)}`)
    }
  }

  if (hasAudio && deps.perception?.transcribeAudio !== undefined) {
    try {
      if (audio === null) throw new Error('audio disappeared during sense')
      const analysis = await deps.perception.transcribeAudio({ path: audio.path, contentType: 'audio/wav' })
      const summary = analysis.transcript.length <= 240
        ? analysis.transcript
        : `${analysis.transcript.slice(0, 240)}…`
      observations.push(deps.observations.record({
        modality: 'audio',
        capturedAt: sense.startedAt,
        ...(sense.device === undefined ? {} : { device: sense.device }),
        trigger,
        sessionId: sense.sessionId,
        summary,
        transcript: analysis.transcript,
        ...(analysis.language === undefined ? {} : { tags: [analysis.language] }),
        ...(analysis.confidence === undefined ? {} : { confidence: analysis.confidence }),
        ...(analysis.model === undefined ? {} : { model: analysis.model }),
        audioPath: audio.path,
        audioBytes: audio.audioBytes,
        durationMs: audio.durationMs,
        artifactPath: audio.path,
        artifactBytes: audio.bytes,
        contentType: 'audio/wav',
      }))
    } catch (error) {
      errors.push(`asr: ${errorText(error)}`)
    }
  }

  const hasUsableContent = hasVisibleFrame || hasAudio
  let status: PerceptionSession['status'] = sense.status
  if (!stopped) {
    if (!hasUsableContent) status = sense.status === 'failed' || errors.length > 0 ? 'failed' : 'no_content'
    else if (sense.status !== 'ok' || errors.length > 0 || observations.length !== Number(hasVisibleFrame) + Number(hasAudio)) status = 'partial'
    else status = 'ok'
  }
  const session = deps.sessions.record({
    id: sense.sessionId,
    trigger,
    startedAt: sense.startedAt,
    endedAt: sense.endedAt,
    ...(sense.device === undefined ? {} : { device: sense.device }),
    status,
    frames: stopped ? [] : frames,
    ...(audio === null ? {} : {
      audio: {
        path: audio.path,
        bytes: audio.bytes,
        durationMs: audio.durationMs,
        sampleRate: audio.sampleRate,
      },
    }),
    observationIds: observations.map(observation => observation.id),
    ...(errors.length === 0 ? {} : { error: errors.join('; ') }),
  })

  for (const observation of observations) {
    emitNativeObservation(deps.onObservation, observation, {
      source: 'esp32-sense',
      deviceId: sense.device,
      externalId: sense.sessionId + ':' + observation.modality,
      mode: 'ambient',
      capturedTo: observation.modality === 'image' ? visualEnd : sense.endedAt,
    })
  }

  const message = observations.length === 0
    ? `这次 Sense 的状态为 ${status}，没有产生可用的语义观察，也没有编造记忆。`
    : `Sense 状态为 ${status}，${observations.length} 条观察已保存为证据，等待 Router 判断是否写入记忆。`
  return { session, observations, status, message }
}
