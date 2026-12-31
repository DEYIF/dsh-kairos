[CmdletBinding()]
param(
  [string]$SuperagentRepo = 'https://github.com/deepseek-ai/dsh-superagent-prototype.git',
  [string]$SuperagentCommit = '8c32a9dc5d72c033816c6a8110b37f40cf94fba4',
  [string]$MemoProAgentRepo = 'https://github.com/facebookresearch/Memo-Pro-Agent.git',
  [string]$MemoProAgentCommit = '8563e58d3106c8e0b3108bff64c04d00e1c8f095',
  [string]$Python,
  [switch]$SkipBuild,
  [switch]$WithMemoRsi,
  [string]$DataDir = $env:KAIROS_DATA_DIR,
  [string]$Root = $env:KAIROS_DUPLEX_ROOT,
  [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$ProfileName = 'kairos-duplex',
  [ValidateRange(1,65535)][int]$ServerPort = 3193,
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

function Initialize-KairosDependency([string]$Label, [string]$Repository, [string]$Target, [string]$Revision) {
  if (Test-Path -LiteralPath $Target) {
    if (Test-Path -LiteralPath (Join-Path $Target '.git')) {
      Write-Host "  Reusing $Label checkout at $Target"
      return
    }
    if (!(Test-Path -LiteralPath $Target -PathType Container) -or (Get-ChildItem -LiteralPath $Target -Force)) {
      throw "$Label needs an empty directory or an existing Git checkout. Existing files left untouched."
    }
  }
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    Write-Host "  Cloning $Label (attempt $attempt of 3)"
    & $gitExe clone --quiet -- $Repository $Target
    if ($LASTEXITCODE -eq 0) { break }
    # Git usually removes its empty destination after a connection failure.
    # Never delete or reset an incomplete checkout left on disk.
    if ($attempt -eq 3 -or ((Test-Path -LiteralPath $Target) -and (Get-ChildItem -LiteralPath $Target -Force))) {
      throw "$Label clone failed. Check connectivity and the destination. A local Git mirror can also be used."
    }
    Start-Sleep -Seconds $attempt
  }
  if ($Revision) {
    & $gitExe -C $Target checkout --quiet $Revision
    if ($LASTEXITCODE -ne 0) { throw "$Label checkout failed. Verify the requested revision." }
  }
}

function Resolve-UpstreamSuperagentDir {
  if ($env:DSH_SUPERAGENT_ROOT) {
    return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:DSH_SUPERAGENT_ROOT)
  }
  $privateConfig = Join-Path $scriptDir 'kairos.config.json'
  if (Test-Path -LiteralPath $privateConfig -PathType Leaf) {
    $configured = (Get-Content -LiteralPath $privateConfig -Raw -Encoding UTF8 | ConvertFrom-Json).superagentDir
    if ($configured) { return $configured }
  }
  # Upgrades must not patch a different sibling when this profile already links a working Engine.
  if (!$SkipDshProfile) {
    $plugins = Join-Path $HOME ('.dsh\profiles\' + $ProfileName + '\node_modules')
    $linked = Join-Path $plugins 'dsh-superagent'
    if ((Test-Path -LiteralPath "$plugins\dsh-kairos") -and
        (@((Get-Item -LiteralPath "$plugins\dsh-kairos").Target) -notcontains $repoDir)) {
      throw 'This profile belongs to another checkout. Choose a separate -ProfileName, -Root and -DataDir.'
    }
    if (Test-Path -LiteralPath $linked) {
      $target = (Get-Item -LiteralPath $linked).Target | Select-Object -First 1
      if ($target) { return $target }
    }
  }
  return Join-Path (Split-Path -Parent $repoDir) 'dsh-superagent-prototype'
}

Write-Step '1. Checking prerequisites'
$gitExe = Find-CommandPath 'git'
$nodeExe = Find-CommandPath 'node'
$pnpmExe = Find-CommandPath 'pnpm'
$pythonExe = $Python
if (!$pythonExe) {
  $pythonExe = Get-Command python.exe -CommandType Application -All -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -notmatch '\\Microsoft\\WindowsApps\\python\.exe$' } |
    Select-Object -First 1 -ExpandProperty Source
}

if (-not $gitExe) { throw 'git is required on PATH.' }
if (-not $nodeExe) { throw 'Node.js (>=22.19) is required on PATH.' }
if (-not $pnpmExe) { throw 'pnpm is required on PATH (install via: npm i -g pnpm).' }

$nodeVerText = (& $nodeExe -v).Trim().TrimStart('v')
$nodeVersion = [version]$nodeVerText
if (!(($nodeVersion.Major -eq 22 -and $nodeVersion.Minor -ge 19) -or $nodeVersion.Major -ge 24)) {
  throw 'Use Node 22.19+ (22.x) or >=24.'
}
Write-Host "  git:    $gitExe"
Write-Host "  node:   $nodeExe (v$nodeVerText)"
Write-Host "  pnpm:   $pnpmExe"
Write-Host "  python: $(if ($pythonExe) { $pythonExe } else { 'not found (Memo-RSI setup requires Python >=3.11)' })"

