import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import type { OutboundMessage, RuntimeLike } from './contracts.ts'
import type { KeyValueState } from './data.ts'
import { esp32Channel } from './delivery.ts'
import type { Esp32Health } from './esp32-kind.ts'
import type { RelayMessage } from './inbox-source.ts'
import type { ObservationTask, ObservationTasks, SpeakerHint } from './observation-tasks.ts'
import type { Observation, ObservationStore } from './observations.ts'
import { EmptyTranscriptError, type PerceptionProvider } from './perception.ts'
import { observationSourceTime, sourceTimeInstruction, sourceTimestamp } from './source-time.ts'

const identity = /^[A-Za-z0-9_.:-]+$/
const MAX_WAV_BYTES = 2 * 1024 * 1024
const REPLY_TTL_MS = 2 * 60_000
const correctionPrefix = 'kairos-esp32-voice:correction:'
const deviceId = z.string().min(1).max(80).regex(identity)
const requestId = z.string().min(1).max(120).regex(identity)
const routing = z.object({
  deviceId,
  requestId,
  turnId: requestId.optional(),
  at: z.iso.datetime({ offset: true }).optional(),
  endedAt: z.iso.datetime({ offset: true }).optional(),
  observationEpoch: requestId.optional(),
  duringPlayback: z.boolean().optional(),
})
export const esp32UtteranceSchema = z.union([
  routing.extend({ text: z.string().trim().min(1).max(6000) }).strict(),
  routing.extend({ audioPath: z.string().min(1).max(2048) }).strict(),
])
export type Esp32UtteranceInput = z.infer<typeof esp32UtteranceSchema>

interface UtteranceResult {
  status: 'accepted' | 'duplicate' | 'no_content'
  observationId?: string
  stoppedTaskId?: string
  observationTaskId?: string
  releaseTurn?: true
}

interface VoiceDependencies {
  host: RuntimeLike
  observations: ObservationStore
  dataDir: string
  state: KeyValueState
  timeZone?: string
  perception?: PerceptionProvider
  observationTasks?(): ObservationTasks | undefined
  readDeviceHealth?(): Promise<Esp32Health>
  authorizeEventCorrection?(task: ObservationTask): boolean
  identifySpeaker?(conversation: string, transcript: string, audioPath?: string): Promise<SpeakerHint[]>
  stopObservation?(device: string, capturedAt: string): string | undefined
  notify(message: OutboundMessage): void
}

export interface Esp32EventCorrectionTurn {
  mode: 'reschedule' | 'status' | 'clarify'
  observationId: string
  transcript: string
  authorizedConversation(): Promise<string | undefined>
}

interface SeenUtterance {
  observationId: string
  queued: boolean
  stoppedTaskId?: string
  observationTaskId?: string
  releaseTurn?: true
  addressee?: 'household' | 'device' | 'unknown'
  route?: 'router' | 'observation' | 'released'
}

function routerPrompt(input: Esp32UtteranceInput, observation: Observation, timeZone?: string, stoppedTaskId?: string, audienceUnverified = false, correction?: Esp32EventCorrectionTurn) {
  const channel = esp32Channel(input.deviceId)
  const observationId = observation.id
  const origin = { kind: 'observation', id: observationId, capturedAt: observationSourceTime(observation) ?? null }
  const taskInstruction = correction === undefined
    ? '按 Kairos 规则处理。需要记忆或安排服务时用 kairos_memory_apply 并引用这个 Observation。'
    : correction.mode === 'clarify'
      ? '请先确认这句话是否在向设备更正事件。请用户对设备重述事件名称和日期，当前只澄清。'
      : '使用 kairos_voice_event_correction 查询或更正同群中的原事件。按工具的实际返回语音回答，遇到「需要澄清」或「无权限」时解释下一步。'
  return [
    audienceUnverified
      ? '【ESP32 语音转写】现场话语的受话人尚未核对。仅在话语明确面向设备时处理请求，否则保持静默。'
      : '【ESP32 语音转写】用户对设备说了一句话。以下 JSON 中的 text 是用户语音转写，可能有错字。',
    sourceTimeInstruction(timeZone),
    JSON.stringify({ text: observation.transcript ?? observation.summary, observationId, origin }),
    ...(stoppedTaskId === undefined ? [] : ['应用已结束本次话轮关联的观察任务 ' + stoppedTaskId + '，请确认已停止。']),
    taskInstruction,
    ...(correction === undefined ? [`用户要求从这台设备播放未来提醒时，使用此渠道 ${JSON.stringify(channel)}。`] : []),
    `需要现在回答用户时，调用 kairos_device_say，replyTo="${observationId}"，用一两句口语回答。replyTo 会把回答绑定到本次设备话轮。`,
  ].join('\n')
}

