import type { IncomingMessage } from 'node:http'
import { z } from 'zod'
import type { ConversationMemory } from './conversation-memory.ts'
import type { EventDeleteApiHost } from './event-delete-api.ts'
import type { ObservationTasks } from './observation-tasks.ts'
import type { createPersonEnrollment } from './person-enrollment-api.ts'
import { isLocalPanelRequest } from './panel-access.ts'

export function registerPeoplePanelApi(
  webServer: EventDeleteApiHost,
  memory: ConversationMemory,
  authorizedConversation: () => string | undefined,
  observationTasks?: () => ObservationTasks | undefined,
  enrollment?: ReturnType<typeof createPersonEnrollment>,
): () => void {
  return webServer.register({
    kind: 'exact',
    path: '/kairos/api/people',
    handler: (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (req.method !== 'GET') {
        res.writeHead(405, { Allow: 'GET' }).end()
        return
      }
      const conversation = authorizedConversation()
      if (conversation === undefined || !isLocalPanelRequest(req, webServer)) {
        res.writeHead(403).end()
        return
      }
      const people = memory.people(conversation)
      const namesById = new Map(people.map(person => [person.id, person.name]))
      const tasks = observationTasks?.()
      const task = tasks?.list().find(item => item.status === 'active' && item.inferred?.conversation === conversation)
      const current = task?.inferred
      const assignment = current?.roleAssignment
      const speaker = task === undefined || assignment?.speakerObservationId === undefined
        ? undefined : tasks?.speaker(task, assignment.speakerObservationId)
      const verifiedRecipient = speaker === undefined ? assignment?.personId : speaker.personId
      const pendingRole = current?.recipientRole !== undefined && verifiedRecipient === undefined
        ? { label: current.recipientRole, reason: speaker?.status === 'conflict'
          ? '当次说话人证据冲突' : '缺少足以确认受话人的活动证据' }
        : undefined
      const relationships = memory.relationships(conversation).map(relationship => ({
        ...relationship,
        personName: namesById.get(relationship.personId),
        relatedPersonName: namesById.get(relationship.relatedPersonId),
      }))
      const view = people.map(person => {
        const personRelationships = relationships.filter(relation => relation.personId === person.id || relation.relatedPersonId === person.id)
        const learnedAliases = personRelationships.flatMap(relation => relation.personId === person.id && relation.relatedPersonName !== undefined
          ? [`${relation.relatedPersonName}的${relation.label}`] : [])
        return {
          id: person.id, name: person.name, aliases: [...new Set([...person.aliases, ...learnedAliases])],
          relationship: person.relationship, relationships: personRelationships,
          ...(enrollment === undefined ? {} : { bindings: enrollment.bindingStatus(conversation, person.id) }),
          ...(assignment !== undefined && verifiedRecipient === person.id
            ? { currentActivityRole: { label: assignment.label, evidence: assignment.evidence } }
            : {}),
          ...(current?.personId === person.id && pendingRole !== undefined ? { pendingActivityRole: pendingRole } : {}),
        }
      })
      const standingAgreements = memory.agreements(conversation).map(agreement => ({
        id: agreement.id, revision: agreement.revision, status: agreement.status,
        subjectPersonName: namesById.get(agreement.subjectPersonId),
        activity: agreement.activity, condition: agreement.condition, response: agreement.response,
        evidence: agreement.evidence, recipientRole: agreement.recipientRole,
      }))
      const currentIdentity = task === undefined || tasks === undefined ? undefined : {
        taskId: task.id,
        presence: tasks.presence(task).map(({ personId }) => ({ personId, name: namesById.get(personId) })),
        speech: (task.speechEvidence ?? []).slice(-8).map(item => {
          const identity = tasks.speaker(task, item.observationId)
          return { observationId: item.observationId, transcript: item.transcript, capturedAt: item.capturedAt,
            identityChange: item.identityChange,
            speaker: { status: identity.status, personId: identity.personId,
              name: identity.personId === undefined ? undefined : namesById.get(identity.personId),
              sources: identity.hints.map(hint => hint.modality) },
          }
        }),
      }
      const identityHistory = tasks?.identityHistory(conversation).slice(0, 30).map(item => ({ ...item,
        name: item.recipientPersonId === undefined ? undefined : namesById.get(item.recipientPersonId),
      }))
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ people: view, standingAgreements, currentIdentity, identityHistory, enrollmentSupport: enrollment?.available() }))
    },
  })
}

const correctionInput = z.strictObject({
  taskId: z.string().trim().min(1).max(128),
  observationId: z.string().trim().min(1).max(256),
  personId: z.string().trim().min(1).max(256).optional(),
})

async function readCorrection(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += data.length
    if (bytes > 2048) return
    chunks.push(data)
  }
  return correctionInput.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

export function registerIdentityCorrectionApi(
  webServer: EventDeleteApiHost,
  memory: ConversationMemory,
  authorizedConversation: () => string | undefined,
  observationTasks: () => ObservationTasks | undefined,
) {
  return webServer.register({
    kind: 'exact', path: '/kairos/api/identity-correction',
    async handler(req, res) {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      const conversation = authorizedConversation()
      if (conversation === undefined || !isLocalPanelRequest(req, webServer, { mutation: true })) {
        res.writeHead(403).end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' }).end()
        return
      }
      try {
        const result = await readCorrection(req)
        if (!result?.success) { res.writeHead(400).end(); return }
        const { taskId, observationId, personId } = result.data
        if (conversation !== authorizedConversation()) { res.writeHead(403).end(); return }
        if (personId !== undefined && memory.person(conversation, personId) === undefined) { res.writeHead(404).end(); return }
        res.writeHead(observationTasks()?.correctSpeaker(conversation, taskId, observationId, personId) ? 204 : 404).end()
      } catch {
        res.writeHead(400).end()
      }
    },
  })
}
