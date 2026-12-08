import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { JsonState, KeyValueState } from './data.ts'

const reference = z.string().min(1).max(256)
const name = z.string().trim().min(1).max(120)
const description = z.string().trim().min(1).max(1000)

export const conversationCitationSchema = z.strictObject({
  messageId: reference,
  quote: z.string().trim().min(1).max(1000),
})

const citations = z.array(conversationCitationSchema).min(1).max(12)
export const personAttributionSchema = z.strictObject({ personId: reference, evidence: citations })

export const attributedTurnSchema = z.strictObject({
  messageId: reference,
  speaker: personAttributionSchema.nullable(),
  addressee: z.union([personAttributionSchema, z.array(personAttributionSchema).min(1).max(12)]).nullable(),
  mentioned: z.array(personAttributionSchema).max(12),
  activitySubject: personAttributionSchema.nullable().optional(),
})

export const conversationPersonInputSchema = z.strictObject({
  id: reference.optional(),
  name,
  aliases: z.array(name).max(12).optional(),
  relationship: description.optional(),
  description: description.optional(),
  appearance: description.optional(),
})

export const conversationPersonCandidateSchema = z.strictObject({ name, evidence: citations })
export const conversationRelationshipSchema = z.strictObject({
  personId: reference, relatedPersonId: reference, label: name,
})
export const relationshipClueReasonSchema = z.enum(['joke', 'hearsay', 'unclear_attribution'])

const agreementSource = { messageId: reference, evidence: citations }
const agreementTerms = { activity: description, condition: description, response: description }
export const standingAgreementChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), ...agreementSource, subjectPersonId: reference, ...agreementTerms,
    recipientRole: name.optional(), allowRoleHandoff: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('amend'), ...agreementSource, agreementId: reference, ...agreementTerms,
    recipientRole: name.nullable().optional(), allowRoleHandoff: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('revoke'), ...agreementSource, agreementId: reference }),
])

export type ConversationCitation = z.infer<typeof conversationCitationSchema>
export type PersonAttribution = z.infer<typeof personAttributionSchema>
export type AttributedTurnInput = z.infer<typeof attributedTurnSchema>
export type ConversationPersonInput = z.infer<typeof conversationPersonInputSchema>
export type ConversationPersonCandidate = z.infer<typeof conversationPersonCandidateSchema>
export type ConversationRelationshipInput = z.infer<typeof conversationRelationshipSchema>
export type ConversationRelationship = ConversationRelationshipInput & { evidence: ConversationCitation[] }
export type RelationshipClue = { reason: z.infer<typeof relationshipClueReasonSchema>; citation: ConversationCitation }
export type StandingAgreementChange = z.infer<typeof standingAgreementChangeSchema>

export interface ConversationMessage {
  sender?: string
  id: string
  conversation: string
  text: string
  capturedAt?: string
}

export interface ConversationPerson {
  id: string
  name: string
  aliases: string[]
  relationship?: string
  description?: string
  appearance?: string
  evidence: ConversationCitation[]
  consoleMessageId?: string
}

type CorrectedRole = 'speaker' | 'addressee' | 'activitySubject'

export type AttributedTurn = AttributedTurnInput & Pick<ConversationMessage, 'text' | 'capturedAt'> & {
  corrections?: { messageId: string; role: CorrectedRole; quote: string }[]
}

export interface StandingAgreement {
  id: string
  revision: number
  status: 'active' | 'revoked'
  makerPersonId: string
  subjectPersonId: string
  activity: string
  condition: string
  response: string
  recipientRole?: string
  allowRoleHandoff?: boolean
  messageId: string
  evidence: ConversationCitation[]
  capturedAt?: string
  resolvedByMessageId?: string
  replacedBy?: string
}

export type AgreementChangeResult =
  | { status: 'applied' | 'duplicate'; agreement: StandingAgreement }
  | { status: 'conflict'; agreements: StandingAgreement[] }
  | { status: 'unverified' }

function prefix(conversation: string, collection: 'person' | 'relationship' | 'relationship-clue' | 'turn' | 'agreement'): string {
  return `kairos-memory:conversation:${JSON.stringify(conversation)}:${collection}:`
}

