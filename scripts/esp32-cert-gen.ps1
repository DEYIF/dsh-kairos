[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$PublicHost,
  [int]$PublicPort = 0,
  [string]$ConfigPath = '',
  [string[]]$ExtraHosts = @('127.0.0.1', '192.168.137.1'),
  [int]$Days = 825,
  [switch]$RotateCertificate,
  [switch]$RotateToken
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

$cleanHost = $PublicHost.Trim()
if ([string]::IsNullOrWhiteSpace($cleanHost) -or $cleanHost -match '[\s/:]') {
  throw "PublicHost must be a bare hostname or IPv4 address (without scheme or port), got: '$PublicHost'"
}

function Find-OpenSsl {
  $cmd = Get-Command openssl -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @()
  if ($env:CONDA_PREFIX) {
    $candidates += (Join-Path $env:CONDA_PREFIX 'Library\bin\openssl.exe')
  }
  if ($env:USERPROFILE) {
    $candidates += (Join-Path $env:USERPROFILE 'miniconda3\Library\bin\openssl.exe')
  }
  $candidates += @(
    'C:\ProgramData\miniconda3\Library\bin\openssl.exe',
    'C:\Program Files\Git\usr\bin\openssl.exe',
    'C:\Program Files\OpenSSL-Win64\bin\openssl.exe'
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  $gitCmd = Get-Command git -ErrorAction SilentlyContinue
  if ($gitCmd -and $gitCmd.Source) {
    $gitRoot = Split-Path -Parent (Split-Path -Parent $gitCmd.Source)
    $gitOpenSsl = Join-Path $gitRoot 'usr\bin\openssl.exe'
    if (Test-Path -LiteralPath $gitOpenSsl) { return $gitOpenSsl }
  }
  throw 'openssl.exe not found. Install OpenSSL or Git for Windows, or add openssl to PATH.'
}

$opensslExe = Find-OpenSsl
$gatewayDir = Join-Path $dataDir 'device-gateway'
$null = New-Item -ItemType Directory -Force -Path $gatewayDir

$certPath = Join-Path $gatewayDir 'server.cert.pem'
$keyPath = Join-Path $gatewayDir 'server.key.pem'
$tokenPath = Join-Path $gatewayDir 'device.token'

if (!$RotateCertificate -and ((Test-Path -LiteralPath $certPath) -or (Test-Path -LiteralPath $keyPath))) {
  throw 'Existing certificate or key preserved. Replacing it requires -RotateCertificate and a matching board update.'
}

$sanEntries = New-Object System.Collections.Generic.List[string]
$seen = @{}
foreach ($entry in (@($cleanHost) + $ExtraHosts)) {
  if ([string]::IsNullOrWhiteSpace($entry)) { continue }
  $trimmed = $entry.Trim()
  $lower = $trimmed.ToLowerInvariant()
  if ($seen.ContainsKey($lower)) { continue }
  $seen[$lower] = $true
  $parsedIp = $null
  if ([System.Net.IPAddress]::TryParse($trimmed, [ref]$parsedIp)) {
    $sanEntries.Add("IP:$trimmed")
  } else {
    $sanEntries.Add("DNS:$trimmed")
  }
}

$sanValue = ($sanEntries -join ',')
$tempCfg = Join-Path ([System.IO.Path]::GetTempPath()) ("kairos-openssl-" + [guid]::NewGuid().ToString('N') + '.cnf')
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$opensslCfg = @"
[req]
default_bits = 2048
prompt = no
default_md = sha256
distinguished_name = dn
x509_extensions = v3_ext

[dn]
CN = $cleanHost

[v3_ext]
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = $sanValue
"@

try {
  [System.IO.File]::WriteAllText($tempCfg, $opensslCfg, $utf8NoBom)
  & $opensslExe req -config $tempCfg -x509 -newkey rsa:2048 -nodes -days $Days -sha256 -keyout $keyPath -out $certPath
  if ($LASTEXITCODE -ne 0) {
    throw "openssl exited with code $LASTEXITCODE"
  }
} finally {
  Remove-Item -LiteralPath $tempCfg -Force -ErrorAction SilentlyContinue
}

$tokenAction = 'preserved existing'
if ($RotateToken -or -not (Test-Path -LiteralPath $tokenPath)) {
  $tokenBytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($tokenBytes) } finally { $rng.Dispose() }
  [System.IO.File]::WriteAllText($tokenPath, [Convert]::ToBase64String($tokenBytes) + "`n", [System.Text.Encoding]::ASCII)
  $tokenAction = 'generated new'
}

Write-Host "Generated device-gateway TLS certificate:" -ForegroundColor Green
Write-Host "  Cert:  $certPath"
Write-Host "  Key:   $keyPath"
Write-Host "  Token: $tokenPath ($tokenAction)"
Write-Host ""
& $opensslExe x509 -in $certPath -noout -subject -ext subjectAltName -dates

$gwPort = if ($PublicPort -gt 0) {
  $PublicPort
} elseif ($cfg -and $cfg.esp32GatewayPort) {
  [int]$cfg.esp32GatewayPort
} else {
  8799
}

Write-Host ""
Write-Host "Paste into firmware/lckfb-szpi-idf-minimal/main/kairos_secrets.h:" -ForegroundColor Cyan
Write-Host ("#define KAIROS_DEVICE_GATEWAY_URL `"wss://{0}:{1}/device`"" -f $cleanHost, $gwPort)
Write-Host "// Copy KAIROS_DEVICE_GATEWAY_TOKEN from: $tokenPath"
Write-Host "#define KAIROS_DEVICE_GATEWAY_CERT \"
$certLines = (Get-Content -LiteralPath $certPath -Encoding ASCII) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
for ($i = 0; $i -lt $certLines.Count; $i++) {
  $suffix = if ($i -lt ($certLines.Count - 1)) { ' \' } else { '' }
  Write-Host ('    "{0}\n"{1}' -f $certLines[$i], $suffix)
}
