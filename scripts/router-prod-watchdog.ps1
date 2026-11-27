# OWNER: FACTORY
# L22 RouterProd watchdog (2026-11-26). One-shot: probe -> maybe start -> log -> exit.
# Pattern: L5/L10 watchdog (LogonTrigger + 5-minute repetition, hidden, least privilege).
# No secrets are read or written. ASCII only: Windows PowerShell 5.1 reads BOM-less
# script files as ANSI, so non-ASCII comments would arrive corrupted.
$ErrorActionPreference = 'Continue'

$ExeDir  = 'D:\HermesData\agent-router-fork\dist'
$Exe     = Join-Path $ExeDir 'router-l17.exe'
$LogDir  = 'D:\HermesData\agent-router-fork\logs'
$LogFile = Join-Path $LogDir 'router-prod-watchdog.log'
$State   = Join-Path $LogDir 'router-prod-watchdog.state.json'
# Real liveness endpoint of router-l14 (web/router-status.mjs R5: always 200, never queries DB).
$HealthUrl   = 'http://127.0.0.1:3931/health'
# Spec URL. Not implemented by router-l14 (404), but any HTTP response still proves a listener.
$FallbackUrl = 'http://127.0.0.1:3931/healthz'
$PgHost = '127.0.0.1'
$PgPort = 5434
$MissThreshold = 2
$CooldownMin = 10

if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null }

function Write-Log([string]$m) {
  $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $m
  Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
}

function Read-State {
  try {
    $s = Get-Content -LiteralPath $State -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($s) { return $s }
  } catch {}
  return [pscustomobject]@{ misses = 0; lastStart = $null; lastStatus = $null }
}

function Save-State($s) {
  try { ($s | ConvertTo-Json -Compress) | Set-Content -LiteralPath $State -Encoding UTF8 }
  catch { Write-Log ('STATE-WRITE-FAIL ' + $_.Exception.Message) }
}

# Any HTTP response (even 404/500) = something is listening on 3931: treat as alive and
# never spawn a second instance because of an HTTP-layer error.
function Test-Http([string]$url) {
  try {
    $r = Invoke-WebRequest -Uri $url -TimeoutSec 5 -UseBasicParsing -ErrorAction Stop
    return @{ responded = $true; status = [int]$r.StatusCode; body = [string]$r.Content }
  } catch {
    $resp = $null
    try { $resp = $_.Exception.Response } catch {}
    if ($null -ne $resp) { return @{ responded = $true; status = [int]$resp.StatusCode; body = '' } }
    return @{ responded = $false; status = 0; body = [string]$_.Exception.Message }
  }
}

$procs = @(Get-Process -Name 'router-l17' -ErrorAction SilentlyContinue)
$procIds = ($procs | ForEach-Object { $_.Id }) -join ','
$probe = Test-Http $HealthUrl
$route = '/health'
if (-not $probe.responded) { $probe = Test-Http $FallbackUrl; $route = '/healthz' }

$st = Read-State
if ($probe.responded) {
  $st.misses = 0
  $st.lastStatus = 'up'
  Save-State $st
  Write-Log ('CHECK up route=' + $route + ' http=' + $probe.status + ' procs=' + $procs.Count + ' pid=' + $procIds + ' action=none')
  exit 0
}

# DOWN: no HTTP response at all.
$st.misses = [int]$st.misses + 1
if ($procs.Count -gt 0) {
  $st.lastStatus = 'proc-alive-unreachable'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' procs=' + $procs.Count + ' pid=' + $procIds + ' action=none-proc-exists ' + '(never spawn a second instance)')
  exit 0
}

$pgUp = $false
try { $pgUp = [bool](Test-NetConnection -ComputerName $PgHost -Port $PgPort -InformationLevel Quiet -WarningAction SilentlyContinue) } catch { $pgUp = $false }
if (-not $pgUp) {
  $st.lastStatus = 'pg-down'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' misses=' + $st.misses + '/' + $MissThreshold + ' pg=' + $PgPort + ':down action=skip-start (backend missing)')
  exit 0
}

$cool = $true
if ($st.lastStart) {
  try { $cool = (((Get-Date) - [datetime]$st.lastStart).TotalMinutes -ge $CooldownMin) } catch { $cool = $true }
}
if ($st.misses -lt $MissThreshold) {
  $st.lastStatus = 'down-wait'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' misses=' + $st.misses + '/' + $MissThreshold + ' pg=up action=wait')
  exit 0
}
if (-not $cool) {
  $st.lastStatus = 'cooldown'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' misses=' + $st.misses + ' pg=up action=cooldown lastStart=' + $st.lastStart)
  exit 0
}

try {
  $proc = Start-Process -FilePath $Exe -ArgumentList 'serve' -WorkingDirectory $ExeDir -WindowStyle Hidden -PassThru -ErrorAction Stop
  $st.misses = 0
  $st.lastStart = (Get-Date -Format 'o')
  $st.lastStatus = 'started'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' pg=up action=START dispatched pid=' + $proc.Id + ' exe=' + $Exe + ' args=serve (port from router config; this exe does not accept --port)')
  exit 0
} catch {
  $st.lastStatus = 'start-failed'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' pg=up action=START-FAILED ' + $_.Exception.Message)
  exit 1
}
