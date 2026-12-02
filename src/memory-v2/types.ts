export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export interface Scope {
  id: string
  kind: 'personal' | 'household' | 'workspace'
  timeZone: string
}

export interface Person {
  scopeId: string
  id: string
  displayName?: string
}

export interface EvidenceParticipant {
  ref: string
  relation: 'speaker' | 'addressee' | 'mentioned' | 'data_subject'
  personId?: string
}

export interface Evidence {
  scopeId: string
  id: string
  sourceKey: string
  externalId: string
  part?: string
  kind: string
  receivedAt: number
  occurredFrom?: number
  occurredTo?: number
  timeQuality?: string
  payload?: JsonValue
  parentIds?: string[]
  participants?: EvidenceParticipant[]
}

export interface EvidenceAppendResult {
  status: 'inserted' | 'duplicate'
  evidence: Evidence
}

export interface ClaimEvidence {
  evidenceId: string
  stance: 'supports' | 'contradicts'
}

export interface Claim {
  scopeId: string
  id: string
  revision: number
  subjectPersonId?: string
  perspectivePersonId?: string
  predicate: string
  value: JsonValue
  origin: 'observed' | 'reported' | 'inferred' | 'imported'
  state: 'asserted' | 'corroborated' | 'disputed' | 'retracted'
  recordedAt: number
  validFrom?: number
  validTo?: number
  evidence: ClaimEvidence[]
}

export interface ClaimFilter {
  subjectPersonId?: string
  at?: number
}

export interface Grant {
  scopeId: string
  id: string
  grantedByPersonId: string
  subjectPersonId: string
  granteeRef: string
  purpose: string
  operation: 'capture' | 'remember' | 'read' | 'deliver'
  confirmationEvidenceId: string
  validFrom: number
  validTo?: number
  revokedAt?: number
  restrictions?: JsonValue
}
