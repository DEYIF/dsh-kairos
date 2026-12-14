/**
 * Applies the Windows-only portability shim to the upstream dsh-superagent build output.
 *
 * The upstream prototype assumes POSIX: its setup probe passes the state directory (which on Windows can be an extended
 * `//?/C:/...` path) as a subprocess cwd, `git --show-origin` reports the normalized `C:/...` spelling, and the Router's
 * tool allow-list names `bash`, which DSH on Windows does not expose. These edits keep the upstream `src/` untouched;
 * run `pnpm build` in the upstream checkout, then run this script, then restart the kairos profile.
 *
 * Usage: node scripts/windows-portability.mjs [upstreamRoot]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const defaultRoot = resolve(scriptDir, '../../dsh-superagent-prototype')
const root = process.argv[2] ?? process.env.DSH_SUPERAGENT_ROOT ?? defaultRoot
const libDir = join(root, 'lib')

if (!existsSync(libDir)) {
  throw new Error(`windows-portability: build output directory not found at ${libDir}; run pnpm build in upstream checkout first`)
}

const pollFile = readdirSync(libDir).find(file => /^poll-.*\.js$/.test(file))
if (!pollFile) {
  throw new Error(`windows-portability: poll-*.js not found in ${libDir}`)
}

const pollPath = join(libDir, pollFile)
const indexPath = join(libDir, 'index.js')

function patch(file, replacements) {
  let text = readFileSync(file, 'utf8')
  let changed = false
  for (const [from, to, alreadyPatchedMarker] of replacements) {
    if (alreadyPatchedMarker && text.includes(alreadyPatchedMarker)) continue
    if (text.includes(to)) continue
    if (!text.includes(from)) {
      throw new Error(`windows-portability: pattern not found in ${file}: ${from.slice(0, 80)}`)
    }
    text = text.replace(from, to)
    changed = true
  }
  if (changed) writeFileSync(file, text)
  return changed
}

const pollChanged = patch(pollPath, [
  [
    'const workerGitConfig = (stateDir) => join(stateDir, "worker-gitconfig");',
    `const workerGitConfig = (stateDir) => {
	const file = join(stateDir, "worker-gitconfig");
	try {
		return realpathSync.native(file);
	} catch {
		return file;
	}
};`,
    'realpathSync.native(file)',
  ],
  [
    '\tconst handle = subprocess.spawn({\n\t\targv,\n\t\tcwd,',
    '\tlet resolvedCwd = cwd;\n\ttry {\n\t\tresolvedCwd = realpathSync.native(cwd);\n\t} catch {}\n\tconst handle = subprocess.spawn({\n\t\targv,\n\t\tcwd: resolvedCwd,',
    'resolvedCwd = realpathSync.native(cwd)',
  ],
  [
    '\t\t`file:${workerGitConfig(stateDir)}`,',
    `\t\t\`file:\${(() => {
			try {
				return realpathSync.native(workerGitConfig(stateDir));
			} catch {
				return workerGitConfig(stateDir);
			}
		})()}\`,`,
    'realpathSync.native(workerGitConfig(stateDir))',
  ],
])

const indexChanged = patch(indexPath, [
  [
    `\t\tif (master) binding.disposers.push(agent.ctx.tools.restrict({ allow: [
			"skill",
			"bash",
			"read",
			"read_image",
			"job_output",
			"job_list",
			"job_kill"
		] }), agent.ctx.tools.guard((execution) => noWait(execution, () => this.routed(agent))));`,
    `\t\tif (master) {
			const mainAllow = [
				"skill",
				"bash",
				"pwsh",
				"read",
				"read_image",
				"job_output",
				"job_list",
				"job_kill"
			].filter((name) => agent.ctx.tools.get(name));
			binding.disposers.push(agent.ctx.tools.restrict({ allow: mainAllow }), agent.ctx.tools.guard((execution) => noWait(execution, () => this.routed(agent))));
		}`,
    '"pwsh"',
  ],
])

console.log(`windows-portability: ${pollChanged || indexChanged ? 'patched' : 'already up-to-date'} ${root}`)
