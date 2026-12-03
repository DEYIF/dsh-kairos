function Get-DevFeishuStatus($Process) {
  $feishuStatus = @{ enabled = [bool]$Process; ready = $false; alive = [bool]$Process; pid = [int]$Process.Id; port = 0 }
  if (!$Process) { return $feishuStatus }
  $meta = Get-Content -LiteralPath $feishuRuntimeFile -Raw | ConvertFrom-Json
  $feishuStatus.port = [int]$meta.port
  $listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $meta.port -State Listen -ErrorAction SilentlyContinue
  if ($listener.OwningProcess -notcontains $Process.Id) { return $feishuStatus }
  try {
    $health = Invoke-RestMethod "http://127.0.0.1:$($meta.port)/health" -TimeoutSec 2
    $feishuStatus.ready = $health.ok -eq $true -and $health.event -eq $true
  } catch { }
  return $feishuStatus
}

function Stop-DevFeishu($Process) {
  if ($Process -and -not $Process.HasExited) {
    & taskkill.exe /PID $Process.Id /T /F 2>$null | Out-Null
    Stop-OwnedProcess $Process
  }
}

function Start-DevFeishu {
  $cli = (Get-Command lark-cli.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (!$cli) { throw 'Install lark-cli and configure the dedicated Feishu profile.' }
  & $cli --profile $FeishuProfile config show 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Feishu CLI profile '$FeishuProfile' is unavailable." }
  if (Get-NetTCPConnection -LocalPort $FeishuPort -State Listen -ErrorAction SilentlyContinue) {
    throw "Development Feishu bridge port $FeishuPort is already in use."
  }
  Initialize-Token $feishuTokenPath
  $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
  $entry = Join-Path $PSScriptRoot 'feishu-bridge.mjs'
  $feishuBridge = Start-Process -FilePath $node -ArgumentList ('"{0}" --group-only' -f $entry) `
    -WorkingDirectory $workDir -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $runDir 'feishu.out.log') -RedirectStandardError (Join-Path $runDir 'feishu.err.log') `
    -Environment @{
      KAIROS_INBOX = Join-Path $dataDir 'kairos-inbox'
      KAIROS_FEISHU_FILES_ROOT = $workDir
      KAIROS_FEISHU_CHATS = $FeishuChat
      KAIROS_FEISHU_USERS = $null
      KAIROS_FEISHU_TYPES = 'text'
      KAIROS_FEISHU_SEND_PORT = [string]$FeishuPort
      KAIROS_FEISHU_SEND_TOKEN = [System.IO.File]::ReadAllText($feishuTokenPath).Trim()
      KAIROS_FEISHU_LARK_PROFILE = $FeishuProfile
      LARK_CLI = $cli
      LARK_CLI_ENTRY = $null
    }
  try {
    @{ pid = $feishuBridge.Id; startedAt = $feishuBridge.StartTime.ToUniversalTime().Ticks
      port = $FeishuPort; profile = $FeishuProfile; chat = $FeishuChat } |
      ConvertTo-Json | Set-Content -LiteralPath $feishuRuntimeFile -Encoding utf8
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    do {
      if ($feishuBridge.HasExited) { break }
      if ((Get-DevFeishuStatus $feishuBridge).ready) { return $feishuBridge }
      Start-Sleep -Milliseconds 300
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Development Feishu bridge did not become ready. Check feishu.err.log in the named runtime.'
  } catch {
    Stop-DevFeishu $feishuBridge
    throw
  }
}
