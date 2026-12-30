[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet('install', 'uninstall', 'start', 'stop', 'status', 'status-json', 'status-ui', 'status-start', 'status-stop', 'status-state', 'status-serve', 'profile-url', 'logs', 'supervise')]
  [string]$Action,
  [string]$ConfigPath = '',
  [switch]$SkipStatusUi
)

$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.offline-only')) { throw 'Offline development copy. Live services are disabled.' }
$scriptDir = $PSScriptRoot
$configPath = if ([string]::IsNullOrWhiteSpace($ConfigPath)) { Join-Path $scriptDir 'kairos.config.json' } else { (Resolve-Path -LiteralPath $ConfigPath).Path }
if (-not (Test-Path -LiteralPath $configPath)) {
  throw "Missing config: $configPath"
}
$cfg = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json

$repoDir = [string]$cfg.repoDir
if ([string]::IsNullOrWhiteSpace($repoDir)) {
  $repoDir = Split-Path -Parent $scriptDir
}

$nodeExe = [string]$cfg.nodeExe
if ([string]::IsNullOrWhiteSpace($nodeExe)) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($nodeCmd) { $nodeExe = $nodeCmd.Source }
}
$powershellExe = [string]$cfg.powershellExe
if ([string]::IsNullOrWhiteSpace($powershellExe)) {
  $powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
}

$stateDir = [string]$cfg.stateDir
if ([string]::IsNullOrWhiteSpace($stateDir)) {
  $stateDir = Join-Path $env:LOCALAPPDATA 'Kairos\state'
}
$dataDir = [string]$cfg.dataDir
if ([string]::IsNullOrWhiteSpace($dataDir)) {
  $dataDir = Join-Path $env:LOCALAPPDATA 'Kairos\data'
}
$configDir = [string]$cfg.configDir
if ([string]::IsNullOrWhiteSpace($configDir)) { $configDir = Join-Path $repoDir 'config' }

$dshExe = [string]$cfg.dshExe
$dshCli = [string]$cfg.dshCli
if ([string]::IsNullOrWhiteSpace($dshExe) -or [string]::IsNullOrWhiteSpace($dshCli)) {
  $dshCandidates = @(
    $env:DSH_EXE,
    (Join-Path $env:LOCALAPPDATA 'Programs\deepseek-harness\DeepSeek Harness.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'),
    'C:\Program Files\DeepSeek Harness\DeepSeek Harness.exe'
  ) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
  if ([string]::IsNullOrWhiteSpace($dshExe)) {
    $dshExe = $dshCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  }
  if ($dshExe -and [string]::IsNullOrWhiteSpace($dshCli)) {
    $dshRoot = Split-Path -Parent $dshExe
    $asarPath = Join-Path $dshRoot 'resources\app.asar'
    $candidateCli = Join-Path $asarPath 'dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js'
    if ((Test-Path -LiteralPath $asarPath -PathType Leaf) -or (Test-Path -LiteralPath $candidateCli)) { $dshCli = $candidateCli }
  }
}
$runDir = Join-Path $dataDir 'run'
$logDir = Join-Path $dataDir 'logs'
$statePath = Join-Path $runDir 'state.json'
$stopPath = Join-Path $runDir 'stop.request'
$lockPath = Join-Path $runDir 'kairos.lock'
# dsh-superagent uses proper-lockfile next to its stateDir; a killed server leaves this directory behind.
$upstreamLockPath = "$stateDir.lock"

$serverOut = Join-Path $logDir 'server.out.log'
$serverErr = Join-Path $logDir 'server.err.log'
$bridgeOut = Join-Path $logDir 'bridge.out.log'
$bridgeErr = Join-Path $logDir 'bridge.err.log'
$voiceGatewayOut = Join-Path $logDir 'voice-gateway.out.log'
$voiceGatewayErr = Join-Path $logDir 'voice-gateway.err.log'
$voiceGatewayPidPath = Join-Path $runDir 'voice-gateway.pid'
$esp32BridgeOut = Join-Path $logDir 'esp32-bridge.out.log'
$esp32BridgeErr = Join-Path $logDir 'esp32-bridge.err.log'
$esp32BridgePidPath = Join-Path $runDir 'esp32-bridge.pid'
$esp32TunnelOut = Join-Path $logDir 'esp32-tunnel.out.log'
$esp32TunnelErr = Join-Path $logDir 'esp32-tunnel.err.log'
$esp32TunnelPidPath = Join-Path $runDir 'esp32-tunnel.pid'
$esp32GatewayDir = Join-Path $dataDir 'device-gateway'
$esp32GatewayToken = Join-Path $esp32GatewayDir 'device.token'
$esp32GatewayCert = Join-Path $esp32GatewayDir 'server.cert.pem'
$esp32GatewayKey = Join-Path $esp32GatewayDir 'server.key.pem'
$esp32GatewayHost = [string]$cfg.esp32GatewayHost
$esp32GatewayPort = 8791
if ($cfg.esp32GatewayPort) { $esp32GatewayPort = [int]$cfg.esp32GatewayPort }
$supervisorLog = Join-Path $logDir 'supervisor.log'
$statusPort = 3084
if ($cfg.statusPort) { $statusPort = [int]$cfg.statusPort }
$statusTaskName = "$($cfg.taskName)-Status"
$statusEntry = Join-Path $scriptDir 'status\server.mjs'
$statusUiUrl = "http://127.0.0.1:$statusPort/"

$voiceGatewayEnabled = $false
if ($cfg.PSObject.Properties.Name -contains 'voiceGatewayEnabled') {
  $voiceGatewayEnabled = [bool]$cfg.voiceGatewayEnabled
}
$voiceGatewayDir = [string]$cfg.voiceGatewayDir
$voiceGatewayPort = 3080
if ($cfg.PSObject.Properties.Name -contains 'voiceGatewayPort') {
  $voiceGatewayPort = [int]$cfg.voiceGatewayPort
}

