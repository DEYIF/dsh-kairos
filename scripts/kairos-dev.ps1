<#
.SYNOPSIS
Starts an isolated Kairos development profile.

.EXAMPLE
pwsh -File scripts/kairos-dev.ps1 -Port 3184 -RuntimeName board-lab -DeviceGateway

Starts the real ESP32 gateway on HTTP 127.0.0.1:18790 and WSS
127.0.0.1:18791 for local verification. It generates a WSS certificate with
OpenSSL on the first start and keeps it under the named runtime.

.NOTES
For a dedicated board, start the profile with -GatewayBind set to the computer's
IPv4 address reachable by that board over Wi-Fi. Firmware's ignored
main/kairos_secrets.h has the dedicated network credentials and a WSS URL
of wss://<GatewayBind>:<GatewayWssPort>/device. Set its
KAIROS_DEVICE_GATEWAY_TOKEN and KAIROS_DEVICE_GATEWAY_CERT from device.token
and server.cert.pem under .tmp-dsh/<RuntimeName>/data/device-gateway/<GatewayBind>.
The private key is used by the local gateway. Both the board firmware and any
firewall rule must match the chosen WSS address and port.
Use -Action Status or -Action Stop with the same -RuntimeName. Offline health
means no device session has been established. Add -DevicePerception and set
KAIROS_DEV_ASR_URL and KAIROS_DEV_ASR_NAME for audio transcription, or
KAIROS_DEV_VLM_URL and KAIROS_DEV_VLM_NAME for image understanding. Both accept
HTTPS or loopback HTTP. Set KAIROS_DEV_ASR_API_KEY or KAIROS_DEV_VLM_API_KEY if
the corresponding endpoint requires authentication. Semantic projection uses
the separate Memory V2 model configuration.
Use -RoomAudioGateway with -DeviceGateway to expose the authorized room-audio capture endpoint.
Use -MemoryV2Mode to select legacy, shadow, or active for a stopped profile.
#>

