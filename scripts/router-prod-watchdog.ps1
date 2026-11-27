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
#   PgHost        PGHOST, ROUTER_PG_HOST, PG_HOST            127.0.0.1
#   PgPort        PGPORT, ROUTER_PG_PORT, PG_PORT            5434
#   MissThreshold ROUTER_MISS_THRESHOLD, MISS_THRESHOLD      2
#   CooldownMin   ROUTER_COOLDOWN_MIN, COOLDOWN_MIN          10
#   LogDir        ROUTER_LOG_DIR, LOG_DIR                   D:\HermesData\agent-router-fork\logs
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
$PgHost     = Resolve-StringConfig (Get-FirstEnv @('PGHOST','ROUTER_PG_HOST','PG_HOST')) 'PgHost' $PgHost $DefaultPgHost
$PgPort     = Resolve-IntConfig    (Get-FirstEnv @('PGPORT','ROUTER_PG_PORT','PG_PORT')) 'PgPort' $PgPort $DefaultPgPort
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
  Write-Output ('MissThreshold=' + $MissThreshold)
  Write-Output ('CooldownMin=' + $CooldownMin)
  Write-Output ('LogDir=' + $LogDir)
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
