import { z } from 'zod'

const identity = /^[A-Za-z0-9_.:-]+$/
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
