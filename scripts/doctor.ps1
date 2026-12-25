[CmdletBinding()]
param(
  [string]$ConfigPath = ''
)

$ErrorActionPreference = 'Stop'
$scriptDir = $PSScriptRoot
$repoDir = Split-Path -Parent $scriptDir

$script:Failures = 0
$script:Warnings = 0

function Report-Pass([string]$label, [string]$detail = '') {
  $suffix = if ($detail) { " - $detail" } else { '' }
  Write-Host "[PASS] $label$suffix" -ForegroundColor Green
}

function Report-Warn([string]$label, [string]$detail = '') {
  $script:Warnings++
  $suffix = if ($detail) { " - $detail" } else { '' }
  Write-Host "[WARN] $label$suffix" -ForegroundColor Yellow
}

function Report-Fail([string]$label, [string]$detail = '') {
  $script:Failures++
  $suffix = if ($detail) { " - $detail" } else { '' }
  Write-Host "[FAIL] $label$suffix" -ForegroundColor Red
}

function Import-DotEnv([string]$envPath) {
  if (-not (Test-Path -LiteralPath $envPath)) { return }
  foreach ($rawLine in Get-Content -LiteralPath $envPath -Encoding UTF8) {
    $line = $rawLine.Trim()
    if (-not $line -or $line.StartsWith('#')) { continue }
    $eqIdx = $line.IndexOf('=')
    if ($eqIdx -le 0) { continue }
    $key = $line.Substring(0, $eqIdx).Trim()
    $val = $line.Substring($eqIdx + 1).Trim()
    if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
      if ($val.Length -ge 2) { $val = $val.Substring(1, $val.Length - 2) }
    }
    if (-not [string]::IsNullOrWhiteSpace($key) -and [string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($key, 'Process'))) {
      [Environment]::SetEnvironmentVariable($key, $val, 'Process')
    }
  }
}

Import-DotEnv (Join-Path $repoDir '.env')

Write-Host "Kairos Doctor ($repoDir)"
Write-Host ""

# 1. Core runtime tools
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
  $ver = (& $nodeCmd.Source -v).Trim()
  $major = 0
  if ($ver -match '^v(\d+)\.') { $major = [int]$Matches[1] }
  if ($major -ge 22) { Report-Pass 'Node.js' "$ver ($($nodeCmd.Source))" }
  else { Report-Fail 'Node.js' "$ver is below required >=22.19" }
} else {
  Report-Fail 'Node.js' 'not found on PATH'
}

$pnpmCmd = Get-Command pnpm -ErrorAction SilentlyContinue
if ($pnpmCmd) { Report-Pass 'pnpm' $pnpmCmd.Source } else { Report-Fail 'pnpm' 'not found on PATH' }

$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if ($gitCmd) { Report-Pass 'git' $gitCmd.Source } else { Report-Fail 'git' 'not found on PATH' }

# 2. Built plugin bundle
$bundlePath = Join-Path $repoDir 'lib\index.js'
if (Test-Path -LiteralPath $bundlePath) {
  Report-Pass 'Kairos build' $bundlePath
} else {
  Report-Fail 'Kairos build' 'lib/index.js missing (run: pnpm build)'
}

# 3. Upstream dsh-superagent-prototype & RSI patch
$patchPath = Join-Path $repoDir 'patches\dsh-superagent-rsi.patch'
if (Test-Path -LiteralPath $patchPath) {
  Report-Pass 'Superagent RSI patch' $patchPath
} else {
  Report-Fail 'Superagent RSI patch' "missing $patchPath"
}

$upstreamCandidates = @(
  $env:DSH_SUPERAGENT_ROOT,
  (Join-Path (Split-Path -Parent $repoDir) 'dsh-superagent-prototype'),
  (Join-Path (Split-Path -Parent $repoDir) 'dsh-superagent-rsi')
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
$upstreamFound = $upstreamCandidates | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'src') } | Select-Object -First 1
if ($upstreamFound) {
  if (Test-Path -LiteralPath (Join-Path $upstreamFound 'lib\index.js')) {
    Report-Pass 'Upstream superagent' $upstreamFound
  } else {
    Report-Warn 'Upstream superagent' "$upstreamFound found, but lib/index.js missing (run pnpm build there)"
  }
  $sessionsTs = Join-Path $upstreamFound 'src\app\sessions.ts'
  if ((Test-Path -LiteralPath $sessionsTs) -and ((Get-Content -LiteralPath $sessionsTs -Raw) -match 'calibrationSections')) {
    Report-Pass 'Upstream RSI hook' 'calibrationSections present in src/app/sessions.ts'
  } else {
    Report-Warn 'Upstream RSI hook' 'calibrationSections missing; run .\scripts\kairos.cmd init or apply patches\dsh-superagent-rsi.patch'
  }
} else {
  Report-Warn 'Upstream superagent' 'not found in DSH_SUPERAGENT_ROOT or ../dsh-superagent-prototype'
}

