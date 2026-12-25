[CmdletBinding()]
param(
  [string]$ServerAddr = 'REPLACE_WITH_CHMLFRP_NODE_HOST',
  [int]$ServerPort = 7000,
  [string]$UserToken = 'REPLACE_WITH_CHMLFRP_TOKEN',
  [string]$TunnelName = 'kairos-esp32',
  [int]$RemotePort = 0,
  [string]$ConfigPath = '',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$scriptDir = $PSScriptRoot
$resolvedConfigPath = if ([string]::IsNullOrWhiteSpace($ConfigPath)) { Join-Path $scriptDir 'kairos.config.json' } else { (Resolve-Path -LiteralPath $ConfigPath).Path }

$cfg = $null
if (Test-Path -LiteralPath $resolvedConfigPath) {
  $cfg = Get-Content -LiteralPath $resolvedConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
}

$dataDir = if ($cfg -and -not [string]::IsNullOrWhiteSpace([string]$cfg.dataDir)) {
  [string]$cfg.dataDir
} else {
  Join-Path $env:LOCALAPPDATA 'Kairos\data'
}
$localPort = if ($cfg -and $cfg.esp32GatewayPort) { [int]$cfg.esp32GatewayPort } else { 8791 }
$effectiveRemotePort = if ($RemotePort -gt 0) { $RemotePort } else { $localPort }

$gatewayDir = Join-Path $dataDir 'device-gateway'
$null = New-Item -ItemType Directory -Force -Path $gatewayDir
$iniPath = Join-Path $gatewayDir 'frpc.ini'

if ((Test-Path -LiteralPath $iniPath) -and -not $Force) {
  throw "Refusing to overwrite existing $iniPath (pass -Force to overwrite)."
}

$iniContent = @"
[common]
server_addr = $ServerAddr
server_port = $ServerPort
tls_enable = true
user = $UserToken

[$TunnelName]
type = tcp
local_ip = 127.0.0.1
local_port = $localPort
remote_port = $effectiveRemotePort
"@

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($iniPath, $iniContent, $utf8NoBom)

Write-Host "Wrote ChmlFrp frpc template: $iniPath" -ForegroundColor Green
Write-Host ""
Write-Host "Next steps:" -ForegroundColor Cyan
Write-Host "1. Register & complete real-name verification on ChmlFrp, then create a TCP tunnel pointing to 127.0.0.1:$localPort."
Write-Host "   (Or copy the official frpc.ini from ChmlFrp dashboard directly to $iniPath)."
Write-Host "2. Place frpc.exe (e.g. C:\Tools\chmlfrp\frpc.exe) and update scripts/kairos.config.json:"
Write-Host '   "esp32GatewayHost": "0.0.0.0",'
Write-Host '   "esp32TunnelEnabled": true,'
Write-Host '   "esp32TunnelExe": "C:\\Tools\\chmlfrp\\frpc.exe",'
Write-Host ("   `"esp32TunnelArgs`": [`"-c`", `"{0}`"]," -f ($iniPath -replace '\\', '\\'))
Write-Host ("   `"esp32TunnelPublicUrl`": `"wss://{0}:{1}/device`"" -f $ServerAddr, $effectiveRemotePort)
Write-Host "3. Generate SAN TLS certificate matching your ChmlFrp node domain:"
Write-Host ("   .\scripts\esp32-cert-gen.ps1 -PublicHost {0} -PublicPort {1}" -f $ServerAddr, $effectiveRemotePort)
Write-Host "4. Optional Windows serverization (prevent sleep while plugged in):"
Write-Host "   powercfg /change standby-timeout-ac 0"
Write-Host "   powercfg /change hibernate-timeout-ac 0"
