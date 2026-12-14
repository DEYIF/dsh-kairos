[CmdletBinding()]
param(
  [string]$SuperagentRepo = 'https://github.com/deepseek-ai/dsh-superagent-prototype.git',
  [string]$SuperagentCommit = '8c32a9d',
  [string]$MemoProAgentRepo = 'https://github.com/facebookresearch/Memo-Pro-Agent.git',
  [string]$MemoProAgentCommit = '8563e58',
  [switch]$SkipBuild,
  [switch]$SkipPython,
  [switch]$SkipSuperagent,
  [switch]$SkipDshProfile,
  [switch]$NonInteractive
)

$ErrorActionPreference = 'Stop'
$scriptDir = $PSScriptRoot
$repoDir = Split-Path -Parent $scriptDir

function Write-Step([string]$title) {
  Write-Host ""
  Write-Host "=== $title ===" -ForegroundColor Cyan
}

function Find-CommandPath([string]$name) {
  $cmd = Get-Command $name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Find-DshInstall {
  $exeCandidates = @(
    $env:DSH_EXE,
    (Join-Path $env:LOCALAPPDATA 'Programs\deepseek-harness\DeepSeek Harness.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'),
    'C:\Program Files\DeepSeek Harness\DeepSeek Harness.exe'
  ) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
  $foundExe = $exeCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if (-not $foundExe) {
    $dshCmd = Find-CommandPath 'dsh'
    if ($dshCmd) {
      $cmdDir = Split-Path -Parent $dshCmd
      foreach ($probe in @(
        (Join-Path $cmdDir 'DeepSeek Harness.exe'),
        (Join-Path (Split-Path -Parent $cmdDir) 'DeepSeek Harness.exe')
      )) {
        if (Test-Path -LiteralPath $probe) { $foundExe = $probe; break }
      }
    }
  }
  $foundCli = ''
  if ($foundExe) {
    $root = Split-Path -Parent $foundExe
    $asarPath = Join-Path $root 'resources\app.asar'
    $candidateCli = Join-Path $asarPath 'dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js'
    if ((Test-Path -LiteralPath $asarPath -PathType Leaf) -or (Test-Path -LiteralPath $candidateCli)) { $foundCli = $candidateCli }
  }
  return [pscustomobject]@{ Exe = $foundExe; Cli = $foundCli }
}

function Resolve-UpstreamSuperagentDir {
  if ($env:DSH_SUPERAGENT_ROOT -and (Test-Path -LiteralPath $env:DSH_SUPERAGENT_ROOT)) {
    return (Resolve-Path -LiteralPath $env:DSH_SUPERAGENT_ROOT).Path
  }
  return Join-Path (Split-Path -Parent $repoDir) 'dsh-superagent-prototype'
}

Write-Step '1. Checking prerequisites'
$gitExe = Find-CommandPath 'git'
$nodeExe = Find-CommandPath 'node'
$pnpmExe = Find-CommandPath 'pnpm'
$pythonExe = Find-CommandPath 'python'
$powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

if (-not $gitExe) { throw 'git is required on PATH.' }
if (-not $nodeExe) { throw 'Node.js (>=22.19) is required on PATH.' }
if (-not $pnpmExe) { throw 'pnpm is required on PATH (install via: npm i -g pnpm).' }

$nodeVerText = (& $nodeExe -v).Trim().TrimStart('v')
Write-Host "  git:    $gitExe"
Write-Host "  node:   $nodeExe (v$nodeVerText)"
Write-Host "  pnpm:   $pnpmExe"
Write-Host "  python: $(if ($pythonExe) { $pythonExe } else { 'not found (Memo-RSI setup requires Python >=3.11)' })"

$dshInfo = Find-DshInstall
if (-not $dshInfo.Exe -and -not $NonInteractive) {
  $manualExe = Read-Host 'DeepSeek Harness.exe not auto-detected. Enter full path (or press Enter to skip for now)'
  if (-not [string]::IsNullOrWhiteSpace($manualExe) -and (Test-Path -LiteralPath $manualExe)) {
    $dshInfo.Exe = $manualExe.Trim('"')
    $root = Split-Path -Parent $dshInfo.Exe
    $asarPath = Join-Path $root 'resources\app.asar'
    $candidateCli = Join-Path $asarPath 'dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js'
    if ((Test-Path -LiteralPath $asarPath -PathType Leaf) -or (Test-Path -LiteralPath $candidateCli)) { $dshInfo.Cli = $candidateCli }
  }
}
Write-Host "  dshExe: $(if ($dshInfo.Exe) { $dshInfo.Exe } else { 'not configured' })"

if (-not $SkipBuild) {
  Write-Step '2. Installing Node.js dependencies and building Kairos'
  Push-Location $repoDir
  try {
    & $pnpmExe install
    if ($LASTEXITCODE -ne 0) { throw "pnpm install failed ($LASTEXITCODE)" }
    & $pnpmExe build
    if ($LASTEXITCODE -ne 0) { throw "pnpm build failed ($LASTEXITCODE)" }
  } finally {
    Pop-Location
  }
}

$upstreamDir = Resolve-UpstreamSuperagentDir
if (-not $SkipSuperagent) {
  Write-Step '3. Setting up upstream dsh-superagent-prototype'
  if (-not (Test-Path -LiteralPath $upstreamDir)) {
    Write-Host "  Cloning $SuperagentRepo -> $upstreamDir"
    & $gitExe clone $SuperagentRepo $upstreamDir
    if ($LASTEXITCODE -ne 0) { throw "git clone $SuperagentRepo failed ($LASTEXITCODE)" }
    if ($SuperagentCommit) {
      & $gitExe -C $upstreamDir checkout $SuperagentCommit
      if ($LASTEXITCODE -ne 0) { throw "git checkout $SuperagentCommit failed ($LASTEXITCODE)" }
    }
  } else {
    Write-Host "  Found existing upstream checkout: $upstreamDir"
  }
  $patchPath = Join-Path $repoDir 'patches\dsh-superagent-rsi.patch'
  if (Test-Path -LiteralPath $patchPath) {
    & $gitExe -C $upstreamDir apply --reverse --check $patchPath 2>$null
    if ($LASTEXITCODE -eq 0) {
      Write-Host '  RSI patch already applied.'
    } else {
      Write-Host "  Applying $patchPath"
      & $gitExe -C $upstreamDir apply $patchPath
      if ($LASTEXITCODE -ne 0) { throw "git apply $patchPath failed ($LASTEXITCODE)" }
    }
  }
  Push-Location $upstreamDir
  try {
    & $pnpmExe install
    if ($LASTEXITCODE -ne 0) { throw "upstream pnpm install failed ($LASTEXITCODE)" }
    & $pnpmExe build
    if ($LASTEXITCODE -ne 0) { throw "upstream pnpm build failed ($LASTEXITCODE)" }
  } finally {
    Pop-Location
  }
  & $nodeExe (Join-Path $scriptDir 'windows-portability.mjs') $upstreamDir
  if ($LASTEXITCODE -ne 0) { throw "windows-portability.mjs failed ($LASTEXITCODE)" }
}

if (-not $SkipPython) {
  Write-Step '4. Setting up Memo-RSI Python sidecar & Memo-Pro-Agent'
  if (-not $pythonExe) {
    throw 'Python >=3.11 is required for Memo-RSI setup (or pass -SkipPython).'
  }
  $serviceDir = Join-Path $repoDir 'services\memo-rsi-service'
  $vendorDir = Join-Path $serviceDir 'vendor\Memo-Pro-Agent'
  if (-not (Test-Path -LiteralPath $vendorDir)) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $vendorDir) | Out-Null
    Write-Host "  Cloning $MemoProAgentRepo -> $vendorDir"
    & $gitExe clone $MemoProAgentRepo $vendorDir
    if ($LASTEXITCODE -ne 0) { throw "git clone $MemoProAgentRepo failed ($LASTEXITCODE)" }
    if ($MemoProAgentCommit) {
      & $gitExe -C $vendorDir checkout $MemoProAgentCommit
      if ($LASTEXITCODE -ne 0) { throw "git checkout $MemoProAgentCommit failed ($LASTEXITCODE)" }
    }
  } else {
    Write-Host "  Found existing vendor checkout: $vendorDir"
  }

  $venvDir = Join-Path $serviceDir '.venv'
  $venvPython = Join-Path $venvDir 'Scripts\python.exe'
  if (-not (Test-Path -LiteralPath $venvPython)) {
    Write-Host "  Creating virtual environment: $venvDir"
    & $pythonExe -m venv $venvDir
    if ($LASTEXITCODE -ne 0) { throw "python -m venv failed ($LASTEXITCODE)" }
  }
  & $venvPython -m pip install --upgrade pip
  & $venvPython -m pip install -r (Join-Path $serviceDir 'requirements.txt')
  if ($LASTEXITCODE -ne 0) { throw "pip install requirements.txt failed ($LASTEXITCODE)" }
  & $venvPython -m pip install -e $vendorDir --no-build-isolation --no-deps
  if ($LASTEXITCODE -ne 0) {
    & $venvPython -m pip install -e $vendorDir
    if ($LASTEXITCODE -ne 0) { throw "pip install -e Memo-Pro-Agent failed ($LASTEXITCODE)" }
  }
}

