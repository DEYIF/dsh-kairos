[CmdletBinding()]
param(
  [Parameter(Mandatory=$true,Position=0)]
  [ValidateSet('setup','start','stop','status','disable')][string]$Action,
  [string]$Root=$env:KAIROS_DUPLEX_ROOT,
  [ValidateSet(1,7)][int]$Days=7,
  [ValidateRange(1,65535)][int]$HomePort=3195,
  [ValidateRange(1,65535)][int]$UiPort=3194,
  [string]$Address
)
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.offline-only')) { throw 'Offline development copy. Live services are disabled.' }
if (!$Root) { $Root=Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'Kairos\duplex' }
$Root=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Root)
$server=Join-Path $PSScriptRoot 'home\server.mjs'
$marker=Join-Path $Root 'home.enabled'
$internal=Join-Path $Root 'home.internal'
$pidPath=Join-Path $Root 'home.pid'
$utf8=New-Object Text.UTF8Encoding($false)
$port=$HomePort

function Get-KairosHomeInstance {
  if (!(Test-Path -LiteralPath $pidPath -PathType Leaf)) {return}
  $state=[IO.File]::ReadAllText($pidPath) | ConvertFrom-Json
  if ($state.instance -notmatch '^[a-f0-9]{32}$' -or [int]$state.id -le 0) {throw 'Invalid Home process record'}
  $process=Get-CimInstance Win32_Process -Filter ("ProcessId="+[int]$state.id)
  if (!$process) {return}
  $expected='^\s*(?:"[^"]*node\.exe"|\S*node\.exe)\s+"?'+[regex]::Escape($server)+'"?\s+--home-instance\s+'+$state.instance+'\s*$'
  if ($process.Name -eq 'node.exe' -and $process.CommandLine -match $expected) {return $state}
}

function Test-KairosHomeListener([string]$Ip) {
  $tcp=New-Object Net.Sockets.TcpClient
  try {return $tcp.ConnectAsync($Ip,$port).Wait(250) -and $tcp.Connected}
  catch {return $false}
  finally {$tcp.Dispose()}
}

function Initialize-KairosHomeCertificate {
  $parsed=$null
  if (![Net.IPAddress]::TryParse($Address,[ref]$parsed) -or $parsed.AddressFamily -ne 'InterNetwork' -or
    $parsed.ToString() -ne $Address -or [Net.IPAddress]::IsLoopback($parsed) -or $Address -eq '0.0.0.0') {
    throw 'Use a specific local network IPv4 address'
  }
  $local=foreach ($adapter in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
    if ($adapter.OperationalStatus -eq 'Up') {
      foreach ($entry in $adapter.GetIPProperties().UnicastAddresses) {$entry.Address.ToString()}
    }
  }
  if ($Address -notin $local) {throw 'Address does not belong to an active local adapter'}
  $ssl=(Get-Command openssl.exe -ErrorAction SilentlyContinue).Source
  if (!$ssl) {
    $git=(Get-Command git.exe -ErrorAction SilentlyContinue).Source
    if ($git) {$ssl=Join-Path (Split-Path -Parent (Split-Path -Parent $git)) 'usr\bin\openssl.exe'}
  }
  if (!$ssl -or !(Test-Path -LiteralPath $ssl -PathType Leaf)) {throw 'Install OpenSSL or Git for Windows to enable HTTPS'}
  $key=Join-Path $Root 'home.key'
  $crt=Join-Path $Root 'home.crt'
  if ((Test-Path -LiteralPath $crt) -and (Test-Path -LiteralPath $key)) {
    $san=& $ssl x509 -in $crt -noout -checkend 86400 -ext subjectAltName
    if ($LASTEXITCODE -eq 0 -and ($san -join ' ') -match ('IP Address:'+[regex]::Escape($Address)+'(,|\s|$)')) {return}
  }
  $tmp=Join-Path $Root ('home-tls-'+[guid]::NewGuid().ToString('N'))
  try {
    # Generate the test certificate for this address only. Never alter a trust store.
    $opensslArgs=@('req','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','30',
      '-subj',"/CN=$Address",'-addext',"subjectAltName=IP:$Address",'-addext','basicConstraints=critical,CA:FALSE',
      '-addext','extendedKeyUsage=serverAuth','-keyout',('"'+$tmp+'.key"'),'-out',('"'+$tmp+'.crt"'))
    $proc=Start-Process -FilePath $ssl -ArgumentList $opensslArgs -PassThru -Wait -WindowStyle Hidden -RedirectStandardError "$tmp.err"
    if ($proc.ExitCode -ne 0) {throw 'Could not generate the local HTTPS certificate'}
    [IO.File]::Copy("$tmp.key",$key,$true)
    [IO.File]::Copy("$tmp.crt",$crt,$true)
  } finally {
    foreach ($file in @("$tmp.key","$tmp.crt","$tmp.err")) {
      Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    }
  }
}

