# The Infinite Archive consolidated Windows launcher.
#
# Defaults to development mode: starts (or reuses) the API watcher and the Vite
# development server on loopback ports 4310/4311, waits until both answer real
# HTTP requests, then opens http://127.0.0.1:4311/ in the default browser.
#
# Usage (from anywhere; paths with spaces are supported):
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<repo>\scripts\launch.ps1"
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<repo>\scripts\launch.ps1" -Mode Prod [-Build]
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<repo>\scripts\launch.ps1" -Mode Stop
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<repo>\scripts\launch.ps1" -Mode Restart -PauseOnError
#
# Behavior:
#   - Dev mode reuses healthy matching MTG Tool processes and refuses to stop or
#     replace unrelated listeners. `pnpm dev` remains the canonical two-process
#     development command; this script wraps the same locked workspace commands.
#   - Readiness is measured with real HTTP requests (including /api/health),
#     never from an open port alone.
#   - stdout/stderr go to .local/logs (git-ignored). Write tokens and other
#     health-response contents are never printed or logged.
#   - Startup failure or timeout exits nonzero with a message naming the logs.
#   - No Administrator privileges are required; loopback ports only.

[CmdletBinding()]
param(
  [ValidateSet("Dev", "Prod", "Stop", "Restart")]
  [string]$Mode = "Dev",

  [ValidateRange(0, 65535)]
  [int]$ApiPort = 0,

  [ValidateRange(0, 65535)]
  [int]$WebPort = 0,

  [int]$TimeoutSeconds = 600,

  [switch]$NoBrowser,

  [switch]$Build,

  [switch]$PauseOnError
)

$ErrorActionPreference = "Stop"
# Windows PowerShell's HTTP progress bar flashes on every readiness probe.
$ProgressPreference = "SilentlyContinue"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$LogDir = Join-Path $RepoRoot ".local\logs"
# Unique per-launch log files avoid sharing handles with a previous run's still-
# closing processes; reused services keep their own current log files.
$LogStamp = Get-Date -Format "yyyyMMdd-HHmmss"
$ApiOutLog = Join-Path $LogDir "launcher-api-$LogStamp.out.log"
$WebOutLog = Join-Path $LogDir "launcher-web-$LogStamp.out.log"

# Set when a service survived -Mode Stop/Restart, so the script exits non-zero instead of reporting success.
$script:StopFailed = $false

# Surface a store-admission refusal instead of only pointing at the API log.
function Write-ApiStoreRefusal {
  if (-not (Test-Path $ApiOutLog)) { return }
  $refusal = Get-Content $ApiOutLog -Tail 60 -ErrorAction SilentlyContinue |
    Where-Object { $_ -like '*This store uses an older format. Create a new empty store and select that instead.*' } |
    Select-Object -First 1
  if ($refusal) { Write-Host "The selected store was refused: $refusal" }
}

# ---- process and port helpers ----

# Resolve the listening PID on a loopback port. Returns:
#   0   = confirmed free (no listener);
#   > 0 = occupied by that PID;
#   -1  = UNKNOWN (listener discovery unavailable). Unknown is never "free".
function Get-PortOwnerPid([int]$port) {
  if ($port -le 0) { return 0 }
  # Preferred path: Get-NetTCPConnection exposes OwningProcess without admin.
  # Any failure to run or to yield a result is UNKNOWN, never proof of a free port.
  try {
    $listeners = @(Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort $port -State Listen -ErrorAction Stop)
    if ($listeners.Count -eq 0) { return 0 }
    return [int](($listeners | Select-Object -First 1).OwningProcess)
  } catch {
    # Fall through to the non-admin netstat fallback.
  }
  # Non-admin fallback: netstat -ano (always present on supported Windows). A
  # LISTENING line for the port is authoritative "occupied"; its absence is
  # "free"; failing to run netstat is UNKNOWN.
  $netstatLines = $null
  try {
    $netstatLines = @(& netstat -ano 2>$null)
    if ($LASTEXITCODE -ne 0) { return -1 }
  } catch {
    return -1
  }
  $match = $netstatLines | Select-String -Pattern ":$port\s" | Where-Object { $_.Line -match "LISTENING" } | Select-Object -First 1
  if ($null -eq $match) { return 0 }
  $parts = ($match.Line.Trim() -split '\s+')
  return [int]$parts[$parts.Count - 1]
}

