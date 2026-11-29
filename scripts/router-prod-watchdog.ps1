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
#   ExePath       ROUTER_EXE, ROUTER_EXE_PATH              D:\HermesData\agent-router-fork\dist\router-l20.exe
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
# PG note (Sprint 3, Sprint 8 aligned): the watchdog gate probes PgHost:PgPort
# with Test-NetConnection before START. Precedence (Sprint 8, same as
# lib/pg-target.mjs and /health pg_target): param(-PgHost/-PgPort) >
# env(PGHOST/PGPORT family) > ROUTER_PG_URL/DATABASE_URL parsed host/port >
# built-in default 127.0.0.1:5434. Source vocabulary: explicit | pg-url |
# default (PgSource in -ShowConfig, pg=<host>:<port>:(up|down)(source) in logs,
# /health pg_target.source uses the same three tokens).
#
# Version note (Sprint 3): single source of truth is the build-time git HEAD,
# materialized as the repo-root VERSION file (written by scripts/sync-version.mjs;
# a gitignored build artifact, NOT committed) with env ROUTER_EXE_HEAD as the
# only override. Precedence: ROUTER_EXE_HEAD > ROUTER_VERSION_FILE (or
# <repo>/VERSION) > git rev-parse > unknown. Every CHECK log line carries
# head=<value> from that source.
#
# head caveat (M7, 2026-11-29; comment only, zero logic change): that head= is
# the WATCHDOG'S OWN resolution at probe time. It is NOT the head of the
# running router process. The process freezes its own head at start-up (the
# VBS launcher injects ROUTER_EXE_HEAD), so once VERSION / git HEAD moves the
# two drift apart. Measured 2026-11-29 12:22:51: this log line said
# head=40e9f9e while the live process (pid 96900) still reported
# /health head=35581e8 - the line proves the drift by itself.
# ACCEPTANCE MUST READ /health.head (reported by the running process).
# The head= column below is diagnostic only; never use it as a cutover,
# release or acceptance judge. Same rule for the /health `head` of any
# OTHER process: only the live instance's own /health counts.
#
# Launch convention (M7, 2026-11-29; comment only, zero logic change): this
# script starts the router with Start-Process (see the START branch below)
# and that is the ONLY sanctioned way to launch prod from a Git Bash (MSYS)
# shell. NEVER use `cmd //c start "" wscript.exe <file.vbs>`: MSYS mangles the
# argument and `start` then spins SILENTLY - no error, no new process, no new
# log line (measured 2026-11-29 12:25:13). Use instead:
#   powershell -NoProfile -Command "Start-Process wscript.exe -ArgumentList '<file.vbs>' -WindowStyle Hidden"
# (measured 2026-11-29 12:26:40: started, RTO 1150ms). A command that
# returned 0 is NOT proof of launch - always confirm /health 200 with a NEW
# pid plus a fresh CHECK line in this log.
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

$DefaultExe       = 'D:\HermesData\agent-router-fork\dist\router-l20.exe'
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
# Sprint 8 PG 对齐（与 lib/pg-target.mjs 同优先级同词汇）：
# param(-PgHost/-PgPort) > env(PGHOST/PGPORT 系) > pg-url(ROUTER_PG_URL/DATABASE_URL 解析)
# > default(127.0.0.1:5434)。source 三选一：explicit | pg-url | default。
# 注意：其它配置项仍为 env > param > 默认（历史行为不变），仅 PG 按 param 优先
#（显式人工覆盖永远赢环境，避免 env 误覆盖手动 -PgPort 排障）。
$PgParamHostSet = ($ScriptBound.ContainsKey('PgHost') -and $PgHost -ne '')
$PgParamPortSet = ($ScriptBound.ContainsKey('PgPort') -and [int]$PgPort -ne 0)
if ($PgParamHostSet) { $PgHost = $PgHost }
elseif ($PgHostEnv -ne '') { $PgHost = $PgHostEnv }
else { $PgHost = '' }
if ($PgParamPortSet) { $PgPort = [int]$PgPort }
elseif ($PgPortEnv -ne '') { $n = 0; if ([int]::TryParse($PgPortEnv, [ref]$n)) { $PgPort = $n } else { $PgPort = 0 } }
else { $PgPort = 0 }
$PgSource = 'default'
if ($PgHost -ne '' -or ($PgPort -ge 1 -and $PgPort -le 65535)) {
  if ($PgHost -eq '') { $PgHost = $DefaultPgHost }
  if (-not ($PgPort -ge 1 -and $PgPort -le 65535)) { $PgPort = $DefaultPgPort }
  $PgSource = 'explicit'
} else {
  $PgUrl = Get-FirstEnv @('ROUTER_PG_URL','DATABASE_URL')
  if ($PgUrl -ne '' -and $PgUrl -match '://(?:[^@/]*@)?([^:/\s]+)(?::(\d+))?') {
    $PgHost = $Matches[1]
    if ($Matches[2]) { $PgPort = [int]$Matches[2] } else { $PgPort = 5432 }
    $PgSource = 'pg-url'
  } else {
    $PgHost = $DefaultPgHost
    $PgPort = $DefaultPgPort
    $PgSource = 'default'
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
if ([string]::IsNullOrWhiteSpace($ProcName)) { $ProcName = 'router-l20' }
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
  Write-Output ('PgTarget=' + $PgHost + ':' + $PgPort + '(' + $PgSource + ')')
  Write-Output ('MissThreshold=' + $MissThreshold)
  Write-Output ('CooldownMin=' + $CooldownMin)
  Write-Output ('LogDir=' + $LogDir)
  Write-Output ('VersionHead=' + $VersionHead)
  Write-Output ('VersionSource=' + $VersionSource)
  exit 0
}

if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null }

# Sprint 9 log rotation: 5MB cap (same as exe installFileTee default) — .log.1 keeps last gen.
function Rotate-LogIfNeeded {
  try {
    $limit = 5242880
    try { $e = [Environment]::GetEnvironmentVariable('ROUTER_WATCHDOG_LOG_MAX_BYTES'); if ($e -ne '' -and $e -ne $null) { $n = 0; if ([int]::TryParse($e, [ref]$n) -and $n -ge 1024) { $limit = $n } } } catch {}
    $f = Get-Item -LiteralPath $LogFile -ErrorAction Stop
    if ($f.Length -ge $limit) {
      $prev = $LogFile + '.1'
      try { Remove-Item -LiteralPath $prev -Force -ErrorAction SilentlyContinue } catch {}
      try { Rename-Item -LiteralPath $LogFile -NewName ([IO.Path]::GetFileName($prev)) -ErrorAction Stop } catch {}
    }
  } catch {}
}

function Write-Log([string]$m) {
  Rotate-LogIfNeeded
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
  # Start-Process is the sanctioned launcher (see the launch convention note in
  # the header): never `cmd //c start` from Git Bash (MSYS) - it spins silently.
  # Comment only - M7 - zero logic change.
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
