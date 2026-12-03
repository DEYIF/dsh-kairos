export const roomContinuationWindowMs = 30_000
export const roomMaxTurns = 6
const retentionMs = roomContinuationWindowMs * 2
const maxRooms = 128

export type RoomAttribution =
  | { kind: 'explicit'; addresseeKey: string; vocative: string }
  | { kind: 'follow_up' }
  | { kind: 'daily_permission' }
  | { kind: 'acknowledgement' }
  | { kind: 'ambiguous' }

export interface RoomConversationTurn {
  /** Room, binding revision and capture stream. */
  key: string
  speakerKey: string
  allowedAddresseeKeys: readonly string[]
  /** Stable credential identity, without the bearer secret. */
  credentialKey: string
  externalId: string
  previousExternalId?: string
  capturedFrom: number
  capturedTo: number
  attribution: RoomAttribution
  now: number
}

export interface RoomConversationResolution {
  addresseeKey: string
  evidenceId?: string
}

interface DirectedTurn {
  addresseeKey: string
  evidenceId: string
  anchorEndedAt: number
  anchorSpeakerKey: string
  turnCount: number
  credentials: ReadonlyMap<string, string>
}

interface RoomState {
  speakerKey: string
  credentialKey: string
  externalId: string
  capturedFrom: number
  capturedTo: number
  directed?: DirectedTurn
}

/** Keeps a bounded chain of durably admitted turns anchored on an explicit address. */
export class RoomConversation {
  private readonly rooms = new Map<string, RoomState>()

  resolve(turn: RoomConversationTurn): RoomConversationResolution | undefined {
    if (!validTurn(turn)) return
    const previous = this.rooms.get(turn.key)
    if (previous?.externalId === turn.externalId) return
    const attribution = turn.attribution
    if (attribution.kind === 'explicit') {
      if (attribution.addresseeKey !== turn.speakerKey && turn.allowedAddresseeKeys.includes(attribution.addresseeKey)) {
        return { addresseeKey: attribution.addresseeKey }
      }
      return
    }
    const directed = previous?.directed
    if (attribution.kind === 'ambiguous' || !recentTurn(turn) || !previous || !directed
      || turn.previousExternalId !== previous.externalId || turn.capturedFrom < previous.capturedTo
      || turn.capturedTo - directed.anchorEndedAt > roomContinuationWindowMs || directed.turnCount >= roomMaxTurns) return
    const priorCredential = directed.credentials.get(turn.speakerKey)
    if (priorCredential && priorCredential !== turn.credentialKey) return
    if (attribution.kind === 'daily_permission' && turn.speakerKey !== directed.anchorSpeakerKey) return
    const sameSpeaker = turn.speakerKey === previous.speakerKey
    const isReply = turn.speakerKey === directed.addresseeKey
    const addresseeKey = isReply ? previous.speakerKey
      : sameSpeaker && (attribution.kind === 'follow_up' || attribution.kind === 'daily_permission') ? directed.addresseeKey : undefined
    if (!addresseeKey || !turn.allowedAddresseeKeys.includes(addresseeKey)) return
    return { addresseeKey, evidenceId: directed.evidenceId }
  }

  /** Records the observed turn after admission is settled. An evidence ID is supplied only for a durable admission. */
  commit(turn: RoomConversationTurn, evidenceId?: string): void {
    const previous = this.rooms.get(turn.key)
    if (previous && sameTurn(previous, turn)) return

    if (!validTurn(turn) || !recentTurn(turn)
      || (previous && (previous.externalId === turn.externalId || turn.capturedFrom < previous.capturedTo))) {
      if (previous) delete previous.directed
      return
    }

    const resolution = this.resolve(turn)
    let directed: DirectedTurn | undefined
    if (resolution && evidenceId) {
      const parent = resolution.evidenceId ? previous?.directed : undefined
      const credentials = new Map(parent?.credentials)
      credentials.set(turn.speakerKey, turn.credentialKey)
      directed = { addresseeKey: resolution.addresseeKey, evidenceId, credentials,
        anchorEndedAt: parent?.anchorEndedAt ?? turn.capturedTo, anchorSpeakerKey: parent?.anchorSpeakerKey ?? turn.speakerKey,
        turnCount: (parent?.turnCount ?? 0) + 1 }
    }
    this.rooms.delete(turn.key)
    this.rooms.set(turn.key, { speakerKey: turn.speakerKey, credentialKey: turn.credentialKey, externalId: turn.externalId,
      capturedFrom: turn.capturedFrom, capturedTo: turn.capturedTo, directed })
    for (const [key, state] of this.rooms) {
      if (turn.now - state.capturedTo > retentionMs || this.rooms.size > maxRooms) this.rooms.delete(key)
    }
  }
}

function validTurn(turn: RoomConversationTurn): boolean {
  return Boolean(turn.key && turn.speakerKey && turn.credentialKey && turn.externalId)
    && [turn.capturedFrom, turn.capturedTo, turn.now].every(Number.isSafeInteger)
    && turn.capturedFrom >= 0 && turn.capturedFrom < turn.capturedTo && turn.capturedTo <= turn.now
}

function recentTurn(turn: RoomConversationTurn): boolean {
  return turn.now - turn.capturedTo <= roomContinuationWindowMs
}

function sameTurn(previous: RoomState, turn: RoomConversationTurn): boolean {
  return previous.externalId === turn.externalId && previous.speakerKey === turn.speakerKey
    && previous.credentialKey === turn.credentialKey && previous.capturedFrom === turn.capturedFrom
    && previous.capturedTo === turn.capturedTo
}
