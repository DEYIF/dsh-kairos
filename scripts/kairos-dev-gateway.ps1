function Get-OwnedProcess([string] $RecordPath) {
  if (-not (Test-Path -LiteralPath $RecordPath)) { return }
  $runtime = Get-Content -LiteralPath $RecordPath -Raw | ConvertFrom-Json
  $process = Get-Process -Id $runtime.pid -ErrorAction SilentlyContinue
  if ($process -and $process.StartTime.ToUniversalTime().Ticks -eq $runtime.startedAt) { return $process }
}

function Stop-OwnedProcess($Process) {
  if ($Process -and -not $Process.HasExited) {
    Stop-Process -InputObject $Process
    $Process.WaitForExit()
  }
}

function Get-GatewayHealth([int] $HttpPort) {
  Invoke-RestMethod -Uri "http://127.0.0.1:$HttpPort/health" -TimeoutSec 2
}

function Start-DevGateway {
  $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
  $null = New-Item -ItemType Directory -Force -Path $gatewayPairingDir
  Initialize-Token $gatewayTokenPath
  if (-not (Test-Path -LiteralPath $gatewayCertPath) -or -not (Test-Path -LiteralPath $gatewayKeyPath)) {
    $openssl = (Get-Command openssl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $openssl) { throw 'OpenSSL is required to create the development WSS certificate.' }
    $opensslConfig = Join-Path $runDir 'gateway-tls.cnf'
    @'
[req]
distinguished_name = dn
[dn]
'@ | Set-Content -LiteralPath $opensslConfig -Encoding ascii
    & $openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 365 `
      -config $opensslConfig -subj "/CN=$GatewayBind" -addext "subjectAltName=IP:$GatewayBind" `
      -keyout $gatewayKeyPath -out $gatewayCertPath 2> (Join-Path $runDir 'gateway-tls.err.log')
    if ($LASTEXITCODE -ne 0) { throw 'Development WSS certificate generation failed. See gateway-tls.err.log.' }
  }

  $entry = Join-Path $PSScriptRoot 'esp32-device-gateway.mjs'
  $gatewayArgs = @(
    ('"{0}"' -f $entry), '--host', $GatewayBind,
    '--port', [string]$GatewayHttpPort, '--ws-port', [string]$GatewayWssPort,
    '--data-dir', ('"{0}"' -f $dataDir), '--token-file', ('"{0}"' -f $gatewayTokenPath),
    '--tls-cert-file', ('"{0}"' -f $gatewayCertPath), '--tls-key-file', ('"{0}"' -f $gatewayKeyPath),
    '--utterance-url', "http://127.0.0.1:$Port/kairos/api/esp32/utterance",
    '--tts-backend', 'windows'
  )
  if ($RoomAudioGateway) { $gatewayArgs += '--room-audio' }
  $gateway = Start-Process -FilePath $node -ArgumentList $gatewayArgs -WorkingDirectory $workDir `
    -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runDir 'gateway.out.log') `
    -RedirectStandardError (Join-Path $runDir 'gateway.err.log') -Environment @{ KAIROS_TTS_API_KEY = $null }
  try {
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    do {
      if ($gateway.HasExited) { break }
      $listeners = Get-NetTCPConnection -State Listen -OwningProcess $gateway.Id -ErrorAction SilentlyContinue
      $http = $listeners | Where-Object { $_.LocalAddress -eq '127.0.0.1' -and $_.LocalPort -eq $GatewayHttpPort }
      $wss = $listeners | Where-Object { $_.LocalAddress -eq $GatewayBind -and $_.LocalPort -eq $GatewayWssPort }
      if ($http -and $wss -and (Get-GatewayHealth $GatewayHttpPort).backend -eq 'device-gateway') {
        @{ pid = $gateway.Id; startedAt = $gateway.StartTime.ToUniversalTime().Ticks; bind = $GatewayBind
           httpPort = $GatewayHttpPort; wssPort = $GatewayWssPort; roomAudio = [bool]$RoomAudioGateway } |
          ConvertTo-Json | Set-Content -LiteralPath $gatewayRuntimeFile -Encoding utf8
        return $gateway
      }
      Start-Sleep -Milliseconds 300
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Development ESP32 gateway failed readiness. See gateway.err.log.'
  } catch {
    Stop-OwnedProcess $gateway
    throw
  }
}

function Write-GatewayStatus($Gateway) {
  if (-not $Gateway) { return }
  $meta = Get-Content -LiteralPath $gatewayRuntimeFile -Raw | ConvertFrom-Json
  try {
    $health = Get-GatewayHealth $meta.httpPort
    $status = if ($health.connected) { "connected ($($health.deviceId))" } else { 'no board connected' }
  } catch {
    $status = 'health unavailable'
  }
  Write-Output "Kairos Dev ESP32 PID $($Gateway.Id), HTTP http://127.0.0.1:$($meta.httpPort)/health, WSS wss://$($meta.bind):$($meta.wssPort)/device, $status"
}
