# Retired scheduler entry. Never restart a second Host or consume Feishu events.
[CmdletBinding()]
param([string]$Action, [string]$ConfigPath, [switch]$SkipStatusUi)

Write-Warning 'The old Kairos supervisor is retired. Use scripts\duplex.ps1 or scripts\kairos.cmd.'
if ($Action -notin @('supervise', 'status-serve')) { exit 1 }
