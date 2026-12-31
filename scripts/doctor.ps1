[CmdletBinding()]
param(
  [switch]$HostReady,
  [string]$ProfileName = 'kairos-duplex',
  [string]$Root = $env:KAIROS_DUPLEX_ROOT
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (!$Root) { $Root = Join-Path (Split-Path -Parent $repo) 'Kairos\duplex' }
if ($ProfileName -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Invalid profile name' }
$profileDir = Join-Path $HOME ('.dsh\profiles\' + $ProfileName)
$problems = 0

function Write-KairosCheck([string]$Label, [bool]$Ok, [string]$Hint, [bool]$Required = $false) {
  if ($Ok) { Write-Output "[OK] $Label"; return }
  if ($Required) { $script:problems++; Write-Output "[FAIL] $Label - $Hint" }
  else { Write-Output "[optional] $Label - $Hint" }
}
function Test-KairosFile([string]$Path) {
  return ($Path -and (Test-Path -LiteralPath $Path -PathType Leaf))
}

$node = Get-Command node.exe -ErrorAction SilentlyContinue
$validNode = $false
if ($node) {
  $version = [version]((& $node.Source --version).Trim().TrimStart('v'))
  $validNode = ($version.Major -eq 22 -and $version.Minor -ge 19) -or $version.Major -ge 24
}
Write-KairosCheck 'Node.js' $validNode 'Use Node 22.19+ (22.x) or >=24' $true
foreach ($program in @('git', 'pnpm')) {
  Write-KairosCheck $program ([bool](Get-Command $program -ErrorAction SilentlyContinue)) 'Install and add to PATH' $true
}
Write-KairosCheck 'Kairos Host bundle' (Test-KairosFile "$repo\lib\index.js") 'Run pnpm install and pnpm build' $true
foreach ($file in @('duplex.html', 'memory.html', 'home\index.html', 'prompts\run-intent.md')) {
  Write-KairosCheck $file (Test-KairosFile "$repo\config\$file") 'Restore files from the repository' $true
}

$path = Join-Path $PSScriptRoot 'kairos.config.json'
$cfg = $null
if (Test-KairosFile $path) {
  try { $cfg = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop }
  catch { Write-KairosCheck 'Private JSON' $false 'Check syntax in scripts\kairos.config.json' $true }
}
Write-KairosCheck 'Private configuration' ([bool]$cfg.dataDir) 'Run scripts\setup.ps1' $HostReady
$upstream = $env:DSH_SUPERAGENT_ROOT
if (!$upstream) { $upstream = $cfg.superagentDir }
if (!$upstream) { $upstream = Join-Path $profileDir 'node_modules\dsh-superagent' }
Write-KairosCheck 'Superagent' (Test-KairosFile "$upstream\lib\index.js") 'Run setup or set DSH_SUPERAGENT_ROOT' $HostReady
$desktop = (Test-KairosFile $cfg.dshExe) -and $cfg.dshCli -and
  ((Test-KairosFile $cfg.dshCli) -or (Test-KairosFile (Join-Path (Split-Path -Parent $cfg.dshExe) 'resources\app.asar')))
Write-KairosCheck 'DSH desktop' $desktop 'Configure dshExe and dshCli in private configuration' $HostReady
Write-KairosCheck 'DSH profile' ((Test-KairosFile "$profileDir\cordis.patch.yml") -and
  (Test-KairosFile "$profileDir\node_modules\dsh-kairos\lib\index.js") -and (Test-KairosFile "$Root\send.token")) 'Run duplex.ps1 setup' $HostReady

if ($cfg.dataDir) {
  $device = Join-Path $cfg.dataDir 'device-gateway'
  $tls = (Test-KairosFile "$device\server.cert.pem") -and (Test-KairosFile "$device\server.key.pem") -and (Test-KairosFile "$device\device.token")
  Write-KairosCheck 'ESP32 TLS' $tls 'For the gateway see scripts\esp32-cert-gen.ps1'
  Write-KairosCheck 'Feishu' ([bool]$cfg.feishuAllowedChats.Count) 'Configure feishuAllowedChats only if needed'
}
Write-KairosCheck 'Home' (Test-KairosFile "$Root\home.enabled") 'Run home.ps1 setup before starting Host'
Write-KairosCheck 'Memo-RSI Python' (Test-KairosFile "$repo\services\memo-rsi-service\.venv\Scripts\python.exe") 'Use setup.ps1 -WithMemoRsi for the standalone service'
foreach ($name in @('KAIROS_VLM_API_KEY', 'DASHSCOPE_API_KEY')) {
  Write-KairosCheck $name ([bool][Environment]::GetEnvironmentVariable($name, 'Process')) 'Set only for the relevant provider'
}
if ($problems) { exit 1 }
Write-Output 'Required checks passed.'
