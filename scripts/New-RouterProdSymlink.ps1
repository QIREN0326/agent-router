# OWNER: FACTORY
# Sprint 9: stable exe symlink — dist\router-prod.exe -> versioned dist\router-l*.exe.
# Why: watchdog DefaultExe / task description no longer churn on every exe upgrade;
# upgrade = retarget one symlink (+ smoke §6), not a task re-register.
# Safe: creating a symlink never touches the running pid; cutover to actually
# launching via the symlink happens on the next exe upgrade (stop old, start link).
# ASCII only (Win 5.1 BOM-less ANSI).
param(
  [string]$Target = 'router-l17.exe'
)
$ErrorActionPreference = 'Stop'
$Dist = Join-Path $PSScriptRoot '..\dist'
$Dist = (Resolve-Path $Dist).Path
$Link = Join-Path $Dist 'router-prod.exe'
$Dest = Join-Path $Dist $Target
if (-not (Test-Path -LiteralPath $Dest)) { throw ('target missing: ' + $Dest) }
$cur = $null
try { $cur = (Get-Item -LiteralPath $Link -ErrorAction Stop).Target } catch {}
if ($cur) {
  if ($cur -eq $Dest) { Write-Output ('symlink ok: ' + $Link + ' -> ' + $Dest); exit 0 }
  Remove-Item -LiteralPath $Link -Force
} elseif (Test-Path -LiteralPath $Link) {
  Remove-Item -LiteralPath $Link -Force
}
# Prefer symlink (needs admin/dev-mode); fallback hardlink (same volume, no privilege);
# last resort copy (still gives a stable path, but must re-run on upgrade).
try {
  New-Item -ItemType SymbolicLink -Path $Link -Target $Dest -ErrorAction Stop | Out-Null
  Write-Output ('symlink created: ' + $Link + ' -> ' + $Dest)
  exit 0
} catch {}
try {
  New-Item -ItemType HardLink -Path $Link -Target $Dest -ErrorAction Stop | Out-Null
  Write-Output ('hardlink created (symlink needs privilege): ' + $Link + ' -> ' + $Dest)
  exit 0
} catch {}
Copy-Item -LiteralPath $Dest -Destination $Link -Force
Write-Output ('copied (no link privilege): ' + $Link + ' from ' + $Dest + ' — re-run after upgrade')
