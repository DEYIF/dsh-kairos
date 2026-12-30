export function readHomeProfile(root: string, deviceId: string): { text: string; persona: string }
export function readHomePreference(root: string, deviceId: string): string
export type StudyProfile = { state: 'waiting' | 'live' | 'paused' | 'unknown'; guide: string; focus: string; version?: string }
export function readStudyProfile(root: string, deviceId: string, options?: { includeWaiting?: boolean }): StudyProfile | undefined