# 4. Config file & DSH executable
$resolvedConfigPath = if ([string]::IsNullOrWhiteSpace($ConfigPath)) { Join-Path $scriptDir 'kairos.config.json' } else { $ConfigPath }
$cfg = $null
if (Test-Path -LiteralPath $resolvedConfigPath) {
  try {
    $cfg = Get-Content -LiteralPath $resolvedConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    Report-Pass 'Config file' $resolvedConfigPath
  } catch {
    Report-Fail 'Config file' "invalid JSON in $resolvedConfigPath"
  }
} else {
  Report-Fail 'Config file' "$resolvedConfigPath missing (run: .\scripts\kairos.cmd init)"
}

if ($cfg) {
  $cfgRepo = if ([string]::IsNullOrWhiteSpace([string]$cfg.repoDir)) { $repoDir } else { [string]$cfg.repoDir }
  $cfgConfig = if ([string]::IsNullOrWhiteSpace([string]$cfg.configDir)) { Join-Path $cfgRepo 'config' } else { [string]$cfg.configDir }
  if (Test-Path -LiteralPath $cfgConfig) { Report-Pass 'Prompts/config dir' $cfgConfig }
  else { Report-Fail 'Prompts/config dir' "missing $cfgConfig" }

  if (-not [string]::IsNullOrWhiteSpace([string]$cfg.dshExe) -and (Test-Path -LiteralPath ([string]$cfg.dshExe))) {
    Report-Pass 'DeepSeek Harness exe' ([string]$cfg.dshExe)
  } else {
    Report-Warn 'DeepSeek Harness exe' 'dshExe not configured or missing on disk'
  }

  $dshCliStr = [string]$cfg.dshCli
  $dshCliValid = $false
  if (-not [string]::IsNullOrWhiteSpace($dshCliStr)) {
    if ($dshCliStr -match '^(.*[\\/]+app\.asar)[\\/]+.+$') {
      $dshCliValid = Test-Path -LiteralPath $Matches[1] -PathType Leaf
    } else {
      $dshCliValid = Test-Path -LiteralPath $dshCliStr
    }
  }
  if ($dshCliValid) {
    Report-Pass 'DeepSeek Harness CLI' $dshCliStr
  } else {
    Report-Warn 'DeepSeek Harness CLI' 'dshCli not configured or missing on disk'
  }
}

# 5. Python Memo-RSI sidecar
$memoEnabled = if ($cfg -and ($cfg.PSObject.Properties.Name -contains 'memoRsiEnabled')) { [bool]$cfg.memoRsiEnabled } else { $true }
$venvPython = if ($cfg -and $cfg.memoRsiPython) { [string]$cfg.memoRsiPython } else { Join-Path $repoDir 'services\memo-rsi-service\.venv\Scripts\python.exe' }
if ($memoEnabled) {
  if (Test-Path -LiteralPath $venvPython) {
    $pyCheck = & $venvPython -c "import fastapi, uvicorn, memoproagent, scope; print('ok')" 2>&1
    if ($LASTEXITCODE -eq 0 -and ($pyCheck -match 'ok')) {
      Report-Pass 'Memo-RSI Python venv' $venvPython
    } else {
      Report-Fail 'Memo-RSI Python venv' "missing packages in $venvPython (run: .\scripts\kairos.cmd init)"
    }
  } else {
    Report-Fail 'Memo-RSI Python venv' "missing $venvPython (run: .\scripts\kairos.cmd init)"
  }
} else {
  Report-Pass 'Memo-RSI sidecar' 'disabled in config'
}

