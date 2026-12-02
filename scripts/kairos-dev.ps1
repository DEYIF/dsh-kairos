#Requires -Version 7.4
[CmdletBinding()]
param(
  [ValidateSet('Start', 'Status', 'Stop')]
  [string] $Action = 'Start',
  [ValidateRange(1024, 65535)]
  [int] $Port = 3183,
  [ValidatePattern('^[a-z][a-z0-9-]*$')]
  [string] $RuntimeName,
  [ValidateRange(1, 65535)]
  [int] $MemoryFixturePort,
  [switch] $DeviceFixture,
  [switch] $TerminalFixture,
  [switch] $RealModel,
  [string] $DshInstallDir = 'D:\deepseekharness',
  [string] $SuperagentDir = 'E:\dsh-superagent-prototype'
)

$ErrorActionPreference = 'Stop'
$repoDir = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$devDir = Join-Path $repoDir '.tmp-dsh'
if ($RuntimeName) { $devDir = Join-Path $devDir $RuntimeName }
$dshHome = Join-Path $devDir 'home'
$profile = 'kairos-dev'
$profileDir = Join-Path $dshHome "profiles/$profile"
$dataDir = Join-Path $devDir 'data'
$configDir = Join-Path $devDir 'config'
$runDir = Join-Path $devDir 'run'
$workDir = Join-Path $devDir 'work'
$hostStateDir = Join-Path $devDir 'superagent'
$hostLockDir = "$hostStateDir.lock"
$hostFixtureDir = Join-Path $devDir 'superagent-bundle'
$runtimeFile = Join-Path $runDir 'server.json'
$patchPath = Join-Path $runDir 'profile.patch.yml'
$controlTokenPath = Join-Path $runDir 'memory-v2-control.token'
$deviceTokenPath = Join-Path $runDir 'esp32-fixture.token'
$feishuTerminalTokenPath = Join-Path $runDir 'feishu-terminal-fixture.token'
$esp32TerminalTokenPath = Join-Path $runDir 'esp32-terminal-fixture.token'
$electron = Join-Path $DshInstallDir 'DeepSeek Harness.exe'
$cli = Join-Path $DshInstallDir 'resources/runtime/cli/bin/dsh.cmd'
$cliEntry = Join-Path $DshInstallDir 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'

function Get-DevProcess {
  if (-not (Test-Path -LiteralPath $runtimeFile)) { return }
  $runtime = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
  $process = Get-Process -Id $runtime.pid -ErrorAction SilentlyContinue
  if ($process -and $process.StartTime.ToUniversalTime().Ticks -eq $runtime.startedAt) { return $process }
}

function Invoke-DevCli([string[]] $CliArgs) {
  $oldDshHome = $env:DSH_HOME
  try {
    $env:DSH_HOME = $dshHome
    & $cli @CliArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "DSH CLI exited with code $LASTEXITCODE." }
  } finally {
    $env:DSH_HOME = $oldDshHome
  }
}

