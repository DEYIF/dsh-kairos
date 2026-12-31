import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

// Exercise the real PowerShell dispatcher, argument building, preference file and
// handshake loops. Replace all service, network and hardware boundaries in a copy
// under an isolated root. No local credentials, real profile or board are needed.
const doubles = String.raw`
function Initialize-KairosDuplex {}
function Sync-DuplexSources {}
function Start-Sleep {}
function Stop-DuplexComponent { $global:stops++ }
function Get-CimInstance {
  if ($global:relayActive) {return @{CommandLine="$PSScriptRoot\duplex_usb.py"}}
}
function Test-DuplexListener([int]$Port) {
  if ($Port -eq 8799) {return $true}
  return ($Port -eq 8796 -and $global:gatewayRunning)
}
function Invoke-RestMethod {return [pscustomobject]$global:health}
function Start-DuplexComponent([string]$Label,[string]$Exe,[string[]]$ArgList,[int]$Port) {
  if ($Label -eq 'bridge' -and $global:failBridge) {throw 'Simulated bridge failure'}
  if ($Label -ne 'gateway') {return}
  $i=[array]::IndexOf($ArgList,'--device-transport')
  $j=[array]::IndexOf($ArgList,'--device-id')
  if ($i -ge 0 -or $j -ge 0) {
    if ($i -lt 0 -or $j -lt 0) {throw 'Incomplete gateway policy'}
    $global:health.expectedTransport=$ArgList[$i+1]
    $global:health.expectedDeviceId=$ArgList[$j+1]
  }
}
function Start-Process {
  $global:opens++
  if ($global:usbReply -ne 'silent') {
    $global:health.connected=$true
    $global:health.transport=$global:usbReply
    $global:health.deviceId='fixture-board'
    $global:health.display=(!$global:displayFailure -or $global:resets -gt 0)
  }
  return @{Id=1; HasExited=$false}
}
function Invoke-FixtureReset { $global:resets++ }
`

