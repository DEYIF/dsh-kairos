import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Tool descriptions live beside the other editable prompts, one file per tool. */
export const TOOL_PROMPTS_DIR = 'tools'
const MAX_DESCRIPTION_CHARS = 8_000
const MAX_PARAMETER_CHARS = 2_000
const bundledConfig = fileURLToPath(new URL('../config/', import.meta.url))

/** Local overrides are applied at registration; the shipped Markdown is the fallback. */
export function defaultToolDescription(tool: string): string {
  return readToolDescription(bundledConfig, tool) ?? tool
}

export interface ToolPromptTarget {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export function toolPromptPath(stateDir: string, tool: string): string {
  return join(stateDir, 'prompts', TOOL_PROMPTS_DIR, `${tool}.md`)
}

export function toolParameterPath(stateDir: string, tool: string): string {
  return join(stateDir, 'prompts', TOOL_PROMPTS_DIR, `${tool}.json`)
}

/** A missing, empty, or unreadable Markdown override falls back to the built-in description. */
export function readToolDescription(stateDir: string | undefined, tool: string): string | undefined {
  if (stateDir === undefined) return undefined
  try {
    const text = readFileSync(toolPromptPath(stateDir, tool), 'utf8').replace(/^\uFEFF/, '').trim()
    return text === '' ? undefined : text.slice(0, MAX_DESCRIPTION_CHARS)
  } catch {
    return undefined
  }
}

/** Reads optional top-level parameter descriptions; invalid JSON or non-string values are ignored. */
export function readParameterOverrides(stateDir: string | undefined, tool: string): Record<string, string> {
  if (stateDir === undefined) return {}
  try {
    const raw = JSON.parse(readFileSync(toolParameterPath(stateDir, tool), 'utf8').replace(/^\uFEFF/, '')) as unknown
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string' && value.trim() !== '') result[key] = value.trim().slice(0, MAX_PARAMETER_CHARS)
    }
    return result
  } catch {
    return {}
  }
}

/** Applies editable description files while keeping the Zod-derived parameter schema unchanged. */
export function applyToolPrompts(stateDir: string | undefined, target: ToolPromptTarget): ToolPromptTarget {
  const description = readToolDescription(stateDir, target.name) ?? target.description
  const overrides = readParameterOverrides(stateDir, target.name)
  const parameters = structuredClone(target.parameters)
  const properties = parameters.properties
  if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
    for (const [key, value] of Object.entries(overrides)) {
      const field = (properties as Record<string, unknown>)[key]
      if (field !== null && typeof field === 'object' && !Array.isArray(field)) {
        (field as Record<string, unknown>).description = value
      }
    }
  }
  return { name: target.name, description, parameters }
}