function Test-PortFree([int]$port) {
  if ($port -le 0) { return $true }
  # Unknown discovery is treated as not-free (fail closed): the launcher never
  # starts a duplicate because it could not confirm the port is actually free.
  return (Get-PortOwnerPid $port) -eq 0
}

# Process ownership is decided by `scripts/launcher-ownership.ps1`, which this
# launcher dot-sources so Reuse and Stop run exactly the logic the isolated
# harness tests.
. (Join-Path $PSScriptRoot "launcher-ownership.ps1")
. (Join-Path $PSScriptRoot "launcher-service.ps1")

function Test-IsMtgApiProcess([int]$processId) {
  # Reuse and Stop recognize an API process only through the exact-checkout
  # command-line rule. A cross-checkout process, a generic entry script, an
  # unrelated listener, or a command line that cannot be read fails closed; the
  # public /api/health signature is never accepted as ownership.
  return Test-ApiOwnershipCommandLine (Get-CommandLine $processId) $RepoRoot
}

function Test-IsMtgWebProcess([int]$processId) {
  return Test-WebOwnershipCommandLine (Get-CommandLine $processId) $RepoRoot
}

function Test-ApiHealthy([string]$url) {
  try {
    $response = Invoke-WebRequest -Uri $url -TimeoutSec 3 -UseBasicParsing
    if ([int]$response.StatusCode -ne 200) { return $false }
    $content = [string]$response.Content
    return $content.Contains('"service":"mtg-tool"') -and $content.Contains('"status":"ok"')
  } catch {
    return $false
  }
}

function Test-WebHealthy([string]$url) {
  try {
    $response = Invoke-WebRequest -Uri $url -TimeoutSec 3 -UseBasicParsing
    if ([int]$response.StatusCode -ne 200) { return $false }
    return ([string]$response.Content).Contains("<")
  } catch {
    return $false
  }
}

function Get-StartingCatalogProcesses([int]$port) {
  return @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction Stop |
    Where-Object { Test-CatalogApiPortCommandLine $_.CommandLine $RepoRoot $port })
}

function Stop-OwnedApiProcess([int]$processId) {
  $ownedSupervisors = @()
  $childId = $processId
  for ($depth = 0; $depth -lt 5; $depth++) {
    $childProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $childId" -ErrorAction SilentlyContinue
    if ($null -eq $childProcess) { break }
    $parentId = [int]$childProcess.ParentProcessId
    if (-not (Test-ApiSupervisorCommandLine (Get-CommandLine $parentId) $RepoRoot)) { break }
    $ownedSupervisors += $parentId
    $childId = $parentId
  }
  [Array]::Reverse($ownedSupervisors)
  foreach ($supervisorId in $ownedSupervisors) { Stop-Process -Id $supervisorId -Force -ErrorAction SilentlyContinue }
  Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
}

function Stop-StartingCatalogOnPort([int]$port) {
  # Snapshot all owned children before stopping watchers; Windows does not
  # automatically terminate a watcher's existing child when the watcher exits.
  $starting = @(Get-StartingCatalogProcesses $port)
  foreach ($process in $starting) { Stop-OwnedApiProcess ([int]$process.ProcessId) }
  if ($starting.Count -gt 0) { Write-Host "Stopped starting catalog API processes on port $port." }
}