const cases = String.raw`
$ErrorActionPreference='Stop'
$env:KAIROS_PRIMARY_DEVICE='fixture-board'
$env:KAIROS_VLM_API_KEY='fixture'
$options=@{Root=$PSScriptRoot; BaseConfig="$PSScriptRoot\base.json"; UsbPython='Invoke-FixtureReset'}
function Clear-Fixture {
  $global:opens=$global:stops=$global:resets=0
  $global:gatewayRunning=$global:relayActive=$global:failBridge=$global:displayFailure=$false
  $global:usbReply='usb'
  $global:health=@{backend='device-gateway'; connected=$false; expectedTransport='auto'; deviceTls=$true}
}
function Assert-Case([bool]$Pass,[string]$Name) {
  if (!$Pass) {throw "Case failed $Name"}
}
function Expect-Failure([scriptblock]$Run,[string]$Pattern) {
  try { & $Run | Out-Null }
  catch { if ($_.Exception.Message -match $Pattern) {return}; throw }
  throw "Expected failure $Pattern"
}
function Saved-Mode {return [IO.File]::ReadAllText("$PSScriptRoot\transport.txt")}
function Set-FixtureBinding {
  '{"port":"COM123","serial":"placeholder","device":"fixture-board"}' | Set-Content usb.json
}
Clear-Fixture
Set-FixtureBinding
& .\launcher.ps1 start @options | Out-Null
Assert-Case ($opens -eq 1 -and $health.expectedTransport -eq 'auto' -and !(Test-Path transport.txt)) 'first launch'

Clear-Fixture
'malformed' | Set-Content usb.json
$startup=& .\launcher.ps1 start @options -Transport WiFi | Out-String
Assert-Case ($startup -match 'Waiting for the board' -and $startup -notmatch 'private-marker') 'safe startup output'
Assert-Case ($opens -eq 0 -and $stops -eq 0 -and $health.expectedTransport -eq 'wifi' -and
  $health.expectedDeviceId -eq 'fixture-board' -and (Saved-Mode) -eq 'wifi') 'strict wireless'
$status=& .\launcher.ps1 status @options | Out-String
Assert-Case ($status -match 'Startup transport wifi' -and $status -match 'expectedTransport\s*:\s*wifi' -and
  $status -notmatch 'fixture-board') 'status shows policy without identifiers'
Clear-Fixture
& .\launcher.ps1 start @options | Out-Null
Assert-Case ($opens -eq 0 -and $health.expectedTransport -eq 'wifi') 'reuse preference'
Expect-Failure {& .\launcher.ps1 usb @options} 'Gateway requires Wi-Fi'
Expect-Failure {& .\launcher.ps1 start -Transport usb @options} 'Cannot parse usb.json'
Assert-Case ($opens -eq 0 -and (Saved-Mode) -eq 'wifi') 'never open serial in wireless mode'

Clear-Fixture
& .\launcher.ps1 gateway -Transport usb @options | Out-Null
Assert-Case ($health.expectedTransport -eq 'usb' -and (Saved-Mode) -eq 'wifi') 'gateway override is temporary'
$gatewayRunning=$true
Expect-Failure {& .\launcher.ps1 start @options} 'stop-gateway'
$health.expectedTransport='wifi'
$health.deviceTls=$false
Expect-Failure {& .\launcher.ps1 start @options} 'stop-gateway'
$health.deviceTls=$true
$health.expectedDeviceId='different'
Expect-Failure {& .\launcher.ps1 start @options} 'stop-gateway'
$health.Remove('expectedTransport')
Expect-Failure {& .\launcher.ps1 start @options} 'stop-gateway'
$relayActive=$true
Expect-Failure {& .\launcher.ps1 start @options} 'stop-usb'
Assert-Case ($opens -eq 0 -and $stops -eq 0) 'running state unchanged'

Clear-Fixture
$startup=& .\launcher.ps1 start -Transport WebRTC @options | Out-String
Assert-Case ($startup -match 'WebRTC signaling ready on WSS port 8799' -and $startup -match 'Waiting for the board' -and
  $startup -notmatch 'board connected') 'signaling alone never reports a live WebRTC peer'
Assert-Case ($health.expectedTransport -eq 'webrtc' -and $health.expectedDeviceId -eq 'fixture-board' -and
  $opens -eq 0 -and (Saved-Mode) -eq 'webrtc') 'strict WebRTC does not need a USB binding'
Expect-Failure {& .\launcher.ps1 usb @options} 'Gateway requires WebRTC'
Clear-Fixture
& .\launcher.ps1 start @options | Out-Null
Assert-Case ($opens -eq 0 -and $health.expectedTransport -eq 'webrtc') 'reuse WebRTC preference'
$gatewayRunning=$true
$health.deviceTls=$false
Expect-Failure {& .\launcher.ps1 start @options} 'stop-gateway'
$health.deviceTls=$true
$health.connected=$true
$health.deviceId='fixture-board'
$health.transport='wifi'
Expect-Failure {& .\launcher.ps1 start @options} 'Unexpected device'
$health.transport='webrtc'
$health.rtcStats=[pscustomobject]@{rtpIn=60; rtpOut=51; rtpLost=2; rtpLate=1; candidate='private-marker'}
$health.deviceStats=[pscustomobject]@{rtcRx=50; rtcLost=1; rtcLate=0; rtcTxDropped=3; sdp='private-marker'}
$startup=& .\launcher.ps1 start @options | Out-String
$status=& .\launcher.ps1 status @options | Out-String -Width 1024
Assert-Case ($startup -match 'WebRTC board connected' -and $status -match 'WebRTC signaling WSS port 8799' -and
  $status -match 'rtpIn=60' -and $status -match 'rtpLate=1' -and $status -match 'rtcRx=50' -and
  $status -match 'rtcTxDropped=3' -and $status -notmatch 'private-marker|fixture-board') 'WebRTC status lists only metrics'
Expect-Failure {& .\launcher.ps1 start -Transport wifi @options} 'stop-gateway'
$relayActive=$true
Expect-Failure {& .\launcher.ps1 start @options} 'stop-usb'
Assert-Case ($opens -eq 0 -and $resets -eq 0 -and (Saved-Mode) -eq 'webrtc') 'no WebRTC fallback or serial reset'

Clear-Fixture
Set-FixtureBinding
$failBridge=$true
Expect-Failure {& .\launcher.ps1 start -Transport usb @options} 'Simulated bridge failure'
Assert-Case ((Saved-Mode) -eq 'webrtc') 'failed start preserves preference'
Clear-Fixture
& .\launcher.ps1 start -Transport usb @options | Out-Null
Assert-Case ($health.expectedTransport -eq 'usb' -and $opens -eq 1 -and (Saved-Mode) -eq 'usb') 'USB rollback'

Clear-Fixture
$health.connected=$true
$health.transport='wifi'
& .\launcher.ps1 start -Transport auto @options | Out-Null
Assert-Case ($opens -eq 0 -and (Saved-Mode) -eq 'auto') 'auto protects connected Wi-Fi'
Expect-Failure {& .\launcher.ps1 usb @options} 'non-USB device'
Clear-Fixture
$usbReply='wifi'
& .\launcher.ps1 start @options | Out-Null
Assert-Case ($opens -eq 1 -and $stops -eq 1 -and $resets -eq 0) 'Wi-Fi wins handshake race'
Clear-Fixture
$health.connected=$true
$health.transport='webrtc'
& .\launcher.ps1 start @options | Out-Null
Assert-Case ($opens -eq 0 -and $resets -eq 0) 'auto protects connected WebRTC'
Clear-Fixture
$usbReply='webrtc'
& .\launcher.ps1 start @options | Out-Null
Assert-Case ($opens -eq 1 -and $stops -eq 1 -and $resets -eq 0) 'WebRTC wins handshake race'
Clear-Fixture
$usbReply='silent'
Expect-Failure {& .\launcher.ps1 start @options} 'USB handshake incomplete'
Assert-Case ($opens -eq 1 -and $stops -eq 1 -and $resets -eq 0) 'no blind hardware reset'
Clear-Fixture
$displayFailure=$true
& .\launcher.ps1 start @options | Out-Null
Assert-Case ($opens -eq 2 -and $stops -eq 1 -and $resets -eq 1) 'verified USB display recovery'
Clear-Fixture
'invalid' | Set-Content transport.txt
Expect-Failure {& .\launcher.ps1 start @options} 'Invalid transport'
((Get-Content base.json -Raw) -replace '0\.0\.0\.0','127.0.0.1') | Set-Content base.json
Expect-Failure {& .\launcher.ps1 start -Transport wifi @options} 'LAN-accessible'
Expect-Failure {& .\launcher.ps1 start -Transport webrtc @options} 'LAN-accessible'
Assert-Case ($opens -eq 0) 'invalid preference fails closed'
Write-Output 'passed'
`

