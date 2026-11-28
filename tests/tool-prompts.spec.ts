import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuntimeLike } from '../src/contracts.ts'
import type { FactStore } from '../src/facts.ts'
import { registerFactTools } from '../src/tools.ts'
import {
  applyToolPrompts,
  readParameterOverrides,
  readToolDescription,
  toolParameterPath,
  toolPromptPath,
} from '../src/tool-prompts.ts'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function state(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kairos-tool-'))
  mkdirSync(join(dir, 'prompts', 'tools'), { recursive: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('tool description overrides', () => {
  it('reads a Markdown description and trims a UTF-8 BOM', () => {
    const dir = state()
    writeFileSync(toolPromptPath(dir, 'kairos_fact_record'), '\uFEFF  自定义工具说明。\r\n', 'utf8')

    expect(readToolDescription(dir, 'kairos_fact_record')).toBe('自定义工具说明。')
    expect(readToolDescription(dir, 'missing')).toBeUndefined()
  })

  it('keeps the schema and only overrides known top-level parameter descriptions', () => {
    const dir = state()
    writeFileSync(toolParameterPath(dir, 'kairos_fact_record'), JSON.stringify({
      dueAt: '自定义时间说明',
      unknown: '不会出现',
      bad: 42,
    }), 'utf8')
    writeFileSync(toolPromptPath(dir, 'kairos_fact_record'), '自定义记录工具。', 'utf8')

    const original = {
      name: 'kairos_fact_record',
      description: '内置说明',
      parameters: {
        type: 'object',
        properties: {
          dueAt: { type: 'string', description: '内置时间说明' },
        },
      },
    }
    const exposed = applyToolPrompts(dir, original)

    expect(exposed.description).toBe('自定义记录工具。')
    expect(exposed.parameters).not.toBe(original.parameters)
    expect((exposed.parameters.properties as Record<string, { description: string }>).dueAt.description).toBe('自定义时间说明')
    expect(exposed.parameters.properties).not.toHaveProperty('unknown')
    expect(readParameterOverrides(dir, 'missing')).toEqual({})
  })

  it('falls back when the JSON is invalid or the files are absent', () => {
    const dir = state()
    writeFileSync(toolParameterPath(dir, 'kairos_fact_record'), '{not json', 'utf8')
    const original = {
      name: 'kairos_fact_record',
      description: '内置说明',
      parameters: { type: 'object', properties: { dueAt: { description: '内置' } } },
    }

    const exposed = applyToolPrompts(dir, original)
    expect(exposed.description).toBe('内置说明')
    expect((exposed.parameters.properties as Record<string, { description: string }>).dueAt.description).toBe('内置')
    expect(applyToolPrompts(undefined, original)).toEqual(original)
  })

  it('passes the editable descriptions through the real tool registration path', () => {
    const dir = state()
    writeFileSync(toolPromptPath(dir, 'kairos_fact_record'), '注册路径自定义说明。', 'utf8')
    writeFileSync(toolParameterPath(dir, 'kairos_fact_record'), JSON.stringify({ dueAt: '注册路径时间说明' }), 'utf8')

    const registered: Record<string, unknown>[] = []
    const agent = {
      id: 'master',
      ctx: {
        tools: {
          register(definition: Record<string, unknown>) {
            registered.push(definition)
            return () => {}
          },
        },
      },
    }
    const ctx = {
      on: () => () => {},
      agents: { get: () => agent },
    } as unknown as Parameters<typeof registerFactTools>[0]
    const host = { masterId: 'master' } as RuntimeLike
    const dispose = registerFactTools(ctx, host, {} as FactStore, undefined, dir)
    const record = registered.find(tool => tool.name === 'kairos_fact_record') as {
      description: string
      parameters: { properties: Record<string, { description: string }> }
    }

    expect(registered).toHaveLength(5)
    expect(record.description).toBe('注册路径自定义说明。')
    expect(record.parameters.properties.dueAt.description).toBe('注册路径时间说明')
    dispose()
  })
})
