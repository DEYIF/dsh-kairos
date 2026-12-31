[CmdletBinding()]
param(
  [string]$MemoDir = $env:MEMO_RSI_DATA_DIR,
  [ValidateRange(1,65535)][int]$Port = 8795,
  [string]$Python,
  [switch]$Check
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$service = Join-Path $repo 'services\memo-rsi-service'
if (!$Python) { $Python = Join-Path $service '.venv\Scripts\python.exe' }
if (!(Test-Path -LiteralPath $Python -PathType Leaf)) { throw 'Install the optional sidecar with setup.ps1 -WithMemoRsi.' }
$Python = (Get-Item -LiteralPath $Python).FullName
if (!$MemoDir) {
  $path = Join-Path $PSScriptRoot 'kairos.config.json'
  $base = if (Test-Path -LiteralPath $path) {
    (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json).dataDir
  } else { Join-Path $env:LOCALAPPDATA 'Kairos\data' }
  $MemoDir = Join-Path $base 'memo-rsi'
}
$MemoDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($MemoDir)
# Foreground only. The caller owns lifetime (Ctrl+C) and the optional service has no Host dependency.
$previous = @{}
foreach ($name in @('MEMO_RSI_DATA_DIR','MEMO_RSI_PROMPTS_DIR','MEMO_RSI_PORT','MEMO_RSI_HOST','OPENAI_API_KEY',
    'KAIROS_DEVICE_GATEWAY_TOKEN','KAIROS_FEISHU_SEND_TOKEN')) {
  $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
Push-Location $service
try {
  $env:MEMO_RSI_DATA_DIR = $MemoDir
  $env:MEMO_RSI_PORT = [string]$Port
  $env:MEMO_RSI_HOST = '127.0.0.1'
  if (!$env:MEMO_RSI_PROMPTS_DIR) { $env:MEMO_RSI_PROMPTS_DIR = Join-Path $repo 'config\prompts' }
  if (([string]$env:MEMO_RSI_LLM_BASE_URL).Trim() -notmatch '^https://api\.openai\.com(?::443)?(?:/|$)') {
    $env:OPENAI_API_KEY = $null
  }
  $env:KAIROS_DEVICE_GATEWAY_TOKEN = $null
  $env:KAIROS_FEISHU_SEND_TOKEN = $null
  if ($Check) {
    & $Python -c 'import uvicorn, config, memory_engine, rsi_engine; print(config.ServiceConfig.from_env().backend)'
  } else {
    & $Python -m uvicorn app:app --host 127.0.0.1 --port $Port
  }
  if ($LASTEXITCODE -ne 0) { throw "Memo-RSI exited with code $LASTEXITCODE" }
} finally {
  foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
  Pop-Location
}