function comparable(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

function justified(evidence: readonly ConversationCitation[], messages: readonly ConversationMessage[]): boolean {
  return evidence.every(({ messageId, quote }) => messages.some(message => message.id === messageId && message.text.includes(quote)))
}

function mergeAttributions(current: readonly PersonAttribution[], next: readonly PersonAttribution[]): PersonAttribution[] {
  const known = new Set(current.map(item => item.personId))
  return [...current, ...next.filter(item => {
    if (known.has(item.personId)) return false
    known.add(item.personId)
    return true
  })]
}

function addressees(value: AttributedTurnInput['addressee']): PersonAttribution[] {
  return value === null ? [] : Array.isArray(value) ? value : [value]
}

/** Semantic memory for one conversation at a time. Channel accounts are absent from this interface. */
export class ConversationMemory {
  constructor(private readonly state: KeyValueState & Partial<Pick<JsonState, 'transaction'>>) {}

  private list<T>(key: string): T[] {
    return this.state.keys(key).flatMap(id => {
      const value = this.state.get<T>(id)
      return value === undefined ? [] : [value]
    })
  }

  people(conversation: string): ConversationPerson[] {
    return this.list(prefix(conversation, 'person'))
  }

  person(conversation: string, id: string): ConversationPerson | undefined {
    return this.state.get(prefix(conversation, 'person') + id)
  }

  searchPeople(conversation: string, label: string): ConversationPerson[] {
    return this.people(conversation).filter(person => [person.name, ...person.aliases]
      .some(candidate => comparable(candidate) === comparable(label)))
  }

  relationships(conversation: string): ConversationRelationship[] {
    return this.list(prefix(conversation, 'relationship'))
  }

  relationshipClues(conversation: string): RelationshipClue[] {
    return this.list(prefix(conversation, 'relationship-clue'))
  }

  recordRelationshipClue(conversation: string, clue: RelationshipClue, message: ConversationMessage): boolean {
    if (message.conversation !== conversation || !justified([clue.citation], [message])) return false
    const key = prefix(conversation, 'relationship-clue') + JSON.stringify([clue.citation.messageId, clue.citation.quote])
    this.state.set(key, clue)
    return true
  }

  recordRelationship(
    conversation: string,
    input: ConversationRelationshipInput,
    messageId: string,
    evidence: ConversationCitation[],
    messages: readonly ConversationMessage[],
  ): ConversationRelationship | undefined {
    const { personId, relatedPersonId, label } = input
    if (personId === relatedPersonId || this.person(conversation, personId) === undefined
      || this.person(conversation, relatedPersonId) === undefined) return undefined
    if (!evidence.some(item => item.messageId === messageId && comparable(item.quote).includes(comparable(label)))
      || !justified(evidence, messages.filter(message => message.conversation === conversation))) return undefined

    const key = prefix(conversation, 'relationship') + JSON.stringify([personId, relatedPersonId, comparable(label)])
    const previous = this.state.get<ConversationRelationship>(key)
    const recorded = { ...input, evidence: [...(previous?.evidence ?? [])] }
    for (const citation of evidence) {
      if (!recorded.evidence.some(item => item.messageId === citation.messageId && item.quote === citation.quote)) {
        recorded.evidence.push(citation)
      }
    }
    this.state.set(key, recorded)
    return recorded
  }

  recordPerson(conversation: string, input: ConversationPersonCandidate, messages: readonly ConversationMessage[]): ConversationPerson | undefined {
    const parsed = conversationPersonCandidateSchema.safeParse(input)
    if (!parsed.success) return undefined
    const { name, evidence } = parsed.data
    if (!justified(evidence, messages.filter(message => message.conversation === conversation))
      || !evidence.some(citation => comparable(citation.quote).includes(comparable(name)))) return undefined
    const matches = this.searchPeople(conversation, name)
    if (matches.length) {
      // Reuse a proposed person on replay. A name match alone cannot resolve a new person.
      return matches.find(person => person.evidence.some(citation => evidence.some(item =>
        item.messageId === citation.messageId && item.quote === citation.quote,
      )))
    }
    const person = { id: randomUUID(), name, aliases: [], evidence }
    this.state.set(prefix(conversation, 'person') + person.id, person)
    return person
  }

  upsertPerson(conversation: string, input: ConversationPersonInput, consoleMessageId: string): ConversationPerson | undefined {
    const parsed = conversationPersonInputSchema.safeParse(input)
    if (!parsed.success || !consoleMessageId) return undefined
    const { id, name, aliases, relationship, description, appearance } = parsed.data
    const existing = id === undefined ? this.searchPeople(conversation, name).find(person => comparable(person.name) === comparable(name))
      : this.person(conversation, id)
    if (id !== undefined && existing === undefined) return undefined
    const person: ConversationPerson = {
      id: existing?.id ?? randomUUID(), name, aliases: [...new Set(aliases ?? existing?.aliases ?? [])],
      relationship: relationship ?? existing?.relationship, description: description ?? existing?.description,
      appearance: appearance ?? existing?.appearance, evidence: existing?.evidence ?? [], consoleMessageId,
    }
    this.state.set(prefix(conversation, 'person') + person.id, person)
    return person
  }

  turn(conversation: string, messageId: string): AttributedTurn | undefined {
    return this.state.get(prefix(conversation, 'turn') + messageId)
  }

  recordTurn(conversation: string, input: AttributedTurnInput, messages: readonly ConversationMessage[]): AttributedTurn | undefined {
    const parsed = attributedTurnSchema.safeParse(input)
    if (!parsed.success) return undefined
    const scope = messages.filter(message => message.conversation === conversation)
    const { messageId, speaker, addressee, mentioned, activitySubject } = parsed.data
    const message = scope.find(message => message.id === messageId)
    if (message === undefined) return undefined
    const verified = (attribution: PersonAttribution): boolean =>
      this.person(conversation, attribution.personId) !== undefined
      && attribution.evidence.some(citation => citation.messageId === messageId)
      && justified(attribution.evidence, scope)
    const existing = this.turn(conversation, messageId)
    if (existing !== undefined && existing.text !== message.text) return undefined
    const alreadyCorrected = (role: CorrectedRole) => existing?.corrections?.some(item => item.role === role) ?? false
    const recipients = mergeAttributions(addressees(existing?.addressee ?? null),
      alreadyCorrected('addressee') ? [] : addressees(addressee).filter(verified))
    const turn: AttributedTurn = {
      messageId, text: message.text, capturedAt: existing?.capturedAt ?? message.capturedAt,
      speaker: existing?.speaker ?? (!alreadyCorrected('speaker') && speaker && verified(speaker) ? speaker : null),
      addressee: recipients.length > 1 ? recipients : recipients[0] ?? null,
      mentioned: mergeAttributions(existing?.mentioned ?? [], mentioned.filter(verified)),
      activitySubject: existing?.activitySubject ?? (!alreadyCorrected('activitySubject') && activitySubject && verified(activitySubject) ? activitySubject : null),
      ...(existing?.corrections === undefined ? {} : { corrections: existing.corrections }),
    }
    this.state.set(prefix(conversation, 'turn') + messageId, turn)
    return turn
  }

  correctTurn(
    conversation: string,
    target: string,
    role: CorrectedRole,
    attribution: AttributedTurnInput['addressee'],
    correction: ConversationCitation,
    messages: readonly ConversationMessage[],
  ): { turn: AttributedTurn; invalidated: string[] } | undefined {
    const old = this.turn(conversation, target)
    const scope = messages.filter(message => message.conversation === conversation)
    if (old === undefined || target === correction.messageId || !justified([correction], scope)
      || (role !== 'addressee' && Array.isArray(attribution))) return undefined
    const known = [...scope, { ...old, id: target, conversation }]
    if (!addressees(attribution).every(item => this.person(conversation, item.personId) !== undefined
      && item.evidence.some(reference => reference.messageId === correction.messageId) && justified(item.evidence, known))) return undefined

    const sameCorrection = old.corrections?.find(item => item.role === role && item.messageId === correction.messageId)
    if (sameCorrection !== undefined) return { turn: old, invalidated: [] }
    const updated: AttributedTurn = {
      ...old, [role]: attribution,
      corrections: [...(old.corrections ?? []), { messageId: correction.messageId, quote: correction.quote, role }],
    }
    const subjectRetained = (subject: string) => updated.activitySubject?.personId === subject
      || addressees(updated.addressee).some(item => item.personId === subject)
    const invalidated = this.agreements(conversation).filter(agreement => agreement.status === 'active'
      && (role === 'speaker'
        ? updated.speaker?.personId !== agreement.makerPersonId
          && this.agreementHistory(conversation, agreement.id).some(revision => revision.messageId === target)
        : this.agreementHistory(conversation, agreement.id)[0]?.messageId === target && !subjectRetained(agreement.subjectPersonId)))
    const save = () => {
      this.state.set(prefix(conversation, 'turn') + target, updated)
      for (const agreement of invalidated) {
        this.saveAgreement(conversation, {
          ...agreement, revision: agreement.revision + 1, status: 'revoked', resolvedByMessageId: correction.messageId,
        })
      }
    }
    if (this.state.transaction !== undefined) this.state.transaction(save)
    else save()
    return { turn: updated, invalidated: invalidated.map(agreement => agreement.id) }
  }

  agreementHistory(conversation: string, id: string): StandingAgreement[] {
    return this.state.get<StandingAgreement[]>(prefix(conversation, 'agreement') + id) ?? []
  }

  agreement(conversation: string, id: string): StandingAgreement | undefined {
    return this.agreementHistory(conversation, id).at(-1)
  }

  agreements(conversation: string): StandingAgreement[] {
    return this.list<StandingAgreement[]>(prefix(conversation, 'agreement')).flatMap(history => history.slice(-1))
  }

  acceptAgreementProposal(
    conversation: string,
    change: StandingAgreementChange,
    replaced: readonly StandingAgreement[],
    resolvedByMessageId: string,
  ): StandingAgreement | undefined {
    const basis = this.turn(conversation, change.messageId)
    if (basis?.speaker == null) return undefined
    const current = change.kind === 'create' ? undefined : this.agreement(conversation, change.agreementId)
    if (change.kind !== 'create' && current?.status !== 'active') return undefined
    const subjectPersonId = change.kind === 'create' ? change.subjectPersonId : current!.subjectPersonId
    const recipientRole = change.kind === 'revoke' || change.recipientRole === undefined ? current?.recipientRole : change.recipientRole ?? undefined
    const allowRoleHandoff = change.kind === 'revoke' ? current?.allowRoleHandoff : change.allowRoleHandoff ?? current?.allowRoleHandoff
    const next: StandingAgreement = {
      id: current?.id ?? randomUUID(), revision: (current?.revision ?? 0) + 1,
      status: change.kind === 'revoke' ? 'revoked' : 'active',
      makerPersonId: change.kind === 'create' ? basis.speaker.personId : current!.makerPersonId,
      subjectPersonId,
      activity: change.kind === 'revoke' ? current!.activity : change.activity,
      condition: change.kind === 'revoke' ? current!.condition : change.condition,
      response: change.kind === 'revoke' ? current!.response : change.response,
      ...(recipientRole === undefined ? {} : { recipientRole }),
      ...(recipientRole === undefined || allowRoleHandoff === undefined ? {} : { allowRoleHandoff }),
      messageId: change.messageId, evidence: change.evidence, capturedAt: basis.capturedAt, resolvedByMessageId,
    }
    const save = () => {
      this.saveAgreement(conversation, next)
      for (const item of replaced) {
        if (item.id === next.id) continue
        this.saveAgreement(conversation, {
          ...item, revision: item.revision + 1, status: 'revoked', resolvedByMessageId,
          ...(next.status === 'active' ? { replacedBy: next.id } : {}),
        })
      }
    }
    if (this.state.transaction !== undefined) this.state.transaction(save)
    else save()
    return next
  }

  applyAgreement(conversation: string, input: StandingAgreementChange, messages: readonly ConversationMessage[]): AgreementChangeResult {
    const parsed = standingAgreementChangeSchema.safeParse(input)
    if (!parsed.success) return { status: 'unverified' }
    const change = parsed.data
    const { messageId, evidence } = change
    const scope = messages.filter(message => message.conversation === conversation)
    const basis = this.turn(conversation, messageId)
    if (!basis?.speaker || !evidence.some(citation => citation.messageId === messageId)
      || !justified(evidence, scope) || !scope.some(message => message.id === messageId && message.text === basis.text)) {
      return { status: 'unverified' }
    }
    const makerPersonId = basis.speaker.personId
    const source = { messageId, evidence, capturedAt: basis.capturedAt }
    const latest = this.agreements(conversation)
    if (change.kind === 'create') {
      if (!this.person(conversation, change.subjectPersonId)) return { status: 'unverified' }
      const { activity, condition, response, subjectPersonId, recipientRole, allowRoleHandoff } = change
      const matchesTerms = (item: StandingAgreement) => item.subjectPersonId === subjectPersonId
        && comparable(item.activity) === comparable(activity) && comparable(item.condition) === comparable(condition)
      const replayed = latest.find(item => this.agreementHistory(conversation, item.id)
        .some(revision => revision.messageId === messageId && matchesTerms(revision)))
      if (replayed) return { status: 'duplicate', agreement: replayed }
      const active = latest.filter(item => item.status === 'active' && matchesTerms(item))
      if (active.some(item => comparable(item.response) !== comparable(response)
        || comparable(item.recipientRole ?? '') !== comparable(recipientRole ?? '')
        || (item.allowRoleHandoff === true) !== (recipientRole !== undefined && allowRoleHandoff === true))) return { status: 'conflict', agreements: active }
      if (active[0] !== undefined) return { status: 'duplicate', agreement: active[0] }
      return this.saveAgreement(conversation, {
        id: randomUUID(), revision: 1, status: 'active', makerPersonId, subjectPersonId, activity, condition, response, ...source,
        ...(recipientRole === undefined ? {} : { recipientRole }),
        ...(recipientRole === undefined || allowRoleHandoff === undefined ? {} : { allowRoleHandoff }),
      })
    }
    const current = latest.find(item => item.id === change.agreementId)
    if (current === undefined) return { status: 'unverified' }
    if (current.makerPersonId !== makerPersonId) return { status: 'conflict', agreements: [current] }
    if (this.agreementHistory(conversation, current.id).some(revision => revision.messageId === messageId)) {
      return { status: 'duplicate', agreement: current }
    }
    if (current.status !== 'active') return { status: 'unverified' }
    if (basis.capturedAt && current.capturedAt && Date.parse(basis.capturedAt) < Date.parse(current.capturedAt)) {
      return { status: 'unverified' }
    }
    const revision = { ...current, ...source, revision: current.revision + 1 }
    if (change.kind === 'revoke') return this.saveAgreement(conversation, { ...revision, status: 'revoked' })
    const { activity, condition, response } = change
    const recipientRole = change.recipientRole === undefined ? current.recipientRole : change.recipientRole ?? undefined
    const allowRoleHandoff = recipientRole === undefined ? undefined : change.allowRoleHandoff ?? current.allowRoleHandoff
    const conflicts = latest.filter(item => item.id !== current.id && item.status === 'active'
      && item.subjectPersonId === current.subjectPersonId && comparable(item.activity) === comparable(activity)
      && comparable(item.condition) === comparable(condition) && (comparable(item.response) !== comparable(response)
        || comparable(item.recipientRole ?? '') !== comparable(recipientRole ?? '')
        || (item.allowRoleHandoff === true) !== (allowRoleHandoff === true)))
    if (conflicts.length) return { status: 'conflict', agreements: [current, ...conflicts] }
    return this.saveAgreement(conversation, { ...revision, activity, condition, response, recipientRole, allowRoleHandoff })
  }

  private saveAgreement(conversation: string, agreement: StandingAgreement): AgreementChangeResult {
    const key = prefix(conversation, 'agreement') + agreement.id
    this.state.set(key, [...this.agreementHistory(conversation, agreement.id), agreement])
    return { status: 'applied', agreement }
  }
}
