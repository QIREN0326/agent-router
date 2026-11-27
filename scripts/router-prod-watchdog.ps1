# OWNER: FACTORY
# L22 RouterProd watchdog (2026-11-26). One-shot: probe -> maybe start -> log -> exit.
# Pattern: L5/L10 watchdog (LogonTrigger + 5-minute repetition, hidden, least privilege).
# No secrets are read or written. ASCII only: Windows PowerShell 5.1 reads BOM-less
# script files as ANSI, so non-ASCII comments would arrive corrupted.
#
# Config layering (Sprint 2): every tunable can be overridden via environment
# variable OR script parameter. Precedence: environment variable > parameter >
# built-in default. Built-in defaults match the live prod setup
# (pid 89940 serving /health 200 on 127.0.0.1:3931, router-l17.exe, pg 5434),
# so running with no overrides behaves exactly like the old hardcoded script.
#
# Tunables (param name / env vars / default):
#   ExePath       ROUTER_EXE, ROUTER_EXE_PATH              D:\HermesData\agent-router-fork\dist\router-l17.exe
#   RouterHost    ROUTER_HOST, ROUTER_HEALTH_HOST           127.0.0.1
#   HealthPort    ROUTER_PORT, ROUTER_HEALTH_PORT, HEALTH_PORT   3931
#   HealthRoute   ROUTER_HEALTH_ROUTE, HEALTH_ROUTE         /health
#   FallbackRoute ROUTER_HEALTHZ_ROUTE, ROUTER_FALLBACK_ROUTE, HEALTHZ_ROUTE   /healthz
#   PgHost        PGHOST, ROUTER_PG_HOST, PG_HOST            127.0.0.1 (see PG note)
#   PgPort        PGPORT, ROUTER_PG_PORT, PG_PORT            5434 (see PG note)
#   MissThreshold ROUTER_MISS_THRESHOLD, MISS_THRESHOLD      2
#   CooldownMin   ROUTER_COOLDOWN_MIN, COOLDOWN_MIN          10
#   LogDir        ROUTER_LOG_DIR, LOG_DIR                   D:\HermesData\agent-router-fork\logs
#
# PG note (Sprint 3): the watchdog gate probes PgHost:PgPort with Test-NetConnection
# before START. Precedence: explicit env/param > host/port parsed from
# ROUTER_PG_URL / DATABASE_URL (when set and no explicit override) > built-in
# default 127.0.0.1:5434. The default only preserves the live prod setup; when
# neither is configured the router itself starts in zero-stub read-only mode
# (no silent wrong connect) and the watchdog logs pg=<addr>(source) so the
# effective target is always visible. PgSource in -ShowConfig shows which won.
#
# Version note (Sprint 3): single source of truth is the build-time git HEAD,
# materialized as the repo-root VERSION file (written by scripts/sync-version.mjs;
# a gitignored build artifact, NOT committed) with env ROUTER_EXE_HEAD as the
# only override. Precedence: ROUTER_EXE_HEAD > ROUTER_VERSION_FILE (or
# <repo>/VERSION) > git rev-parse > unknown. Every CHECK log line carries
# head=<value> from that source, matching the router /health `head` field
# and `version` output.
#
# Examples:
#   .\router-prod-watchdog.ps1
#   .\router-prod-watchdog.ps1 -HealthPort 3940 -PgPort 5435
#   $env:ROUTER_PORT='3940'; $env:PGPORT='5435'; .\router-prod-watchdog.ps1
param(
  [string]$ExePath = '',
  [string]$RouterHost = '',
  [int]$HealthPort = 0,
  [string]$HealthRoute = '',
  [string]$FallbackRoute = '',
  [string]$PgHost = '',
  [int]$PgPort = 0,
  [int]$MissThreshold = 0,
  [int]$CooldownMin = 0,
  [string]$LogDir = '',
  [switch]$ShowConfig
)
$ErrorActionPreference = 'Continue'