// Hosted Windows runners can spend more than 10 s starting Windows PowerShell
// for the first time. Bound each child and leave time for both and cleanup.
const shellTimeout = 40_000
test.skipIf(process.platform !== 'win32')('duplex launcher persists admission only after success and protects Wi-Fi from USB recovery', {
  timeout: 2 * shellTimeout + 10_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kairos-launcher-'))
  try {
    const source = await readFile('scripts/duplex.ps1', 'utf8')
    const dispatch = "if($Action -in @('stop','stop-usb'))"
    expect(source).toContain(dispatch)
    await mkdir(join(root, 'device-gateway'))
    await mkdir(join(root, 'logs'))
    await Promise.all([
      writeFile(join(root, 'launcher.ps1'), source.replace(dispatch, () => doubles + dispatch)),
      writeFile(join(root, 'cases.ps1'), cases),
      writeFile(join(root, 'kairos.config.json'), JSON.stringify({ dataDir: root, esp32BridgePort: 8796 })),
      writeFile(join(root, 'base.json'), JSON.stringify({
        feishuAllowedChats: ['fixture'], dataDir: root, esp32GatewayHost: '0.0.0.0', esp32GatewayPort: 8799, esp32BridgePort: 8796,
      })),
      writeFile(join(root, 'device-gateway', 'device.token'), 'fixture'),
      writeFile(join(root, 'device-gateway', 'server.cert.pem'), 'fixture'),
      writeFile(join(root, 'device-gateway', 'server.key.pem'), 'fixture'),
      writeFile(join(root, 'send.token'), 'fixture'),
      writeFile(join(root, 'logs', 'host-fixture.out'), 'dsh web: http://127.0.0.1:3193/?login=private-marker'),
    ])
    // On Windows PowerShell 5.1, -File binds default parameters before PSScriptRoot is available.
    function runFixture(file: string, ...args: string[]) {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', file, ...args], { cwd: root, windowsHide: true, encoding: 'utf8', timeout: shellTimeout })
      if (result.error) throw result.error
      expect(result.status, `${file} ${result.signal ?? ''}\n${result.stderr}`).toBe(0)
      return result.stdout.trim()
    }
    expect(runFixture('launcher.ps1', 'status', '-Root', root)).toContain('Gateway offline')
    expect(runFixture('cases.ps1')).toBe('passed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
