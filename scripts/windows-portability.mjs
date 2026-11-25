/**
 * Applies the Windows-only portability shim to the upstream dsh-superagent build output.
 *
 * The upstream prototype assumes POSIX: its setup probe passes the state directory (which on this host is an extended
 * `//?/C:/...` path) as a subprocess cwd, `git --show-origin` reports the normalized `C:/...` spelling, and the Router's
 * tool allow-list names `bash`, which DSH on Windows does not expose. These four edits keep the upstream `src/` untouched;
 * run `pnpm build` in the upstream checkout, then run this script, then restart the kairos profile.
 *
 * Usage: node scripts/windows-portability.mjs [upstreamRoot]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2] ?? 'E:/dsh-superagent-prototype'
const pollPath = join(root, 'lib/poll-Dh7J1cdM.js')
const indexPath = join(root, 'lib/index.js')

function patch(file, replacements) {
  let text = readFileSync(file, 'utf8')
  for (const [from, to] of replacements) {
    if (!text.includes(from)) throw new Error(`windows-portability: pattern not found in ${file}: ${from.slice(0, 80)}`)
    text = text.replace(from, to)
  }
  writeFileSync(file, text)
}

patch(pollPath, [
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
  ],
  [
    '\tconst handle = subprocess.spawn({\n\t\targv,\n\t\tcwd,',
    '\tlet resolvedCwd = cwd;\n\ttry {\n\t\tresolvedCwd = realpathSync.native(cwd);\n\t} catch {}\n\tconst handle = subprocess.spawn({\n\t\targv,\n\t\tcwd: resolvedCwd,',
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
  ],
])

patch(indexPath, [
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
  ],
])

console.log(`windows-portability: patched ${root}`)
