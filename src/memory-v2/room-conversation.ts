const continuationWindowMs = 30_000
const retentionMs = continuationWindowMs * 2
const maxRooms = 128

export type RoomAttribution =
  | { kind: 'explicit'; addresseeKey: string }
  | { kind: 'follow_up' }
  | { kind: 'ambiguous' }

export interface RoomConversationTurn {
  /** Stable room source key; all speakers and credentials for that source share it. */
  key: string
  speakerKey: string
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

interface RoomAnchor {
  addresseeKey: string
  evidenceId: string
}

interface RoomState {
  speakerKey: string
  credentialKey: string
  externalId: string
  capturedFrom: number
  capturedTo: number
  anchor?: RoomAnchor
}

/** Keeps one short-lived, durably admitted explicit anchor per enrolled room source. */
export class RoomConversation {
  private readonly rooms = new Map<string, RoomState>()

  resolve(turn: RoomConversationTurn): RoomConversationResolution | undefined {
    if (!validTurn(turn)) return
    const previous = this.rooms.get(turn.key)
    if (previous?.externalId === turn.externalId) return
    const attribution = turn.attribution
    if (attribution.kind === 'explicit') {
      if (attribution.addresseeKey && attribution.addresseeKey !== turn.speakerKey) return { addresseeKey: attribution.addresseeKey }
      return
    }
    if (attribution.kind !== 'follow_up' || !recentTurn(turn) || !previous?.anchor || turn.previousExternalId !== previous.externalId
      || turn.speakerKey !== previous.speakerKey || turn.credentialKey !== previous.credentialKey
      || turn.capturedFrom < previous.capturedTo || turn.capturedFrom - previous.capturedTo > continuationWindowMs) return
    return { ...previous.anchor }
  }

  /** Records the observed turn after admission is settled. An evidence ID is supplied only for a durable admission. */
  commit(turn: RoomConversationTurn, evidenceId?: string): void {
    const previous = this.rooms.get(turn.key)
    if (previous && sameTurn(previous, turn)) return

    if (!validTurn(turn) || !recentTurn(turn)
      || (previous && (previous.externalId === turn.externalId || turn.capturedFrom < previous.capturedTo))) {
      if (previous) delete previous.anchor
      return
    }

    const resolution = this.resolve(turn)
    const anchor = turn.attribution.kind === 'explicit' && resolution && evidenceId
      ? { addresseeKey: resolution.addresseeKey, evidenceId }
      : undefined
    this.rooms.delete(turn.key)
    this.rooms.set(turn.key, { speakerKey: turn.speakerKey, credentialKey: turn.credentialKey, externalId: turn.externalId,
      capturedFrom: turn.capturedFrom, capturedTo: turn.capturedTo, anchor })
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
  return turn.now - turn.capturedTo <= continuationWindowMs
}

function sameTurn(previous: RoomState, turn: RoomConversationTurn): boolean {
  return previous.externalId === turn.externalId && previous.speakerKey === turn.speakerKey
    && previous.credentialKey === turn.credentialKey && previous.capturedFrom === turn.capturedFrom
    && previous.capturedTo === turn.capturedTo
}
