import { readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// Both this script and the bundled Host entry live one level below the project root.
const root = fileURLToPath(new URL('../config/prompts/', import.meta.url))
const cache = new Map()

/** Read a UTF-8 template or a named ## section. Values are inserted once as data. */
export function promptTemplate(key) {
  const [file, section, extra] = key.split('#')
  if (!/^[a-z][a-z0-9-]*$/.test(file) || extra !== undefined || section === '') throw new Error('Invalid prompt name')
  const path = join(root, file + '.md')
  const stat = statSync(path)
  let entry = cache.get(path)
  if (!entry || entry.time !== stat.mtimeMs || entry.size !== stat.size) {
    const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
    const sections = new Map()
    for (const chunk of text.split(/^##[ \t]+/m).slice(1)) {
      const [name, ...body] = chunk.split('\n')
      if (sections.has(name.trim())) throw new Error('Duplicate prompt section in ' + file)
      sections.set(name.trim(), body.join('\n').trim())
    }
    entry = { time: stat.mtimeMs, size: stat.size, text, sections }
    cache.set(path, entry)
  }
  const template = section ? entry.sections.get(section) : entry.text
  if (!template) throw new Error('Empty or missing prompt ' + key)
  return template
}

export function promptText(key, values = {}) {
  return promptTemplate(key).replace(/\{\{([a-zA-Z_]\w*)\}\}/g, (_, name) => {
    if (!Object.hasOwn(values, name)) throw new Error('Missing prompt field ' + name + ' in ' + key)
    return String(values[name])
  })
}
