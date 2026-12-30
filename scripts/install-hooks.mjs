import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const git = (...args) => spawnSync('git', args, { encoding: 'utf8', windowsHide: true })
const hooks = git('config', '--get', 'core.hooksPath')
const current = hooks.stdout?.trim()
const dir = git('rev-parse', '--git-path', 'hooks').stdout?.trim()

if (!dir || ![0, 1].includes(hooks.status)) throw new Error('Run this command in a Git checkout.')
if (current !== '.githooks') {
  if (current || ['pre-commit', 'pre-push'].some(name => existsSync(join(dir, name)))) {
    throw new Error('Existing hooks found. Integrate .githooks/pre-commit and .githooks/pre-push manually.')
  }
  if (git('config', '--local', 'core.hooksPath', '.githooks').status !== 0) {
    throw new Error('Unable to enable project hooks.')
  }
}
console.log('Kairos privacy checks enabled for commits and pushes in this checkout.')
