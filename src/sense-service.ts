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
  const hasVisibleFrame = frames.some(frame => frame.likelyBlank !== true)
  const audio = sense.audio
  const hasAudio = usableAudio(audio)
  const observations: Observation[] = []
  const errors: string[] = []

  if (hasVisibleFrame && deps.perception !== undefined) {
    try {
      const analysis = deps.perception.describeImages !== undefined
        ? await deps.perception.describeImages({ frames: frames.map(frame => ({
          path: frame.path,
          contentType: frame.contentType,
          ...(frame.capturedAt === undefined ? {} : { capturedAt: frame.capturedAt }),
        })) })
        : await deps.perception.describeImage?.({
          path: frames.find(frame => frame.likelyBlank !== true)?.path ?? frames[0]!.path,
          contentType: frames.find(frame => frame.likelyBlank !== true)?.contentType ?? frames[0]!.contentType,
        })
      if (analysis !== undefined) {
        const first = frames[0]!
        observations.push(deps.observations.record({
          modality: 'image',
          capturedAt: first.capturedAt,
          device: 'kairos-szpi',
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
        device: 'kairos-szpi',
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
  const status: PerceptionSession['status'] = observations.length === 0
    ? hasUsableContent ? 'partial' : 'no_content'
    : observations.length === (hasVisibleFrame && hasAudio ? 2 : 1) ? 'ok' : 'partial'
  const session = deps.sessions.record({
    id: sense.sessionId,
    trigger,
    startedAt: sense.startedAt,
    endedAt: sense.endedAt,
    status,
    frames,
    ...(sense.audio === null ? {} : {
      audio: {
        path: sense.audio.path,
        bytes: sense.audio.bytes,
        durationMs: sense.audio.durationMs,
        sampleRate: sense.audio.sampleRate,
      },
    }),
    observationIds: observations.map(observation => observation.id),
    ...(errors.length === 0 ? {} : { error: errors.join('; ') }),
  })

  const message = observations.length === 0
    ? '这次 Sense 没有产生可用的语义观察；原始文件已保存，但没有编造记忆。'
    : `Sense 完成：${observations.length} 条观察已保存为证据，等待 Router 判断是否写入记忆。`
  return { session, observations, status, message }
}