#Requires -Version 7.4
[CmdletBinding()]
param(
  [ValidateSet('Start', 'Status', 'Stop', 'StatusJson', 'ProfileUrl')]
  [string] $Action = 'Start',
  [ValidateRange(1024, 65535)]
  [int] $Port = 3183,
  [ValidateRange(1024, 65535)]
  [int] $StatusPort,
  [ValidatePattern('^[a-z][a-z0-9-]*$')]
  [string] $RuntimeName,
  [ValidateRange(1, 65535)]
  [int] $MemoryFixturePort,
  [ValidateSet('legacy', 'shadow', 'active')]
  [string] $MemoryV2Mode = 'active',
  [ValidateRange(1024, 65535)]
  [int] $LegacyInboxFixturePort,
  [ValidatePattern('^ou_fixture_[a-z0-9_]+$')]
  [string] $FixtureFeishuUserId,
  [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$')]
  [string] $FeishuProfile,
  [ValidatePattern('^oc_[A-Za-z0-9_-]+$')]
  [string] $FeishuChat,
  [ValidateRange(1024, 65535)]
  [int] $FeishuPort = 18888,
  [switch] $DeviceFixture,
  [switch] $TerminalFixture,
  [switch] $DeviceGateway,
  [switch] $RoomAudioGateway,
  [ValidatePattern('^([0-9]{1,3}\.){3}[0-9]{1,3}$')]
  [string] $GatewayBind = '127.0.0.1',
  [ValidateRange(1024, 65535)]
  [int] $GatewayHttpPort = 18790,
  [ValidateRange(1024, 65535)]
  [int] $GatewayWssPort = 18791,
  [switch] $DevicePerception,
  [switch] $RealModel,
  [string] $DshInstallDir = 'D:\deepseekharness',
  [string] $SuperagentDir = 'E:\dsh-superagent-prototype'
)

$ErrorActionPreference = 'Stop'
$reservedPorts = @(3080, 3083, 3084, 8788, 8790, 8791)
if ($Action -eq 'Start' -and $Port -in $reservedPorts) {
  throw 'Select a development port outside the production Kairos ports.'
}
if ($Action -eq 'Start' -and $MemoryFixturePort -and
    ($MemoryFixturePort -in $reservedPorts -or $MemoryFixturePort -in @($Port, $StatusPort) -or
      ($DeviceGateway -and $MemoryFixturePort -in @($GatewayHttpPort, $GatewayWssPort)))) {
  throw 'Select a separate non-production port for the memory fixture.'
}
if ($Action -eq 'Start' -and $LegacyInboxFixturePort -and
    ($LegacyInboxFixturePort -in $reservedPorts -or $LegacyInboxFixturePort -eq $Port -or
      ($DeviceGateway -and $LegacyInboxFixturePort -in @($GatewayHttpPort, $GatewayWssPort)))) {
  throw 'Select a separate non-production port for the legacy inbox fixture.'
}
if ($Action -eq 'Start' -and $FixtureFeishuUserId -and -not $LegacyInboxFixturePort) {
  throw 'Supply the local inbox fixture port with a fixture Feishu identity.'
}
if ($Action -eq 'Start' -and ($FeishuProfile -or $FeishuChat)) {
  if (!$RuntimeName -or !$FeishuProfile -or !$FeishuChat -or $TerminalFixture -or $LegacyInboxFixturePort) {
    throw 'Live Feishu requires a named development runtime, a dedicated CLI profile and one chat ID.'
  }
  if ($FeishuPort -in ($reservedPorts + @($Port, $StatusPort, $MemoryFixturePort)) -or
      ($DeviceGateway -and $FeishuPort -in @($GatewayHttpPort, $GatewayWssPort))) {
    throw 'Select a distinct development bridge port outside the production Kairos ports.'
  }
}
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
$gatewayRuntimeFile = Join-Path $runDir 'gateway.json'
$feishuRuntimeFile = Join-Path $runDir 'feishu.json'
$feishuTokenPath = Join-Path $runDir 'feishu.token'
$gatewayPairingDir = Join-Path $dataDir "device-gateway/$GatewayBind"
$gatewayTokenPath = Join-Path $gatewayPairingDir 'device.token'
$gatewayCertPath = Join-Path $gatewayPairingDir 'server.cert.pem'
$gatewayKeyPath = Join-Path $gatewayPairingDir 'server.key.pem'
$patchPath = Join-Path $runDir 'profile.patch.yml'
$controlTokenPath = Join-Path $runDir 'memory-v2-control.token'
$deviceTokenPath = Join-Path $runDir 'esp32-fixture.token'
$feishuTerminalTokenPath = Join-Path $runDir 'feishu-terminal-fixture.token'
$esp32TerminalTokenPath = Join-Path $runDir 'esp32-terminal-fixture.token'
$electron = Join-Path $DshInstallDir 'DeepSeek Harness.exe'
$cli = Join-Path $DshInstallDir 'resources/runtime/cli/bin/dsh.cmd'
$cliEntry = Join-Path $DshInstallDir 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'

. (Join-Path $PSScriptRoot 'kairos-dev-gateway.ps1')
. (Join-Path $PSScriptRoot 'kairos-dev-feishu.ps1')

$deviceBridgeUrl = if ($DeviceGateway) {
  "http://127.0.0.1:$GatewayHttpPort/say"
} elseif ($DeviceFixture) {
  "http://127.0.0.1:$MemoryFixturePort/say"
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

function Get-DevModelConfig([string] $EnvironmentPrefix, [switch] $Optional) {
  $urlVariable = "${EnvironmentPrefix}_URL"
  $nameVariable = "${EnvironmentPrefix}_NAME"
  $url = [Environment]::GetEnvironmentVariable($urlVariable)
  $name = [Environment]::GetEnvironmentVariable($nameVariable)
  if ($Optional -and [string]::IsNullOrWhiteSpace($url) -and [string]::IsNullOrWhiteSpace($name)) { return }

  [uri] $uri = $null
  if (-not [uri]::TryCreate($url, [UriKind]::Absolute, [ref] $uri) -or
      $uri.UserInfo -or $uri.Fragment -or
      ($uri.Scheme -ne 'https' -and ($uri.Scheme -ne 'http' -or -not $uri.IsLoopback)) -or
      [string]::IsNullOrWhiteSpace($name)) {
    throw "Set $urlVariable to a dedicated HTTPS or loopback HTTP endpoint and $nameVariable to its model."
  }
  return @{ Url = $uri.AbsoluteUri; Name = $name.Trim() }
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
    $modelUrl = $memoryModel.Url | ConvertTo-Json -Compress
    $modelName = $memoryModel.Name | ConvertTo-Json -Compress
    "    memoryV2ModelUrl: $modelUrl`n    memoryV2ModelName: $modelName`n    memoryV2ModelResponseFormat: '$($memoryModel.ResponseFormat)'`n    memoryV2ModelTimeoutMs: $($memoryModel.TimeoutMs)`n    memoryV2GroundObservations: $($memoryModel.GroundObservations)`n    memoryV2CompactStanding: $($memoryModel.CompactStanding)"
  } elseif ($MemoryFixturePort) {
    $fixtureCompactStanding = if ($env:KAIROS_DEV_COMPACT_STANDING -eq '1') { 'true' } else { 'false' }
    "    memoryV2ModelUrl: 'http://127.0.0.1:$MemoryFixturePort/v1'`n    memoryV2ModelName: 'kairos-memory-fixture'`n    memoryV2CompactStanding: $fixtureCompactStanding"
  } else { '' }
  $perceptionPatch = @(
    if ($vlmModel) {
      "    vlmUrl: $($vlmModel.Url | ConvertTo-Json -Compress)"
      "    vlmModel: $($vlmModel.Name | ConvertTo-Json -Compress)"
    }
    if ($asrModel) {
      "    asrUrl: $($asrModel.Url | ConvertTo-Json -Compress)"
      "    asrModel: $($asrModel.Name | ConvertTo-Json -Compress)"
    }
  ) -join "`n"
  $terminalPatch = if ($TerminalFixture) {
    "    memoryV2FeishuBridgeUrl: 'http://127.0.0.1:$MemoryFixturePort/send'`n    memoryV2Esp32BridgeUrl: 'http://127.0.0.1:$MemoryFixturePort/say'"
  } elseif ($DeviceGateway) {
    "    memoryV2Esp32BridgeUrl: '$deviceBridgeUrl'"
  } else { '' }
  if ($FeishuProfile) { $terminalPatch += "`n    memoryV2FeishuBridgeUrl: 'http://127.0.0.1:$FeishuPort/send'" }
  $fixturePrincipalPatch = if ($FixtureFeishuUserId) { "    feishuUserId: '$FixtureFeishuUserId'" }
  $deviceEnabled = ($DeviceFixture -or $DeviceGateway).ToString().ToLowerInvariant()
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
    memoryV2Mode: $MemoryV2Mode
$fixturePrincipalPatch
$modelPatch
$perceptionPatch
$terminalPatch
"@ | Set-Content -LiteralPath $patchPath -Encoding utf8
}

$modeWasExplicit = $PSBoundParameters.ContainsKey('MemoryV2Mode')
$runtimeOperation = {
$running = Get-OwnedProcess $runtimeFile
$runningGateway = Get-OwnedProcess $gatewayRuntimeFile
$runningFeishu = Get-OwnedProcess $feishuRuntimeFile
if ($StatusPort) {
  if ($Port -eq $StatusPort -or $Port -in $reservedPorts -or $StatusPort -in $reservedPorts) {
    throw 'Select distinct development profile and status ports outside the production Kairos ports.'
  }
  if ($DeviceGateway -and $StatusPort -in @($GatewayHttpPort, $GatewayWssPort)) {
    throw 'Select a status port distinct from both development gateway ports.'
  }
  if ($running) {
    $runtime = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
    if ($runtime.port -ne $Port) { throw 'The selected development runtime owns a different DSH port.' }
  }
}

if ($Action -in @('StatusJson', 'ProfileUrl')) {
  $listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  $listener = $listeners | Where-Object LocalAddress -eq '127.0.0.1'
  $ready = [bool]($running -and $listener.OwningProcess -contains $running.Id)
  $url = if ($ready) {
    $serverOut = Join-Path $runDir 'server.out.log'
    $pattern = "http://127\.0\.0\.1:$Port/\?token=\S+"
    $match = Select-String -LiteralPath $serverOut -Pattern $pattern -ErrorAction SilentlyContinue | Select-Object -Last 1
    if ($match) { $match.Matches[0].Value }
  }
  if ($Action -eq 'ProfileUrl') {
    if ($url) { Write-Output $url }
    return
  }
  $gatewayPort = 0
  $gatewayReady = $false
  if ($runningGateway) {
    $gatewayMeta = Get-Content -LiteralPath $gatewayRuntimeFile -Raw | ConvertFrom-Json
    $gatewayPort = [int]$gatewayMeta.httpPort
    $gatewayListener = Get-NetTCPConnection -LocalPort $gatewayPort -LocalAddress '127.0.0.1' -State Listen -ErrorAction SilentlyContinue
    $gatewayReady = $gatewayListener.OwningProcess -contains $runningGateway.Id
  }
  [ordered]@{
    profile = $profile
    supervisor = @{
      status = if ($ready) { 'running' } elseif ($running) { 'starting' } else { 'stopped' }
      pid = 0; scheduledTask = ''; taskState = 'Development'
    }
    services = @{
      server = @{ enabled = $true; ready = $ready; alive = [bool]$running; pid = [int]$running.Id; port = $Port }
      feishu = Get-DevFeishuStatus $runningFeishu
      voice = @{ enabled = $false; ready = $false; alive = $false; pid = 0; port = 0 }
      esp32 = @{ enabled = [bool]$runningGateway; ready = $gatewayReady; alive = [bool]$runningGateway
        pid = [int]$runningGateway.Id; port = $gatewayPort }
    }
    canStart = [bool](-not $running -and -not $runningGateway -and -not $runningFeishu -and -not $listeners)
    canStop = [bool]($running -or $runningGateway -or $runningFeishu)
    canOpenKairos = [bool]$url
  } | ConvertTo-Json -Depth 5 -Compress
  return
}

if ($Action -eq 'Stop') {
  Stop-DevFeishu $runningFeishu
  Stop-OwnedProcess $runningGateway
  Stop-OwnedProcess $running
  return
}
if ($FeishuProfile -and $running) {
  $feishuMeta = if ($runningFeishu) { Get-Content -LiteralPath $feishuRuntimeFile -Raw | ConvertFrom-Json }
  if (!$feishuMeta -or $feishuMeta.profile -cne $FeishuProfile -or $feishuMeta.chat -cne $FeishuChat -or $feishuMeta.port -ne $FeishuPort) {
    throw 'Stop this development runtime before changing its Feishu configuration.'
  }
}

if ($Action -eq 'Start' -and $RoomAudioGateway -and -not $DeviceGateway) {
  throw 'Use -RoomAudioGateway with -DeviceGateway.'
}
if ($Action -eq 'Start' -and $RoomAudioGateway -and $runningGateway) {
  $gatewayMeta = Get-Content -LiteralPath $gatewayRuntimeFile -Raw | ConvertFrom-Json
  if (-not $gatewayMeta.roomAudio) { throw 'Stop this development runtime before enabling room audio.' }
}
if ($Action -eq 'Start' -and $DeviceGateway -and $running -and -not $runningGateway) {
  throw 'Use a fresh -RuntimeName or stop this profile before enabling its development ESP32 gateway.'
}
if ($Action -eq 'Status' -or $running) {
  if ($running) {
    $runtime = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
    if ($Action -eq 'Start' -and $modeWasExplicit -and
        ($runtime.memoryV2Mode ?? 'active') -ne $MemoryV2Mode) {
      throw 'Stop this development profile before changing its Memory V2 mode.'
    }
    Write-Output "Kairos Dev PID $($running.Id), port $($runtime.port), data $dataDir"
  } else {
    Write-Output 'Kairos Dev is stopped.'
  }
  Write-GatewayStatus $runningGateway
  return
}

if ($runningGateway -or $runningFeishu) {
  throw 'Stop the bridges owned by this runtime before restarting the dev host.'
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
if ($DeviceGateway) {
  if ($DeviceFixture -or $TerminalFixture) {
    throw 'Choose -DeviceGateway or the simulated device fixture.'
  }
  $gatewayPorts = @($Port, $GatewayHttpPort, $GatewayWssPort)
  if (($gatewayPorts | Select-Object -Unique).Count -ne 3 -or
      ($gatewayPorts | Where-Object { $_ -in $reservedPorts })) {
    throw 'Select three distinct development ports outside the production Kairos ports.'
  }
  if (Get-NetTCPConnection -LocalPort $GatewayHttpPort,$GatewayWssPort -State Listen -ErrorAction SilentlyContinue) {
    throw 'A development ESP32 gateway port is already in use.'
  }
  if (-not (Get-NetIPAddress -AddressFamily IPv4 -IPAddress $GatewayBind -AddressState Preferred -ErrorAction SilentlyContinue)) {
    throw 'Select a local IPv4 address for -GatewayBind.'
  }
}

$memoryModel = if ($RealModel) {
  $configuredModel = Get-DevModelConfig 'KAIROS_DEV_MODEL'
  $responseFormat = if ($env:KAIROS_DEV_MODEL_RESPONSE_FORMAT) { $env:KAIROS_DEV_MODEL_RESPONSE_FORMAT.Trim() } else { 'json_object' }
  if ($responseFormat -cnotin @('json_object', 'json_schema')) { throw 'Invalid KAIROS_DEV_MODEL_RESPONSE_FORMAT.' }
  $modelTimeoutMs = 15000
  if ($env:KAIROS_DEV_MODEL_TIMEOUT_MS -and
      (-not [int]::TryParse($env:KAIROS_DEV_MODEL_TIMEOUT_MS, [ref]$modelTimeoutMs) -or $modelTimeoutMs -lt 1000 -or $modelTimeoutMs -gt 120000)) {
    throw 'Set KAIROS_DEV_MODEL_TIMEOUT_MS to a value between 1000 and 120000.'
  }
  $configuredModel.ResponseFormat = $responseFormat
  $configuredModel.TimeoutMs = $modelTimeoutMs
  $configuredModel.GroundObservations = if ($env:KAIROS_DEV_GROUND_OBSERVATIONS -eq '1') { 'true' } else { 'false' }
  $configuredModel.CompactStanding = if ($env:KAIROS_DEV_COMPACT_STANDING -eq '1') { 'true' } else { 'false' }
  $configuredModel
}
$vlmModel = if ($DevicePerception) { Get-DevModelConfig 'KAIROS_DEV_VLM' -Optional }
$asrModel = if ($DevicePerception) { Get-DevModelConfig 'KAIROS_DEV_ASR' -Optional }
if ($DevicePerception -and -not ($vlmModel -or $asrModel)) {
  throw 'Set the dedicated VLM or ASR URL and name when using -DevicePerception.'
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
$process = $null
$gatewayProcess = $null
$feishuProcess = $null
try {
  if ($DeviceGateway) { $gatewayProcess = Start-DevGateway }
  if ($FeishuProfile) { $feishuProcess = Start-DevFeishu }
  $physicalDeviceToken = if ($DeviceGateway) { [System.IO.File]::ReadAllText($gatewayTokenPath).Trim() }
  $feishuToken = if ($feishuProcess) { [System.IO.File]::ReadAllText($feishuTokenPath).Trim() }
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
      KAIROS_STATUS_PORT = if ($StatusPort) { [string]$StatusPort } else { $null }
      KAIROS_DEVICE_GATEWAY_TOKEN = if ($DeviceFixture) { [System.IO.File]::ReadAllText($deviceTokenPath).Trim() } else { $physicalDeviceToken }
      KAIROS_ESP32_BRIDGE_URL = $deviceBridgeUrl
      KAIROS_LEGACY_INBOX_BRIDGE_URL = if ($feishuProcess) { "http://127.0.0.1:$FeishuPort/send" } elseif ($LegacyInboxFixturePort) { "http://127.0.0.1:$LegacyInboxFixturePort/send" }
      KAIROS_LEGACY_INBOX_BRIDGE_TOKEN = $feishuToken
      KAIROS_LEGACY_INBOX_REQUIRE_BRIDGE = '1'
      KAIROS_MEMORY_V2_CONTROL_TOKEN = [System.IO.File]::ReadAllText($controlTokenPath).Trim()
      KAIROS_MEMORY_V2_CALENDAR_FEEDS_FILE = $env:KAIROS_DEV_CALENDAR_FEEDS_FILE
      KAIROS_MEMORY_V2_MODEL_API_KEY = if ($RealModel) { $env:KAIROS_DEV_MODEL_API_KEY } else { $null }
      KAIROS_MEMORY_V2_FEISHU_TOKEN = if ($TerminalFixture) { [System.IO.File]::ReadAllText($feishuTerminalTokenPath).Trim() } else { $feishuToken }
      KAIROS_MEMORY_V2_ESP32_TOKEN = if ($TerminalFixture) { [System.IO.File]::ReadAllText($esp32TerminalTokenPath).Trim() } else { $physicalDeviceToken }
      KAIROS_ASR_API_KEY = if ($asrModel) { $env:KAIROS_DEV_ASR_API_KEY } else { $null }
      KAIROS_VLM_API_KEY = if ($vlmModel) { $env:KAIROS_DEV_VLM_API_KEY } else { $null }
      GH_TOKEN = $null
      GITHUB_TOKEN = $null
      GH_ENTERPRISE_TOKEN = $null
      GITHUB_ENTERPRISE_TOKEN = $null
      GH_CONFIG_DIR = Join-Path $devDir 'github-cli'
    }
  }
  $process = Start-Process @processParams
  @{ pid = $process.Id; startedAt = $process.StartTime.ToUniversalTime().Ticks; port = $Port; memoryV2Mode = $MemoryV2Mode } |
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
        Write-GatewayStatus $gatewayProcess
        if ($feishuProcess) { Write-Output "Kairos Dev Feishu bridge at http://127.0.0.1:$FeishuPort/health" }
        return
      }
    } catch { }
    Start-Sleep -Milliseconds 300
  } while ([DateTime]::UtcNow -lt $readyDeadline)
  throw "Kairos Dev failed its readiness check. Check $(Join-Path $runDir 'server.err.log')."
} catch {
  Stop-DevFeishu $feishuProcess
  Stop-OwnedProcess $gatewayProcess
  Stop-OwnedProcess $process
  throw
}
}

if ($Action -notin @('Start', 'Stop')) {
  & $runtimeOperation
  return
}

# Serialize profile setup, readiness and shutdown for the same runtime directory.
$runtimeIdentity = [System.IO.Path]::GetFullPath($devDir).ToUpperInvariant()
$runtimeHash = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData(
  [System.Text.Encoding]::UTF8.GetBytes($runtimeIdentity)))
$runtimeMutex = [System.Threading.Mutex]::new($false, "KairosDev-$runtimeHash")
$ownsRuntime = $false
try {
  try { $ownsRuntime = $runtimeMutex.WaitOne([TimeSpan]::FromSeconds(75)) }
  catch [System.Threading.AbandonedMutexException] { $ownsRuntime = $true }
  if (-not $ownsRuntime) { throw 'A start or stop operation is still running for this development profile.' }
  & $runtimeOperation
} finally {
  if ($ownsRuntime) { $runtimeMutex.ReleaseMutex() }
  $runtimeMutex.Dispose()
}
