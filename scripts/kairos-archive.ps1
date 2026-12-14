[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet('archive', 'restore', 'verify')]
  [string]$Action,

  [Parameter(Position = 1)]
  [string]$Target = '',

  [string]$Label = 'snapshot'
)

$ErrorActionPreference = 'Stop'
$scriptDir = $PSScriptRoot
$kairosScript = Join-Path $scriptDir 'kairos.ps1'
$configPath = Join-Path $scriptDir 'kairos.config.json'
if (-not (Test-Path -LiteralPath $configPath)) { throw "Missing config: $configPath" }
$cfg = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json

$repoDir = [string]$cfg.repoDir
if ([string]::IsNullOrWhiteSpace($repoDir)) { $repoDir = Split-Path -Parent $scriptDir }
$dataDir = [string]$cfg.dataDir
if ([string]::IsNullOrWhiteSpace($dataDir)) { $dataDir = Join-Path $env:LOCALAPPDATA 'Kairos\data' }
$stateDir = [string]$cfg.stateDir
if ([string]::IsNullOrWhiteSpace($stateDir)) { $stateDir = Join-Path $env:LOCALAPPDATA 'Kairos\state' }
$configDir = [string]$cfg.configDir
if ([string]::IsNullOrWhiteSpace($configDir)) { $configDir = Join-Path $repoDir 'config' }
$serverPort = if ($cfg.serverPort) { [int]$cfg.serverPort } else { 3083 }
$bridgePort = if ($cfg.bridgePort) { [int]$cfg.bridgePort } else { 8788 }
$feishuEnabled = if ($cfg.PSObject.Properties.Name -contains 'feishuBridgeEnabled') { [bool]$cfg.feishuBridgeEnabled } else { (-not [string]::IsNullOrWhiteSpace([string]$cfg.feishuChatId)) }

$archiveRoot = Join-Path (Split-Path -Parent $dataDir) 'archive'
$sessionsRoot = Join-Path $env:USERPROFILE '.dsh\sessions'

function Assert-Path([string]$path, [string]$what) {
  if ([string]::IsNullOrWhiteSpace($path) -or -not (Test-Path -LiteralPath $path)) {
    throw "$what does not exist: $path"
  }
}

function Invoke-Kairos([string]$action) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $kairosScript -Action $action
  if ($LASTEXITCODE -ne 0) { throw "kairos.ps1 $action failed with exit code $LASTEXITCODE" }
}

function Wait-PortClosed([int]$port, [int]$timeoutSeconds = 20) {
  $deadline = (Get-Date).AddSeconds($timeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if (-not $listener) { return }
    Start-Sleep -Milliseconds 500
  }
  throw "port $port is still listening after stop"
}

function Wait-PortOpen([int]$port, [int]$timeoutSeconds = 90) {
  $deadline = (Get-Date).AddSeconds($timeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($listener) { return }
    Start-Sleep -Milliseconds 500
  }
  throw "port $port did not become ready"
}

function Stop-Kairos {
  Invoke-Kairos stop
  Wait-PortClosed $serverPort
  if ($feishuEnabled) { Wait-PortClosed $bridgePort }
}

function Start-Kairos {
  Invoke-Kairos start
  Wait-PortOpen $serverPort
  if ($feishuEnabled) { Wait-PortOpen $bridgePort }
}

function Copy-Tree([string]$source, [string]$destination, [string[]]$excludedEntries = @()) {
  Assert-Path $source "source"
  New-Item -ItemType Directory -Path $destination -Force | Out-Null
  Get-ChildItem -LiteralPath $source -Force | ForEach-Object {
    if ($excludedEntries -notcontains $_.Name) {
      Copy-Item -LiteralPath $_.FullName -Destination $destination -Recurse -Force
    }
  }
}