# 6. API Keys (never print secret values)
$apiKeyNames = @('DASHSCOPE_API_KEY', 'MEMO_RSI_API_KEY', 'KAIROS_VLM_API_KEY', 'KAIROS_ASR_API_KEY', 'KAIROS_TTS_API_KEY', 'OPENAI_API_KEY')
$setKeys = @()
foreach ($keyName in $apiKeyNames) {
  $val = [Environment]::GetEnvironmentVariable($keyName, 'Process')
  if ([string]::IsNullOrWhiteSpace($val)) { $val = [Environment]::GetEnvironmentVariable($keyName, 'User') }
  if (-not [string]::IsNullOrWhiteSpace($val)) { $setKeys += $keyName }
}
if ($setKeys.Count -gt 0) {
  Report-Pass 'Model API keys' ("configured: " + ($setKeys -join ', '))
} else {
  Report-Warn 'Model API keys' 'none set in .env or User env (Memo-RSI falls back to fake backend)'
}

# 7. Optional modules
if ($cfg) {
  $feishuEnabled = if ($cfg.PSObject.Properties.Name -contains 'feishuBridgeEnabled') { [bool]$cfg.feishuBridgeEnabled } else { (-not [string]::IsNullOrWhiteSpace([string]$cfg.feishuChatId)) }
  if ($feishuEnabled) {
    $larkCmd = Get-Command lark-cli -ErrorAction SilentlyContinue
    if ($larkCmd) { Report-Pass 'Optional Feishu' "enabled; lark-cli found ($($larkCmd.Source))" }
    else { Report-Warn 'Optional Feishu' 'enabled, but lark-cli not found on PATH' }
  } else {
    Report-Pass 'Optional Feishu' 'disabled (standalone mode)'
  }

  $espEnabled = [bool]$cfg.esp32BridgeEnabled
  if ($espEnabled) {
    $dataDir = if ([string]::IsNullOrWhiteSpace([string]$cfg.dataDir)) { Join-Path $env:LOCALAPPDATA 'Kairos\data' } else { [string]$cfg.dataDir }
    $gwDir = Join-Path $dataDir 'device-gateway'
    $certFile = Join-Path $gwDir 'server.cert.pem'
    $hasCerts = (Test-Path -LiteralPath (Join-Path $gwDir 'device.token')) -and (Test-Path -LiteralPath $certFile) -and (Test-Path -LiteralPath (Join-Path $gwDir 'server.key.pem'))
    if ($hasCerts -and -not [string]::IsNullOrWhiteSpace([string]$cfg.esp32GatewayHost)) {
      Report-Pass 'Optional ESP32' "enabled; host=$($cfg.esp32GatewayHost), TLS/token present"
      $opensslCmd = Get-Command openssl -ErrorAction SilentlyContinue
      if ($opensslCmd) {
        $sanLine = (& $opensslCmd.Source x509 -in $certFile -noout -ext subjectAltName 2>$null | Out-String).Trim()
        if ($sanLine) {
          Report-Pass 'ESP32 TLS SAN' ($sanLine -replace '\s+', ' ')
        }
      }
    } else {
      Report-Warn 'Optional ESP32' "enabled, but gateway host or TLS cert/token missing in $gwDir"
    }
  } else {
    Report-Pass 'Optional ESP32' 'disabled'
  }

  $tunnelEnabled = ($cfg.PSObject.Properties.Name -contains 'esp32TunnelEnabled') -and [bool]$cfg.esp32TunnelEnabled
  if ($tunnelEnabled) {
    $tunnelExe = [string]$cfg.esp32TunnelExe
    if (-not [string]::IsNullOrWhiteSpace($tunnelExe) -and (Test-Path -LiteralPath $tunnelExe)) {
      $urlHint = if ($cfg.esp32TunnelPublicUrl) { " -> $($cfg.esp32TunnelPublicUrl)" } else { '' }
      Report-Pass 'ESP32 Tunnel' "enabled; $tunnelExe$urlHint"
    } else {
      Report-Warn 'ESP32 Tunnel' "enabled, but esp32TunnelExe is missing ($tunnelExe)"
    }
  } else {
    Report-Pass 'ESP32 Tunnel' 'disabled'
  }
}

Write-Host ""
Write-Host "Summary: $script:Failures failure(s), $script:Warnings warning(s)"
if ($script:Failures -gt 0) { exit 1 }
exit 0
