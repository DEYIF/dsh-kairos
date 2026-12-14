import type { Esp32Sense, Esp32SenseFrame } from './esp32-kind.ts'
import type { Observation, ObservationFrame, ObservationStore } from './observations.ts'
import type { PerceptionProvider } from './perception.ts'
import type { PerceptionSession, PerceptionSessionStore, PerceptionTrigger } from './perception-sessions.ts'
import type { Esp32Listen } from './esp32-kind.ts'

export interface SenseDependencies {
  observations: ObservationStore
  sessions: PerceptionSessionStore
  perception?: PerceptionProvider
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

  if (hasVisibleFrame && deps.perception !== undefined) {
    try {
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

  const message = observations.length === 0
    ? `这次 Sense 的状态为 ${status}，没有产生可用的语义观察，也没有编造记忆。`
    : `Sense 状态为 ${status}，${observations.length} 条观察已保存为证据，等待 Router 判断是否写入记忆。`
  return { session, observations, status, message }
}
