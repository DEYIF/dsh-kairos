import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

// Load only the supervisor's functions. Never start a service, access a real
// profile, or use a real credential when checking what the child would inherit.
const checkBridge = String.raw`
if ($env:DSH_SUPERAGENT_ROOT) { throw 'Supervisor imported a local file' }
$feishuBridgeEnabled = $true
$cfg.feishuAllowedChats = @('fixture')
$cfg | Add-Member -NotePropertyName feishuSendToken -NotePropertyValue ([guid]::NewGuid().ToString())
function Start-Process([string[]]$ArgumentList) {
  if ($ArgumentList -contains '--send-token') { throw 'Credential in process arguments' }
  if ($env:KAIROS_FEISHU_SEND_TOKEN -ne 'fixture') { throw 'Missing environment credential' }
  return @{ Id = 42 }
}
if ((Start-BridgeProcess).Id -ne 42) { throw 'Bridge launch skipped' }

function Test-MemoRsiReady { return $false }
$memoRsiEnabled = $true
$memoRsiPython = $nodeExe
$env:OPENAI_API_KEY = 'fixture'
function Start-Process {
  if ($env:OPENAI_API_KEY) { throw 'Unexpected OpenAI key in non-OpenAI child' }
  return @{ Id = 43 }
}
$env:MEMO_RSI_LLM_BASE_URL = 'https://compatible.invalid/v1'
if ((Start-MemoRsiProcess).Id -ne 43) { throw 'Sidecar launch skipped' }
if ($env:OPENAI_API_KEY -ne 'fixture') { throw 'Parent environment changed' }
function Start-Process {
  if ($env:OPENAI_API_KEY -ne 'fixture') { throw 'Expected OpenAI key in OpenAI child' }
  return @{ Id = 44 }
}
$env:MEMO_RSI_LLM_BASE_URL = 'https://api.openai.com/v1'
if ((Start-MemoRsiProcess).Id -ne 44) { throw 'Sidecar launch skipped' }

$link = 'http://127.0.0.1:1234/?token=' + [guid]::NewGuid()
Set-Content -LiteralPath $serverOut -Value @($link, 'Bearer fixture')
if ((Get-ServerUrl -IncludeToken) -ne $link) { throw 'Sign-in URL unavailable' }
if ((Get-ServerUrl) -ne 'http://127.0.0.1:1234/') { throw 'Status URL contains a credential' }
if ((Get-LogTail $serverOut) -match 'fixture|token=(?!\[redacted\])') { throw 'Unmasked diagnostic' }
`

test.skipIf(process.platform !== 'win32')('setup, diagnostics and supervisor keep credentials out of repository files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kairos-env-'))
  try {
    const run = (file: string, ...args: string[]) => {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', join(root, 'scripts', file), ...args], {
        cwd: root, encoding: 'utf8', timeout: 15_000, windowsHide: true,
        env: { ...process.env, LOCALAPPDATA: root, DSH_SUPERAGENT_ROOT: undefined,
          KAIROS_FEISHU_SEND_TOKEN: 'fixture', DASHSCOPE_API_KEY: 'environment-marker' },
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout + result.stderr).not.toContain('environment-marker')
      return result.stdout
    }
    const scripts = join(root, 'scripts')
    await mkdir(scripts)
    await Promise.all(['setup.ps1', 'doctor.ps1', 'kairos.config.example.json'].map(file =>
      copyFile(join('scripts', file), join(scripts, file))))
    await writeFile(join(root, '.env.example'), '# legacy template')
    run('setup.ps1', '-NonInteractive', '-SkipBuild', '-SkipPython', '-SkipSuperagent', '-SkipDshProfile')
    await expect(readFile(join(root, '.env'))).rejects.toMatchObject({ code: 'ENOENT' })
    const config = await readFile(join(scripts, 'kairos.config.json'), 'utf8')
    expect(config).not.toContain('environment-marker')
    await writeFile(join(scripts, 'kairos.config.json'), JSON.stringify({ ...JSON.parse(config), memoRsiEnabled: false }))
    await mkdir(join(root, 'lib'))
    await mkdir(join(root, 'config'))
    await mkdir(join(root, 'patches'))
    await writeFile(join(root, 'lib', 'index.js'), '')
    await writeFile(join(root, 'patches', 'dsh-superagent-rsi.patch'), '')
    const sentinel = join(root, 'legacy-superagent')
    await mkdir(join(sentinel, 'src'), { recursive: true })
    await writeFile(join(root, '.env'), 'DSH_SUPERAGENT_ROOT=' + sentinel)
    const diagnostics = run('doctor.ps1')
    expect(diagnostics).toContain('DASHSCOPE_API_KEY')
    expect(diagnostics).not.toContain('legacy-superagent')
    const source = await readFile('scripts/kairos.ps1', 'utf8')
    const dispatch = source.lastIndexOf('switch ($Action)')
    expect(dispatch).toBeGreaterThan(0)
    await writeFile(join(scripts, 'launcher.ps1'), source.slice(0, dispatch) + checkBridge)
    run('launcher.ps1', 'status')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