Write-Step '5. Preparing .env and scripts/kairos.config.json'
$envExamplePath = Join-Path $repoDir '.env.example'
$envPath = Join-Path $repoDir '.env'
if (-not (Test-Path -LiteralPath $envPath) -and (Test-Path -LiteralPath $envExamplePath)) {
  Copy-Item -LiteralPath $envExamplePath -Destination $envPath
  if (-not $NonInteractive) {
    $apiKey = Read-Host 'Enter DASHSCOPE_API_KEY (optional, press Enter to skip and use fake/offline mode)'
    if (-not [string]::IsNullOrWhiteSpace($apiKey)) {
      $content = Get-Content -LiteralPath $envPath -Raw -Encoding UTF8
      $content = $content -replace '(?m)^DASHSCOPE_API_KEY=.*$', ("DASHSCOPE_API_KEY=" + $apiKey.Trim())
      $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
      [System.IO.File]::WriteAllText($envPath, $content, $utf8NoBom)
    }
  }
  Write-Host "  Created $envPath"
} else {
  Write-Host "  Keeping existing $envPath"
}

$configExamplePath = Join-Path $scriptDir 'kairos.config.example.json'
$configPath = Join-Path $scriptDir 'kairos.config.json'
$writeConfig = $true
if (Test-Path -LiteralPath $configPath) {
  if ($NonInteractive) {
    $writeConfig = $false
  } else {
    $ans = Read-Host "scripts/kairos.config.json already exists. Overwrite? [y/N]"
    $writeConfig = ($ans -match '^(y|yes)$')
  }
}