if ($PSBoundParameters.ContainsKey('Address') -and $Action -notin @('setup','start')) {throw 'Use -Address with setup or start'}
if ($PSBoundParameters.ContainsKey('Days') -and $Action -ne 'setup') {throw 'Use -Days with setup'}
if ($Action -eq 'setup') {
  $null=[IO.Directory]::CreateDirectory($Root)
  if ($Address) {Initialize-KairosHomeCertificate}
  if (!(Test-Path -LiteralPath $internal)) {
    $bytes=New-Object byte[] 32
    $rng=[Security.Cryptography.RandomNumberGenerator]::Create()
    try {$rng.GetBytes($bytes)} finally {$rng.Dispose()}
    [IO.File]::WriteAllText($internal,[Convert]::ToBase64String($bytes),$utf8)
  }
  if ([IO.File]::ReadAllText($internal).Trim().Length -lt 32) {throw 'Invalid internal Home credential'}
  [IO.File]::WriteAllText($marker,[string]$Days,$utf8)
  Write-Output "Home enabled for $Days day(s) of history. Restart the duplex host and gateway to apply."
  return
}

$instance=Get-KairosHomeInstance
if ($Action -in @('disable','stop')) {
  if ($instance) {
    Stop-Process -Id $instance.id -ErrorAction Stop
    Wait-Process -Id $instance.id -Timeout 10 -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $pidPath
  }
  if ($Action -eq 'disable') {
    if (Test-Path -LiteralPath $marker) {Remove-Item -LiteralPath $marker}
    Write-Output 'Home disabled. Restart the duplex host and gateway to stop capture. Existing history was kept.'
  } else {Write-Output 'Home web server stopped. Capture settings were not changed.'}
  return
}
$retention=if (Test-Path -LiteralPath $marker -PathType Leaf) {[IO.File]::ReadAllText($marker).Trim()} else {''}
if ($Action -eq 'status') {
  if ($retention -in @('1','7')) {Write-Output "Home capture configured for $retention day(s)"} else {Write-Output 'Home capture disabled'}
  if (!$instance) {Write-Output 'Home web server stopped';return}
  if ($instance.port) { $port=$instance.port }
  Write-Output "Home running at http://127.0.0.1:$port/"
  if ($instance.address) {Write-Output "Phone https://$($instance.address):$port/"}
  return
}
if ($retention -notin @('1','7') -or !(Test-Path -LiteralPath $internal -PathType Leaf)) {throw 'Run home.ps1 setup first'}
if ($instance) {
  if (($instance.port -and $instance.port -ne $port) -or ($instance.panel -and $instance.panel -ne $UiPort)) {throw 'Stop Home before changing ports'}
  if ([string]$instance.address -ne [string]$Address) {throw 'Stop Home before changing its bind address'}
  Write-Output 'Home is already running'
  return
}
if (Test-KairosHomeListener '127.0.0.1') {throw "Port $port is already occupied"}
if ($Address) {
  Initialize-KairosHomeCertificate
  if (Test-KairosHomeListener $Address) {throw "HTTPS port $port is already occupied"}
}
$logs=Join-Path $Root 'logs'
$null=[IO.Directory]::CreateDirectory($logs)
$stamp=Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$tag=[guid]::NewGuid().ToString('N')
$prior=@($env:KAIROS_HOME_ROOT,$env:KAIROS_HOME_DAYS,$env:KAIROS_HOME_ADDRESS,$env:KAIROS_HOME_PORT,$env:KAIROS_DUPLEX_UI_PORT)
try {
  $env:KAIROS_HOME_PORT=[string]$port
  $env:KAIROS_DUPLEX_UI_PORT=[string]$UiPort
  $env:KAIROS_HOME_ROOT=$Root
  $env:KAIROS_HOME_DAYS=$retention
  $env:KAIROS_HOME_ADDRESS=$Address
  $proc=Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @(('"'+$server+'"'),'--home-instance',$tag) -WindowStyle Hidden -PassThru -WorkingDirectory (Split-Path -Parent $PSScriptRoot) -RedirectStandardOutput "$logs\home-$stamp.out" -RedirectStandardError "$logs\home-$stamp.err"
} finally {
  $env:KAIROS_HOME_ROOT,$env:KAIROS_HOME_DAYS,$env:KAIROS_HOME_ADDRESS,$env:KAIROS_HOME_PORT,$env:KAIROS_DUPLEX_UI_PORT=$prior
}
try {
  $state=@{id=$proc.Id;instance=$tag;address=$Address;port=$port;panel=$UiPort} | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($pidPath,$state,$utf8)
  for ($i=0;$i -lt 40;$i++) {
    if ($proc.HasExited) {break}
    if ((Test-KairosHomeListener '127.0.0.1') -and (!$Address -or (Test-KairosHomeListener $Address))) {
      Write-Output "Home ready at http://127.0.0.1:$port/"
      if ($Address) {Write-Output "Phone https://$($Address):$port/"}
      return
    }
    Start-Sleep -Milliseconds 200
  }
  throw "Home did not start. Check $logs\home-$stamp.err"
} catch {
  if (!$proc.HasExited) {$proc.Kill()}
  throw
}
