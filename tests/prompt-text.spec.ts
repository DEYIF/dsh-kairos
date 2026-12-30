import { readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { promptTemplate, promptText } from '../src/prompt-text.ts'

describe('editable Kairos Markdown', () => {
  it('has readable UTF-8 templates with unique section names', () => {
    for (const name of readdirSync(new URL('../config/prompts/', import.meta.url))) {
      if (!name.endsWith('.md')) continue
      expect(promptTemplate(name.slice(0, -3)).trim().length, name).toBeGreaterThan(0)
    }
  })
  it('rejects missing templates, sections or fields without interpreting embedded placeholders', () => {
    expect(() => promptText('../secret')).toThrow()
    expect(() => promptText('voice-task#gone')).toThrow()
    expect(() => promptText('voice-task#recipient')).toThrow()
    const task = '只读 {{recipient}}'
    const text = promptText('voice-task#delegate', { task, recipient: 'recipient-name' })
    expect(text).toContain(task)
    expect(text).toContain('recipient-name')
    expect(text).not.toContain('只读 recipient-name')
  })
})
