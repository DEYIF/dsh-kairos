import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EmptyTranscriptError, type PerceptionProvider } from '../perception.ts'
import type { RoomAttribution } from './room-conversation.ts'
import { parseDayPermissionStatement } from './standing-extractor.ts'

export const MAX_ROOM_WAV_BYTES = 2 * 1024 * 1024
const maxTranscriptLength = 4000

export class InvalidRoomWavError extends Error {
  constructor() {
    super('Expected a non-empty WAV clip of at most 2 MiB')
    this.name = 'InvalidRoomWavError'
  }
}

function roomWave(wav: Uint8Array): Buffer {
  if (wav.byteLength < 44 || wav.byteLength > MAX_ROOM_WAV_BYTES) throw new InvalidRoomWavError()
  const bytes = Buffer.from(wav)
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE'
    || bytes.readUInt32LE(4) !== bytes.length - 8) throw new InvalidRoomWavError()

  let offset = 12
  let hasFormat = false
  let hasAudio = false
  while (offset + 8 <= bytes.length) {
    const name = bytes.toString('ascii', offset, offset + 4)
    const length = bytes.readUInt32LE(offset + 4)
    const data = offset + 8
    offset = data + length + (length % 2)
    if (offset > bytes.length) throw new InvalidRoomWavError()
    if (name === 'fmt ') {
      if (length < 16 || bytes.readUInt16LE(data + 2) === 0 || bytes.readUInt32LE(data + 4) === 0
        || bytes.readUInt16LE(data + 12) === 0) throw new InvalidRoomWavError()
      hasFormat = true
    } else if (name === 'data' && length > 0) {
      hasAudio = true
    }
  }
  if (!hasFormat || !hasAudio || offset !== bytes.length) throw new InvalidRoomWavError()
  return bytes
}

/** Transcribes one WAV submitted by a caller that has already authorized the room ingress. */
export async function transcribeRoomAudio(
  wav: Uint8Array,
  perception: Pick<PerceptionProvider, 'transcribeAudio'>,
): Promise<string | undefined> {
  const bytes = roomWave(wav)
  if (!perception.transcribeAudio) throw new Error('Room audio transcription is unavailable')
  try {
    const directory = await mkdtemp(join(tmpdir(), 'kairos-room-wav-'))
    const path = join(directory, 'clip.wav')
    try {
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
      const { transcript } = await perception.transcribeAudio({ path, contentType: 'audio/wav' })
      return transcript.trim().slice(0, maxTranscriptLength) || undefined
    } finally {
      await rm(path, { force: true })
      await rmdir(directory)
    }
  } catch (error) {
    if (error instanceof EmptyTranscriptError) return
    throw new Error('Room audio transcription failed')
  }
}

export interface RoomAlias {
  personId: string
  aliases: readonly string[]
}

function normalizeAlias(value: string): string {
  return value.normalize('NFKC').trim().replace(/^@/u, '').trim().toLowerCase()
}

function findRoomVocative(
  transcript: string,
  aliases: readonly RoomAlias[],
  verifiedSpeakerId?: string,
): Extract<RoomAttribution, { kind: 'explicit' }> | undefined {
  const names = new Map<string, Set<string>>()
  for (const { personId, aliases: labels } of aliases) {
    for (const label of labels) {
      const key = normalizeAlias(label)
      if (!key) continue
      const people = names.get(key) ?? new Set<string>()
      people.add(personId)
      names.set(key, people)
    }
  }
  const clauses = transcript.trim().split(/[,，:：!！?？.。;；\n]/u)
  const candidates = new Map<string, string>()
  for (const clause of clauses) {
    const matches = clause.split('、').map(token => ({ vocative: token.trim(), people: names.get(normalizeAlias(token)) }))
    if (matches.some(({ people }) => !people)) {
      // An incomplete list of names makes the intended audience uncertain.
      if (matches.length > 1 && matches.some(({ people }) => people)) return
      break
    }
    for (const { vocative, people } of matches) {
      for (const person of people ?? []) {
        if (!candidates.has(person)) candidates.set(person, vocative)
      }
    }
  }
  if (candidates.size !== 1) return
  const [addresseeKey, vocative] = candidates.entries().next().value!
  if (addresseeKey !== verifiedSpeakerId) return { kind: 'explicit', addresseeKey, vocative }
}

/** Resolves literal opening vocatives against enrolled aliases. Speaker identity belongs to the caller. */
export function resolveRoomAddressee(transcript: string, aliases: readonly RoomAlias[], verifiedSpeakerId?: string): string | undefined {
  return findRoomVocative(transcript, aliases, verifiedSpeakerId)?.addresseeKey
}

export function classifyRoomAttribution(transcript: string, aliases: readonly RoomAlias[], speakerKey: string): RoomAttribution {
  const explicit = findRoomVocative(transcript, aliases, speakerKey)
  if (explicit) return explicit
  if (parseDayPermissionStatement(transcript)) return { kind: 'daily_permission' }
  const normalized = transcript.normalize('NFKC').trim()
  const standalone = normalized.replace(/[.!。]+$/u, '').trim()
  if (/^(?:(?:好的?,?\s*)?我(?:知道|明白)了|i understand|i got it|got it)$/iu.test(standalone)) {
    return { kind: 'acknowledgement' }
  }
  const opening = normalized.replace(/^(?:还有|還有|另外|对了|對了|also),\s*/iu, '')
  const singularChinese = /^你(?!们|們|俩|倆|二位|几个|幾個|和|跟|与|與|及|同)\p{L}/u.test(opening)
  const singularEnglish = /^you\s+(?!(?:all|both|two|and|or)\b)\p{L}/iu.test(opening)
  return { kind: singularChinese || singularEnglish ? 'follow_up' : 'ambiguous' }
}
