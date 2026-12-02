import { z } from 'zod'
import type { SemanticPredicate } from './semantics.ts'

const connectorPredicateDefinition = z.strictObject({
  key: z.string().trim().min(1).max(120),
  value: z.union([z.string().trim().min(1).max(400), z.number(), z.boolean()]),
  aliases: z.array(z.string().trim().min(1).max(450)).min(1).max(20),
})

export const connectorPredicateCatalogSchema = z.array(connectorPredicateDefinition).max(24).refine(
  definitions => new Set(definitions.map(({ key, value }) => JSON.stringify([key, value]))).size === definitions.length,
  'Connector predicate definitions must have distinct key and value pairs',
)

export type ConnectorPredicateTarget = z.infer<typeof connectorPredicateDefinition> & {
  sourceKey: string
  endpointId: string
  bindingRevision: number
}

function normalizePhrase(phrase: string): string {
  return phrase.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

export function matchesPredicateAlias(condition: SemanticPredicate, aliases: readonly string[]): boolean {
  if (condition.key !== 'condition' || typeof condition.value !== 'string' || condition.connector || condition.observation) return false
  const phrase = normalizePhrase(condition.value)
  return Boolean(phrase) && aliases.some(alias => normalizePhrase(alias) === phrase)
}

export function matchingConnectorPredicates(
  condition: SemanticPredicate,
  targets: readonly ConnectorPredicateTarget[],
): ConnectorPredicateTarget[] {
  return targets.filter(target => matchesPredicateAlias(condition, target.aliases))
}

export function bindConnectorPredicate(
  condition: SemanticPredicate,
  targets: readonly ConnectorPredicateTarget[],
): SemanticPredicate | undefined {
  const matches = matchingConnectorPredicates(condition, targets)
  if (matches.length !== 1) return
  const { sourceKey, endpointId, bindingRevision, key, value } = matches[0]!
  const bound = { ...condition, connector: { sourceKey, endpointId, bindingRevision, key, value } }
  return bound
}
