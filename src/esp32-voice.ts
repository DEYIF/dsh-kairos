import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import type { OutboundMessage, RuntimeLike } from './contracts.ts'
import type { KeyValueState } from './data.ts'
import { esp32Channel } from './delivery.ts'
import type { Observation, ObservationStore } from './observations.ts'
import { EmptyTranscriptError, type PerceptionProvider } from './perception.ts'
import { observationSourceTime, sourceTimeInstruction, sourceTimestamp } from './source-time.ts'

const identity = /^[A-Za-z0-9_.:-]+$/
const MAX_WAV_BYTES = 2 * 1024 * 1024
const REPLY_TTL_MS = 2 * 60_000
const deviceId = z.string().min(1).max(80).regex(identity)
const requestId = z.string().min(1).max(120).regex(identity)
const routing = z.object({
  deviceId,
  requestId,
  turnId: requestId.optional(),
  at: z.iso.datetime({ offset: true }).optional(),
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
}

interface VoiceDependencies {
  host: RuntimeLike
  observations: ObservationStore
  dataDir: string
  state: KeyValueState
  timeZone?: string
  perception?: PerceptionProvider
  stopObservation?(device: string, capturedAt: string): string | undefined
  notify(message: OutboundMessage): void
}

interface SeenUtterance {
  observationId: string
  queued: boolean
  stoppedTaskId?: string
}

function routerPrompt(input: Esp32UtteranceInput, observation: Observation, timeZone?: string, stoppedTaskId?: string): string {
  const channel = esp32Channel(input.deviceId)
  const observationId = observation.id
  const origin = { kind: 'observation', id: observationId, capturedAt: observationSourceTime(observation) ?? null }
  return [
    '【ESP32 语音转写】用户对设备说了一句话。以下 JSON 中的 text 是用户语音转写，可能有错字。',
    sourceTimeInstruction(timeZone),
    JSON.stringify({ text: observation.transcript ?? observation.summary, observationId, origin }),
    ...(stoppedTaskId === undefined ? [] : ['应用已结束本次话轮关联的观察任务 ' + stoppedTaskId + '，请确认已停止。']),
    '按 Kairos 规则处理。需要记忆或安排服务时用 kairos_memory_apply 并引用这个 Observation。',
    `用户要求从这台设备播放未来提醒时，使用此渠道 ${JSON.stringify(channel)}。`,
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

  async function receive(input: Esp32UtteranceInput, key: string): Promise<UtteranceResult> {
    let seen = deps.state.get<SeenUtterance>(key)
    if (seen?.queued) return { status: 'duplicate', observationId: seen.observationId }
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
      const capturedAt = observationSourceTime(observation)
      const explicitStop = /^(?:请)?(?:结束|停止)(?:这次|本次)(?:观察感知|持续感知|观察)[。！!，,\s]*$/u.test(text.trim())
      if (input.turnId === input.requestId && capturedAt !== undefined && explicitStop) {
        const stoppedTaskId = deps.stopObservation?.(input.deviceId, capturedAt)
        if (stoppedTaskId !== undefined) seen.stoppedTaskId = stoppedTaskId
      }
      deps.state.set(key, seen)
    }
    const promptId = `esp32-utterance-${key.slice(-64)}`
    await deps.host.sessions.prompt(deps.host.masterId, promptId, routerPrompt(input, observation, deps.timeZone, seen?.stoppedTaskId), 'queue')
    deps.state.set<SeenUtterance>(key, { ...seen, observationId: observation.id, queued: true })
    return { status: 'accepted', observationId: observation.id,
      ...(seen?.stoppedTaskId === undefined ? {} : { stoppedTaskId: seen.stoppedTaskId }) }
  }

  return {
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
