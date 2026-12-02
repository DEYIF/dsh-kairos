#Requires -Version 7.4
[CmdletBinding()]
param(
  [ValidateSet('Start', 'Stop')]
  [string] $Action = 'Start',
  [ValidateRange(1024, 65535)]
  [int] $Port = 3183,
  [ValidateRange(1024, 65535)]
  [int] $StatusPort = 3185,
  [ValidatePattern('^[a-z][a-z0-9-]*$')]
  [string] $RuntimeName,
  [switch] $Open
)

$ErrorActionPreference = 'Stop'
$reservedPorts = @(3080, 3083, 3084, 8788, 8790, 8791)
if ($Port -eq $StatusPort -or $Port -in $reservedPorts -or $StatusPort -in $reservedPorts) {
  throw 'Select distinct development profile and status ports outside the production Kairos ports.'
}

. (Join-Path $PSScriptRoot 'kairos-dev-gateway.ps1')
$repoDir = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$devDir = Join-Path $repoDir '.tmp-dsh'
if ($RuntimeName) { $devDir = Join-Path $devDir $RuntimeName }
$runDir = Join-Path $devDir 'run'
$recordPath = Join-Path $runDir 'status-ui.json'
$url = "http://127.0.0.1:$StatusPort/"

function Test-DevStatusUi($Process) {
  if (-not $Process -or $Process.HasExited) { return $false }
  try {
    $listener = Get-NetTCPConnection -LocalPort $StatusPort -LocalAddress '127.0.0.1' -State Listen -ErrorAction SilentlyContinue
    if ($listener.OwningProcess -notcontains $Process.Id) { return $false }
    $health = Invoke-RestMethod -Uri ($url + 'health') -TimeoutSec 2
    return $health.service -eq 'kairos-status' -and $health.version -eq 1 -and
      $health.target.profile -eq 'kairos-dev' -and $health.target.port -eq $Port -and
      [string]$health.target.runtime -ceq $RuntimeName
  } catch {
    return $false
  }
}

$null = New-Item -ItemType Directory -Force -Path $runDir
$lockPath = Join-Path $runDir 'status-ui.lock'
$launchLock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
try {
  $process = Get-OwnedProcess $recordPath
  if ($process) {
    $record = Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json
    if ($record.port -ne $StatusPort -or $record.targetPort -ne $Port) {
      throw 'This development runtime already owns a different status panel configuration.'
    }
  }
  if ($Action -eq 'Stop') {
    Stop-OwnedProcess $process
    return
  }
  if (-not (Test-DevStatusUi $process)) {
    if ($process -or (Get-NetTCPConnection -LocalPort $StatusPort -State Listen -ErrorAction SilentlyContinue)) {
      throw "Status port $StatusPort is unavailable."
    }

    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $pwsh = Join-Path $PSHOME 'pwsh.exe'
    $entry = Join-Path $PSScriptRoot 'status/server.mjs'
    $runtime = if ($RuntimeName) { $RuntimeName } else { '-' }
    $process = Start-Process -FilePath $node -ArgumentList @(
      ('"{0}"' -f $entry), '--dev', $Port, $StatusPort, $runtime, ('"{0}"' -f $pwsh)
    ) -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runDir 'status-ui.out.log') -RedirectStandardError (Join-Path $runDir 'status-ui.err.log')
    try {
      @{
        pid = $process.Id; startedAt = $process.StartTime.ToUniversalTime().Ticks
        port = $StatusPort; targetPort = $Port
      } | ConvertTo-Json | Set-Content -LiteralPath $recordPath -Encoding utf8
      $deadline = [DateTime]::UtcNow.AddSeconds(8)
      while (-not (Test-DevStatusUi $process)) {
        if ($process.HasExited -or [DateTime]::UtcNow -ge $deadline) {
          throw "The development status panel did not start. Check $(Join-Path $runDir 'status-ui.err.log')."
        }
        Start-Sleep -Milliseconds 250
      }
    } catch {
      Stop-OwnedProcess $process
      throw
    }
  }
} finally {
  $launchLock.Dispose()
}

Write-Output "Kairos Dev status panel at $url"
if ($Open) { Start-Process $url }