# Snapshot script-level bound parameters. Inside the helper functions below,
# $PSBoundParameters would refer to the function's own parameters, so the
# script's explicit -Param overrides are captured here at script scope.
$ScriptBound = @{}
foreach ($k in $PSBoundParameters.Keys) { $ScriptBound[$k] = $true }

function Get-FirstEnv([string[]]$Names) {
  foreach ($n in $Names) {
    try { $v = [Environment]::GetEnvironmentVariable($n) } catch { $v = $null }
    if ($null -ne $v -and [string]$v -ne '') { return [string]$v }
  }
  return ''
}

function Resolve-StringConfig([string]$EnvValue, [string]$ParamName, [string]$ParamValue, [string]$Default) {
  if ($EnvValue -ne '') { return $EnvValue }
  if ($ScriptBound.ContainsKey($ParamName) -and $ParamValue -ne '') { return $ParamValue }
  return $Default
}

function Resolve-IntConfig([string]$EnvValue, [string]$ParamName, [int]$ParamValue, [int]$Default) {
  if ($EnvValue -ne '') {
    $n = 0
    if ([int]::TryParse($EnvValue, [ref]$n)) { return $n }
  }
  if ($ScriptBound.ContainsKey($ParamName) -and [int]$ParamValue -ne 0) { return [int]$ParamValue }
  return $Default
}

$DefaultExe       = 'D:\HermesData\agent-router-fork\dist\router-l17.exe'
$DefaultHost      = '127.0.0.1'
$DefaultPort      = 3931
$DefaultRoute     = '/health'
$DefaultFallback  = '/healthz'
$DefaultPgHost    = '127.0.0.1'
$DefaultPgPort    = 5434
$DefaultMiss      = 2
$DefaultCooldown  = 10
$DefaultLogDir    = 'D:\HermesData\agent-router-fork\logs'

$Exe        = Resolve-StringConfig (Get-FirstEnv @('ROUTER_EXE','ROUTER_EXE_PATH')) 'ExePath' $ExePath $DefaultExe
$HealthHost = Resolve-StringConfig (Get-FirstEnv @('ROUTER_HOST','ROUTER_HEALTH_HOST')) 'RouterHost' $RouterHost $DefaultHost
$Port       = Resolve-IntConfig    (Get-FirstEnv @('ROUTER_PORT','ROUTER_HEALTH_PORT','HEALTH_PORT')) 'HealthPort' $HealthPort $DefaultPort
$Route      = Resolve-StringConfig (Get-FirstEnv @('ROUTER_HEALTH_ROUTE','HEALTH_ROUTE')) 'HealthRoute' $HealthRoute $DefaultRoute
$FallbackRt = Resolve-StringConfig (Get-FirstEnv @('ROUTER_HEALTHZ_ROUTE','ROUTER_FALLBACK_ROUTE','HEALTHZ_ROUTE')) 'FallbackRoute' $FallbackRoute $DefaultFallback
$PgHostEnv = Get-FirstEnv @('PGHOST','ROUTER_PG_HOST','PG_HOST')
$PgPortEnv  = Get-FirstEnv @('PGPORT','ROUTER_PG_PORT','PG_PORT')
$PgHost     = Resolve-StringConfig $PgHostEnv 'PgHost' $PgHost $DefaultPgHost
$PgPort     = Resolve-IntConfig    $PgPortEnv  'PgPort' $PgPort $DefaultPgPort
# Sprint 3: when neither explicit env nor -Param overrode host/port, derive them
# from ROUTER_PG_URL / DATABASE_URL so the gate never silently probes the wrong
# default 5434 while the router itself connects elsewhere.
$PgSource = 'default:127.0.0.1:5434'
if ($PgHostEnv -ne '' -or ($ScriptBound.ContainsKey('PgHost') -and $PgHost -ne '')) { $PgSource = 'explicit:PgHost' }
if ($PgPortEnv -ne '' -or ($ScriptBound.ContainsKey('PgPort') -and [int]$PgPort -ne 0)) {
  if ($PgSource -eq 'explicit:PgHost') { $PgSource = 'explicit:PgHost+PgPort' } else { $PgSource = 'explicit:PgPort' }
}
if ($PgSource.StartsWith('default')) {
  $PgUrl = Get-FirstEnv @('ROUTER_PG_URL','DATABASE_URL')
  if ($PgUrl -ne '' -and $PgUrl -match '://(?:[^@/]*@)?([^:/\s]+)(?::(\d+))?') {
    $PgHost = $Matches[1]
    if ($Matches[2]) { $PgPort = [int]$Matches[2] } else { $PgPort = 5432 }
    $PgSource = 'pg-url:ROUTER_PG_URL/DATABASE_URL'
  }
}