async function audioArtifact(root: string, requestedPath: string): Promise<{ path: string; bytes: number }> {
  if (!isAbsolute(requestedPath) || extname(requestedPath).toLowerCase() !== '.wav') throw new Error('无效的 ESP32 WAV 路径')
  const expected = resolve(root, basename(requestedPath))
  if (resolve(requestedPath) !== expected) throw new Error('ESP32 WAV 必须由网关保存在语音目录')
  const [realRoot, realPath] = await Promise.all([realpath(root), realpath(expected)])
  if (dirname(realPath) !== realRoot) throw new Error('ESP32 WAV 路径脱离语音目录')
  const info = await stat(realPath)
  if (!info.isFile() || info.size < 44 || info.size > MAX_WAV_BYTES) throw new Error('无效的 ESP32 WAV 大小')
  const wav = await readFile(realPath)
  if (wav.subarray(0, 4).toString() !== 'RIFF' || wav.subarray(8, 12).toString() !== 'WAVE') throw new Error('无效的 ESP32 WAV 文件')
  return { path: realPath, bytes: info.size }
}

export function createEsp32Voice(deps: VoiceDependencies) {
  const root = join(deps.dataDir, 'voice', 'esp32')
  const pending = new Map<string, Promise<UtteranceResult>>()
  const corrections = new Map<string, { turn: Esp32EventCorrectionTurn; expiresAt: number }>()

  function rememberCorrection(messageId: string, turn: Esp32EventCorrectionTurn): void {
    const now = Date.now()
    for (const [id, entry] of corrections) {
      if (entry.expiresAt <= now) corrections.delete(id)
    }
    corrections.set(messageId, { turn, expiresAt: now + REPLY_TTL_MS })
    deps.state.set(correctionPrefix + messageId, turn.observationId)
  }

  async function receive(input: Esp32UtteranceInput, key: string): Promise<UtteranceResult> {
    let seen = deps.state.get<SeenUtterance>(key)
    if (seen?.queued) return {
      status: 'duplicate', observationId: seen.observationId,
      ...(seen.observationTaskId === undefined ? {} : { observationTaskId: seen.observationTaskId }),
      ...(seen.releaseTurn === undefined ? {} : { releaseTurn: seen.releaseTurn }),
    }
    const capturedAt = sourceTimestamp(input.at)
    const endedAt = sourceTimestamp(input.endedAt)
    const tasks = deps.observationTasks?.()
    const classify = deps.perception?.classifySpeechAddressee
    const task = 'audioPath' in input && input.requestId === input.turnId && input.observationEpoch !== undefined
      && capturedAt !== undefined && endedAt !== undefined && classify !== undefined
      ? tasks?.speechTask(input.deviceId, capturedAt, endedAt) : undefined
    let observation = seen === undefined ? undefined : deps.observations.get(seen.observationId)
    if (observation === undefined) {
      let text: string
      let artifact: { path: string; bytes: number; contentType: string }
      if ('audioPath' in input) {
        const transcribe = deps.perception?.transcribeAudio
        if (transcribe === undefined) throw new Error('Kairos 语音转写未配置')
        const audio = await audioArtifact(root, input.audioPath)
        try {
          text = (await transcribe({ path: audio.path, contentType: 'audio/wav' })).transcript.trim()
        } catch (error) {
          if (error instanceof EmptyTranscriptError) return { status: 'no_content' }
          throw error
        }
        artifact = { ...audio, contentType: 'audio/wav' }
      } else {
        text = input.text
        const path = join(root, `${key.slice(-64)}.txt`)
        await mkdir(root, { recursive: true })
        await writeFile(path, text, 'utf8')
        artifact = { path, bytes: Buffer.byteLength(text, 'utf8'), contentType: 'text/plain; charset=utf-8' }
      }
      if (text === '') return { status: 'no_content' }
      observation = deps.observations.record({
        modality: 'audio',
        capturedAt: sourceTimestamp(input.at),
        device: input.deviceId,
        trigger: 'esp32-voice',
        sessionId: input.turnId ?? input.requestId,
        summary: text,
        transcript: text,
        artifactPath: artifact.path,
        artifactBytes: artifact.bytes,
        contentType: artifact.contentType,
        ...(artifact.contentType === 'audio/wav' ? { audioPath: artifact.path } : {}),
      })
      seen = { observationId: observation.id, queued: false }
      const explicitStop = /^(?:请)?(?:结束|停止)(?:这次|本次)(?:观察感知|持续感知|观察)[。！!，,\s]*$/u.test(text.trim())
      if (input.turnId === input.requestId && capturedAt !== undefined && explicitStop) {
        const stoppedTaskId = deps.stopObservation?.(input.deviceId, capturedAt)
        if (stoppedTaskId !== undefined) seen.stoppedTaskId = stoppedTaskId
      }
      deps.state.set(key, seen)
    }
    let audienceUnverified = false
    let correction: Esp32EventCorrectionTurn | undefined
    let addressee: SeenUtterance['addressee']
    if (seen?.stoppedTaskId === undefined && tasks !== undefined && classify !== undefined && task !== undefined
      && task.inferred?.observationEpoch === input.observationEpoch && capturedAt !== undefined && endedAt !== undefined
      && capturedAt === observationSourceTime(observation)) {
      const transcript = observation.transcript ?? observation.summary
      const classification = await classify(transcript)
      addressee = classification?.addressee
      const eventCorrection = classification?.eventCorrection
      const clarifyCorrection = addressee === 'unknown' && eventCorrection !== undefined && input.duringPlayback === false
      audienceUnverified = addressee === undefined || clarifyCorrection
      if (eventCorrection !== undefined && (addressee === 'device' || clarifyCorrection)) {
        const mode = clarifyCorrection || input.duringPlayback !== false ? 'clarify' : eventCorrection
        const expiresAt = Date.now() + REPLY_TTL_MS
        correction = {
          mode, observationId: observation.id, transcript,
          async authorizedConversation() {
            if (mode === 'clarify' || Date.now() >= expiresAt) return undefined
            const health = await deps.readDeviceHealth?.().catch(() => undefined)
            if (!health?.connected || !health.autonomous || health.observationIsolated || health.deviceId !== input.deviceId
              || health.observationEpoch !== input.observationEpoch) return undefined
            const active = deps.observationTasks?.()?.speechTask(input.deviceId, capturedAt, endedAt)
            if (active?.id !== task.id || active.inferred?.observationEpoch !== input.observationEpoch
              || deps.authorizeEventCorrection?.(active) !== true) return undefined
            return active.inferred?.conversation
          },
        }
      }
      if (addressee === 'household' || (addressee === 'unknown' && !clarifyCorrection)) {
        let recorded = false
        if (addressee === 'household' && input.duringPlayback === false) {
          const health = await deps.readDeviceHealth?.().catch(() => undefined)
          if (health !== undefined && health.connected && health.deviceId === input.deviceId) {
            // The gateway is still holding this turn while the Host validates the evidence.
            tasks.reconcileDevice(input.deviceId, { ...health, foregroundBusy: false })
            if (health.autonomous && !health.observationIsolated && health.observationEpoch === input.observationEpoch
              && deps.observationTasks?.() === tasks) {
              const conversation = task.inferred?.conversation
              const speakerHints = conversation === undefined ? undefined
                : await deps.identifySpeaker?.(conversation, transcript, observation.audioPath).catch(() => [])
              recorded = tasks.recordSpeech(task.id, input.deviceId, {
                observationId: observation.id, transcript, capturedAt, endedAt,
                ...(speakerHints === undefined ? {} : { speakerHints }),
              })
            }
          }
        }
        const disposition = {
          observationId: observation.id, releaseTurn: true as const,
          ...(recorded ? { observationTaskId: task.id } : {}),
        }
        deps.state.set<SeenUtterance>(key, { ...disposition, queued: true, addressee,
          route: recorded ? 'observation' : 'released' })
        return { status: 'accepted', ...disposition }
      }
    }
    const promptId = `esp32-utterance-${key.slice(-64)}`
    const correctionMessageId = deps.host.sessions.promptedId?.(promptId)
    if (correction !== undefined && correctionMessageId !== undefined) rememberCorrection(correctionMessageId, correction)
    await deps.host.sessions.prompt(
      deps.host.masterId, promptId, routerPrompt(input, observation, deps.timeZone, seen?.stoppedTaskId, audienceUnverified, correction), 'queue',
    )
    deps.state.set<SeenUtterance>(key, { ...seen, observationId: observation.id, queued: true, route: 'router',
      ...(addressee === undefined ? {} : { addressee }) })
    return { status: 'accepted', observationId: observation.id,
      ...(seen?.stoppedTaskId === undefined ? {} : { stoppedTaskId: seen.stoppedTaskId }) }
  }

  return {
    correctionTurn(message: RelayMessage): Esp32EventCorrectionTurn | undefined {
      if (message.source.kind !== 'dsh-superagent' || message.source.form !== 'relay') return undefined
      const entry = corrections.get(message.id)
      corrections.delete(message.id)
      if (entry !== undefined && entry.expiresAt > Date.now()) return entry.turn
      const observationId = deps.state.get<string>(correctionPrefix + message.id)
      return observationId === undefined ? undefined : {
        mode: 'clarify', observationId, transcript: '', authorizedConversation: async () => undefined,
      }
    },

    utterance(input: Esp32UtteranceInput): Promise<UtteranceResult> {
      const hash = createHash('sha256').update(JSON.stringify([input.deviceId, input.requestId])).digest('hex')
      const key = `kairos-esp32-voice:seen:${hash}`
      const inflight = pending.get(key)
      if (inflight !== undefined) {
        return inflight.then(result => result.status === 'accepted' ? { ...result, status: 'duplicate' } : result)
      }
      const operation = receive(input, key).finally(() => pending.delete(key))
      pending.set(key, operation)
      return operation
    },

    reply(observationId: string, text: string): { ok: boolean; error?: string } {
      const observation = deps.observations.get(observationId)
      if (observation?.trigger !== 'esp32-voice' || observation.sessionId === undefined) {
        return { ok: false, error: '没有找到对应的 ESP32 语音话轮' }
      }
      const expiresAt = Date.parse(observation.createdAt) + REPLY_TTL_MS
      if (expiresAt <= Date.now()) return { ok: false, error: 'ESP32 语音话轮已过期' }
      const channel = esp32Channel(observation.device)
      deps.notify({
        id: `kairos-esp32-reply:${observationId}`,
        channel: { ...channel, address: { ...channel.address, turnId: observation.sessionId, expiresAt: new Date(expiresAt).toISOString() } },
        text,
        kind: 'reply',
      })
      return { ok: true }
    },
  }
}
