# OWNER: FACTORY
# Sprint 9: idempotent rebuild of the RouterProdWatchdog scheduled task (XML import).
# Source of truth: scripts/router-prod-watchdog.xml (sanitized export of the live task;
# __SCHED_USER_ID__ placeholder is filled with the current account at rebuild time).
# Result matches live: LogonTrigger + TimeTrigger (5-min repetition), hidden,
# IgnoreNew, PT5M limit, StartWhenAvailable; action runs this repo's watchdog ps1.
# Safe: re-registering only rewrites the task definition; it never starts,
# stops, or kills the running router pid.
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\Register-RouterProdWatchdog.ps1
#   powershell ... -File scripts\Register-RouterProdWatchdog.ps1 -TaskName RouterProdWatchdogTest -WhatIfDryRun
# ASCII only (Win 5.1 BOM-less ANSI).
param(
  [string]$TaskName = 'RouterProdWatchdog',
  [switch]$WhatIfDryRun
)
$ErrorActionPreference = 'Stop'
$XmlFile = Join-Path $PSScriptRoot 'router-prod-watchdog.xml'
if (-not (Test-Path -LiteralPath $XmlFile)) { throw ('task xml missing: ' + $XmlFile) }
$Script = Join-Path $PSScriptRoot 'router-prod-watchdog.ps1'
if (-not (Test-Path -LiteralPath $Script)) { throw ('watchdog script missing: ' + $Script) }
$user = ($env:COMPUTERNAME + '\' + $env:USERNAME)
$xml = (Get-Content -LiteralPath $XmlFile -Raw).Replace('__SCHED_USER_ID__', $user)
$tmp = Join-Path ([IO.Path]::GetTempPath()) ($TaskName + '.watchdog.xml')
Set-Content -LiteralPath $tmp -Value $xml -Encoding Unicode
if ($WhatIfDryRun) {
  Write-Output ('DRYRUN task=' + $TaskName + ' user=' + $user + ' xml=' + $tmp)
  exit 0
}
try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop } catch {}
Register-ScheduledTask -TaskName $TaskName -Xml (Get-Content -LiteralPath $tmp -Raw) -Force | Out-Null
Write-Output ('registered: ' + $TaskName + ' user=' + $user)
