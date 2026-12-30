[CmdletBinding()]
param(
  [Parameter(Mandatory=$true,Position=0)]
  [ValidateSet('setup','gateway','host','bridge','start','status','stop','stop-host','stop-gateway','stop-bridge','usb','stop-usb')]
  [string]$Action,
  [string]$BaseConfig = (Join-Path $PSScriptRoot 'kairos.config.json'),
  [string]$Root = $env:KAIROS_DUPLEX_ROOT,
  [string]$ProfileName = 'kairos-duplex',
  [int]$ServerPort = 3193,
  [int]$UiPort = 3194,
  [int]$BridgePort = 8898,
  [switch]$AudioOnly,
  [string]$UsbPython = $env:KAIROS_USB_PYTHON,
  [ValidateRange(1,5)][int]$VideoFps = 2,
  [ValidateRange(30,85)][int]$VideoQuality = 35,
  [ValidateSet('auto','usb','wifi','webrtc')][string]$Transport
)
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.offline-only')) { throw 'Offline development copy. Live services are disabled.' }
$utf8=New-Object System.Text.UTF8Encoding($false)
$repo=Split-Path -Parent $PSScriptRoot
$parent=Split-Path -Parent $repo
if (!$Root) { $Root=Join-Path $parent 'Kairos\duplex' }
if (!$UsbPython) {
  $idfPython=Join-Path $parent 'Espressif\python_env\idf5.4_py3.11_env\Scripts\python.exe'
  if ($env:IDF_PYTHON_ENV_PATH) { $UsbPython=Join-Path $env:IDF_PYTHON_ENV_PATH 'Scripts\python.exe' }
  elseif (Test-Path -LiteralPath $idfPython -PathType Leaf) { $UsbPython=$idfPython }
  else { $UsbPython='python.exe' }
}
$config=Get-Content -LiteralPath $BaseConfig -Encoding UTF8 -Raw | ConvertFrom-Json
$baseProfile=Join-Path $HOME ('.dsh\profiles\'+$config.profileName)
$profileDir=Join-Path $HOME ('.dsh\profiles\'+$ProfileName)
$data=Join-Path $Root 'data'
$logs=Join-Path $Root 'logs'
$token=Join-Path $Root 'send.token'
$deviceRoot=Join-Path $config.dataDir 'device-gateway'
$primaryDevice=if($env:KAIROS_PRIMARY_DEVICE){$env:KAIROS_PRIMARY_DEVICE}else{'lckfb-szpi'}
$transportFile=Join-Path $Root 'transport.txt'
$wirelessModes=@{ wifi='Wi-Fi'; webrtc='WebRTC' }
$node=(Get-Command node.exe).Source
if ($profileDir -eq $baseProfile -or $ProfileName -notmatch '^[a-z0-9_-]+$') { throw 'Choose a separate profile' }
if ($Transport -and $Action -notin @('start','gateway')) {throw 'Use -Transport with start or gateway.'}

function Get-DuplexTransport {
  if ($Transport) {return $Transport.ToLowerInvariant()}
  if (!(Test-Path -LiteralPath $transportFile)) {return 'auto'}
  $mode=[IO.File]::ReadAllText($transportFile).Trim().ToLowerInvariant()
  if ($mode -notin @('auto','usb','wifi','webrtc')) {throw 'Invalid transport.txt. Choose start -Transport webrtc, wifi, usb or auto.'}
  return $mode
}
function Get-DuplexGatewayHealth {
  try {$health=Invoke-RestMethod "http://127.0.0.1:$($config.esp32BridgePort)/health" -TimeoutSec 3}
  catch {throw 'Cannot read local device gateway health.'}
  if ($health.backend -ne 'device-gateway') {throw 'Unexpected service on the gateway control port.'}
  return $health
}
function Assert-DuplexGateway($Health,[string]$Mode) {
  # Older gateways have no transport policy. Never report strict admission on one.
  $expected=if ($Health.expectedTransport) {$Health.expectedTransport} else {'auto'}
  if ($expected -ne $Mode -or ($Mode -ne 'auto' -and
      ($Health.deviceTls -ne $true -or $Health.expectedDeviceId -cne $primaryDevice))) {
    throw "Gateway configuration differs. Run stop-gateway then start -Transport $Mode."
  }
  if ($Health.connected -and $Mode -ne 'auto' -and
      ($Health.transport -ne $Mode -or $Health.deviceId -cne $primaryDevice)) {
    throw 'Unexpected device connection. Check the board and gateway before switching transports.'
  }
}
function Assert-DuplexWirelessReady {
  if (!$config.esp32GatewayHost -or $config.esp32GatewayHost -match '^(localhost\.?|127\..*|\[?::1\]?)$') {
    throw 'Wireless modes require a LAN-accessible esp32GatewayHost for the TLS device listener.'
  }
  $pidPath=Join-Path $Root 'usb.pid'
  if (Test-Path -LiteralPath $pidPath) {
    $relayId=[int][IO.File]::ReadAllText($pidPath)
    $process=Get-CimInstance Win32_Process -Filter "ProcessId=$relayId"
    if ($process -and (!$process.CommandLine -or $process.CommandLine -match '[\\/]duplex_usb\.py(?:"|\s|$)')) {
      throw 'USB relay is active. Run stop-usb before switching to a wireless mode.'
    }
  }
}

function Initialize-KairosDuplex {
  foreach($dir in @($Root,$logs,$data,"$data\kairos-inbox","$data\work","$Root\state",$profileDir,"$profileDir\node_modules")) {
    if (!(Test-Path -LiteralPath $dir)) { New-Item -Path $dir -ItemType Directory | Out-Null }
  }
  if (!(Test-Path -LiteralPath $token)) {
    $bytes=New-Object byte[] 32
    $random=[Security.Cryptography.RandomNumberGenerator]::Create()
    try {$random.GetBytes($bytes)} finally {$random.Dispose()}
    [IO.File]::WriteAllText($token,[Convert]::ToBase64String($bytes),$utf8)
  }
  foreach($file in @('cordis.yml','package.json','pnpm-workspace.yaml')) {
    if (!(Test-Path -LiteralPath "$profileDir\$file")) { Copy-Item -LiteralPath "$baseProfile\$file" -Destination "$profileDir\$file" }
  }
  if (!(Test-Path -LiteralPath "$profileDir\cordis.patch.yml")) {
    $patch=Get-Content -Raw -LiteralPath "$baseProfile\cordis.patch.yml" -Encoding UTF8
    $patch=$patch -replace '(?m)^    port: \d+\s*$',("    port: "+$ServerPort)
    $patch=$patch -replace '(?m)^    stateDir: [^\r\n]+',("    stateDir: '//?/"+$Root.Replace('\','/')+"/state'")
    $patch=$patch -replace '(?m)^    dataDir: [^\r\n]+',("    dataDir: '"+$data.Replace('\','/')+"'")
    $patch=$patch -replace '(?m)^    configDir: [^\r\n]+',("    configDir: '"+$repo.Replace('\','/')+"/config'")
    $patch=$patch -replace '(?m)^    memoRsiUrl: [^\r\n]+',"    memoRsiUrl: ''"
    $patch=$patch -replace '(?m)^    ambientEnabled: [^\r\n]+',"    ambientEnabled: false"
    $patch=$patch -replace '(?m)^    workspaceDir: [^\r\n]+',"    workspaceDir: ''"
    if($patch -notmatch "memoRsiUrl: ''" -or !$patch.Contains($data.Replace('\','/')) -or !$patch.Contains($Root.Replace('\','/')+'/state')){throw 'Profile template mismatch'}
    [IO.File]::WriteAllText("$profileDir\cordis.patch.yml",$patch,$utf8)
  }
  $upstream=(Get-Item -LiteralPath "$baseProfile\node_modules\dsh-superagent").Target | Select-Object -First 1
  foreach ($link in @(@('dsh-kairos',$repo),@('dsh-superagent',$upstream))) {
    $path=Join-Path $profileDir ('node_modules\'+$link[0])
    if (!(Test-Path -LiteralPath $path)) { New-Item -ItemType Junction -Path $path -Target $link[1] | Out-Null }
    if (@((Get-Item -LiteralPath $path).Target) -notcontains $link[1]) {throw 'Unexpected plugin path'}
  }
}
function Test-DuplexListener([int]$Port) {
  $tcp=New-Object Net.Sockets.TcpClient
  try { return $tcp.ConnectAsync('127.0.0.1',$Port).Wait(250) -and $tcp.Connected } catch { return $false } finally { $tcp.Dispose() }
}
function Sync-DuplexSources {
  # Only update this script's isolated profile, never whichever service owns a port.
  $hostId=[int][IO.File]::ReadAllText("$Root\host.pid")
  $process=Get-CimInstance Win32_Process -Filter "ProcessId=$hostId"
  if(!$process -or !$process.CommandLine.Contains("--profile $ProfileName ")) {throw 'Unexpected profile process'}
  $origin="http://127.0.0.1:$ServerPort"
  $headers=@{'x-orchestrator-request'='1';Origin=$origin;Referer="$origin/";'Sec-Fetch-Site'='same-origin'}
  $url="$origin/orchestrator/api/settings"
  for ($i=0;$i -lt 40;$i++) {
    try {
      $settings=Invoke-RestMethod $url -Headers $headers -TimeoutSec 3
      if (@($settings.sources | Where-Object { $_.id -in @('kairos-esp32','kairos-inbox') }).Count -eq 2) {break}
    } catch { if($i -eq 39) {throw} }
    Start-Sleep -Milliseconds 300
  }
  foreach ($name in @('github','kairos-esp32','kairos-inbox')) {
    $entry=$settings.sources | Where-Object { $_.id -eq $name }
    if (!$entry) {
      if ($name -eq 'github') {continue}
      throw "Missing DSH Source $name"
    }
    $value=$entry.value
    $prior=ConvertTo-Json -InputObject $value -Depth 10 -Compress
    if ($name -eq 'github') { $value.enabled=$false }
    if ($name -eq 'kairos-esp32') {
      $value.config.bridgeUrl="http://127.0.0.1:$($config.esp32BridgePort)/say"
      $value.config.device=$primaryDevice
    }
    if ($name -eq 'kairos-inbox') {
      $value.config.dir=(Join-Path $data 'kairos-inbox').Replace('\','/')
      $value.config.intervalSeconds=2
    }
    if ($prior -eq (ConvertTo-Json -InputObject $value -Depth 10 -Compress)) {continue}
    $body=ConvertTo-Json -InputObject @{revision=$entry.revision; value=$value} -Depth 10 -Compress
    $null=Invoke-RestMethod -Method Put "$url/source:$name" -ContentType 'application/json' -Headers $headers -Body $utf8.GetBytes($body) -TimeoutSec 15
  }
  $policyEntry=$settings.blocks.policy
  if ($policyEntry -and $policyEntry.value) {
    $device=$primaryDevice
    $policyValue=$policyEntry.value
    $priorPolicy=ConvertTo-Json -InputObject $policyValue -Depth 10 -Compress
    if (!$policyValue.sources) {
      $policyValue | Add-Member -NotePropertyName 'sources' -NotePropertyValue ([pscustomobject]@{}) -Force
    }
    $espPolicy=$policyValue.sources.PSObject.Properties['kairos-esp32'].Value
    if (!$espPolicy) {
      $espPolicy=[pscustomobject]@{ allowed = @([pscustomobject]@{ id = $device; name = 'Kairos Voice' }); admission = [pscustomobject]@{} }
      $policyValue.sources | Add-Member -NotePropertyName 'kairos-esp32' -NotePropertyValue $espPolicy -Force
    } else {
      $allowedList=@($espPolicy.allowed)
      if (@($allowedList | Where-Object { $_.id -eq $device }).Count -eq 0) {
        $allowedList += [pscustomobject]@{ id = $device; name = 'Kairos Voice' }
        $espPolicy.allowed = $allowedList
      }
      if (!$espPolicy.PSObject.Properties['admission']) {
        $espPolicy | Add-Member -NotePropertyName 'admission' -NotePropertyValue ([pscustomobject]@{}) -Force
      }
    }
    # Only an installed, enabled Home source admits the paired app actor.
    if ($settings.sources | Where-Object { $_.id -eq 'kairos-home' -and $_.installed -and $_.value.enabled }) {
      $homePolicy=[pscustomobject][ordered]@{
        allowed = @([pscustomobject][ordered]@{ id = 'parent'; name = 'Kairos Home' })
        admission = [pscustomobject]@{}
      }
      $policyValue.sources | Add-Member -NotePropertyName 'kairos-home' -NotePropertyValue $homePolicy -Force
    }
    $nextPolicy=ConvertTo-Json -InputObject $policyValue -Depth 10 -Compress
    if ($priorPolicy -ne $nextPolicy) {
      $body=ConvertTo-Json -InputObject @{revision=$policyEntry.revision; value=$policyValue} -Depth 10 -Compress
      $null=Invoke-RestMethod -Method Put "$url/policy" -ContentType 'application/json' -Headers $headers -Body $utf8.GetBytes($body) -TimeoutSec 15
    }
  }
}
function Start-DuplexComponent([string]$Label,[string]$Exe,[string[]]$ArgList,[int]$Port) {
  $pidPath="$Root\$Label.pid"
  if(Test-DuplexListener $Port) {
    if((Test-Path -LiteralPath $pidPath) -and (Get-Process -Id ([int][IO.File]::ReadAllText($pidPath)) -ErrorAction SilentlyContinue)){return}
    throw "Port $Port is occupied"
  }
  $stamp=Get-Date -Format 'yyyyMMdd-HHmmss'
  $parts=foreach($arg in $ArgList){if($arg -match '\s'){'"'+$arg+'"'}else{$arg}}
  $priorHome=$env:KAIROS_HOME_ROOT
  $priorDays=$env:KAIROS_HOME_DAYS
  $priorGit=@()
  try {
    $marker=Join-Path $Root 'home.enabled'
    if ($Label -in @('host','gateway') -and (Test-Path -LiteralPath $marker -PathType Leaf)) {
      $days=[IO.File]::ReadAllText($marker).Trim()
      if ($days -notin @('1','7')) {throw 'Invalid Home retention. Run home.ps1 setup again.'}
      $env:KAIROS_HOME_ROOT=(Get-Item -LiteralPath $Root).FullName
      $env:KAIROS_HOME_DAYS=$days
    }
    # DSH strips KEY_n in Worker environments. Do not inherit an orphaned
    # GIT_CONFIG_COUNT from the launching terminal into the long-lived Host.
    if ($Label -eq 'host') {
      $priorGit=@(Get-ChildItem Env: | Where-Object { $_.Name -match '^GIT_CONFIG_(COUNT|(KEY|VALUE)_[0-9]+)$' })
      foreach ($item in $priorGit) { [Environment]::SetEnvironmentVariable($item.Name,$null,'Process') }
    }
    $proc=Start-Process -FilePath $Exe -ArgumentList $parts -WorkingDirectory $repo -WindowStyle Hidden -PassThru -RedirectStandardOutput "$logs\$Label-$stamp.out" -RedirectStandardError "$logs\$Label-$stamp.err"
  } finally {
    foreach ($item in $priorGit) { [Environment]::SetEnvironmentVariable($item.Name,$item.Value,'Process') }
    $env:KAIROS_HOME_ROOT=$priorHome
    $env:KAIROS_HOME_DAYS=$priorDays
  }
  [IO.File]::WriteAllText($pidPath,[string]$proc.Id,$utf8)
  for($i=0;$i -lt 80;$i++) {
    if($proc.HasExited){throw "$Label exited. Inspect $logs\$Label-$stamp.err"}
    if(Test-DuplexListener $Port){Write-Output "$Label ready on $Port";return}
    Start-Sleep -Milliseconds 300
  }
  throw "$Label did not listen on $Port"
}
function Get-DuplexUsbBinding {
  $binding=Join-Path $Root 'usb.json'
  if (!(Test-Path -LiteralPath $binding)) {throw 'No USB binding. Check the controller serial number and port first.'}
  try {$bound=Get-Content -LiteralPath $binding -Encoding UTF8 -Raw | ConvertFrom-Json}
  catch {throw 'Cannot parse usb.json.'}
  if ($bound.port -cnotmatch '^COM[1-9]\d*$' -or !$bound.serial -or $bound.device -cne $primaryDevice) {
    throw 'Verify the bound port, serial and primary device in usb.json.'
  }
  return $bound
}
function Test-DuplexUsbBoard($Health,$Bound) {
  return $Health.connected -and $Health.transport -eq 'usb' -and $Health.deviceId -ceq $Bound.device
}
function Start-DuplexUsb([string]$Mode) {
  $pidPath=Join-Path $Root 'usb.pid'
  $binding=Join-Path $Root 'usb.json'
  $relay=Join-Path $PSScriptRoot 'duplex_usb.py'
  $h=Get-DuplexGatewayHealth
  if ($h.expectedTransport -in $wirelessModes.Keys) {
    throw "Gateway requires $($wirelessModes[$h.expectedTransport]). Run stop-gateway then start -Transport usb."
  }
  if ($h.expectedTransport -eq 'usb') {Assert-DuplexGateway $h 'usb'}
  if ($h.connected -and $h.transport -ne 'usb') {
    if ($Mode -eq 'auto' -and $h.transport -in $wirelessModes.Keys) {
      Write-Output "$($wirelessModes[$h.transport]) board already connected. Skipping USB."
      return
    }
    throw 'A non-USB device is connected. Disconnect it before starting USB.'
  }
  if (!(Test-DuplexListener $config.esp32GatewayPort)) {throw 'Start the device gateway first'}
  $bound=Get-DuplexUsbBinding
  if (Test-Path -LiteralPath $pidPath) {
    $oldId=[int][IO.File]::ReadAllText($pidPath)
    $old=Get-CimInstance Win32_Process -Filter "ProcessId=$oldId"
    if ($old -and $old.CommandLine.Contains($relay)) {
      if ((Test-DuplexUsbBoard $h $bound) -and $h.display) {return}
      Stop-DuplexComponent 'usb' $relay
      Start-Sleep -Milliseconds 300
    }
  }
  $relayArgs=@('-B','-u',$relay,'--binding',$binding,'--cert',"$deviceRoot\server.cert.pem",
    '--token-file',"$deviceRoot\device.token",'--ws-port',[string]$config.esp32GatewayPort)
  $parts=foreach($arg in $relayArgs){if($arg -match '\s'){'"'+$arg+'"'}else{$arg}}
  for ($attempt=1; $attempt -le 2; $attempt++) {
    $stamp=Get-Date -Format 'yyyyMMdd-HHmmss'
    $proc=Start-Process -FilePath $UsbPython -ArgumentList $parts -WorkingDirectory $repo -WindowStyle Hidden -PassThru -RedirectStandardOutput "$logs\usb-$stamp.out" -RedirectStandardError "$logs\usb-$stamp.err"
    [IO.File]::WriteAllText($pidPath,[string]$proc.Id,$utf8)
    $displayFalseCount=0
    $maxWait=if($attempt -eq 1){20}else{35}
    for ($i=0; $i -lt $maxWait; $i++) {
      if ($proc.HasExited) {throw "USB relay exited. See $logs\usb-$stamp.err"}
      try {$h=Get-DuplexGatewayHealth} catch {Stop-DuplexComponent 'usb' $relay; throw}
      if ($h.connected -and !(Test-DuplexUsbBoard $h $bound)) {
        Stop-DuplexComponent 'usb' $relay
        if ($Mode -eq 'auto' -and $h.transport -in $wirelessModes.Keys) {
          Write-Output "$($wirelessModes[$h.transport]) board connected. USB relay stopped."
          return
        }
        throw 'Unexpected board handshake. USB relay stopped.'
      }
      if ($h.connected -and $h.display) {Write-Output 'USB board online';return}
      if ($attempt -eq 1 -and $h.connected -and $h.display -eq $false) {
        $displayFalseCount++
        if ($displayFalseCount -ge 4) {break}
      } else {$displayFalseCount=0}
      Start-Sleep -Milliseconds 300
    }
    # Silence can mean wireless firmware, an unplugged device, or an unrelated COM
    # port. Only a verified USB hello with explicit display=false permits recovery.
    Stop-DuplexComponent 'usb' $relay
    if ($attempt -ne 1 -or $displayFalseCount -lt 4) {break}
    Write-Output 'USB display unavailable. Resetting the bound USB board once...'
    Start-Sleep -Milliseconds 400
    & $UsbPython -m esptool --port $bound.port --after hard_reset chip_id 2>&1 | Out-Null
    Start-Sleep -Milliseconds 2500
  }
  throw 'USB handshake incomplete. Check the binding and firmware, or choose start -Transport wifi or webrtc for a wireless board.'
}
function Stop-DuplexComponent([string]$Label,[string]$Match) {
  if(!(Test-Path -LiteralPath "$Root\$Label.pid")){return}
  $idToStop=[int][IO.File]::ReadAllText("$Root\$Label.pid")
  $p=Get-CimInstance Win32_Process -Filter "ProcessId=$idToStop"
  if($p -and $p.CommandLine.Contains($Match)){
    Stop-Process -Id $idToStop -ErrorAction Stop
    Wait-Process -Id $idToStop -ErrorAction SilentlyContinue -Timeout 10
  }
}
if($Action -in @('stop','stop-usb')){Stop-DuplexComponent 'usb' "$PSScriptRoot\duplex_usb.py"}
if($Action -in @('stop','stop-bridge')){Stop-DuplexComponent 'bridge' "$PSScriptRoot\feishu-bridge.mjs"}
if($Action -in @('stop','stop-host')){Stop-DuplexComponent 'host' "--profile $ProfileName"}
if($Action -in @('stop','stop-gateway')){Stop-DuplexComponent 'gateway' "$PSScriptRoot\esp32-device-gateway.mjs"}
if($Action -like 'stop*'){return}
if($Action -eq 'status'){
  $savedMode=Get-DuplexTransport
  $health=Get-DuplexGatewayHealth
  $rtc=$health.expectedTransport -eq 'webrtc' -or $health.transport -eq 'webrtc'
  $listener=if ($rtc) {'WebRTC signaling WSS'} else {'Device WSS'}
  "Startup transport $savedMode | $listener port $($config.esp32GatewayPort) | Local HTTP port $($config.esp32BridgePort)"
  # Keep SDP, ICE candidates and peer identifiers out of the console.
  $fields=@('connected','firmware','firmwareBuild','expectedTransport','transport','deviceTls','display','displayBlocked',
    'autonomous','standalone','omniReady','omniVad','opus','audioStream','audioFrames','audioAgeMs','maxAudioGapMs',
    'audioInvalid','audioGaps','audioDuringPlay','videoDisabled','videoChunks','videoReceived','videoDropped',
    'incompleteFrames','frameAgeMs')
  $deviceFields=@('dmaLargest','internalFree','wsStackLeft','wifiRssiDbm','audioOverruns','audioEncodeErrors',
    'audioSendErrors','maxAudioSendMs','playbackStalls','framesSent','framesDropped','videoAckTimeouts','videoAcks',
    'videoPreempted','maxVideoSendMs')
  if ($rtc) {
    $deviceFields+=@('rtcRx','rtcLost','rtcLate','rtcTxDropped')
    $fields+=@{Name='rtcStats'; Expression={if ($_.rtcStats) {$_.rtcStats | Select-Object rtpIn,rtpOut,rtpLost,rtpLate}}}
  }
  $fields+=@{Name='deviceStats'; Expression={if ($_.deviceStats) {$_.deviceStats | Select-Object -Property $deviceFields}}}
  $health | Select-Object -Property $fields
  "Host $(Test-DuplexListener $ServerPort) Panel $(Test-DuplexListener $UiPort) Feishu $(Test-DuplexListener $BridgePort)"
  return
}
if ($Action -in @('start','gateway')) {
  $mode=Get-DuplexTransport
  if ($mode -in $wirelessModes.Keys) {Assert-DuplexWirelessReady}
  if ($mode -eq 'usb' -and $Action -eq 'start') {$null=Get-DuplexUsbBinding}
  if (Test-DuplexListener $config.esp32BridgePort) {Assert-DuplexGateway (Get-DuplexGatewayHealth) $mode}
}
Initialize-KairosDuplex
if($Action -eq 'setup'){return}
$env:KAIROS_DATA_DIR=$data
$env:KAIROS_CONFIG_DIR="$repo\config"
$env:KAIROS_DUPLEX_ROOT=$Root
$env:KAIROS_DUPLEX_UI_PORT=[string]$UiPort
$env:KAIROS_BRIDGE_PORT=[string]$BridgePort
$env:KAIROS_ESP32_BRIDGE_PORT=[string]$config.esp32BridgePort
$env:KAIROS_DEVICE_GATEWAY_TOKEN=[IO.File]::ReadAllText("$deviceRoot\device.token").Trim()
$env:KAIROS_FEISHU_SEND_TOKEN=[IO.File]::ReadAllText($token).Trim()
$env:KAIROS_FEISHU_SEND_URL="http://127.0.0.1:$BridgePort/send"
$env:KAIROS_FEISHU_ALLOWED_USERS_FILE="$Root\allowed-users"
$env:KAIROS_FEISHU_SELECTED_CHAT_FILE="$Root\selected-chat"
$env:KAIROS_FEISHU_NICKNAMES_FILE="$Root\nicknames.json"
$env:KAIROS_DUPLEX_STANDALONE='0'
if(!$env:KAIROS_VLM_API_KEY){$env:KAIROS_VLM_API_KEY=[Environment]::GetEnvironmentVariable('KAIROS_VLM_API_KEY','User')}
if(!$env:KAIROS_VLM_URL){$env:KAIROS_VLM_URL='https://maas.qianwenaiapi.com/compatible-mode/v1'}
if(!$env:KAIROS_VLM_MODEL){$env:KAIROS_VLM_MODEL='qwen3-vl-plus'}
if($Action -in @('gateway','start')){
  if ($AudioOnly) { $env:KAIROS_DUPLEX_VIDEO_DISABLED='1' }
  if ($PSBoundParameters.ContainsKey('VideoFps') -or !$env:KAIROS_DUPLEX_VIDEO_FPS) { $env:KAIROS_DUPLEX_VIDEO_FPS=[string]$VideoFps }
  if ($PSBoundParameters.ContainsKey('VideoQuality') -or !$env:KAIROS_DUPLEX_VIDEO_QUALITY) { $env:KAIROS_DUPLEX_VIDEO_QUALITY=[string]$VideoQuality }
  if(!$env:KAIROS_VLM_API_KEY){throw 'Missing KAIROS_VLM_API_KEY'}
  $gatewayArgs=@("$PSScriptRoot\esp32-device-gateway.mjs",'--host',$config.esp32GatewayHost,'--ws-port',$config.esp32GatewayPort,
    '--port',$config.esp32BridgePort,'--data-dir',$data,'--token-file',"$deviceRoot\device.token",
    '--tls-cert-file',"$deviceRoot\server.cert.pem",'--tls-key-file',"$deviceRoot\server.key.pem",
    '--utterance-url',"http://127.0.0.1:$ServerPort/kairos/api/esp32/utterance",
    '--prompts-dir',"$repo\config\prompts",'--omni-model',$config.esp32OmniModel,'--omni-voice',$config.esp32OmniVoice,'--tts-backend','windows')
  if ($mode -ne 'auto') {
    if ($primaryDevice -cnotmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$') {throw 'Invalid primary device name.'}
    $gatewayArgs+=@('--device-transport',$mode,'--device-id',$primaryDevice)
  }
  Start-DuplexComponent 'gateway' $node $gatewayArgs $config.esp32BridgePort
  $gatewayHealth=Get-DuplexGatewayHealth
  Assert-DuplexGateway $gatewayHealth $mode
  if ($mode -in $wirelessModes.Keys) {
    if ($gatewayHealth.connected) {Write-Output "$($wirelessModes[$mode]) board connected."}
    elseif ($mode -eq 'webrtc') {Write-Output "WebRTC signaling ready on WSS port $($config.esp32GatewayPort). Waiting for the board."}
    else {Write-Output "Wi-Fi gateway ready on WSS port $($config.esp32GatewayPort). Waiting for the board."}
  }
}
if ($Action -eq 'usb') {Start-DuplexUsb 'usb'}
if ($Action -eq 'start' -and $mode -in @('usb','auto') -and (Test-Path -LiteralPath "$Root\usb.json")) {
  Start-DuplexUsb $mode
}
function Show-DuplexUrls {
  # The URL in the host log may contain a DSH access token.
  Write-Output ''
  Write-Output '=== Kairos Duplex Web UI ==='
  Write-Output "DSH 完整界面: http://127.0.0.1:$ServerPort/ （首次登录链接见本机 host 日志）"
  Write-Output "Kairos 实时工作台: http://127.0.0.1:$UiPort/"
}
if($Action -in @('host','start')){
  $runningHost=Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains("--profile $ProfileName ") }
  if(!$runningHost -and (Test-Path -LiteralPath "$Root\state.lock")){
    Remove-Item -LiteralPath "$Root\state.lock" -Recurse -Force
  }
  $env:ELECTRON_RUN_AS_NODE='1'
  try { Start-DuplexComponent 'host' $config.dshExe @('--expose-internals',$config.dshCli,'--profile',$ProfileName,'--no-open') $ServerPort }
  finally { Remove-Item -LiteralPath Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
  Sync-DuplexSources
  if($Action -eq 'host'){ Show-DuplexUrls }
}
if($Action -in @('bridge','start')){
  if(Test-DuplexListener $config.bridgePort){throw 'Stop original Feishu consumer first'}
  $argsBridge=@("$PSScriptRoot\feishu-bridge.mjs",'--inbox',"$data\kairos-inbox",'--chats',($config.feishuAllowedChats -join ','),'--send-port',$BridgePort,'--files-root',"$data\work")
  Start-DuplexComponent 'bridge' $node $argsBridge $BridgePort
  if($Action -eq 'start'){
    if ($Transport) {[IO.File]::WriteAllText($transportFile,$mode,$utf8)}
    Show-DuplexUrls
  }
}