if ($writeConfig) {
  $cfg = Get-Content -LiteralPath $configExamplePath -Raw -Encoding UTF8 | ConvertFrom-Json
  $cfg.repoDir = $repoDir
  $cfg.configDir = Join-Path $repoDir 'config'
  $cfg.dataDir = Join-Path $env:LOCALAPPDATA 'Kairos\data'
  $cfg.stateDir = Join-Path $env:LOCALAPPDATA 'Kairos\state'
  $cfg.nodeExe = $nodeExe
  $cfg.powershellExe = $powershellExe
  if ($dshInfo.Exe) { $cfg.dshExe = $dshInfo.Exe }
  if ($dshInfo.Cli) { $cfg.dshCli = $dshInfo.Cli }
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($configPath, ($cfg | ConvertTo-Json -Depth 5), $utf8NoBom)
  Write-Host "  Wrote $configPath"
} else {
  Write-Host "  Keeping existing $configPath"
}

if (-not $SkipDshProfile) {
  Write-Step '6. Linking DSH profile (optional)'
  $dshCmd = Find-CommandPath 'dsh'
  if ($dshCmd -and (Test-Path -LiteralPath $upstreamDir)) {
    $shouldLink = $true
    if (-not $NonInteractive) {
      $ans = Read-Host "Create/update DSH profile 'kairos' and link local plugins now? [Y/n]"
      $shouldLink = [string]::IsNullOrWhiteSpace($ans) -or ($ans -match '^(y|yes)$')
    }
    if ($shouldLink) {
      & $dshCmd kairos --from-default-profile web --dump-config 2>$null | Out-Null
      & $dshCmd plugin --profile kairos add "link:$upstreamDir"
      & $dshCmd plugin --profile kairos add "link:$repoDir"
    }
  } else {
    Write-Host "  Skipped: 'dsh' CLI not found on PATH or upstream checkout missing."
    Write-Host "  Once DeepSeek Harness is installed, run:"
    Write-Host "    dsh kairos --from-default-profile web --dump-config | Out-Null"
    Write-Host "    dsh plugin --profile kairos add `"link:$upstreamDir`""
    Write-Host "    dsh plugin --profile kairos add `"link:$repoDir`""
  }
}

Write-Step 'Setup complete'
Write-Host 'Next steps:'
Write-Host '  1. Run diagnostics:   .\scripts\kairos.cmd doctor'
Write-Host '  2. Install task:      .\scripts\kairos.cmd install'
Write-Host '  3. Start Kairos:      .\scripts\kairos.cmd start'
Write-Host '  4. Status & Graph UI: .\scripts\kairos.cmd status-ui'