$esp32BridgeEnabled = $false
if ($cfg.PSObject.Properties.Name -contains 'esp32BridgeEnabled') {
  $esp32BridgeEnabled = [bool]$cfg.esp32BridgeEnabled
}
$esp32BridgePort = 8790
if ($cfg.PSObject.Properties.Name -contains 'esp32BridgePort') {
  $esp32BridgePort = [int]$cfg.esp32BridgePort
}
$esp32TunnelEnabled = $false
if ($cfg.PSObject.Properties.Name -contains 'esp32TunnelEnabled') {
  $esp32TunnelEnabled = [bool]$cfg.esp32TunnelEnabled
}
$esp32TunnelExe = ''
if ($cfg.PSObject.Properties.Name -contains 'esp32TunnelExe' -and $cfg.esp32TunnelExe) {
  $esp32TunnelExe = [string]$cfg.esp32TunnelExe
}
$esp32TunnelArgs = @()
if ($cfg.PSObject.Properties.Name -contains 'esp32TunnelArgs' -and $cfg.esp32TunnelArgs) {
  $esp32TunnelArgs = @($cfg.esp32TunnelArgs | ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
}
$esp32TunnelPublicUrl = ''
if ($cfg.PSObject.Properties.Name -contains 'esp32TunnelPublicUrl' -and $cfg.esp32TunnelPublicUrl) {
  $esp32TunnelPublicUrl = [string]$cfg.esp32TunnelPublicUrl
}
$autoStartOnLogon = $false
if ($cfg.PSObject.Properties.Name -contains 'autoStartOnLogon') {
  $autoStartOnLogon = [bool]$cfg.autoStartOnLogon
}

$profileName = 'kairos'
if ($cfg.PSObject.Properties.Name -contains 'profileName' -and $cfg.profileName) {
  $profileName = [string]$cfg.profileName
}
$memoRsiEnabled = $false
if ($cfg.PSObject.Properties.Name -contains 'memoRsiEnabled') {
  $memoRsiEnabled = [bool]$cfg.memoRsiEnabled
}
$memoRsiPort = 8795
if ($cfg.PSObject.Properties.Name -contains 'memoRsiPort' -and $cfg.memoRsiPort) {
  $memoRsiPort = [int]$cfg.memoRsiPort
}
$memoRsiPython = Join-Path $repoDir 'services\memo-rsi-service\.venv\Scripts\python.exe'
if ($cfg.PSObject.Properties.Name -contains 'memoRsiPython' -and $cfg.memoRsiPython) {
  $memoRsiPython = [string]$cfg.memoRsiPython
}
$feishuBridgeEnabled = $false
if ($cfg.PSObject.Properties.Name -contains 'feishuBridgeEnabled') {
  $feishuBridgeEnabled = [bool]$cfg.feishuBridgeEnabled
} else {
  $legacyAllowed = @()
  if ($cfg.PSObject.Properties.Name -contains 'feishuAllowedChats') {
    $legacyAllowed = @($cfg.feishuAllowedChats | ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  }
  if ($legacyAllowed.Count -gt 0 -or -not [string]::IsNullOrWhiteSpace([string]$cfg.feishuChatId)) {
    $feishuBridgeEnabled = $true
  }
}
$memoRsiOut = Join-Path $logDir 'memo-rsi.out.log'
$memoRsiErr = Join-Path $logDir 'memo-rsi.err.log'
$memoRsiPidPath = Join-Path $runDir 'memo-rsi.pid'
$memoRsiPattern = 'uvicorn.*app:app'

$serverPattern = "--profile\s+$([regex]::Escape($profileName))"
$bridgePattern = 'feishu-bridge\.mjs'
$voiceGatewayPattern = 'src[\\/]index\.mjs'
$esp32BridgePattern = 'esp32-device-gateway\.mjs'
$esp32TunnelPattern = if ($esp32TunnelExe) { [regex]::Escape([System.IO.Path]::GetFileName($esp32TunnelExe)) } else { '' }
$supervisorPattern = 'kairos\.ps1.*supervise'

function Ensure-Dirs {
  foreach ($dir in @($dataDir, $runDir, $logDir, $configDir, (Join-Path $dataDir 'kairos-inbox'), (Join-Path $dataDir 'work'), (Join-Path $dataDir 'tts'))) {
    if (-not (Test-Path -LiteralPath $dir)) {
      New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
  }
}

function Append-Log([string]$message) {
  Ensure-Dirs
  $line = '{0} [supervisor] {1}' -f (Get-Date).ToString('o'), $message
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::AppendAllText($supervisorLog, $line + [Environment]::NewLine, $encoding)
}

function Rotate-Log([string]$path) {
  if (Test-Path -LiteralPath $path) {
    $item = Get-Item -LiteralPath $path
    if ($item.Length -gt 5MB) {
      $old = "$path.1"
      Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue
      Move-Item -LiteralPath $path -Destination $old -Force
    }
  }
}

function Write-State {
  param(
    [string]$Status,
    [int]$ServerPid = 0,
    [int]$BridgePid = 0,
    [string]$LastError = $null,
    [int]$SupervisorPid = $PID
  )
  Ensure-Dirs
  $data = [ordered]@{
    status       = $Status
    supervisorPid = $SupervisorPid
    serverPid    = $ServerPid
    bridgePid    = $BridgePid
    startedAt    = $script:StartedAt
    updatedAt    = (Get-Date).ToString('o')
    lastError    = $LastError
  }
  $json = $data | ConvertTo-Json -Depth 4
  $tmp = "$statePath.tmp"
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($tmp, $json, $encoding)
  Move-Item -LiteralPath $tmp -Destination $statePath -Force
}

function Read-State {
  if (-not (Test-Path -LiteralPath $statePath)) { return $null }
  try {
    return Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
  } catch {
    return $null
  }
}

function Get-ProcessInfo([int]$processId) {
  if (-not $processId -or $processId -le 0) { return $null }
  return Get-CimInstance Win32_Process -Filter "ProcessId=$processId" -ErrorAction SilentlyContinue
}

function Test-ExpectedProcess([int]$processId, [string]$pattern) {
  if (-not $processId -or $processId -le 0) { return $false }
  $proc = Get-ProcessInfo $processId
  if (-not $proc) { return $false }
  if ($pattern -and ($proc.CommandLine -notmatch $pattern)) { return $false }
  return $true
}

function Stop-Tree([int]$processId, [string]$pattern) {
  if (-not $processId -or $processId -le 0) { return }
  if (-not (Test-ExpectedProcess $processId $pattern)) {
    Append-Log "skip pid $processId (missing or does not match $pattern)"
    return
  }
  Append-Log "taskkill /PID $processId /T /F"
  $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
  & $taskkill /PID $processId /T /F 2>$null | Out-Null
}

function Test-Http([string]$url) {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 2
    return ($response.StatusCode -ge 200 -and $response.StatusCode -lt 300)
  } catch {
    return $false
  }
}

function Test-TcpPort([int]$port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $task = $client.ConnectAsync('127.0.0.1', $port)
    if (-not $task.Wait(2000)) { return $false }
    return $client.Connected
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

function Test-ServerReady {
  # DSH 的 HTTP 层需要 token；进程就绪以本机端口是否监听为准，面板 API 由 status 额外验证。

  return (Test-TcpPort ([int]$cfg.serverPort))
}

function Test-BridgeReady {
  if (-not $feishuBridgeEnabled) { return $true }
  return Test-Http ("http://127.0.0.1:{0}/health" -f [int]$cfg.bridgePort)
}

function Test-VoiceGatewayReady {
  return (Test-TcpPort $voiceGatewayPort)
}

function Test-Esp32BridgeReady {
  return (Test-TcpPort $esp32BridgePort)
}

function Get-VoiceGatewayPid {
  if (-not (Test-Path -LiteralPath $voiceGatewayPidPath)) { return 0 }
  try {
    return [int](Get-Content -LiteralPath $voiceGatewayPidPath -Raw).Trim()
  } catch {
    return 0
  }
}

function Start-VoiceGatewayProcess {
  if (-not $voiceGatewayEnabled) { return $null }
  if ([string]::IsNullOrWhiteSpace($voiceGatewayDir)) {
    Append-Log 'voice gateway skipped: voiceGatewayDir is empty'
    return $null
  }
  $entry = Join-Path $voiceGatewayDir 'src\index.mjs'
  if (-not (Test-Path -LiteralPath $entry)) {
    Append-Log "voice gateway skipped: missing $entry"
    return $null
  }
  if (Test-VoiceGatewayReady) {
    Append-Log "voice gateway already listening on port $voiceGatewayPort"
    return $null
  }
  $key = $env:QWEN_API_KEY
  if (-not $key) { $key = $env:KAIROS_ASR_API_KEY }
  if (-not $key) { $key = [Environment]::GetEnvironmentVariable('QWEN_API_KEY', 'User') }
  if (-not $key) {
    $key = [Environment]::GetEnvironmentVariable('KAIROS_ASR_API_KEY', 'User')
  }
  if (-not $key) {
    Append-Log 'voice gateway skipped: no QWEN_API_KEY or KAIROS_ASR_API_KEY'
    return $null
  }
  Rotate-Log $voiceGatewayOut
  Rotate-Log $voiceGatewayErr
  $previousKey = $env:QWEN_API_KEY
  $captureLoader = ([System.Uri]::new((Join-Path $scriptDir 'duet-capture-loader.mjs'))).AbsoluteUri
  try {
    $env:QWEN_API_KEY = $key
    $process = Start-Process -FilePath $nodeExe `
      -ArgumentList @('--import', $captureLoader, 'src\index.mjs') `
      -WorkingDirectory $voiceGatewayDir `
      -WindowStyle Hidden `
      -RedirectStandardOutput $voiceGatewayOut `
      -RedirectStandardError $voiceGatewayErr `
      -PassThru
  } finally {
    if ($null -eq $previousKey) {
      Remove-Item Env:\QWEN_API_KEY -ErrorAction SilentlyContinue
    } else {
      $env:QWEN_API_KEY = $previousKey
    }
  }
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($voiceGatewayPidPath, [string]$process.Id, $encoding)
  Append-Log "voice gateway started pid=$($process.Id) port=$voiceGatewayPort"
  return $process
}

function Stop-VoiceGatewayProcess {
  $processId = Get-VoiceGatewayPid
  if ($processId -gt 0) {
    Stop-Tree $processId $voiceGatewayPattern
  }
  Remove-Item -LiteralPath $voiceGatewayPidPath -Force -ErrorAction SilentlyContinue
}

function Wait-VoiceGatewayReady([int]$seconds = 15) {
  for ($i = 0; $i -lt $seconds; $i++) {
    if (Test-VoiceGatewayReady) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Get-Esp32BridgePid {
  if (-not (Test-Path -LiteralPath $esp32BridgePidPath)) { return 0 }
  try {
    return [int](Get-Content -LiteralPath $esp32BridgePidPath -Raw).Trim()
  } catch {
    return 0
  }
}

function Start-Esp32BridgeProcess {
  if (-not $esp32BridgeEnabled) { return $null }
  if ($esp32GatewayHost) {
    if (Test-Esp32BridgeReady) { return $null }
    foreach ($path in @($esp32GatewayToken, $esp32GatewayCert, $esp32GatewayKey)) {
      if (-not (Test-Path -LiteralPath $path)) {
        Append-Log "esp32 gateway skipped: missing $path"
        return $null
      }
    }
    Rotate-Log $esp32BridgeOut
    Rotate-Log $esp32BridgeErr
    $entry = Join-Path $scriptDir 'esp32-device-gateway.mjs'
    $arguments = @(
      ('"{0}"' -f $entry),
      '--host', $esp32GatewayHost,
      '--ws-port', [string]$esp32GatewayPort,
      '--port', [string]$esp32BridgePort,
      '--data-dir', ('"{0}"' -f $dataDir),
      '--token-file', ('"{0}"' -f $esp32GatewayToken),
      '--tls-cert-file', ('"{0}"' -f $esp32GatewayCert),
      '--tls-key-file', ('"{0}"' -f $esp32GatewayKey),
      '--utterance-url', ('http://127.0.0.1:{0}/kairos/api/esp32/utterance' -f $cfg.serverPort),
      '--barge-in-url', ('http://127.0.0.1:{0}/kairos/api/esp32/barge-in' -f $cfg.serverPort)
    )
    if ($memoRsiEnabled) {
      $arguments += @('--memo-rsi-url', ('http://127.0.0.1:{0}' -f $memoRsiPort))
    }
    if ($configDir) {
      $arguments += @('--prompts-dir', ('"{0}"' -f (Join-Path $configDir 'prompts')))
    }
    if ($cfg.PSObject.Properties.Name -contains 'esp32OmniModel' -and $cfg.esp32OmniModel) {
      $arguments += @('--omni-model', ('"{0}"' -f [string]$cfg.esp32OmniModel))
      if ($cfg.PSObject.Properties.Name -contains 'esp32OmniVoice' -and $cfg.esp32OmniVoice) {
        $arguments += @('--omni-voice', ('"{0}"' -f [string]$cfg.esp32OmniVoice))
      }
    }
    $ttsBackend = [string]$cfg.esp32TtsBackend
    if ($ttsBackend) {
      $arguments += @('--tts-backend', ('"{0}"' -f $ttsBackend))
    }
    if ($ttsBackend -eq 'qwen') {
      if ($cfg.esp32QwenTtsRegion) {
        $arguments += @('--qwen-tts-region', ('"{0}"' -f $cfg.esp32QwenTtsRegion))
      }
      if ($cfg.esp32QwenTtsVoice) {
        $arguments += @('--qwen-tts-voice', ('"{0}"' -f $cfg.esp32QwenTtsVoice))
      }
    }
    $launch = @{
      FilePath = $nodeExe
      ArgumentList = $arguments
      WorkingDirectory = $repoDir
      WindowStyle = 'Hidden'
      RedirectStandardOutput = $esp32BridgeOut
      RedirectStandardError = $esp32BridgeErr
      PassThru = $true
    }
    $envNames = @('KAIROS_TTS_API_KEY', 'KAIROS_VLM_API_KEY', 'QWEN_API_KEY', 'DASHSCOPE_API_KEY')
    $prevEnv = @{}
    foreach ($name in $envNames) {
      $prevEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
      if (-not $prevEnv[$name]) {
        $userVal = [Environment]::GetEnvironmentVariable($name, 'User')
        if ($userVal) { Set-Item -Path "Env:$name" -Value $userVal }
      }
    }
    try {
      $process = Start-Process @launch
    } finally {
      foreach ($name in $envNames) {
        if ($null -eq $prevEnv[$name]) {
          Remove-Item "Env:$name" -ErrorAction SilentlyContinue
        } else {
          Set-Item -Path "Env:$name" -Value $prevEnv[$name]
        }
      }
    }
    [System.IO.File]::WriteAllText($esp32BridgePidPath, [string]$process.Id, [Text.UTF8Encoding]::new($false))
    Append-Log "esp32 gateway started pid=$($process.Id) host=$esp32GatewayHost port=$esp32GatewayPort"
    return $process
  }
  Append-Log 'esp32 gateway skipped: esp32GatewayHost is empty'
  return $null
}

function Stop-Esp32BridgeProcess {
  $processId = Get-Esp32BridgePid
  if ($processId -gt 0) {
    Stop-Tree $processId $esp32BridgePattern
  }
  Remove-Item -LiteralPath $esp32BridgePidPath -Force -ErrorAction SilentlyContinue
}

function Wait-Esp32BridgeReady([int]$seconds = 20) {
  for ($i = 0; $i -lt $seconds; $i++) {
    if (Test-Esp32BridgeReady) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Get-Esp32TunnelPid {
  if (-not (Test-Path -LiteralPath $esp32TunnelPidPath)) { return 0 }
  try {
    return [int](Get-Content -LiteralPath $esp32TunnelPidPath -Raw).Trim()
  } catch {
    return 0
  }
}

function Test-Esp32TunnelReady {
  if (-not $esp32TunnelEnabled) { return $false }
  $pidValue = Get-Esp32TunnelPid
  return (Test-ExpectedProcess $pidValue $esp32TunnelPattern)
}

function Start-Esp32TunnelProcess {
  if (-not $esp32TunnelEnabled) { return $null }
  if ([string]::IsNullOrWhiteSpace($esp32TunnelExe) -or -not (Test-Path -LiteralPath $esp32TunnelExe)) {
    Append-Log "esp32 tunnel skipped: missing esp32TunnelExe ($esp32TunnelExe)"
    return $null
  }
  if (Test-Esp32TunnelReady) {
    Append-Log 'esp32 tunnel already running'
    return $null
  }
  Rotate-Log $esp32TunnelOut
  Rotate-Log $esp32TunnelErr
  $formattedArgs = @($esp32TunnelArgs | ForEach-Object {
    if ($_ -match '\s') { '"{0}"' -f $_ } else { $_ }
  })
  $launch = @{
    FilePath = $esp32TunnelExe
    WorkingDirectory = (Split-Path -Parent $esp32TunnelExe)
    WindowStyle = 'Hidden'
    RedirectStandardOutput = $esp32TunnelOut
    RedirectStandardError = $esp32TunnelErr
    PassThru = $true
  }
  if ($formattedArgs.Count -gt 0) {
    $launch.ArgumentList = $formattedArgs
  }
  $process = Start-Process @launch
  [System.IO.File]::WriteAllText($esp32TunnelPidPath, [string]$process.Id, [Text.UTF8Encoding]::new($false))
  Append-Log "esp32 tunnel started pid=$($process.Id) exe=$esp32TunnelExe"
  return $process
}

function Stop-Esp32TunnelProcess {
  $processId = Get-Esp32TunnelPid
  if ($processId -gt 0) {
    Stop-Tree $processId $esp32TunnelPattern
  }
  Remove-Item -LiteralPath $esp32TunnelPidPath -Force -ErrorAction SilentlyContinue
}

function Test-MemoRsiReady {
  if (-not $memoRsiEnabled) { return $true }
  return Test-Http ("http://127.0.0.1:{0}/health" -f $memoRsiPort)
}

function Get-MemoRsiPid {
  if (-not (Test-Path -LiteralPath $memoRsiPidPath)) { return 0 }
  try { return [int](Get-Content -LiteralPath $memoRsiPidPath -Raw).Trim() } catch { return 0 }
}

function Start-MemoRsiProcess {
  if (-not $memoRsiEnabled) { return $null }
  if (Test-MemoRsiReady) {
    Append-Log "memo-rsi sidecar already healthy on port $memoRsiPort"
    return $null
  }
  if (-not (Test-Path -LiteralPath $memoRsiPython)) {
    Append-Log "memo-rsi python not found: $memoRsiPython"
    return $null
  }
  Rotate-Log $memoRsiOut
  Rotate-Log $memoRsiErr
  $serviceDir = Join-Path $repoDir 'services\memo-rsi-service'
  $prevDir = $env:MEMO_RSI_DATA_DIR
  $prevPort = $env:MEMO_RSI_PORT
  $prevPromptsDir = $env:MEMO_RSI_PROMPTS_DIR
  $secretNames = @(
    'MEMO_RSI_API_KEY', 'KAIROS_VLM_API_KEY', 'QWEN_API_KEY', 'DASHSCOPE_API_KEY', 'OPENAI_API_KEY',
    'MEMO_RSI_LLM_BASE_URL', 'MEMO_RSI_LLM_MODEL', 'MEMO_RSI_GATE_MODEL', 'MEMO_RSI_EMBED_MODEL', 'MEMO_RSI_BACKEND'
  )
  $previousSecrets = @{}
  foreach ($name in $secretNames) {
    $previousSecrets[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
    if (-not $previousSecrets[$name]) {
      $userValue = [Environment]::GetEnvironmentVariable($name, 'User')
      if ($userValue) { Set-Item -Path "Env:$name" -Value $userValue }
    }
  }
  try {
    # Only the explicitly selected OpenAI service needs an OpenAI credential.
    if (([string]$env:MEMO_RSI_LLM_BASE_URL).Trim() -notmatch '^https://api\.openai\.com(?::443)?(?:/|$)') {
      Remove-Item Env:\OPENAI_API_KEY -ErrorAction SilentlyContinue
    }
    $env:MEMO_RSI_DATA_DIR = (Join-Path $dataDir 'memo-rsi')
    $env:MEMO_RSI_PORT = [string]$memoRsiPort
    if ($configDir) {
      $env:MEMO_RSI_PROMPTS_DIR = (Join-Path $configDir 'prompts')
    }
    $process = Start-Process -FilePath $memoRsiPython `
      -ArgumentList @('-m', 'uvicorn', 'app:app', '--host', '127.0.0.1', '--port', [string]$memoRsiPort) `
      -WorkingDirectory $serviceDir `
      -WindowStyle Hidden `
      -RedirectStandardOutput $memoRsiOut `
      -RedirectStandardError $memoRsiErr `
      -PassThru
    Set-Content -LiteralPath $memoRsiPidPath -Value ([string]$process.Id) -Encoding ascii
    Append-Log "memo-rsi started pid=$($process.Id) port=$memoRsiPort"
    return $process
  } finally {
    if ($null -eq $prevDir) { Remove-Item Env:\MEMO_RSI_DATA_DIR -ErrorAction SilentlyContinue } else { $env:MEMO_RSI_DATA_DIR = $prevDir }
    if ($null -eq $prevPort) { Remove-Item Env:\MEMO_RSI_PORT -ErrorAction SilentlyContinue } else { $env:MEMO_RSI_PORT = $prevPort }
    if ($null -eq $prevPromptsDir) { Remove-Item Env:\MEMO_RSI_PROMPTS_DIR -ErrorAction SilentlyContinue } else { $env:MEMO_RSI_PROMPTS_DIR = $prevPromptsDir }
    foreach ($name in $secretNames) {
      if ($null -eq $previousSecrets[$name]) {
        Remove-Item "Env:$name" -ErrorAction SilentlyContinue
      } else {
        Set-Item -Path "Env:$name" -Value $previousSecrets[$name]
      }
    }
  }
}

function Stop-MemoRsiProcess {
  $pidValue = Get-MemoRsiPid
  if ($pidValue -gt 0) { Stop-Tree $pidValue $memoRsiPattern }
  Remove-Item -LiteralPath $memoRsiPidPath -Force -ErrorAction SilentlyContinue
}

function Wait-MemoRsiReady([int]$seconds = 20) {
  for ($i = 0; $i -lt $seconds; $i++) {
    if (Test-MemoRsiReady) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Wait-Ready([scriptblock]$check, [int]$seconds, $process) {
  for ($i = 0; $i -lt $seconds; $i++) {
    if ($process -and $process.HasExited) { return $false }
    if (& $check) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Start-ServerProcess {
  Rotate-Log $serverOut
  Rotate-Log $serverErr
  if ([string]::IsNullOrWhiteSpace($dshExe) -or -not (Test-Path -LiteralPath $dshExe)) {
    throw "DSH executable not found ($dshExe). Configure dshExe in scripts/kairos.config.json or run kairos.cmd init."
  }
  if ([string]::IsNullOrWhiteSpace($dshCli)) {
    throw "DSH CLI entry not found ($dshCli). Configure dshCli in scripts/kairos.config.json or run kairos.cmd init."
  }
  $arguments = @(
    '--expose-internals',
    $dshCli,
    '--profile', $profileName,
    '--no-open'
  )
  $workingDirectory = $env:SystemDrive + '\'
  # DSH 的 CLI 入口依赖 ELECTRON_RUN_AS_NODE=1；计划任务不会继承当前会话的环境。
  # 不设置时 Electron 会按桌面应用启动，误加载 desktop profile 并写入它自己的 cache。
  $previousRunAsNode = $env:ELECTRON_RUN_AS_NODE
  $previousPath = $env:PATH
  $previousDataDir = $env:KAIROS_DATA_DIR
  $previousConfigDir = $env:KAIROS_CONFIG_DIR
  $previousStatusPort = $env:KAIROS_STATUS_PORT
  $previousBridgePort = $env:KAIROS_BRIDGE_PORT
  $previousEsp32BridgePort = $env:KAIROS_ESP32_BRIDGE_PORT
  $secretNames = @('KAIROS_VLM_API_KEY', 'KAIROS_ASR_API_KEY', 'KAIROS_TTS_API_KEY', 'DASHSCOPE_API_KEY',
    'DEEPSEEK_API_KEY', 'KAIROS_DEVICE_GATEWAY_TOKEN', 'KAIROS_FEISHU_SEND_TOKEN')
  $previousSecrets = @{}
  foreach ($name in $secretNames) {
    $previousSecrets[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
    if (-not $previousSecrets[$name]) {
      $userValue = [Environment]::GetEnvironmentVariable($name, 'User')
      if ($userValue) { Set-Item -Path "Env:$name" -Value $userValue }
    }
  }
  $gitUsrBin = $null
  $gitCmd = Get-Command git -ErrorAction SilentlyContinue
  if ($gitCmd -and $gitCmd.Source) {
    $gitRoot = Split-Path -Parent (Split-Path -Parent $gitCmd.Source)
    $candidateUsrBin = Join-Path $gitRoot 'usr\bin'
    if (Test-Path -LiteralPath $candidateUsrBin) { $gitUsrBin = $candidateUsrBin }
  }
  try {
    if ($esp32GatewayHost -and (Test-Path -LiteralPath $esp32GatewayToken)) {
      $env:KAIROS_DEVICE_GATEWAY_TOKEN = (Get-Content -LiteralPath $esp32GatewayToken -Raw).Trim()
    }
    $env:ELECTRON_RUN_AS_NODE = '1'
    $env:KAIROS_DATA_DIR = $dataDir
    $env:KAIROS_CONFIG_DIR = $configDir
    $env:KAIROS_STATUS_PORT = [string]$statusPort
    $env:KAIROS_BRIDGE_PORT = [string]$cfg.bridgePort
    $env:KAIROS_ESP32_BRIDGE_PORT = [string]$esp32BridgePort
    if ($gitUsrBin -and (Test-Path -LiteralPath $gitUsrBin)) {
      $env:PATH = $gitUsrBin + ';' + $env:PATH
    }
    $process = Start-Process -FilePath $dshExe `
      -ArgumentList $arguments `
      -WorkingDirectory $workingDirectory `
      -WindowStyle Hidden `
      -RedirectStandardOutput $serverOut `
      -RedirectStandardError $serverErr `
      -PassThru
  } finally {
    if ($null -eq $previousRunAsNode) {
      Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    } else {
      $env:ELECTRON_RUN_AS_NODE = $previousRunAsNode
    }
    $env:PATH = $previousPath
    if ($null -eq $previousDataDir) {
      Remove-Item Env:\KAIROS_DATA_DIR -ErrorAction SilentlyContinue
    } else {
      $env:KAIROS_DATA_DIR = $previousDataDir
    }
    if ($null -eq $previousConfigDir) {
      Remove-Item Env:\KAIROS_CONFIG_DIR -ErrorAction SilentlyContinue
    } else {
      $env:KAIROS_CONFIG_DIR = $previousConfigDir
    }
    if ($null -eq $previousStatusPort) {
      Remove-Item Env:\KAIROS_STATUS_PORT -ErrorAction SilentlyContinue
    } else {
      $env:KAIROS_STATUS_PORT = $previousStatusPort
    }
    if ($null -eq $previousBridgePort) {
      Remove-Item Env:\KAIROS_BRIDGE_PORT -ErrorAction SilentlyContinue
    } else {
      $env:KAIROS_BRIDGE_PORT = $previousBridgePort
    }
    if ($null -eq $previousEsp32BridgePort) {
      Remove-Item Env:\KAIROS_ESP32_BRIDGE_PORT -ErrorAction SilentlyContinue
    } else {
      $env:KAIROS_ESP32_BRIDGE_PORT = $previousEsp32BridgePort
    }
    foreach ($name in $secretNames) {
      $old = $previousSecrets[$name]
      if ($null -eq $old) {
        Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue
      } else {
        Set-Item -Path "Env:$name" -Value $old
      }
    }
  }
  Append-Log "server started pid=$($process.Id)"
  return $process
}

function Start-BridgeProcess {
  if (-not $feishuBridgeEnabled) {
    Append-Log 'feishu bridge skipped: feishuBridgeEnabled is false'
    return $null
  }
  Rotate-Log $bridgeOut
  Rotate-Log $bridgeErr
  $allowedChats = @()
  if ($cfg.PSObject.Properties.Name -contains 'feishuAllowedChats') {
    $allowedChats = @($cfg.feishuAllowedChats | ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  }
  if ($allowedChats.Count -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$cfg.feishuChatId)) {
    $allowedChats = @([string]$cfg.feishuChatId)
  }
  if ($allowedChats.Count -eq 0) {
    Append-Log 'feishu bridge skipped: no feishuChatId or feishuAllowedChats configured'
    return $null
  }
  $arguments = @(
    (Join-Path $repoDir 'scripts\feishu-bridge.mjs'),
    '--inbox', (Join-Path $dataDir 'kairos-inbox'),
    '--chats', ($allowedChats -join ','),
    '--send-port', [string]$cfg.bridgePort,
    '--files-root', (Join-Path $dataDir 'work')
  )
  $previousToken = $env:KAIROS_FEISHU_SEND_TOKEN
  try {
    if (-not $previousToken) {
      $env:KAIROS_FEISHU_SEND_TOKEN = [Environment]::GetEnvironmentVariable('KAIROS_FEISHU_SEND_TOKEN', 'User')
    }
    if (-not $env:KAIROS_FEISHU_SEND_TOKEN) { throw 'Missing KAIROS_FEISHU_SEND_TOKEN' }
    $process = Start-Process -FilePath $nodeExe `
      -ArgumentList $arguments `
      -WorkingDirectory $repoDir `
      -WindowStyle Hidden `
      -RedirectStandardOutput $bridgeOut `
      -RedirectStandardError $bridgeErr `
      -PassThru
  } finally {
    $env:KAIROS_FEISHU_SEND_TOKEN = $previousToken
  }
  Append-Log "bridge started pid=$($process.Id)"
  return $process
}

function Get-ServerUrl([switch]$IncludeToken) {
  if (-not (Test-Path -LiteralPath $serverOut)) { return $null }
  $match = Select-String -LiteralPath $serverOut -Pattern 'http://127\.0\.0\.1:\d+/\?token=\S+' -ErrorAction SilentlyContinue | Select-Object -Last 1
  if ($match) {
    $url = $match.Matches[0].Value
    if ($IncludeToken) { return $url }
    return ($url -split '\?', 2)[0]
  }
  return $null
}

function Get-LogTail([string]$path, [int]$count = 12) {
  if (-not (Test-Path -LiteralPath $path)) { return @() }
  return @(Get-Content -LiteralPath $path -Tail $count -ErrorAction SilentlyContinue | ForEach-Object {
    $line = $_ -replace '(Bearer\s+)[^\s"'',]+', '$1[redacted]'
    $line -replace '((?:token|secret|api[-_]?key|password|login)["'']?\s*[:=]\s*["'']?)[^\s"'',&]+', '$1[redacted]'
  })
}

function Get-Task {
  return Get-ScheduledTask -TaskName ([string]$cfg.taskName) -ErrorAction SilentlyContinue
}

function Get-TaskInfo {
  return Get-ScheduledTaskInfo -TaskName ([string]$cfg.taskName) -ErrorAction SilentlyContinue
}

function Install-Task {
  $task = Get-Task
  if ($task -and $task.State -eq 'Running') {
    throw "Task $($cfg.taskName) is running. Stop it before reinstalling."
  }
  $scriptPath = Join-Path $scriptDir 'kairos.ps1'
  $argument = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Action supervise -ConfigPath "{1}"' -f $scriptPath, $configPath
  $action = New-ScheduledTaskAction -Execute $powershellExe -Argument $argument -WorkingDirectory $repoDir
  $principal = New-ScheduledTaskPrincipal -UserId ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME) -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew `
    -RestartCount 0
  $registerArgs = @{
    TaskName = ([string]$cfg.taskName)
    Action = $action
    Principal = $principal
    Settings = $settings
    Description = 'Kairos background supervisor (manual start/stop).'
    Force = $true
  }
  if ($autoStartOnLogon) {
    $registerArgs.Trigger = (New-ScheduledTaskTrigger -AtLogOn -User ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME))
  }
  Register-ScheduledTask @registerArgs | Out-Null
  Write-Host "Installed scheduled task: $($cfg.taskName)"
  if ($autoStartOnLogon) {
    Write-Host "Auto-start trigger: AtLogOn ($($env:USERDOMAIN)\$($env:USERNAME)). Start now with: kairos.cmd start"
  } else {
    Write-Host "No trigger is configured. Start it with: kairos.cmd start"
  }
}

function Uninstall-Task {
  Stop-Kairos
  $statusTask = Get-StatusTask
  Stop-StatusUi
  if ($statusTask) {
    Unregister-ScheduledTask -InputObject $statusTask -Confirm:$false
  }
  $task = Get-Task
  if ($task) {
    Unregister-ScheduledTask -TaskName ([string]$cfg.taskName) -Confirm:$false
    Write-Host "Removed scheduled task: $($cfg.taskName)"
  } else {
    Write-Host "Scheduled task not found: $($cfg.taskName)"
  }
}

function Start-Kairos {
  $task = Get-Task
  if (-not $task) {
    throw "Scheduled task not installed. Run: kairos.cmd install"
  }
  $state = Read-State
  if ($state -and (Test-ExpectedProcess ([int]$state.serverPid) $serverPattern)) {
    Write-Host "Kairos server is already running (pid $($state.serverPid))."
    if ($voiceGatewayEnabled -and -not (Test-VoiceGatewayReady)) {
      $gateway = Start-VoiceGatewayProcess
      if ($gateway -and (Wait-VoiceGatewayReady 10)) { Write-Host "Voice gateway is running." }
    }
    if ($esp32BridgeEnabled -and -not (Test-Esp32BridgeReady)) {
      $espBridge = Start-Esp32BridgeProcess
      if ($espBridge -and (Wait-Esp32BridgeReady 10)) { Write-Host "ESP32 bridge is running." }
    }
    if ($esp32TunnelEnabled -and -not (Test-Esp32TunnelReady)) {
      $espTunnel = Start-Esp32TunnelProcess
      if ($espTunnel -and (Test-Esp32TunnelReady)) { Write-Host "ESP32 tunnel is running." }
    }
    return
  }
  if ($state -and (Test-ExpectedProcess ([int]$state.bridgePid) $bridgePattern)) {
    Write-Host "Kairos bridge is already running (pid $($state.bridgePid))."
    return
  }
  if (Test-ServerReady) {
    throw "Port $($cfg.serverPort) already answers /kairos/api/overview. Stop the current Kairos session job first."
  }
  if (Test-Path -LiteralPath $lockPath) {
    Remove-Item -LiteralPath $lockPath -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $stopPath) {
    Remove-Item -LiteralPath $stopPath -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue
  Write-Host "Starting scheduled task: $($cfg.taskName)"
  Start-ScheduledTask -TaskName ([string]$cfg.taskName)
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 1
    $current = Read-State
    if ($current -and $current.status -eq 'running' -and (Test-ServerReady)) {
      $url = Get-ServerUrl
      Write-Host "Kairos is running."
      if ($url) { Write-Host "URL: $url (use status-ui for sign-in)" }
      if ($feishuBridgeEnabled) {
        Write-Host "Bridge: http://127.0.0.1:$($cfg.bridgePort)/health ($(if (Test-BridgeReady) { 'ready' } else { 'starting' }))"
      } else {
        Write-Host "Bridge: disabled"
      }
      if ($memoRsiEnabled) {
        $memoReady = Test-MemoRsiReady
        if (-not $memoReady) { $memoReady = Wait-MemoRsiReady 10 }
        Write-Host "Memo-RSI: http://127.0.0.1:$memoRsiPort ($(if ($memoReady) { 'ready' } else { 'unavailable' }))"
      }
      if ($voiceGatewayEnabled) {
        $voiceReady = Test-VoiceGatewayReady
        if (-not $voiceReady) { $voiceReady = Wait-VoiceGatewayReady 10 }
        Write-Host "Voice gateway: http://127.0.0.1:$voiceGatewayPort ($(if ($voiceReady) { 'ready' } else { 'unavailable' }))"
      }
      if ($esp32BridgeEnabled) {
        $espReady = Test-Esp32BridgeReady
        if (-not $espReady) { $espReady = Wait-Esp32BridgeReady 10 }
        Write-Host "ESP32 bridge: http://127.0.0.1:$esp32BridgePort ($(if ($espReady) { 'ready' } else { 'unavailable' }))"
      }
      if ($esp32TunnelEnabled) {
        $tunnelReady = Test-Esp32TunnelReady
        $tunnelTarget = if ($esp32TunnelPublicUrl) { $esp32TunnelPublicUrl } else { "local :$esp32GatewayPort" }
        Write-Host "ESP32 tunnel: $tunnelTarget ($(if ($tunnelReady) { 'ready' } else { 'unavailable' }))"
      }
      return
    }
    if ($current -and $current.status -eq 'error') {
      $tail = (Get-LogTail $serverErr 8) -join [Environment]::NewLine
      throw "Kairos failed to start: $($current.lastError)`n$tail"
    }
  }
  throw "Timed out waiting for Kairos to become ready. Check: kairos.cmd status"
}

function Stop-Kairos {
  Ensure-Dirs
  $state = Read-State
  $task = Get-Task
  if ($task -and $task.State -eq 'Running') {
    $stamp = (Get-Date).ToString('o')
    [System.IO.File]::WriteAllText($stopPath, $stamp, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "Requested graceful stop; waiting for supervisor..."
    for ($i = 0; $i -lt 15; $i++) {
      Start-Sleep -Seconds 1
      $current = Read-State
      if ($current -and $current.status -eq 'stopped') { break }
      $task = Get-Task
      if (-not $task -or $task.State -ne 'Running') { break }
    }
  }
  $task = Get-Task
  if ($task -and $task.State -eq 'Running') {
    Write-Host "Supervisor did not exit; ending scheduled task."
    Stop-ScheduledTask -TaskName ([string]$cfg.taskName) -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }
  $state = Read-State
  if ($state) {
    Stop-Tree ([int]$state.bridgePid) $bridgePattern
    Stop-Tree ([int]$state.serverPid) $serverPattern
  }
  Stop-VoiceGatewayProcess
  Stop-Esp32TunnelProcess
  Stop-Esp32BridgeProcess
  Stop-MemoRsiProcess
  Remove-Item -LiteralPath $stopPath -Force -ErrorAction SilentlyContinue
  Write-State -Status 'stopped' -ServerPid 0 -BridgePid 0 -LastError $null -SupervisorPid 0
  Write-Host "Kairos stopped."
}

function Get-KairosStatus {
  $task = Get-Task
  $state = Read-State
  $serverPid = [int]$state.serverPid
  $bridgePid = [int]$state.bridgePid
  $voicePid = Get-VoiceGatewayPid
  $esp32Pid = Get-Esp32BridgePid
  $tunnelPid = Get-Esp32TunnelPid
  $serverAlive = Test-ExpectedProcess $serverPid $serverPattern
  $bridgeAlive = Test-ExpectedProcess $bridgePid $bridgePattern
  $supervisorAlive = Test-ExpectedProcess ([int]$state.supervisorPid) $supervisorPattern
  $serverReady = Test-ServerReady
  $taskRunning = $task -and $task.State -eq 'Running'
  $managed = $taskRunning -or $serverAlive -or $bridgeAlive
  $supervisorState = if ($state) { [string]$state.status } else { 'unknown' }
  if (-not $taskRunning -and -not $supervisorAlive -and ($serverAlive -or $bridgeAlive)) {
    $supervisorState = 'orphaned'
  }
  return [ordered]@{
    profile = $profileName
    supervisor = [ordered]@{
      status = $supervisorState
      pid = [int]$state.supervisorPid
      scheduledTask = [string]$cfg.taskName
      taskState = $(if ($task) { [string]$task.State } else { 'NotInstalled' })
    }
    services = [ordered]@{
      server = @{ enabled = $true; ready = $serverReady; alive = $serverAlive; pid = $serverPid; port = [int]$cfg.serverPort }
      feishu = @{ enabled = $feishuBridgeEnabled; ready = $(if ($feishuBridgeEnabled) { Test-BridgeReady } else { $false }); alive = $bridgeAlive; pid = $bridgePid; port = [int]$cfg.bridgePort }
      voice = @{ enabled = $voiceGatewayEnabled; ready = (Test-VoiceGatewayReady); alive = (Test-ExpectedProcess $voicePid $voiceGatewayPattern); pid = $voicePid; port = $voiceGatewayPort }
      esp32 = @{ enabled = $esp32BridgeEnabled; ready = (Test-Esp32BridgeReady); alive = (Test-ExpectedProcess $esp32Pid $esp32BridgePattern); pid = $esp32Pid; port = $esp32BridgePort }
      tunnel = @{ enabled = $esp32TunnelEnabled; ready = (Test-Esp32TunnelReady); alive = (Test-ExpectedProcess $tunnelPid $esp32TunnelPattern); pid = $tunnelPid; publicUrl = $esp32TunnelPublicUrl }
      memoRsi = @{ enabled = $memoRsiEnabled; ready = (Test-MemoRsiReady); alive = (Test-ExpectedProcess (Get-MemoRsiPid) $memoRsiPattern); pid = (Get-MemoRsiPid); port = $memoRsiPort }
    }
    canStart = [bool]($task -and -not $managed -and -not $serverReady)
    canStop = [bool]$managed
    canOpenKairos = [bool]($serverReady -and $serverAlive -and (Get-ServerUrl))
  }
}

function Show-Status {
  $status = Get-KairosStatus
  $state = Read-State
  $services = $status.services
  Write-Host "Kairos status"
  Write-Host "  profile:       $profileName (independent)"
  Write-Host "  dataDir:       $dataDir"
  Write-Host "  configDir:     $configDir"
  Write-Host "  stateDir:      $stateDir"
  Write-Host "  scheduledTask: $($cfg.taskName)"
  if ($status.supervisor.taskState -ne 'NotInstalled') {
    $info = Get-TaskInfo
    Write-Host "  taskState:     $($status.supervisor.taskState)"
    if ($info) {
      Write-Host "  lastRun:       $($info.LastRunTime)"
      Write-Host "  lastResult:    $($info.LastTaskResult)"
    }
  } else {
    Write-Host "  taskState:     not installed (run: kairos.cmd install)"
  }
  if ($state) {
    Write-Host "  supervisor:    $($status.supervisor.status) (pid $($state.supervisorPid))"
    Write-Host "  serverPid:     $($services.server.pid) (alive: $($services.server.alive))"
    Write-Host "  bridgePid:     $($services.feishu.pid) (alive: $($services.feishu.alive))"
    if ($state.lastError) { Write-Host "  lastError:     $($state.lastError)" }
  } else {
    Write-Host "  supervisor:    no state file"
  }
  Write-Host "  serverReady:   $($services.server.ready)"
  Write-Host "  bridgeReady:   $(if ($services.feishu.enabled) { $services.feishu.ready } else { 'disabled' })"
  Write-Host "  memoRsi:       $(if (-not $services.memoRsi.enabled) { 'disabled' } elseif ($services.memoRsi.ready) { 'ready' } else { 'unavailable' }) (port $memoRsiPort, pid $($services.memoRsi.pid), alive $($services.memoRsi.alive))"
  Write-Host "  voiceGateway:  $(if (-not $services.voice.enabled) { 'disabled' } elseif ($services.voice.ready) { 'ready' } else { 'unavailable' }) (port $voiceGatewayPort, pid $($services.voice.pid), alive $($services.voice.alive))"
  Write-Host "  esp32Bridge:  $(if (-not $services.esp32.enabled) { 'disabled' } elseif ($services.esp32.ready) { 'ready' } else { 'unavailable' }) (port $esp32BridgePort, pid $($services.esp32.pid), alive $($services.esp32.alive))"
  Write-Host "  esp32Tunnel:  $(if (-not $services.tunnel.enabled) { 'disabled' } elseif ($services.tunnel.ready) { 'ready' } else { 'unavailable' }) (pid $($services.tunnel.pid), alive $($services.tunnel.alive)$(if ($esp32TunnelPublicUrl) { ", url $esp32TunnelPublicUrl" }))"
  Write-Host "  statusUi:     $(if (Test-StatusUi) { 'ready' } else { 'unavailable' }) (port $statusPort, task $statusTaskName)"
  $url = Get-ServerUrl
  if ($url) { Write-Host "  url:           $url (use status-ui for sign-in)" }
  Write-Host "  logs:          $logDir"
}

function Test-StatusUi {
  try {
    $health = Invoke-RestMethod -Uri ($statusUiUrl + 'health') -TimeoutSec 1
    return $health.service -eq 'kairos-status' -and $health.version -eq 1
  } catch {
    return $false
  }
}

function Get-StatusTask {
  return Get-ScheduledTask -TaskName $statusTaskName -ErrorAction SilentlyContinue
}

function Get-StatusUiProcess {
  $listener = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $statusPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $listener) { return $null }
  $process = Get-ProcessInfo $listener.OwningProcess
  $entryPattern = '(?:\s|")' + [regex]::Escape($statusEntry) + '(?:"|\s|$)'
  if ($process -and $process.ExecutablePath -ieq $nodeExe -and $process.CommandLine -match $entryPattern) {
    return $process
  }
  return $null
}

function Show-StatusUiState {
  $task = Get-StatusTask
  $process = Get-StatusUiProcess
  [pscustomobject]@{
    Url = $statusUiUrl
    Ready = Test-StatusUi
    Task = $statusTaskName
    TaskState = $(if ($task) { [string]$task.State } else { 'NotInstalled' })
    ListenerPid = $process.ProcessId
  } | Format-List
}

function Stop-StatusUi {
  $task = Get-StatusTask
  if ($task -and $task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }

  # A terminated task can leave its Node listener serving requests.
  $process = Get-StatusUiProcess
  if ($process) {
    $running = Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue
    if ($running) {
      $running | Stop-Process -ErrorAction Stop
      [void]$running.WaitForExit(5000)
    }
  }
  if (Test-StatusUi) { throw "Status UI is still responding at $statusUiUrl." }
}

function Start-StatusUi {
  if (Test-StatusUi) { return }
  $task = Get-StatusTask
  if (-not $task) {
    if (Test-TcpPort $statusPort) { throw "Status UI port $statusPort is already in use." }
    $scriptPath = Join-Path $scriptDir 'kairos.ps1'
    $argument = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Action status-serve -ConfigPath "{1}"' -f $scriptPath, $configPath
    $action = New-ScheduledTaskAction -Execute $powershellExe -Argument $argument -WorkingDirectory $scriptDir
    $principal = New-ScheduledTaskPrincipal -UserId ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME) -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet `
      -AllowStartIfOnBatteries `
      -DontStopIfGoingOnBatteries `
      -ExecutionTimeLimit ([TimeSpan]::Zero) `
      -MultipleInstances IgnoreNew `
      -RestartCount 3 `
      -RestartInterval (New-TimeSpan -Minutes 1)
    try {
      $task = Register-ScheduledTask -TaskName $statusTaskName -Action $action -Principal $principal -Settings $settings -Description 'Local Kairos status and controls.'
    } catch {
      # The CLI and the main supervisor can request the monitor at the same time.
      $task = Get-StatusTask
      if (-not $task) { throw }
    }
  }
  if ($task.State -ne 'Running') {
    if (Test-TcpPort $statusPort) { throw "Status UI port $statusPort is already in use." }
    Start-ScheduledTask -InputObject $task
  }
  for ($i = 0; $i -lt 30; $i++) {
    if (Test-StatusUi) { return }
    Start-Sleep -Milliseconds 200
  }
  throw "Kairos status UI did not start. Inspect status-ui.err.log."
}

function Invoke-StatusUi {
  Ensure-Dirs
  $outPath = Join-Path $logDir 'status-ui.out.log'
  $errPath = Join-Path $logDir 'status-ui.err.log'
  $process = Start-Process -FilePath $nodeExe `
    -ArgumentList @(('"{0}"' -f $statusEntry), ('"{0}"' -f $configPath)) `
    -WorkingDirectory $scriptDir -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput $outPath -RedirectStandardError $errPath -Wait
  exit $process.ExitCode
}

function Show-Logs {
  Write-Host "supervisor: $supervisorLog"
  Get-LogTail $supervisorLog 30 | ForEach-Object { Write-Host "  $_" }
  Write-Host "server stdout: $serverOut"
  Get-LogTail $serverOut 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "server stderr: $serverErr"
  Get-LogTail $serverErr 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "bridge stdout: $bridgeOut"
  Get-LogTail $bridgeOut 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "bridge stderr: $bridgeErr"
  Get-LogTail $bridgeErr 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "voice gateway stdout: $voiceGatewayOut"
  Get-LogTail $voiceGatewayOut 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "voice gateway stderr: $voiceGatewayErr"
  Get-LogTail $voiceGatewayErr 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "ESP32 bridge stdout: $esp32BridgeOut"
  Get-LogTail $esp32BridgeOut 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "ESP32 bridge stderr: $esp32BridgeErr"
  Get-LogTail $esp32BridgeErr 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "ESP32 tunnel stdout: $esp32TunnelOut"
  Get-LogTail $esp32TunnelOut 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "ESP32 tunnel stderr: $esp32TunnelErr"
  Get-LogTail $esp32TunnelErr 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "Memo-RSI stdout: $memoRsiOut"
  Get-LogTail $memoRsiOut 20 | ForEach-Object { Write-Host "  $_" }
  Write-Host "Memo-RSI stderr: $memoRsiErr"
  Get-LogTail $memoRsiErr 20 | ForEach-Object { Write-Host "  $_" }
}

function Invoke-Supervisor {
  Ensure-Dirs
  Remove-Item -LiteralPath $stopPath -Force -ErrorAction SilentlyContinue
  Rotate-Log $supervisorLog
  $script:StartedAt = (Get-Date).ToString('o')
  Append-Log "supervisor starting pid=$PID"
  Write-State -Status 'starting' -SupervisorPid $PID
  $server = $null
  $bridge = $null
  $voiceGateway = $null
  $esp32Bridge = $null
  $esp32Tunnel = $null
  $nextTunnelRestartAt = [DateTime]::MinValue
  $finalStatus = 'stopped'
  $lastError = $null
  try {
    try { Start-StatusUi } catch { Append-Log "status UI unavailable: $($_.Exception.Message)" }
    if (Test-ServerReady) {
      throw "Port $($cfg.serverPort) is already serving /kairos/api/overview."
    }
    if (Test-Path -LiteralPath $lockPath) {
      Remove-Item -LiteralPath $lockPath -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $upstreamLockPath) {
      Append-Log "removing stale upstream lock $upstreamLockPath"
      Remove-Item -LiteralPath $upstreamLockPath -Recurse -Force -ErrorAction SilentlyContinue
    }
    $memoRsiProc = Start-MemoRsiProcess
    if ($memoRsiProc -and -not (Wait-MemoRsiReady 20)) {
      Append-Log "memo-rsi sidecar did not become ready within 20s"
    }
    $server = Start-ServerProcess
    Write-State -Status 'starting' -ServerPid $server.Id -SupervisorPid $PID
    if (-not (Wait-Ready ${function:Test-ServerReady} 60 $server)) {
      $tail = (Get-LogTail $serverErr 12) -join [Environment]::NewLine
      throw "Server did not become ready. $tail"
    }
    $bridge = Start-BridgeProcess
    $bridgePidValue = if ($bridge) { $bridge.Id } else { 0 }
    Write-State -Status 'starting' -ServerPid $server.Id -BridgePid $bridgePidValue -SupervisorPid $PID
    if ($bridge -and -not (Wait-Ready ${function:Test-BridgeReady} 30 $bridge)) {
      $tail = (Get-LogTail $bridgeErr 12) -join [Environment]::NewLine
      throw "Bridge did not become ready. $tail"
    }
    $voiceGateway = Start-VoiceGatewayProcess
    if ($voiceGateway -and -not (Wait-VoiceGatewayReady 15)) {
      Append-Log "voice gateway did not become ready within 15s"
    }
    $voiceLabel = if ($voiceGateway) { [string]$voiceGateway.Id } else { 'external/none' }
    $esp32Bridge = Start-Esp32BridgeProcess
    if ($esp32Bridge -and -not (Wait-Esp32BridgeReady 15)) {
      Append-Log "esp32 bridge did not become ready within 15s"
    }
    $esp32Label = if ($esp32Bridge) { [string]$esp32Bridge.Id } else { 'external/none' }
    $esp32Tunnel = Start-Esp32TunnelProcess
    $tunnelLabel = if ($esp32Tunnel) { [string]$esp32Tunnel.Id } elseif ($esp32TunnelEnabled) { 'unavailable' } else { 'disabled' }
    $bridgeLabel = if ($bridge) { [string]$bridge.Id } else { 'disabled' }
    Write-State -Status 'running' -ServerPid $server.Id -BridgePid $bridgePidValue -SupervisorPid $PID
    Append-Log "ready server=$($server.Id) bridge=$bridgeLabel voice=$voiceLabel esp32=$esp32Label tunnel=$tunnelLabel"
    while ($true) {
      if (Test-Path -LiteralPath $stopPath) {
        Append-Log "stop requested"
        break
      }
      if ($server.HasExited) {
        Append-Log "server exited code=$($server.ExitCode); restarting"
        $server = Start-ServerProcess
        $bridgePidValue = if ($bridge) { $bridge.Id } else { 0 }
        Write-State -Status 'running' -ServerPid $server.Id -BridgePid $bridgePidValue -SupervisorPid $PID
        if (-not (Wait-Ready ${function:Test-ServerReady} 60 $server)) {
          throw "Server restart did not become ready."
        }
      }
      if ($feishuBridgeEnabled -and $bridge -and $bridge.HasExited) {
        Append-Log "bridge exited code=$($bridge.ExitCode); restarting"
        $bridge = Start-BridgeProcess
        $bridgePidValue = if ($bridge) { $bridge.Id } else { 0 }
        Write-State -Status 'running' -ServerPid $server.Id -BridgePid $bridgePidValue -SupervisorPid $PID
        if ($bridge -and -not (Wait-Ready ${function:Test-BridgeReady} 30 $bridge)) {
          throw "Bridge restart did not become ready."
        }
      }
      if ($voiceGateway -and $voiceGateway.HasExited) {
        Append-Log "voice gateway exited code=$($voiceGateway.ExitCode); restarting"
        $voiceGateway = Start-VoiceGatewayProcess
        if ($voiceGateway -and -not (Wait-VoiceGatewayReady 15)) {
          Append-Log "voice gateway restart did not become ready"
        }
      }
      if ($esp32BridgeEnabled -and -not (Test-Esp32BridgeReady)) {
        if (-not $esp32Bridge -or $esp32Bridge.HasExited) {
          $exitCode = if ($esp32Bridge) { $esp32Bridge.ExitCode } else { 'not-running' }
          Append-Log "esp32 bridge unavailable (exit=$exitCode); restarting"
          $esp32Bridge = Start-Esp32BridgeProcess
          if ($esp32Bridge -and -not (Wait-Esp32BridgeReady 15)) {
            Append-Log "esp32 bridge restart did not become ready"
          }
        }
      }
      if ($esp32TunnelEnabled -and -not (Test-Esp32TunnelReady)) {
        if ((Get-Date) -ge $nextTunnelRestartAt) {
          $exitCode = if ($esp32Tunnel -and $esp32Tunnel.HasExited) { $esp32Tunnel.ExitCode } else { 'not-running' }
          Append-Log "esp32 tunnel unavailable (exit=$exitCode); restarting"
          $esp32Tunnel = Start-Esp32TunnelProcess
          $nextTunnelRestartAt = (Get-Date).AddSeconds(5)
        }
      }
      Start-Sleep -Seconds 2
    }
  } catch {
    $lastError = $_.Exception.Message
    $finalStatus = 'error'
    Append-Log "error: $lastError"
  } finally {
    Stop-MemoRsiProcess
    Stop-Esp32TunnelProcess
    Stop-Esp32BridgeProcess
    Stop-VoiceGatewayProcess
    if ($bridge) { Stop-Tree $bridge.Id $bridgePattern }
    if ($server) { Stop-Tree $server.Id $serverPattern }
    Remove-Item -LiteralPath $stopPath -Force -ErrorAction SilentlyContinue
    Write-State -Status $finalStatus -ServerPid 0 -BridgePid 0 -LastError $lastError -SupervisorPid $PID
    Append-Log "supervisor stopped status=$finalStatus"
  }
}

switch ($Action) {
  'install'   { Install-Task }
  'uninstall' { Uninstall-Task }
  'start'     {
    if (-not $SkipStatusUi) {
      try { Start-StatusUi } catch { Write-Warning "Status UI unavailable. $($_.Exception.Message)" }
    }
    Start-Kairos
  }
  'stop'      { Stop-Kairos }
  'status'    { Show-Status }
  'status-json' { Get-KairosStatus | ConvertTo-Json -Depth 5 -Compress }
  'status-ui' {
    Start-StatusUi
    Start-Process $statusUiUrl
  }
  'status-start' { Start-StatusUi; Show-StatusUiState }
  'status-stop'  { Stop-StatusUi; Show-StatusUiState }
  'status-state' { Show-StatusUiState }
  'status-serve' { Invoke-StatusUi }
  'profile-url' {
    $state = Read-State
    if ((Test-ExpectedProcess ([int]$state.serverPid) $serverPattern) -and (Test-ServerReady)) { Get-ServerUrl -IncludeToken }
  }
  'logs'      { Show-Logs }
  'supervise' { Invoke-Supervisor }
}
