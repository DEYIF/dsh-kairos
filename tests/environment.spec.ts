import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

test.skipIf(process.platform !== 'win32')('sets up an independent checkout and keeps credentials out of files and diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kairos clean '))
  const scripts = join(root, 'scripts')
  try {
    const run = (file: string, ...args: string[]) => {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', join(scripts, file), ...args], {
        cwd: root, encoding: 'utf8', timeout: 15_000, windowsHide: true,
        env: { ...process.env, LOCALAPPDATA: root, DSH_SUPERAGENT_ROOT: undefined, DSH_EXE: undefined,
          KAIROS_DATA_DIR: undefined, KAIROS_DUPLEX_ROOT: join(root, 'duplex'),
          KAIROS_FEISHU_SEND_TOKEN: 'fixture', KAIROS_DEVICE_GATEWAY_TOKEN: 'fixture', DASHSCOPE_API_KEY: 'environment-marker' },
      })
      expect(result.error).toBeUndefined()
      expect(result.stdout + result.stderr).not.toContain('environment-marker')
      expect(result.status, result.stderr.slice(-450)).toBe(0)
      return result.stdout
    }
    await mkdir(scripts)
    await Promise.all(['setup.ps1', 'doctor.ps1', 'memo-rsi.ps1', 'kairos.config.example.json'].map(file =>
      copyFile(join('scripts', file), join(scripts, file))))
    const setup = () => run('setup.ps1', '-NonInteractive', '-SkipBuild', '-SkipSuperagent', '-SkipDshProfile')
    await writeFile(join(root, '.env'), 'DSH_SUPERAGENT_ROOT=legacy-superagent')
    setup()
    const path = join(scripts, 'kairos.config.json')
    const config = await readFile(path, 'utf8')
    expect(config).not.toMatch(/fixture|environment-marker|legacy-superagent/)
    expect(JSON.parse(config)).toMatchObject({
      dataDir: join(root, 'Kairos', 'data'), feishuAllowedChats: [], esp32GatewayPort: 8799, esp32BridgePort: 8796,
    })
    const existing = JSON.stringify({ ...JSON.parse(config), dataDir: join(root, 'private') })
    await writeFile(path, existing)
    setup()
    expect(await readFile(path, 'utf8')).toBe(existing)
    for (const dir of ['lib', 'config/home', 'config/prompts', 'services/memo-rsi-service']) {
      await mkdir(join(root, dir), { recursive: true })
    }
    for (const file of ['lib/index.js', 'config/duplex.html', 'config/memory.html', 'config/home/index.html', 'config/prompts/run-intent.md']) {
      await writeFile(join(root, file), '')
    }
    const diagnostics = run('doctor.ps1')
    expect(diagnostics).toContain('DASHSCOPE_API_KEY')
    expect(diagnostics).toContain('Required checks passed')
    expect(diagnostics).not.toContain('legacy-superagent')
    await writeFile(join(scripts, 'mock-python.ps1'), String.raw`
if ($env:KAIROS_FEISHU_SEND_TOKEN -or $env:KAIROS_DEVICE_GATEWAY_TOKEN) { throw 'Unexpected bridge credential' }
if ($env:MEMO_RSI_HOST -ne '127.0.0.1' -or $env:MEMO_RSI_PORT -ne '8795') { throw 'Unexpected binding' }
if ($env:MEMO_RSI_DATA_DIR -ne (Join-Path $env:LOCALAPPDATA 'private\memo-rsi')) { throw 'Unexpected data root' }
if ($args -notcontains '127.0.0.1') { throw 'Missing loopback binding' }
if ($env:MEMO_RSI_LLM_BASE_URL -eq 'https://api.openai.com/v1') {
  if ($env:OPENAI_API_KEY -ne 'fixture') { throw 'Missing OpenAI key' }
} elseif ($env:OPENAI_API_KEY) { throw 'Unexpected OpenAI key' }
$global:LASTEXITCODE=0
`)
    await writeFile(join(scripts, 'launch.ps1'), String.raw`
$env:OPENAI_API_KEY='fixture'
foreach ($base in @('https://compatible.invalid/v1','https://api.openai.com/v1')) {
  $env:MEMO_RSI_LLM_BASE_URL=$base
  & "$PSScriptRoot\memo-rsi.ps1" -Python "$PSScriptRoot\mock-python.ps1"
  if ($env:OPENAI_API_KEY -ne 'fixture' -or $env:KAIROS_FEISHU_SEND_TOKEN -ne 'fixture') { throw 'Parent environment changed' }
}
`)
    run('launch.ps1')
    // Stub Git only. A transient failure with no files left can retry. A partial checkout must survive.
    const installer = await readFile(join(scripts, 'setup.ps1'), 'utf8')
    const top = installer.indexOf("Write-Step '1. Checking prerequisites'")
    expect(top).toBeGreaterThan(0)
    await writeFile(join(scripts, 'clone-check.ps1'), installer.slice(0, top) + String.raw`
$gitExe='Invoke-KairosGitFixture'
$global:attempts=0
$global:checkout=0
function Start-Sleep {}
function Invoke-KairosGitFixture {
  if ($args -contains 'checkout') {
    $global:checkout++
    $global:LASTEXITCODE=0
    return
  }
  $global:attempts++
  if ($global:partial) {
    $null=New-Item -ItemType Directory -Path $args[-1]
    Set-Content -LiteralPath (Join-Path $args[-1] 'keep') -Value 'local work'
  }
  $global:LASTEXITCODE=if ($global:attempts -eq 1) {128} else {0}
}
Initialize-KairosDependency 'Fixture' 'local' (Join-Path $PSScriptRoot 'empty') 'rev'
if ($global:attempts -ne 2 -or $global:checkout -ne 1) {throw 'Retry did not checkout revision exactly once'}
$global:attempts=0
$global:partial=$true
$target=Join-Path $PSScriptRoot 'partial'
foreach ($tryAgain in @(0,1)) {
  $blocked=$false
  try { Initialize-KairosDependency 'Fixture' 'local' $target 'rev' } catch { $blocked=$true }
  if (!$blocked -or $global:attempts -ne 1 -or (Get-Content -LiteralPath "$target\keep") -ne 'local work') {
    throw 'Unsafe retry or modified existing files'
  }
}
`)
    run('clone-check.ps1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