function Get-Sha256([string]$path) {
  (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Write-Manifest([string]$snapshotDir) {
  $files = New-Object System.Collections.Generic.List[object]
  Get-ChildItem -LiteralPath $snapshotDir -Recurse -File -Force |
    Where-Object { $_.Name -ne 'manifest.json' } |
    ForEach-Object {
      $relative = $_.FullName.Substring($snapshotDir.Length).TrimStart('\')
      $files.Add([ordered]@{
        path = $relative
        bytes = $_.Length
        sha256 = (Get-Sha256 $_.FullName)
      })
    }
  $stateFile = Join-Path $dataDir 'state.json'
  $facts = 0
  if (Test-Path -LiteralPath $stateFile) {
    try {
      $state = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
      $facts = @($state.PSObject.Properties.Name | Where-Object { $_ -like 'kairos-memory:fact:*' }).Count
    } catch { $facts = -1 }
  }
  $gitHead = ''
  try { $gitHead = (& git -C $repoDir rev-parse HEAD 2>$null | Out-String).Trim() } catch { }
  $manifest = [ordered]@{
    format = 'kairos-memory-archive'
    formatVersion = 1
    createdAt = (Get-Date).ToString('o')
    label = $Label
    source = [ordered]@{
      repoDir = $repoDir
      dataDir = $dataDir
      stateDir = $stateDir
      configDir = $configDir
      sessionsRoot = $sessionsRoot
    }
    gitHead = $gitHead
    factKeys = $facts
    files = $files
  }
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText((Join-Path $snapshotDir 'manifest.json'), ($manifest | ConvertTo-Json -Depth 8), $encoding)
}

function Verify-Manifest([string]$snapshotDir) {
  $manifestPath = Join-Path $snapshotDir 'manifest.json'
  Assert-Path $manifestPath 'manifest'
  $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($manifest.format -ne 'kairos-memory-archive') { throw 'not a Kairos archive' }
  $checked = 0
  foreach ($file in $manifest.files) {
    # Older archives included this transient WAL index. Even read-only SQLite opens may rewrite it.
    if (($file.path -replace '/', '\') -ieq 'host\orchestrator.sqlite-shm') { continue }
    $path = Join-Path $snapshotDir $file.path
    if (-not (Test-Path -LiteralPath $path)) { throw "missing archived file: $($file.path)" }
    if ((Get-Item -LiteralPath $path).Length -ne [long]$file.bytes) { throw "size mismatch: $($file.path)" }
    if ((Get-Sha256 $path) -ne [string]$file.sha256) { throw "sha256 mismatch: $($file.path)" }
    $checked++
  }
  return [pscustomobject]@{ snapshot = $snapshotDir; files = $checked; facts = $manifest.factKeys; gitHead = $manifest.gitHead }
}

function New-Archive {
  if ([string]::IsNullOrWhiteSpace($Label)) { $Label = 'snapshot' }
  if ($Label -notmatch '^[A-Za-z0-9._-]+$') { throw 'label may only contain letters, digits, dot, underscore, dash' }
  $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
  $finalDir = Join-Path $archiveRoot "kairos-$stamp-$Label"
  $partialDir = "$finalDir.partial"
  if (Test-Path -LiteralPath $finalDir) { throw "archive already exists: $finalDir" }
  New-Item -ItemType Directory -Path $partialDir -Force | Out-Null

  Stop-Kairos
  try {
    Copy-Tree $dataDir (Join-Path $partialDir 'data') @('observation-frames')
    Copy-Tree $stateDir (Join-Path $partialDir 'host') @('observation-frames', 'orchestrator.sqlite-shm')
    $configTarget = Join-Path $partialDir 'config'
    if (Test-Path -LiteralPath $configDir) { Copy-Tree $configDir $configTarget }
    $sessionTarget = Join-Path $partialDir 'sessions'
    if (Test-Path -LiteralPath $sessionsRoot) {
      New-Item -ItemType Directory -Path $sessionTarget -Force | Out-Null
      Get-ChildItem -LiteralPath $sessionsRoot -Directory -Force |
        Where-Object { $_.Name -match 'kairos' } |
        ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $sessionTarget -Recurse -Force }
    }
    Write-Manifest $partialDir
    $result = Verify-Manifest $partialDir
    Move-Item -LiteralPath $partialDir -Destination $finalDir -Force
    return [pscustomobject]@{ snapshot = $finalDir; files = $result.files; facts = $result.facts; gitHead = $result.gitHead }
  } catch {
    if (Test-Path -LiteralPath $partialDir) { Remove-Item -LiteralPath $partialDir -Recurse -Force -ErrorAction SilentlyContinue }
    throw
  } finally {
    Start-Kairos
  }
}

function Restore-Archive {
  if ([string]::IsNullOrWhiteSpace($Target)) { throw 'restore requires a snapshot directory' }
  $snapshotDir = [System.IO.Path]::GetFullPath($Target)
  $result = Verify-Manifest $snapshotDir
  $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
  $quarantine = Join-Path $archiveRoot "pre-restore-$stamp"
  New-Item -ItemType Directory -Path $quarantine -Force | Out-Null
  Stop-Kairos
  $movedData = $false
  $movedHost = $false
  $movedConfig = $false
  try {
    if (Test-Path -LiteralPath $dataDir) {
      Move-Item -LiteralPath $dataDir -Destination (Join-Path $quarantine 'data') -Force
      $movedData = $true
    }
    if (Test-Path -LiteralPath $stateDir) {
      Move-Item -LiteralPath $stateDir -Destination (Join-Path $quarantine 'host') -Force
      $movedHost = $true
    }
    if (Test-Path -LiteralPath $configDir) {
      Move-Item -LiteralPath $configDir -Destination (Join-Path $quarantine 'config') -Force
      $movedConfig = $true
    }
    Copy-Tree (Join-Path $snapshotDir 'data') $dataDir
    Copy-Tree (Join-Path $snapshotDir 'host') $stateDir @('orchestrator.sqlite-shm')
    $archivedConfig = Join-Path $snapshotDir 'config'
    if (Test-Path -LiteralPath $archivedConfig) { Copy-Tree $archivedConfig $configDir }
    Start-Kairos
  } catch {
    Write-Host "Restore failed; rolling back from $quarantine"
    foreach ($pair in @(@($dataDir, 'data', $movedData), @($stateDir, 'host', $movedHost), @($configDir, 'config', $movedConfig))) {
      $targetPath = $pair[0]
      $quarantineName = $pair[1]
      $wasMoved = [bool]$pair[2]
      if (Test-Path -LiteralPath $targetPath) { Remove-Item -LiteralPath $targetPath -Recurse -Force -ErrorAction SilentlyContinue }
      $oldPath = Join-Path $quarantine $quarantineName
      if ($wasMoved -and (Test-Path -LiteralPath $oldPath)) {
        Move-Item -LiteralPath $oldPath -Destination $targetPath -Force
      }
    }
    try { Start-Kairos } catch { Write-Host "Rollback started, but service did not become ready. Inspect $quarantine" }
    throw
  }
  Write-Host "Restored $($result.files) files from $snapshotDir"
  Write-Host "Pre-restore data: $quarantine"
}

switch ($Action) {
  'archive' {
    $result = New-Archive
    Write-Host "Archive: $($result.snapshot)"
    Write-Host "Files: $($result.files), facts: $($result.facts), git: $($result.gitHead)"
  }
  'restore' { Restore-Archive }
  'verify' {
    if ([string]::IsNullOrWhiteSpace($Target)) { throw 'verify requires a snapshot directory' }
    $result = Verify-Manifest ([System.IO.Path]::GetFullPath($Target))
    Write-Host "Verified: $($result.snapshot)"
    Write-Host "Files: $($result.files), facts: $($result.facts), git: $($result.gitHead)"
  }
}
