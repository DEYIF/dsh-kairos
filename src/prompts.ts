import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const PROMPTS_DIR = 'prompts'

export function promptPath(stateDir: string, name: string): string {
  return join(stateDir, PROMPTS_DIR, `${name}.md`)
}

/** A missing or unreadable override silently falls back to the built-in default. */
export async function readPrompt(stateDir: string | undefined, name: string): Promise<string | undefined> {
  if (stateDir === undefined) return undefined
  try {
    const text = await readFile(promptPath(stateDir, name), 'utf8')
    return text.trim() === '' ? undefined : text
  } catch {
    return undefined
  }
}

export function fillPrompt(template: string, values: Record<string, string>): string {
  let result = template
  for (const [key, value] of Object.entries(values)) {
    result = result.split(`{{${key}}}`).join(value)
  }
  return result
}

export function hasPlaceholder(template: string, key: string): boolean {
  return template.includes(`{{${key}}}`)
}