function Write-ReadinessStatus([bool]$apiHealthy, [bool]$webHealthy) {
  if ((Get-Date) -lt $script:NextStatusAt) { return }
  $elapsed = [int]((Get-Date) - $script:StartedAt).TotalSeconds
  $apiStatus = if ($apiHealthy) { 'ready' } else { 'starting / validating local catalog' }
  $webStatus = if ($webHealthy) { 'ready' } else { 'starting' }
  Write-Host "Waiting: API $apiStatus; web $webStatus. Elapsed ${elapsed}s (limit ${TimeoutSeconds}s)."
  $script:NextStatusAt = (Get-Date).AddSeconds(10)
}

function Stop-MatchingOnPort([int]$port, $matcher, [string]$label) {
  if ($null -eq $matcher) { return }
  $owner = Get-PortOwnerPid $port
  if ($owner -lt 0) {
    Write-Error "Could not determine whether port $port is in use (listener discovery unavailable); $label was not stopped."
    exit 1
  }
  if ($owner -eq 0) { return }
  if (-not (& $matcher $owner)) {
    Write-Host "Port $port is owned by an unrelated process (PID $owner); leaving it untouched."
    return
  }
  # Also stop exact-checkout API supervisors. Leaving a tsx watcher alive would
  # let a later build silently restart the previously selected database.
  if ($label -eq 'MTG Tool API') {
    Stop-OwnedApiProcess $owner
  }
  Stop-Process -Id $owner -Force -ErrorAction SilentlyContinue
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline -and -not (Test-PortFree $port)) {
    Start-Sleep -Milliseconds 250
  }
  if (Test-PortFree $port) {
    Write-Host "Stopped $label (PID $owner) on port $port."
  } else {
    Write-Warning "Port $port is still occupied after stopping PID $owner."
    $script:StopFailed = $true
  }
}

function Start-DetachedService([string]$childCommand, [string]$outLog, [string]$label) {
  if ($label -match 'API' -and $null -ne $applicationSelection.selection) {
    Write-Host 'The selected local catalog requires full startup validation; this can take several minutes.'
  }
  # Start the locked workspace command through a detached hidden PowerShell child
  # without inheriting the caller's standard handles. Otherwise a captured
  # invocation waits for service shutdown to receive stdout/stderr EOF. The child
  # receives its script as a Base64 -EncodedCommand so no argument quoting can be
  # mangled (repository paths containing spaces stay intact).
  #
  # The child is created with CreateNoWindow (CREATE_NO_WINDOW), i.e. no console
  # window at all. A child launched with Start-Process -WindowStyle Hidden can
  # still share the launcher's console and receive CTRL_CLOSE_EVENT when a
  # short-lived desktop-shortcut parent exits, killing the API/Vite tree with
  # STATUS_CONTROL_C_EXIT. A no-console child survives the parent's exit.
  $escapedRoot = $RepoRoot.Replace("'", "''")
  $escapedLog = $outLog.Replace("'", "''")
  $childScript = "`$ProgressPreference = 'SilentlyContinue'; Set-Location -LiteralPath '$escapedRoot'; $childCommand *>> '$escapedLog'; exit `$LASTEXITCODE"
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($childScript))
  $proc = Start-LauncherServiceProcess $encoded $RepoRoot
  Write-Host "Started $label (PID $($proc.Id)); logs: $outLog"
  return $proc
}

function Start-LockedDevCommand([string]$filter, [string]$outLog, [string]$label, [int]$port, [int]$apiTargetPort) {
  $previousApiPort = $env:MTG_TOOL_PORT
  $previousApiTargetPort = $env:MTG_TOOL_API_PORT
  $previousWebPort = $env:MTG_TOOL_WEB_PORT
  try {
    if ($filter -eq "@mtg-tool/api") { $env:MTG_TOOL_PORT = [string]$port }
    if ($filter -eq "@mtg-tool/web") {
      $env:MTG_TOOL_WEB_PORT = [string]$port
      if ($apiTargetPort -gt 0) { $env:MTG_TOOL_API_PORT = [string]$apiTargetPort }
    }
    return Start-DetachedService "& pnpm.cmd --filter '$filter' dev" $outLog $label
  } finally {
    $env:MTG_TOOL_PORT = $previousApiPort
    $env:MTG_TOOL_API_PORT = $previousApiTargetPort
    $env:MTG_TOOL_WEB_PORT = $previousWebPort
  }
}