$dshInfo = Find-DshInstall
if (-not $dshInfo.Exe -and -not $NonInteractive -and -not $SkipDshProfile) {
  $manualExe = Read-Host 'DeepSeek Harness.exe not auto-detected. Enter full path (or press Enter to skip for now)'
  if (-not [string]::IsNullOrWhiteSpace($manualExe) -and (Test-Path -LiteralPath $manualExe)) {
    $dshInfo.Exe = $manualExe.Trim('"')
    $installDir = Split-Path -Parent $dshInfo.Exe
    $asarPath = Join-Path $installDir 'resources\app.asar'
    $candidateCli = Join-Path $asarPath 'dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js'
    if ((Test-Path -LiteralPath $asarPath -PathType Leaf) -or (Test-Path -LiteralPath $candidateCli)) { $dshInfo.Cli = $candidateCli }
  }
}
Write-Host "  dshExe: $(if ($dshInfo.Exe) { $dshInfo.Exe } else { 'not configured' })"

if (-not $SkipBuild) {
  Write-Step '2. Installing Node.js dependencies and building Kairos'
  Push-Location $repoDir
  try {
    & $pnpmExe install --frozen-lockfile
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
  Initialize-KairosDependency 'Superagent' $SuperagentRepo $upstreamDir $SuperagentCommit
  $patchPath = Join-Path $repoDir 'patches\dsh-superagent-rsi.patch'
  if (Test-Path -LiteralPath $patchPath) {
    $previous = $ErrorActionPreference
    try {
      $ErrorActionPreference = 'Continue'
      & $gitExe -C $upstreamDir apply --reverse --check $patchPath 2>$null
      $applied = ($LASTEXITCODE -eq 0)
    } finally { $ErrorActionPreference = $previous }
    if ($applied) {
      Write-Host '  RSI patch already applied.'
    } else {
      Write-Host "  Applying $patchPath"
      & $gitExe -C $upstreamDir apply $patchPath
      if ($LASTEXITCODE -ne 0) { throw "git apply $patchPath failed ($LASTEXITCODE)" }
    }
  }
  Push-Location $upstreamDir
  try {
    & $pnpmExe install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw "upstream pnpm install failed ($LASTEXITCODE)" }
    & $pnpmExe build
    if ($LASTEXITCODE -ne 0) { throw "upstream pnpm build failed ($LASTEXITCODE)" }
  } finally {
    Pop-Location
  }
  & $nodeExe (Join-Path $scriptDir 'windows-portability.mjs') $upstreamDir
  if ($LASTEXITCODE -ne 0) { throw "windows-portability.mjs failed ($LASTEXITCODE)" }
}

if ($WithMemoRsi) {
  Write-Step '4. Setting up Memo-RSI Python sidecar & Memo-Pro-Agent'
  if (-not $pythonExe) {
    throw 'Python >=3.11 is required for Memo-RSI setup.'
  }
  & $pythonExe -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)'
  if ($LASTEXITCODE -ne 0) { throw 'Select a Python 3.11+ interpreter with -Python.' }
  $serviceDir = Join-Path $repoDir 'services\memo-rsi-service'
  $vendorDir = Join-Path $serviceDir 'vendor\Memo-Pro-Agent'
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $vendorDir) | Out-Null
  Initialize-KairosDependency 'Memo-Pro-Agent' $MemoProAgentRepo $vendorDir $MemoProAgentCommit

  $venvDir = Join-Path $serviceDir '.venv'
  $venvPython = Join-Path $venvDir 'Scripts\python.exe'
  if (-not (Test-Path -LiteralPath $venvPython)) {
    Write-Host "  Creating virtual environment: $venvDir"
    & $pythonExe -m venv $venvDir
    if ($LASTEXITCODE -ne 0) { throw "python -m venv failed ($LASTEXITCODE)" }
  }
  & $venvPython -m pip install -r (Join-Path $serviceDir 'requirements.txt')
  if ($LASTEXITCODE -ne 0) { throw "pip install requirements.txt failed ($LASTEXITCODE)" }
  & $venvPython -m pip install -e $vendorDir
  if ($LASTEXITCODE -ne 0) { throw "pip install -e Memo-Pro-Agent failed ($LASTEXITCODE)" }
  & $venvPython -m pip check
  if ($LASTEXITCODE -ne 0) { throw 'Memo-RSI dependencies are inconsistent.' }
}

Write-Step '5. Preparing the private configuration'
$configPath = Join-Path $scriptDir 'kairos.config.json'
if (!(Test-Path -LiteralPath $configPath)) {
  $cfg = Get-Content -LiteralPath (Join-Path $scriptDir 'kairos.config.example.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if (!$DataDir) { $DataDir = Join-Path $env:LOCALAPPDATA 'Kairos\data' }
  $cfg.dataDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDir)
  $cfg.superagentDir = $upstreamDir
  if ($dshInfo.Exe) { $cfg.dshExe = $dshInfo.Exe }
  if ($dshInfo.Cli) { $cfg.dshCli = $dshInfo.Cli }
  [IO.File]::WriteAllText($configPath, ($cfg | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
} else {
  Write-Host '  Existing private configuration kept.'
  $cfg = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
}

if (!$SkipDshProfile) {
  Write-Step '6. Preparing the independent duplex profile'
  if (!$cfg.dshExe -or !$cfg.dshCli) {
    Write-Warning 'DSH not detected. Set dshExe and dshCli in the private config, then run duplex.ps1 setup.'
  }
  & (Join-Path $scriptDir 'duplex.ps1') setup -ProfileName $ProfileName -Root $Root -ServerPort $ServerPort
}
Write-Step 'Setup complete'
Write-Host '  Check with .\scripts\doctor.ps1'
Write-Host '  Use .\scripts\duplex.ps1 host to run DSH and the workbench without hardware.'
Write-Host '  See docs\guide\windows.md for wireless, USB and Home setup.'
