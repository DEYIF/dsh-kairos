import type { Grant, Run, Source } from '../../src/agreements.ts'

export function homeRunVisible(g: Grant, run: Run, origin: Source | undefined, unshared: ReadonlySet<string>, now: number): boolean
export function observationId(epoch: number, device: string, at: number): string
export function sourceId(g: Grant, id: string): string

export function archiveDays(value?: string): number

export interface ArchivedTurn {
  id: string
  at: number
  device: string
  kind: 'voice' | 'say'
  run?: string
  text: string
  answer: string
  topic?: string
  playback: string
  imageCount: number
  imageId?: string
  imageKind?: 'inspect' | 'question'
}

interface HomeImage {
  id: string
  device: string
  at: number
  run?: string
  turnId?: string
  kind: 'question' | 'inspect' | 'observation'
}

interface HomeRun {
  id: string
  title: string
  state: string
  start: number
  end?: number
  elapsedSeconds: number
  targetSeconds: number
  observedSeconds: number
  goals: string[]
  clock: 'observed' | 'elapsed'
  report?: string
  agreement: string
  imageCount: number
  turnCount: number
}

export type HomeEvent = { id: string; at: number; device: string } & (
  | { kind: 'report'; run: string }
  | { kind: 'say'; run?: string; turnId: string; text: string; playback: string; purpose?: string }
  | {
    kind: 'observation'; run: string; label: string; reason?: string; imageId?: string
    start: number; end?: number; uncertain: boolean
    turnId?: string; text?: string; playback?: string; spokenAt?: number
  }
)

export function openArchive(root: string, options?: { now?: () => number; days?: number }): {
  scope(): { epoch: number; device: string; since: number; active: boolean; observe: boolean }
  changeKey(): string
  image(input: {
    deviceId: string; turnId?: string; at?: string; capturedAt: string; bytes: Buffer
    kind: HomeImage['kind']; runs?: string[]; sequence?: number
  }): boolean
  turn(input: {
    deviceId: string; turnId: string; at: string; text?: string; answer?: string
    kind?: ArchivedTurn['kind']; playback?: string
  }): boolean
  feed(query?: {
    run?: string; turnId?: string; kind?: HomeImage['kind'] | 'interaction'; before?: string; limit?: number
  }): {
    runs: HomeRun[]; turns: ArchivedTurn[]; images: HomeImage[]; events: HomeEvent[]
    nextBefore?: string; imageCount: number; days: number
  }
  picture(id: string): Buffer | undefined
  close(): void
}
