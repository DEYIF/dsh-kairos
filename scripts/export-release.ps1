[CmdletBinding()]
param(
  [string]$SourceDir = (Split-Path -Parent $PSScriptRoot),
  [string]$TargetDir = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'dsh-kairos-public'),
  [switch]$SkipAudit
)

$ErrorActionPreference = 'Stop'

$resolvedSource = (Resolve-Path -LiteralPath $SourceDir).Path
if (-not (Test-Path -LiteralPath $TargetDir)) {
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}
$resolvedTarget = (Resolve-Path -LiteralPath $TargetDir).Path

if ($resolvedSource -ieq $resolvedTarget) {
  throw "SourceDir and TargetDir must be different directories: $resolvedSource"
}

$excludedDirs = @(
  '.git',
  'node_modules',
  'lib',
  'data',
  '.tmp',
  '.tmp-dsh',
  '.pytest_cache',
  '__pycache__',
  '.venv',
  'vendor',
  'coverage',
  'promo',
  '.scratch',
  'docs\adr',
  'docs\internal',
  'managed_components',
  'build',
  '.esphome',
  '.pio'
)

$excludedFilePatterns = @(
  'STAGE-SUMMARY.md',
  'AGENTS.md',
  'HANDOFF.md',
  'GLOSSARY.md',
  'docs\panel.png',
  'docs\DEMO-SCRIPT.md',
  'docs\OBSERVATION-ROLLOUT.md',
  'docs\ESP32-DEMO.md',
  'docs\FUTURE-WORK.md',
  'docs\MEMORY-ARCHIVE.md',
  'docs\architecture-cover.png',
  'docs\Kairos-*',
  'docs\advisor-*',
  'scripts\README.txt',
  'firmware\lckfb-szpi-esp32s3\README.md',
  'firmware\lckfb-szpi-idf-minimal\README.md',
  'config\prompts\README.md',
  'config\prompts\tools\README.md',
  'scripts\kairos.config.json',
  'scripts\kairos-rsi.config.json',
  'scripts\kairos-rsi.config.example.json',
  '.env',
  '.env.local',
  '*.log',
  '*.pyc',
  '*.pdf',
  '*.docx',
  '*.pem',
  '*.key',
  '*.token',
  'kairos_secrets.h',
  'secrets.yaml',
  'sdkconfig',
  'sdkconfig.old',
  'dependencies.lock'
)

function Test-ExcludedPath([string]$relPath) {
  $norm = $relPath -replace '/', '\'
  $segments = $norm.Split('\')
  foreach ($dir in $excludedDirs) {
    if ($dir.Contains('\')) {
      if ($norm -ieq $dir -or $norm.StartsWith("$dir\", [System.StringComparison]::OrdinalIgnoreCase)) {
        return $true
      }
    } else {
      foreach ($seg in $segments) {
        if ($seg -ieq $dir -or $seg -like '.tmp-*') { return $true }
      }
    }
  }
  $leaf = Split-Path -Leaf $norm
  foreach ($pat in $excludedFilePatterns) {
    if ($pat.Contains('\')) {
      if ($norm -like $pat) { return $true }
    } else {
      if ($leaf -like $pat) { return $true }
    }
  }
  return $false
}

Write-Host "Exporting clean release from $resolvedSource -> $resolvedTarget"

# Clean everything in TargetDir except .git
Get-ChildItem -LiteralPath $resolvedTarget -Force | Where-Object { $_.Name -ne '.git' } | ForEach-Object {
  Remove-Item -LiteralPath $_.FullName -Recurse -Force
}

$copied = 0
Get-ChildItem -LiteralPath $resolvedSource -Recurse -File -Force | ForEach-Object {
  $rel = $_.FullName.Substring($resolvedSource.Length).TrimStart('\', '/')
  if (Test-ExcludedPath $rel) { return }
  $dest = Join-Path $resolvedTarget $rel
  $destParent = Split-Path -Parent $dest
  if (-not (Test-Path -LiteralPath $destParent)) {
    New-Item -ItemType Directory -Path $destParent -Force | Out-Null
  }
  Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
  $copied++
}

Write-Host "Copied $copied files to $resolvedTarget"

if (-not $SkipAudit) {
  $nodeCmd = Get-Command node -ErrorAction Stop
  $auditScript = Join-Path $resolvedTarget 'scripts\privacy-audit.mjs'
  & $nodeCmd.Source $auditScript $resolvedTarget
  if ($LASTEXITCODE -ne 0) {
    throw "Privacy audit failed on exported release directory: $resolvedTarget"
  }
}