# ---- entry point ----

$launchMutex = $null
$lockTaken = $false
try {
if ($Mode -ne 'Stop') {
  $lockKey = "$($RepoRoot.ToLowerInvariant())|$(if ($ApiPort -gt 0) { $ApiPort } else { 4310 })"
  $hasher = [Security.Cryptography.SHA256]::Create()
  try { $lockHash = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($lockKey))).Replace('-', '') }
  finally { $hasher.Dispose() }
  $launchMutex = New-Object Threading.Mutex($false, "Local\InfiniteArchiveLaunch-$lockHash")
  try { $lockTaken = $launchMutex.WaitOne(0) }
  catch [Threading.AbandonedMutexException] { $lockTaken = $true }
  if (-not $lockTaken) {
    Write-Host 'The Infinite Archive is already starting. Follow the existing launcher window; another restart was skipped.'
    exit 0
  }
}

if (-not (Test-Path $LogDir)) {
  New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

if ($Mode -eq "Stop" -or $Mode -eq "Restart") {
  # No ports given: stop both standard dev services. One port given: stop that
  # service only (use -ApiPort for the API, -WebPort for the web server).
  if ($ApiPort -le 0 -and $WebPort -le 0) {
    Stop-MatchingOnPort 4310 (Get-Item function:\Test-IsMtgApiProcess).ScriptBlock "MTG Tool API"
    Stop-StartingCatalogOnPort 4310
    Stop-MatchingOnPort 4311 (Get-Item function:\Test-IsMtgWebProcess).ScriptBlock "MTG Tool web server"
  }
  if ($ApiPort -gt 0) {
    Stop-MatchingOnPort $ApiPort (Get-Item function:\Test-IsMtgApiProcess).ScriptBlock "MTG Tool API"
    Stop-StartingCatalogOnPort $ApiPort
  }
  if ($WebPort -gt 0) {
    Stop-MatchingOnPort $WebPort (Get-Item function:\Test-IsMtgWebProcess).ScriptBlock "MTG Tool web server"
  }
  if ($script:StopFailed) {
    Write-Warning 'A service could not be stopped; nothing was restarted.'
    exit 1
  }
  if ($Mode -eq 'Stop') { exit 0 }
  Set-Location -LiteralPath $RepoRoot
  Write-Host 'Checking locked workspace dependencies...'
  & pnpm.cmd install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed; no services were started.' }
  $Mode = 'Dev'
}

if ($ApiPort -le 0) { $ApiPort = 4310 }
if ($WebPort -le 0) { $WebPort = 4311 }

# All ordinary entry points use the same persisted selection and hash checks.
$selectionText = & node.exe (Join-Path $PSScriptRoot 'application-selection.mjs') $RepoRoot $ApiPort
if ($LASTEXITCODE -ne 0) { throw 'Application selection validation failed; no services were started.' }
$applicationSelection = $selectionText | ConvertFrom-Json
$listeningTimeoutSeconds = if ($null -ne $applicationSelection.selection) { $TimeoutSeconds } else { 30 }
function Test-SelectedApiProcess([int]$processId) {
  return Test-ApiSelectionCommandLine (Get-CommandLine $processId) $RepoRoot $applicationSelection.arguments
}

$apiUrl = "http://127.0.0.1:$ApiPort/api/health"
$webUrl = "http://127.0.0.1:$WebPort/"
$prodUrl = "http://127.0.0.1:$ApiPort/"
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$script:StartedAt = Get-Date
$script:NextStatusAt = $script:StartedAt
$startingApis = @(Get-StartingCatalogProcesses $ApiPort)
foreach ($startingApi in $startingApis) {
  if (-not (Test-SelectedApiProcess ([int]$startingApi.ProcessId))) {
    throw "An API on port $ApiPort is starting with different storage or refresh inputs. Stop the owned API before launching the selected store."
  }
}

if ($Mode -eq "Prod") {
  if ($Build) {
    Write-Host "Building the workspace before the production-style launch..."
    & pnpm.cmd build
    if ($LASTEXITCODE -ne 0) {
      Write-Error "The production build failed; see the build output above."
      exit 1
    }
  }

  $apiStartedAt = $null
  if ((Test-PortFree $ApiPort) -and $startingApis.Count -eq 0) {
    $previousPort = $env:MTG_TOOL_PORT
    try {
      $env:MTG_TOOL_PORT = [string]$ApiPort
      $startScript = (Join-Path $PSScriptRoot 'start-api.mjs').Replace("'", "''")
      $apiProc = Start-DetachedService "& node.exe '$startScript'" $ApiOutLog "the production-style API"
      $apiStartedAt = Get-Date
    } finally {
      $env:MTG_TOOL_PORT = $previousPort
    }
  } elseif ($startingApis.Count -gt 0 -and (Test-PortFree $ApiPort)) {
    Write-Host 'Reusing the catalog API already starting; waiting for validation.'
  } else {
    $owner = Get-PortOwnerPid $ApiPort
    if ($owner -lt 0) {
      Write-Error "Could not determine whether port $ApiPort is in use (listener discovery unavailable). Refusing to start."
      exit 1
    }
    if (-not (Test-SelectedApiProcess $owner) -or -not (Test-ApiHealthy $apiUrl)) {
      Write-Error "Port $ApiPort is in use by an unrelated or unhealthy process (PID $owner). Refusing to stop or replace it. Run the current owner yourself, or use the Stop mode if it is an MTG Tool process."
      exit 1
    }
    Write-Host "Reusing the running MTG Tool API (PID $owner) on port $ApiPort."
  }

  $ready = $false
  while ((Get-Date) -lt $deadline) {
    $apiHealthy = Test-ApiHealthy $apiUrl
    $webHealthy = Test-WebHealthy $prodUrl
    if ($apiHealthy -and $webHealthy) { $ready = $true; break }
    Write-ReadinessStatus $apiHealthy $webHealthy
    if ($null -ne $apiStartedAt -and (Test-PortFree $ApiPort) -and
        ((Get-Date) - $apiStartedAt).TotalSeconds -gt $listeningTimeoutSeconds) {
      Write-Error "The production-style API never started listening on port $ApiPort. See $ApiOutLog"
      exit 1
    }
    if ($null -ne $apiProc -and $null -eq (Get-Process -Id $apiProc.Id -ErrorAction SilentlyContinue)) {
      Write-ApiStoreRefusal
      Write-Error "The production-style API exited before becoming ready. See $ApiOutLog"
      exit 1
    }
    Start-Sleep -Milliseconds 500
  }
  if (-not $ready) {
    Write-Error "The production-style MTG Tool did not become ready on port $ApiPort within $TimeoutSeconds seconds. See $ApiOutLog"
    exit 1
  }

  Write-Host "The Infinite Archive (production-style) is ready at $prodUrl"
  if (-not $NoBrowser) { Start-Process $prodUrl }
  exit 0
}

# Development mode (default). Inspect BOTH ports before starting anything so an
# unrelated listener never leaves a half-started launcher behind.
$apiProc = $null
$webProc = $null
$startApi = $false
$startWeb = $false

$apiOwner = Get-PortOwnerPid $ApiPort
$webOwner = Get-PortOwnerPid $WebPort
if ($apiOwner -lt 0 -or $webOwner -lt 0) {
  Write-Error "Could not determine whether ports $ApiPort/$WebPort are in use (listener discovery unavailable). Refusing to start to avoid duplicate services."
  exit 1
}
if (($apiOwner -gt 0 -and -not (Test-IsMtgApiProcess $apiOwner)) -or
    ($webOwner -gt 0 -and -not (Test-IsMtgWebProcess $webOwner))) {
  $offender = ""
  if ($apiOwner -gt 0 -and -not (Test-IsMtgApiProcess $apiOwner)) { $offender = "port $ApiPort (PID $apiOwner)" }
  if ($webOwner -gt 0 -and -not (Test-IsMtgWebProcess $webOwner)) { $offender = if ($offender -ne "") { "$offender, port $WebPort (PID $webOwner)" } else { "port $WebPort (PID $webOwner)" } }
  Write-Error "Unrelated process occupies $offender. Refusing to stop or replace it; nothing was started."
  exit 1
}

if ($apiOwner -gt 0 -and -not (Test-SelectedApiProcess $apiOwner)) {
  throw "The API on port $ApiPort uses different storage or refresh inputs. Stop the owned API before launching the selected store; nothing was started."
}

if ($apiOwner -gt 0) {
  Write-Host "Reusing the running MTG Tool API (PID $apiOwner) on port $ApiPort."
} elseif ($startingApis.Count -gt 0) {
  Write-Host 'Reusing the catalog API already starting; waiting for validation.'
} else {
  $startApi = $true
}
if ($webOwner -gt 0) {
  Write-Host "Reusing the running MTG Tool web server (PID $webOwner) on port $WebPort."
} else {
  $startWeb = $true
}

if ($startApi) {
  $apiStartedAt = Get-Date
  $apiProc = Start-LockedDevCommand "@mtg-tool/api" $ApiOutLog "the API watcher" $ApiPort 0
}
if ($startWeb) {
  $webStartedAt = Get-Date
  $webProc = Start-LockedDevCommand "@mtg-tool/web" $WebOutLog "the Vite development server" $WebPort $ApiPort
}

$ready = $false
while ((Get-Date) -lt $deadline) {
  $apiHealthy = Test-ApiHealthy $apiUrl
  $webHealthy = Test-WebHealthy $webUrl
  if ($apiHealthy -and $webHealthy) { $ready = $true; break }
  Write-ReadinessStatus $apiHealthy $webHealthy

  if ($null -ne $apiProc -and (Test-PortFree $ApiPort) -and -not $apiHealthy) {
    if (((Get-Date) - $apiStartedAt).TotalSeconds -gt $listeningTimeoutSeconds) {
      Write-Error "The API watcher never started listening on port $ApiPort. See $ApiOutLog"
      exit 1
    }
    if ($null -eq (Get-Process -Id $apiProc.Id -ErrorAction SilentlyContinue)) {
      Write-ApiStoreRefusal
      Write-Error "The API watcher exited before becoming ready. See $ApiOutLog"
      exit 1
    }
  }
  if ($null -ne $webProc -and (Test-PortFree $WebPort) -and -not $webHealthy) {
    if (((Get-Date) - $webStartedAt).TotalSeconds -gt 30) {
      Write-Error "The Vite development server never started listening on port $WebPort. See $WebOutLog"
      exit 1
    }
    if ($null -eq (Get-Process -Id $webProc.Id -ErrorAction SilentlyContinue)) {
      Write-Error "The Vite development server exited before becoming ready. See $WebOutLog"
      exit 1
    }
  }
  Start-Sleep -Milliseconds 500
}

if (-not $ready) {
  Write-Error "The Infinite Archive did not become ready (API: $apiUrl, web: $webUrl) within $TimeoutSeconds seconds. See $ApiOutLog and $WebOutLog"
  exit 1
}

Write-Host "The Infinite Archive is ready."
Write-Host "  API: http://127.0.0.1:$ApiPort (health at /api/health)"
Write-Host "  Web: http://127.0.0.1:$WebPort/"
if (-not $NoBrowser) {
  Start-Process $webUrl
  Write-Host "Opened $webUrl in the default browser."
}
exit 0
} catch {
  Write-Host "The Infinite Archive could not start: $($_.Exception.Message)" -ForegroundColor Red
  if ($PauseOnError) { $null = Read-Host 'Press Enter to close this window' }
  exit 1
} finally {
  if ($lockTaken) { $launchMutex.ReleaseMutex() }
  if ($null -ne $launchMutex) { $launchMutex.Dispose() }
}
