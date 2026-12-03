import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { z } from 'zod'
import type { DeviceApiHost } from '../device-api.ts'
import { boundedJson, send } from './control.ts'
import { correctMemoryEvidence, withdrawMemoryEvidence } from './correction.ts'
import { explainAction } from './explain.ts'
import { buildMemberMemoryView } from './member-view.ts'
import { IntentStateConflictError, type MemoryRuntime } from './runtime.ts'

export interface MemberPanelConnection {
  admit(request: IncomingMessage): { rejection: 401 | 403 } | { peer: { principal: { kind: string } } }
}

const id = z.string().min(1).max(200)
const command = z.discriminatedUnion('command', [
  z.strictObject({ command: z.literal('scopes') }),
  z.strictObject({ command: z.literal('overview'), scopeId: id.optional() }),
  z.strictObject({ command: z.literal('action-explain'), scopeId: id, id }),
  z.strictObject({ command: z.literal('intent-state'), scopeId: id, id, revision: z.number().int().positive(),
    state: z.enum(['active', 'paused', 'canceled']) }),
  z.strictObject({ command: z.literal('evidence-withdraw'), scopeId: id, evidenceId: id }),
  z.strictObject({ command: z.literal('evidence-correct'), scopeId: id, evidenceId: id,
    replacementText: z.string().trim().min(1).max(4000), subjectPersonId: id.optional() }),
])

export function registerMemberPanel(
  web: DeviceApiHost & { protocol?: string },
  connection: MemberPanelConnection,
  runtime: MemoryRuntime,
  withdrawOutbox: (id: string) => void,
): () => void {
  return web.register({
    kind: 'exact', path: '/kairos/api/memory-v2/panel',
    async handler(request, response) {
      const admission = connection.admit(request)
      if ('rejection' in admission) return send(response, { error: 'Authentication required' }, admission.rejection)
      if (admission.peer.principal.kind !== 'owner') return send(response, { error: 'Owner access required' }, 403)
      if (request.method !== 'POST') return send(response, { error: 'Unsupported method' }, 405)
      const protocol = web.protocol === 'https:' ? 'https:' : 'http:'
      if (!request.headers.host || request.headers.origin !== protocol + '//' + request.headers.host
        || request.headers['x-kairos-panel-request'] !== '1') {
        return send(response, { error: 'Same-origin panel request required' }, 403)
      }
      try {
        const input = command.parse(await boundedJson(request))
        const mode = runtime.mode
        switch (input.command) {
          case 'scopes': {
            const { scopes } = buildMemberMemoryView(runtime, '')
            return send(response, { ok: true, result: { mode, scopes } })
          }
          case 'overview': return send(response, { ok: true, result: { mode, ...buildMemberMemoryView(runtime, input.scopeId) } })
          case 'action-explain': return send(response, { ok: true, result: explainAction(runtime, input.scopeId, input.id) ?? null })
          case 'intent-state': {
            const result = runtime.setIntentState(input.scopeId, input.id, input.revision, input.state)
            for (const actionId of result.withdrawnActionIds) retire(actionId, withdrawOutbox)
            return send(response, { ok: true, result })
          }
          case 'evidence-withdraw':
          case 'evidence-correct': {
            const now = Date.now()
            const subject = input.command === 'evidence-correct' ? input.subjectPersonId : undefined
            if (subject && !runtime.store.getPerson(input.scopeId, subject)) {
              return send(response, { error: 'Unknown member in the selected scope' }, 400)
            }
            const result = input.command === 'evidence-withdraw'
              ? withdrawMemoryEvidence(runtime, input.scopeId, input.evidenceId, now)
              : correctMemoryEvidence(runtime, input.scopeId, input.evidenceId, {
                scopeId: input.scopeId,
                id: 'panel:' + randomUUID(), sourceKey: 'panel-correction', externalId: randomUUID(),
                kind: subject ? 'confirmation' : 'message', receivedAt: now,
                payload: { text: input.replacementText },
                ...(subject && { participants: [{ ref: subject, personId: subject, relation: 'data_subject' }] }),
              }, now)
            for (const actionId of result.actionIds) retire(actionId, withdrawOutbox)
            return send(response, { ok: true, result })
          }
        }
      } catch (error) {
        if (error instanceof IntentStateConflictError) return send(response, { error: 'Reminder state changed' }, 409)
        return send(response, { error: 'Invalid or unavailable panel request' }, 400)
      }
    },
  })
}

function retire(actionId: string, withdrawOutbox: (id: string) => void): void {
  try { withdrawOutbox(actionId) } catch { console.error('Kairos could not reconcile a withdrawn DSH notice') }
}