# Sprint 3 version single source: ROUTER_EXE_HEAD > VERSION file > git > unknown.
function Get-VersionHead {
  $e = Get-FirstEnv @('ROUTER_EXE_HEAD')
  if ($e -ne '') { return @{ head = $e; source = 'env:ROUTER_EXE_HEAD' } }
  $vf = Get-FirstEnv @('ROUTER_VERSION_FILE')
  $candidates = @()
  if ($vf -ne '') { $candidates += $vf }
  if ($PSScriptRoot) { $candidates += (Join-Path $PSScriptRoot '..\VERSION') }
  foreach ($c in $candidates) {
    try {
      $line = (Get-Content -LiteralPath $c -TotalCount 1 -ErrorAction Stop).Trim().ToLower()
      if ($line -match '^[0-9a-f]{7,40}$') { return @{ head = $line; source = ('file:' + $c) } }
    } catch {}
  }
  try {
    $g = (git rev-parse --short HEAD 2>$null).Trim().ToLower()
    if ($g -match '^[0-9a-f]{7,40}$') { return @{ head = $g; source = 'git:rev-parse' } }
  } catch {}
  return @{ head = 'unknown'; source = 'none' }
}
$Ver = Get-VersionHead
$VersionHead = $Ver.head
$VersionSource = $Ver.source
$MissThreshold = Resolve-IntConfig (Get-FirstEnv @('ROUTER_MISS_THRESHOLD','MISS_THRESHOLD')) 'MissThreshold' $MissThreshold $DefaultMiss
$CooldownMin   = Resolve-IntConfig (Get-FirstEnv @('ROUTER_COOLDOWN_MIN','COOLDOWN_MIN')) 'CooldownMin' $CooldownMin $DefaultCooldown
$LogDir     = Resolve-StringConfig (Get-FirstEnv @('ROUTER_LOG_DIR','LOG_DIR')) 'LogDir' $LogDir $DefaultLogDir

# Derive everything else from the resolved exe path / host / port so the
# process probe and the working directory always follow the configured exe.
$ExeDir  = Split-Path -Parent $Exe
if ([string]::IsNullOrWhiteSpace($ExeDir)) { $ExeDir = Split-Path -Parent $DefaultExe }
$ProcName = [IO.Path]::GetFileNameWithoutExtension($Exe)
if ([string]::IsNullOrWhiteSpace($ProcName)) { $ProcName = 'router-l17' }
if ($Route -notmatch '^/') { $Route = '/' + $Route }
if ($FallbackRt -notmatch '^/') { $FallbackRt = '/' + $FallbackRt }
$LogFile = Join-Path $LogDir 'router-prod-watchdog.log'
$State   = Join-Path $LogDir 'router-prod-watchdog.state.json'
# Real liveness endpoint (web/router-status.mjs R5: always 200, never queries DB).
$HealthUrl   = ('http://{0}:{1}{2}' -f $HealthHost, $Port, $Route)
# Spec URL. Not implemented by some builds (404), but any HTTP response still proves a listener.
$FallbackUrl = ('http://{0}:{1}{2}' -f $HealthHost, $Port, $FallbackRt)

