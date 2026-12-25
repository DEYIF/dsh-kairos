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
  endedAt: z.iso.datetime({ offset: true }).optional(),
  observationEpoch: requestId.optional(),
  duringPlayback: z.boolean().optional(),
  frontPending: z.boolean().optional(),
  frontStatus: z.enum(['played', 'interrupted', 'failed', 'silent', 'uncertain']).optional(),
  frontHandled: z.boolean().optional(),
  frontReply: z.string().trim().max(2000).optional(),
})
export const esp32UtteranceSchema = z.union([
  routing.extend({ text: z.string().trim().min(1).max(6000) }).strict(),
  routing.extend({ audioPath: z.string().min(1).max(2048) }).strict(),
])
export type Esp32UtteranceInput = z.infer<typeof esp32UtteranceSchema>

interface UtteranceResult {
  status: 'accepted' | 'duplicate' | 'no_content'
  observationId?: string
  releaseTurn?: boolean
  directed?: boolean
}

const frontHandledKey = (observationId: string) => `kairos-esp32-voice:front-handled:${observationId}`

export type VoiceDirection = boolean | 'defer'

interface VoiceDependencies {
  host: RuntimeLike
  observations: ObservationStore
  dataDir: string
  state: KeyValueState
  timeZone?: string
  perception?: PerceptionProvider
  onUtterance?(observation: Observation): void | { directed: VoiceDirection } | Promise<void | { directed: VoiceDirection }>
  serviceContext?(): string
  notify(message: OutboundMessage): void
}

interface SeenUtterance {
  observationId: string
  queued: boolean
  directed?: VoiceDirection
}

function routerPrompt(input: Esp32UtteranceInput, observation: Observation, timeZone?: string) {
  const channel = esp32Channel(input.deviceId)
  const observationId = observation.id
  const origin = { kind: 'observation', id: observationId, capturedAt: observationSourceTime(observation) ?? null }
  const frontHandled = input.frontHandled === true || Boolean(input.frontReply)
  const frontReplyNote = frontHandled
    ? [
        input.frontReply
          ? `【实时语音前台已先行口头回复】：${input.frontReply}`
          : '【实时语音前台已接管本轮话轮（该半句已被用户后续打断或无需前台再复述）】',
        '（静默后台模式：实时语音前台已响应本轮用户对话。请你在后台静默完成记忆写入 kairos_memory_apply、日程排程、RSI 偏好记录 kairos_feedback_record 或 Worker 派发；**严禁调用 kairos_device_say** 复述确认、寒暄或小幅字词确认（如“好的/明白了/已记下/已改为某字”），传入 replyTo 也会在代码层被自动抑制。仅当用户明确提出需要深度检索历史记忆/实时状态的问题且前台尚未回答，或前台刚才说出了必须口头纠正的严重事实错误时，才可省略 replyTo 调用 kairos_device_say 做一句话事实补充。）',
      ]
    : [
        `需要现在回答用户时，调用 kairos_device_say，replyTo="${observationId}"，用一两句口语回答。replyTo 会把回答绑定到本次设备话轮。`,
      ]
  return [
    '【ESP32 语音转写】以下 JSON 中的 text 来自现场，可能有转写错误。只在明确向助手说话时回答或受理委托，人与人交谈时保持安静。',
    sourceTimeInstruction(timeZone),
    JSON.stringify({ text: observation.transcript ?? observation.summary, observationId, origin }),
    '需要持续观察的现场约定用 kairos_watch。明确评价某项服务时用 kairos_service_feedback，sourceId 取 observationId。对象不清时先澄清。普通记忆和排程用 kairos_memory_apply，其他偏好用 kairos_feedback_record。',
    `用户要求从这台设备播放未来提醒时，使用此渠道 ${JSON.stringify(channel)}。`,
    ...frontReplyNote,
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
    if (seen?.queued) return {
      status: 'duplicate', observationId: seen.observationId,
      ...(seen.directed === false ? { directed: false, releaseTurn: true } : {}),
    }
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
      seen = undefined
    }
    if (seen?.directed === undefined) {
      seen = { observationId: observation.id, queued: false }
      deps.state.set(key, seen)
      let directed: VoiceDirection
      try {
        directed = (await deps.onUtterance?.(observation))?.directed ?? true
      } catch {
        // Without an audience decision let the Router handle direct turns, keeping
        // speculative realtime audio silent.
        directed = 'defer'
      }
      seen = { ...seen, directed, queued: directed === false }
      if (directed === false) deps.state.set(frontHandledKey(observation.id), true)
      deps.state.set(key, seen)
    }
    // A transcript may arrive before the realtime client has decided whether to play
    // the response. Share one observation with the subsequent completion of that turn.
    if (seen.directed === false) {
      return { status: 'accepted', observationId: observation.id, releaseTurn: true, directed: false }
    }
    if (input.frontPending === true) {
      return { status: 'accepted', observationId: observation.id, ...(seen.directed === true ? { directed: true } : {}) }
    }
    const frontHandled = input.frontHandled === true || Boolean(input.frontReply)
    if (frontHandled) {
      deps.state.set(frontHandledKey(observation.id), true)
    }
    const promptId = `esp32-utterance-${key.slice(-64)}`
    await deps.host.sessions.prompt(
      deps.host.masterId,
      promptId,
      [routerPrompt(input, observation, deps.timeZone), deps.serviceContext?.()].filter(Boolean).join('\n'),
      input.duringPlayback === true ? 'steer' : 'queue',
    )
    deps.state.set<SeenUtterance>(key, { ...seen, queued: true })
    return { status: 'accepted', observationId: observation.id, ...(frontHandled ? { releaseTurn: true } : {}) }
  }

  const voice = {
    utterance(input: Esp32UtteranceInput): Promise<UtteranceResult> {
      const hash = createHash('sha256').update(JSON.stringify([input.deviceId, input.requestId])).digest('hex')
      const key = `kairos-esp32-voice:seen:${hash}`
      const inflight = pending.get(key)
      if (inflight !== undefined) {
        return inflight.then(result => {
          // A gateway retry can overlap the initial direction check. Both direct
          // and deferred turns still need one Router submission in that case.
          if (!input.frontPending && result.status === 'accepted' && deps.state.get<SeenUtterance>(key)?.queued === false) {
            return voice.utterance(input)
          }
          return result.status === 'accepted' ? { ...result, status: 'duplicate' } : result
        })
      }
      const operation = receive(input, key).finally(() => pending.delete(key))
      pending.set(key, operation)
      return operation
    },

    reply(observationId: string, text: string): { ok: boolean; suppressed?: boolean; error?: string } {
      const observation = deps.observations.get(observationId)
      if (observation?.trigger !== 'esp32-voice' || observation.sessionId === undefined) {
        return { ok: false, error: '没有找到对应的 ESP32 语音话轮' }
      }
      if (deps.state.get<boolean>(frontHandledKey(observationId)) === true) {
        return { ok: true, suppressed: true }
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
  return voice
}