function Initialize-Token([string] $TokenPath) {
  if (-not (Test-Path -LiteralPath $TokenPath)) {
    $token = [Convert]::ToHexString([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
    [System.IO.File]::WriteAllText($TokenPath, $token)
  }
}

function Initialize-OfflineHost([string] $Upstream) {
  $null = New-Item -ItemType Directory -Force -Path $hostFixtureDir
  foreach ($item in 'package.json', 'cordis.patch.yml', 'lib', 'locale', 'prompts', 'skills') {
    Copy-Item -LiteralPath (Join-Path $Upstream $item) -Destination $hostFixtureDir -Recurse -Force
  }
  $dependencies = Join-Path $hostFixtureDir 'node_modules'
  if (-not (Test-Path -LiteralPath $dependencies)) {
    $null = New-Item -ItemType Junction -Path $dependencies -Target (Join-Path $Upstream 'node_modules')
  }

  # The current upstream requires verified remote GitHub credentials even when its Source is disabled.
  # Bootstrap the real Engine in this local copy with an offline identity and no external command executable.
  $hostEntry = Join-Path $hostFixtureDir 'lib/index.js'
  $hostSource = Get-Content -LiteralPath $hostEntry -Raw
  $setupPattern = '(?s)const probe = this\.probe\(\);\s*const deployment = await resolveDeployment\(machine, settings\.sources\.github\?\.config, probe\);\s*const feishu = await resolveFeishuBot\(machine, settings\.sources\.feishu\?\.config, probe\)\.catch\(\(error\) => \{.*?\}\);'
  $setup = [regex]::new($setupPattern)
  if ($setup.Matches($hostSource).Count -ne 1) {
    throw 'The offline development bootstrap no longer matches the upstream build.'
  }
  $verify = [regex]::new('(?s)await verifyEnvironment\(resolved, context\.subprocess, lifetime\)\.catch\(\(error\) => \{.*?\}\);')
  if ($verify.Matches($hostSource).Count -ne 1) {
    throw 'The offline development credential check no longer matches the upstream build.'
  }
  $localSetup = @'
const deployment = {
      ...machine,
      repository: "kairos-dev/offline",
      github: { cli: join(machine.stateDir, "offline-github.exe"), login: "kairos-dev", noreply: "kairos-dev@localhost" }
    };
    const feishu = undefined;
'@
  $hostSource = $setup.Replace($hostSource, $localSetup, 1)
  $verify.Replace($hostSource, '// Offline fixture has no GitHub credential helper.', 1) |
    Set-Content -LiteralPath $hostEntry -Encoding utf8
}

function Initialize-DevProfile {
  if (-not (Test-Path -LiteralPath (Join-Path $repoDir 'lib/index.js'))) {
    throw 'Build this checkout with pnpm build before starting Kairos Dev.'
  }
  $upstream = (Resolve-Path -LiteralPath $SuperagentDir).Path
  if (-not (Test-Path -LiteralPath (Join-Path $upstream 'lib/index.js'))) {
    throw 'Supply the path to a built dsh-superagent checkout using -SuperagentDir.'
  }
  $null = New-Item -ItemType Directory -Force -Path $dshHome, $dataDir, $configDir, $runDir, $workDir, $hostStateDir
  Initialize-OfflineHost $upstream
  Initialize-Token $controlTokenPath
  if ($DeviceFixture) { Initialize-Token $deviceTokenPath }
  if ($TerminalFixture) {
    Initialize-Token $feishuTerminalTokenPath
    Initialize-Token $esp32TerminalTokenPath
  }

  if (-not (Test-Path -LiteralPath (Join-Path $profileDir 'package.json'))) {
    Invoke-DevCli @('--profile', $profile, '--from-default-profile', 'web', '--dump-config')
  }
  $plugins = [ordered]@{ 'dsh-superagent' = $hostFixtureDir; 'dsh-kairos' = $repoDir }
  foreach ($name in $plugins.Keys) {
    $link = Join-Path $profileDir "node_modules/$name"
    $found = Get-Item -LiteralPath $link -ErrorAction SilentlyContinue
    if ($null -eq $found -or $found.ResolveLinkTarget($true).FullName -ne $plugins[$name]) {
      Invoke-DevCli @('plugin', '--profile', $profile, 'add', ('link:' + $plugins[$name].Replace('\', '/')))
    }
    $actualTarget = (Get-Item -LiteralPath $link).ResolveLinkTarget($true)
    if ($null -eq $actualTarget -or $actualTarget.FullName -ne $plugins[$name]) {
      throw "Profile package $name points outside the selected checkout: $link"
    }
  }

  $configPath = $configDir.Replace('\', '/') | ConvertTo-Json -Compress
  $dataPath = $dataDir.Replace('\', '/') | ConvertTo-Json -Compress
  $workPath = $workDir.Replace('\', '/') | ConvertTo-Json -Compress
  $hostPath = ('//?/' + $hostStateDir.Replace('\', '/')) | ConvertTo-Json -Compress
  $modelPatch = if ($RealModel) {
    [uri] $modelUri = $null
    if (-not [uri]::TryCreate($env:KAIROS_DEV_MODEL_URL, [UriKind]::Absolute, [ref] $modelUri) -or
        $modelUri.UserInfo -or $modelUri.Fragment -or
        ($modelUri.Scheme -ne 'https' -and ($modelUri.Scheme -ne 'http' -or -not $modelUri.IsLoopback)) -or
        [string]::IsNullOrWhiteSpace($env:KAIROS_DEV_MODEL_NAME)) {
      throw 'Set KAIROS_DEV_MODEL_URL to a dedicated HTTPS or loopback HTTP endpoint and KAIROS_DEV_MODEL_NAME to its model.'
    }
    $modelUrl = $modelUri.AbsoluteUri | ConvertTo-Json -Compress
    $modelName = $env:KAIROS_DEV_MODEL_NAME | ConvertTo-Json -Compress
    "    memoryV2ModelUrl: $modelUrl`n    memoryV2ModelName: $modelName"
  } elseif ($MemoryFixturePort) {
    "    memoryV2ModelUrl: 'http://127.0.0.1:$MemoryFixturePort/v1'`n    memoryV2ModelName: 'kairos-memory-fixture'"
  } else { '' }
  $terminalPatch = if ($TerminalFixture) {
    "    memoryV2FeishuBridgeUrl: 'http://127.0.0.1:$MemoryFixturePort/send'`n    memoryV2Esp32BridgeUrl: 'http://127.0.0.1:$MemoryFixturePort/say'"
  } else { '' }
  $deviceEnabled = $DeviceFixture.IsPresent.ToString().ToLowerInvariant()
  @"
- id: webserver
  config:
    host: 127.0.0.1
    port: $Port
- id: dsh-superagent
  config:
    stateDir: $hostPath
- id: dsh-superagent-github
  disabled: true
- id: dsh-superagent-feishu
  disabled: true
- id: dsh-kairos
  config:
    dataDir: $dataPath
    configDir: $configPath
    workspaceDir: $workPath
    deviceEnabled: $deviceEnabled
    memoryV2Mode: active
$modelPatch
$terminalPatch
"@ | Set-Content -LiteralPath $patchPath -Encoding utf8
}

$running = Get-DevProcess
if ($Action -eq 'Stop') {
  if ($running) {
    Stop-Process -Id $running.Id
    $running.WaitForExit()
  }
  return
}

if ($Action -eq 'Status' -or $running) {
  if ($running) {
    $runtime = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
    Write-Output "Kairos Dev PID $($running.Id), port $($runtime.port), data $dataDir"
  } else {
    Write-Output 'Kairos Dev is stopped.'
  }
  return
}

if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
  throw "Port $Port is already in use."
}
if ($DeviceFixture -and -not $MemoryFixturePort) {
  throw 'Supply the local -MemoryFixturePort when enabling the ESP32 fixture.'
}
if ($TerminalFixture -and (-not $DeviceFixture -or $RealModel)) {
  throw 'Use -DeviceFixture and -MemoryFixturePort with -TerminalFixture.'
}

Initialize-DevProfile
# A forced Windows stop leaves the host's lock directory until it becomes stale.
$lockDeadline = [DateTime]::UtcNow.AddSeconds(35)
while (Test-Path -LiteralPath $hostLockDir) {
  $lock = Get-Item -LiteralPath $hostLockDir -ErrorAction SilentlyContinue
  if (-not $lock -or ([DateTime]::UtcNow - $lock.LastWriteTimeUtc).TotalSeconds -gt 30) { break }
  if ([DateTime]::UtcNow -ge $lockDeadline) { throw 'The isolated host state is still in use.' }
  Start-Sleep -Milliseconds 300
}
$processParams = @{
  FilePath = $electron
  ArgumentList = @('--expose-internals', ('"{0}"' -f $cliEntry), '--profile', $profile, '--patch', ('"{0}"' -f $patchPath), '--no-open')
  WorkingDirectory = $workDir
  WindowStyle = 'Hidden'
  PassThru = $true
  RedirectStandardOutput = Join-Path $runDir 'server.out.log'
  RedirectStandardError = Join-Path $runDir 'server.err.log'
  Environment = @{
    ELECTRON_RUN_AS_NODE = '1'
    DSH_HOME = $dshHome
    KAIROS_DEVICE_GATEWAY_TOKEN = if ($DeviceFixture) { [System.IO.File]::ReadAllText($deviceTokenPath).Trim() } else { $null }
    KAIROS_ESP32_BRIDGE_URL = if ($DeviceFixture) { "http://127.0.0.1:$MemoryFixturePort/say" } else { $null }
    KAIROS_MEMORY_V2_CONTROL_TOKEN = [System.IO.File]::ReadAllText($controlTokenPath).Trim()
    KAIROS_MEMORY_V2_MODEL_API_KEY = if ($RealModel) { $env:KAIROS_DEV_MODEL_API_KEY } else { $null }
    KAIROS_MEMORY_V2_FEISHU_TOKEN = if ($TerminalFixture) { [System.IO.File]::ReadAllText($feishuTerminalTokenPath).Trim() } else { $null }
    KAIROS_MEMORY_V2_ESP32_TOKEN = if ($TerminalFixture) { [System.IO.File]::ReadAllText($esp32TerminalTokenPath).Trim() } else { $null }
    GH_TOKEN = $null
    GITHUB_TOKEN = $null
    GH_ENTERPRISE_TOKEN = $null
    GITHUB_ENTERPRISE_TOKEN = $null
    GH_CONFIG_DIR = Join-Path $devDir 'github-cli'
  }
}
$process = Start-Process @processParams
@{ pid = $process.Id; startedAt = $process.StartTime.ToUniversalTime().Ticks; port = $Port } |
  ConvertTo-Json | Set-Content -LiteralPath $runtimeFile -Encoding utf8
$readyDeadline = [DateTime]::UtcNow.AddSeconds(20)
do {
  $process.Refresh()
  if ($process.HasExited) { break }
  try {
    $overview = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/kairos/api/overview" -TimeoutSec 2
    $listener = Get-NetTCPConnection -LocalPort $Port -LocalAddress '127.0.0.1' -State Listen -ErrorAction SilentlyContinue
    if ($overview.stateDir -eq $dataDir -and $listener.OwningProcess -eq $process.Id) {
      Write-Output "Kairos Dev ready at http://127.0.0.1:$Port (PID $($process.Id), data $dataDir)"
      return
    }
  } catch { }
  Start-Sleep -Milliseconds 300
} while ([DateTime]::UtcNow -lt $readyDeadline)
if (!$process.HasExited) { Stop-Process -Id $process.Id }
throw "Kairos Dev failed its readiness check. Check $(Join-Path $runDir 'server.err.log')."