if ($ShowConfig) {
  Write-Output ('Exe=' + $Exe)
  Write-Output ('ExeDir=' + $ExeDir)
  Write-Output ('ProcName=' + $ProcName)
  Write-Output ('HealthUrl=' + $HealthUrl)
  Write-Output ('FallbackUrl=' + $FallbackUrl)
  Write-Output ('PgHost=' + $PgHost)
  Write-Output ('PgPort=' + $PgPort)
  Write-Output ('PgSource=' + $PgSource)
  Write-Output ('MissThreshold=' + $MissThreshold)
  Write-Output ('CooldownMin=' + $CooldownMin)
  Write-Output ('LogDir=' + $LogDir)
  Write-Output ('VersionHead=' + $VersionHead)
  Write-Output ('VersionSource=' + $VersionSource)
  exit 0
}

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

# Any HTTP response (even 404/500) = something is listening: treat as alive and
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

$procs = @(Get-Process -Name $ProcName -ErrorAction SilentlyContinue)
$procIds = ($procs | ForEach-Object { $_.Id }) -join ','
$probe = Test-Http $HealthUrl
$route = $Route
if (-not $probe.responded) { $probe = Test-Http $FallbackUrl; $route = $FallbackRt }

$st = Read-State
if ($probe.responded) {
  $st.misses = 0
  $st.lastStatus = 'up'
  Save-State $st
  Write-Log ('CHECK up route=' + $route + ' http=' + $probe.status + ' procs=' + $procs.Count + ' pid=' + $procIds + ' action=none head=' + $VersionHead)
  exit 0
}

# DOWN: no HTTP response at all.
$st.misses = [int]$st.misses + 1
if ($procs.Count -gt 0) {
  $st.lastStatus = 'proc-alive-unreachable'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' procs=' + $procs.Count + ' pid=' + $procIds + ' action=none-proc-exists head=' + $VersionHead + ' ' + '(never spawn a second instance)')
  exit 0
}

$pgUp = $false
try { $pgUp = [bool](Test-NetConnection -ComputerName $PgHost -Port $PgPort -InformationLevel Quiet -WarningAction SilentlyContinue) } catch { $pgUp = $false }
if (-not $pgUp) {
  $st.lastStatus = 'pg-down'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' misses=' + $st.misses + '/' + $MissThreshold + ' pg=' + $PgHost + ':' + $PgPort + ':down(' + $PgSource + ') action=skip-start (backend missing) head=' + $VersionHead)
  exit 0
}

$cool = $true
if ($st.lastStart) {
  try { $cool = (((Get-Date) - [datetime]$st.lastStart).TotalMinutes -ge $CooldownMin) } catch { $cool = $true }
}
if ($st.misses -lt $MissThreshold) {
  $st.lastStatus = 'down-wait'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' misses=' + $st.misses + '/' + $MissThreshold + ' pg=' + $PgHost + ':' + $PgPort + ':up(' + $PgSource + ') action=wait head=' + $VersionHead)
  exit 0
}
if (-not $cool) {
  $st.lastStatus = 'cooldown'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' misses=' + $st.misses + ' pg=' + $PgHost + ':' + $PgPort + ':up(' + $PgSource + ') action=cooldown lastStart=' + $st.lastStart + ' head=' + $VersionHead)
  exit 0
}
try {
  $proc = Start-Process -FilePath $Exe -ArgumentList 'serve' -WorkingDirectory $ExeDir -WindowStyle Hidden -PassThru -ErrorAction Stop
  $st.misses = 0
  $st.lastStart = (Get-Date -Format 'o')
  $st.lastStatus = 'started'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' pg=' + $PgHost + ':' + $PgPort + ':up(' + $PgSource + ') action=START dispatched pid=' + $proc.Id + ' exe=' + $Exe + ' args=serve head=' + $VersionHead + ' (port from router config; this exe does not accept --port)')
  exit 0
} catch {
  $st.lastStatus = 'start-failed'
  Save-State $st
  Write-Log ('CHECK down route=' + $route + ' pg=' + $PgHost + ':' + $PgPort + ':up(' + $PgSource + ') action=START-FAILED head=' + $VersionHead + ' ' + $_.Exception.Message)
  exit 1
}
