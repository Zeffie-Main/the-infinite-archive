# The Infinite Archive — isolated launcher ownership harness.
#
# Deterministic regression coverage for the launcher's Reuse/Stop ownership
# rule (`scripts/launcher-ownership.ps1`).
#
# Section 1 exercises the pure command-line decision directly, so adversarial
# command lines are proven rejected without spawning any process.
# Section 2 runs the real launcher end to end on ALTERNATE ports against a
# temporary database and media directory. It never touches the user's running
# services, default ports, live database, media cache, Desktop shortcut, or
# requires Administrator rights, a Windows service, or a scheduled task.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\launcher-ownership.test.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\launcher-ownership.test.ps1 -PureOnly

[CmdletBinding()]
param(
  [switch]$PureOnly,
  [int]$ApiPort = 4450,
  [int]$WebPort = 4451,
  [int]$ProdPort = 4460,
  [int]$ForeignPort = 4470,
  [int]$ObservationSeconds = 16,
  [int]$StartupTimeoutSeconds = 180
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "launcher-ownership.ps1")

$script:Passed = 0
$script:Failed = 0

function Assert-Case([bool]$condition, [string]$name) {
  if ($condition) {
    Write-Host ("  PASS  " + $name) -ForegroundColor Green
    $script:Passed++
  } else {
    Write-Host ("  FAIL  " + $name) -ForegroundColor Red
    $script:Failed++
  }
}

function New-CaseList {
  # Each case: @{ Name = ...; Line = ...; Expected = $true/$false }
  return New-Object System.Collections.Generic.List[hashtable]
}

# Live-process wrappers: exactly the checks the launcher's Reuse/Stop use.
function Test-IsOwnedApiProcess([int]$processId) {
  return Test-ApiOwnershipCommandLine (Get-CommandLine $processId) $RepoRoot
}

# ---------------------------------------------------------------------------
# Section 1 — pure ownership matrix
# ---------------------------------------------------------------------------

Write-Host ""
Write-Host "Section 1 - command-line ownership matrix (no processes spawned)" -ForegroundColor Cyan

$root = $RepoRoot
$rootSlash = $root.Replace('\', '/')
$nearPrefix = "C:\Projects\mtg-tool-other"
$foreign = "D:\checkouts\mtg-tool"
$tsxModule = "$root\node_modules\.pnpm\tsx@4.23.13\node_modules\tsx\dist"

$apiCases = New-CaseList
# Selected catalogs use the same ownership rule as the ordinary API, while
# reuse additionally checks every checkpoint/configuration argument.
$selectedArguments = @("$root\apps\api\scripts\catalog-production-server.ts", "C:\Private Store\restoration.json", ('a' * 64), "C:\Private Store\backups", "C:\Private Store\media", '4310')
$selectedLine = 'node.exe --import "' + $tsxModule + '\loader.mjs" "' + ($selectedArguments -join '" "') + '"'
Assert-Case (Test-ApiOwnershipCommandLine $selectedLine $root) 'selected catalog process is owned'
Assert-Case (Test-ApiSelectionCommandLine $selectedLine $root $selectedArguments) 'exact selected catalog can be reused'
$changedSelection = @($selectedArguments)
$changedSelection[2] = ('b' * 64)
Assert-Case (-not (Test-ApiSelectionCommandLine $selectedLine $root $changedSelection)) 'different checkpoint pin cannot be reused'
Assert-Case (-not (Test-ApiSelectionCommandLine $selectedLine $root @())) 'selected catalog cannot satisfy combined-store launch'
Assert-Case (-not (Test-ApiSelectionCommandLine "node.exe $root\apps\api\dist\index.js" $root $selectedArguments)) 'combined store cannot satisfy selected launch'
Assert-Case (-not (Test-ApiOwnershipCommandLine ($selectedLine.Replace($root, $foreign)) $root)) 'foreign selected catalog is not owned'
Assert-Case (-not (Test-ApiSelectionCommandLine ($selectedLine + ' extra') $root $selectedArguments)) 'extra selected arguments cannot be reused'
Assert-Case (Test-ApiSupervisorCommandLine "node.exe $root\scripts\start-api.mjs --dev" $root) 'owned API supervisor is recognized for Stop'
Assert-Case (-not (Test-ApiSupervisorCommandLine "node.exe $foreign\scripts\start-api.mjs --dev" $root)) 'foreign API supervisor remains untouched'
Assert-Case (-not (Test-ApiSupervisorCommandLine "editor.exe $root\scripts\start-api.mjs" $root)) 'editor naming supervisor is not an API supervisor'
Assert-Case (Test-CatalogApiPortCommandLine $selectedLine $root 4310) 'starting selected API is recognized before listening'
Assert-Case (-not (Test-CatalogApiPortCommandLine $selectedLine $root 4450)) 'starting API on another port remains untouched'
Assert-Case (-not (Test-CatalogApiPortCommandLine ($selectedLine.Replace($root, $foreign)) $root 4310)) 'foreign starting API remains untouched'
Assert-Case (-not (Test-CatalogApiPortCommandLine 'node.exe' $root 4310)) 'missing catalog command fails closed'
Assert-Case (-not (Test-CatalogApiPortCommandLine ('node.exe "' + $selectedArguments[0] + '"') $root 4310)) 'missing catalog port fails closed'
# --- positives -------------------------------------------------------------
$apiCases.Add(@{ Name = "expected production process accepted";
  Line = "`"C:\Program Files\nodejs\node.exe`" $root\apps\api\dist\index.js"; Expected = $true })
$apiCases.Add(@{ Name = "expected development process accepted (observed pnpm dev fork shape)";
  Line = "node.exe --require $tsxModule\preflight.cjs --import file:///$rootSlash/node_modules/.pnpm/tsx@4.23.13/node_modules/tsx/dist/loader.mjs src/index.ts"; Expected = $true })
$apiCases.Add(@{ Name = "expected development watcher accepted (tsx cli + relative entry)";
  Line = "node `"$root\apps\api\node_modules\.bin\\..\tsx\dist\cli.mjs`" watch src/index.ts"; Expected = $true })
$apiCases.Add(@{ Name = "expected development process accepted (absolute entry)";
  Line = "node `"$tsxModule\cli.mjs`" watch $root\apps\api\src\index.ts"; Expected = $true })
$apiCases.Add(@{ Name = "quoted production entry accepted";
  Line = "node.exe `"$root\apps\api\dist\index.js`""; Expected = $true })
$apiCases.Add(@{ Name = "forward-slash production entry accepted";
  Line = "node.exe $rootSlash/apps/api/dist/index.js"; Expected = $true })
$apiCases.Add(@{ Name = "Windows case-insensitive match accepted";
  Line = "node.exe $($root.ToUpperInvariant())\APPS\API\DIST\INDEX.JS"; Expected = $true })
$apiCases.Add(@{ Name = "doubled separators in tsx cli accepted";
  Line = "node.exe $root\apps\api\node_modules\.bin\\..\tsx\dist\cli.mjs watch src/index.ts"; Expected = $true })
# --- adversarial -----------------------------------------------------------
$apiCases.Add(@{ Name = "near-prefix checkout rejected";
  Line = "node.exe $nearPrefix\apps\api\dist\index.js"; Expected = $false })
$apiCases.Add(@{ Name = "another checkout rejected (production entry)";
  Line = "node.exe $foreign\apps\api\dist\index.js"; Expected = $false })
$apiCases.Add(@{ Name = "another checkout rejected (development entry)";
  Line = "node.exe $foreign\apps\api\src\index.ts"; Expected = $false })
$apiCases.Add(@{ Name = "our repo path present only as an unrelated argument rejected";
  Line = "node.exe $foreign\apps\api\dist\index.js $root"; Expected = $false })
$apiCases.Add(@{ Name = "generic relative src\index.ts with our path as unrelated argument rejected";
  Line = "node.exe src\index.ts $root"; Expected = $false })
$apiCases.Add(@{ Name = "generic src\index.ts with a foreign tsx rejected";
  Line = "node.exe --require $foreign\node_modules\.pnpm\tsx@4.23.13\node_modules\tsx\dist\preflight.cjs src/index.ts"; Expected = $false })
$apiCases.Add(@{ Name = "near-prefix checkout tsx with relative entry rejected";
  Line = "node.exe --require $nearPrefix\node_modules\.pnpm\tsx@4.23.13\node_modules\tsx\dist\preflight.cjs src/index.ts"; Expected = $false })
$apiCases.Add(@{ Name = "non-runtime process naming the production entry rejected";
  Line = "notepad.exe $root\apps\api\dist\index.js"; Expected = $false })
$apiCases.Add(@{ Name = "non-runtime process naming the development entry rejected";
  Line = "notepad.exe $root\apps\api\src\index.ts"; Expected = $false })
$apiCases.Add(@{ Name = "entry-script basename only (foreign directory) rejected";
  Line = "node.exe D:\vendor\apps\api\dist\index.js"; Expected = $false })
$apiCases.Add(@{ Name = "suffixed entry name rejected";
  Line = "node.exe $root\apps\api\dist\index.js.bak"; Expected = $false })
$apiCases.Add(@{ Name = "repository-name substring inside an unrelated token rejected";
  Line = "node.exe C:\logs-$root\apps\api\dist\index.js"; Expected = $false })
$apiCases.Add(@{ Name = "empty command line fails closed"; Line = ""; Expected = $false })
$apiCases.Add(@{ Name = "whitespace-only command line fails closed"; Line = "   "; Expected = $false })
$apiCases.Add(@{ Name = "malformed command line fails closed"; Line = "node.exe --require"; Expected = $false })
$apiCases.Add(@{ Name = "unmatched quote fails closed"; Line = "node.exe `"$root\apps\api\dist\index.js"; Expected = $false })

foreach ($case in $apiCases) {
  Assert-Case ((Test-ApiOwnershipCommandLine $case.Line $root) -eq $case.Expected) $case.Name
}

$webCases = New-CaseList
$webCases.Add(@{ Name = "expected Vite module under this checkout accepted";
  Line = "node.exe $root\node_modules\.pnpm\vite@8.3.0\node_modules\vite\bin\vite.js"; Expected = $true })
$webCases.Add(@{ Name = "expected Vite module under apps/web accepted";
  Line = "node.exe $root\apps\web\node_modules\vite\bin\vite.js"; Expected = $true })
$webCases.Add(@{ Name = "near-prefix checkout Vite rejected";
  Line = "node.exe $nearPrefix\node_modules\.pnpm\vite@8.3.0\node_modules\vite\bin\vite.js"; Expected = $false })
$webCases.Add(@{ Name = "our repo path as unrelated argument with foreign Vite rejected";
  Line = "node.exe $foreign\node_modules\vite\bin\vite.js $root"; Expected = $false })
$webCases.Add(@{ Name = "empty web command line fails closed"; Line = ""; Expected = $false })

foreach ($case in $webCases) {
  Assert-Case ((Test-WebOwnershipCommandLine $case.Line $root) -eq $case.Expected) $case.Name
}

# ---------------------------------------------------------------------------
# Section 2 — isolated end-to-end launcher matrix
# ---------------------------------------------------------------------------

if ($PureOnly) {
  Write-Host ""
  Write-Host "Pure-only mode: skipping the isolated end-to-end matrix." -ForegroundColor Yellow
} else {

Write-Host ""
Write-Host "Section 2 - isolated end-to-end matrix on alternate ports" -ForegroundColor Cyan

$workRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("mtg-launcher-test-" + [guid]::NewGuid().ToString("N"))
$dataRoot = Join-Path $workRoot "data"
$mediaRoot = Join-Path $workRoot "media"
New-Item -ItemType Directory -Force -Path $workRoot, $dataRoot, $mediaRoot | Out-Null
$databasePath = Join-Path $dataRoot "isolated.sqlite"

$savedDatabasePath = $env:MTG_TOOL_DATABASE_PATH
$savedMediaPath = $env:MTG_TOOL_MEDIA_PATH
# Every launcher invocation in this harness inherits these; the launcher passes
# its environment to the detached children, so the isolated data paths reach the
# API without touching the user's real database or media cache.
$env:MTG_TOOL_DATABASE_PATH = $databasePath
$env:MTG_TOOL_MEDIA_PATH = $mediaRoot

function Stop-ProcessTree([int]$processId) {
  if ($processId -le 0) { return }
  foreach ($child in @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $processId" -ErrorAction SilentlyContinue)) {
    Stop-ProcessTree ([int]$child.ProcessId)
  }
  Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
}

function Initialize-IsolatedDatabase([string]$targetDatabasePath) {
  # The API requires its catalog database path to already exist
  # (apps/api/src/index.ts asserts access before building the app) and then opens
  # and migrates that file itself (apps/api/src/app.ts). An empty private file at
  # a temporary path is therefore enough to boot an isolated catalog without
  # touching the user's real database.
  New-Item -ItemType File -Force -Path $targetDatabasePath | Out-Null
  return (Test-Path -LiteralPath $targetDatabasePath) -and ((Get-Item -LiteralPath $targetDatabasePath).Length -eq 0)
}

function Get-ListeningProcessId([int]$port) {
  $lines = @(& netstat -ano 2>$null | Select-String -Pattern ":$port\s" | Where-Object { $_.Line -match "LISTENING" })
  if ($lines.Count -eq 0) { return 0 }
  $parts = ($lines[0].Line.Trim() -split '\s+')
  return [int]$parts[$parts.Count - 1]
}

function Test-ApiReady([int]$port) {
  try {
    $response = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 3 -UseBasicParsing
    if ([int]$response.StatusCode -ne 200) { return $false }
    $content = [string]$response.Content
    return $content.Contains('"service":"mtg-tool"') -and $content.Contains('"status":"ok"')
  } catch { return $false }
}

function Test-WebReady([int]$port) {
  try {
    $response = Invoke-WebRequest -Uri "http://127.0.0.1:$port/" -TimeoutSec 3 -UseBasicParsing
    return ([int]$response.StatusCode -eq 200) -and ([string]$response.Content).Contains("<")
  } catch { return $false }
}

function Invoke-Launcher([string[]]$arguments, [string]$logName, [int]$timeoutSeconds) {
  $outLog = Join-Path $workRoot "$logName.out.log"
  $errLog = Join-Path $workRoot "$logName.err.log"
  $launcherPath = Join-Path $PSScriptRoot "launch.ps1"
  # A desktop shortcut is a SHORT-LIVED parent, so the launcher is run in its own
  # short-lived PowerShell wrapper and only the launcher process is waited on.
  #
  # Output is redirected INSIDE this wrapper (`*>`) for retained diagnostics.
  # The detached launcher helper now excludes inherited handles; the separate
  # launcher-service.test.mjs fixture captures both pipes and proves EOF while
  # its service remains alive. This matrix covers the real API/Vite lifecycle.
  # Parameter NAMES stay unquoted (a quoted '-Mode' would bind as a positional
  # string instead of the parameter), values are quoted so paths with spaces and
  # switch values survive.
  $argString = ($arguments | ForEach-Object { if ($_ -like '-*') { $_ } else { "'" + $_ + "'" } }) -join " "
  $wrapper = "& '$launcherPath' $argString *> '$outLog'"
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($wrapper))
  $process = Start-Process -FilePath "powershell.exe" `
    -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", $encoded) `
    -PassThru -WindowStyle Hidden
  $exited = $process.WaitForExit($timeoutSeconds * 1000)
  $stdout = ""
  for ($attempt = 0; $attempt -lt 40; $attempt++) {
    if (Test-Path -LiteralPath $outLog) {
      try { $stdout = [string](Get-Content -LiteralPath $outLog -Raw -ErrorAction Stop) } catch { $stdout = "" }
    }
    if ($stdout -match "is ready|Refusing|Unrelated|unrelated|Error|error|Could not") { break }
    Start-Sleep -Milliseconds 250
  }
  return @{
    ExitCode = if ($exited) { $process.ExitCode } else { $null }
    Exited = $exited
    StdOut = $stdout
    StdErr = if (Test-Path -LiteralPath $errLog) { [string](Get-Content -LiteralPath $errLog -Raw) } else { "" }
    LogDirectory = (Join-Path $RepoRoot ".local\logs")
  }
}

$ownedProcessIds = New-Object System.Collections.Generic.List[int]
$foreignListener = $null

try {
  # A stalled selected API has not opened its port yet. Model its command line
  # using an inert Node process, without opening any selected database.
  $pendingPort = $ForeignPort + 1
  $pendingPsi = New-Object System.Diagnostics.ProcessStartInfo
  $pendingPsi.FileName = 'node.exe'
  $loaderPath = (Join-Path $RepoRoot 'node_modules\tsx\dist\loader.mjs').Replace('\', '/')
  $pendingPsi.Arguments = '--import "file:///' + $loaderPath + '" -e "setInterval(() => {}, 1000)" "' + (Join-Path $RepoRoot 'apps\api\scripts\catalog-production-server.ts') + '" checkpoint hash backups media ' + $pendingPort
  $pendingPsi.UseShellExecute = $false
  $pendingPsi.CreateNoWindow = $true
  $pendingProcess = [Diagnostics.Process]::Start($pendingPsi)
  $ownedProcessIds.Add($pendingProcess.Id)
  Start-Sleep -Milliseconds 250
  Assert-Case ((Get-ListeningProcessId $pendingPort) -eq 0) 'pending API fixture has no listener'
  $pendingStop = Invoke-Launcher @('-Mode', 'Stop', '-ApiPort', "$pendingPort") 'pending-stop' 30
  Assert-Case ($pendingStop.ExitCode -eq 0 -and $pendingProcess.WaitForExit(5000)) 'Stop terminates the owned API before it listens'

  # A second shortcut click must not stop services or install dependencies.
  $lockKey = "$($RepoRoot.ToLowerInvariant())|$ApiPort"
  $hasher = [Security.Cryptography.SHA256]::Create()
  try { $lockHash = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($lockKey))).Replace('-', '') }
  finally { $hasher.Dispose() }
  $heldMutex = New-Object Threading.Mutex($false, "Local\InfiniteArchiveLaunch-$lockHash")
  $null = $heldMutex.WaitOne(0)
  try {
    $duplicate = Invoke-Launcher @('-Mode', 'Restart', '-ApiPort', "$ApiPort", '-WebPort', "$WebPort", '-NoBrowser') 'duplicate-click' 30
    Assert-Case ($duplicate.ExitCode -eq 0 -and $duplicate.StdOut.Contains('another restart was skipped')) 'duplicate shortcut click exits without restarting'
    Assert-Case (-not $duplicate.StdOut.Contains('Checking locked workspace dependencies')) 'duplicate click skips dependency installation'
  } finally { $heldMutex.ReleaseMutex(); $heldMutex.Dispose() }

  # -- 0. isolated database -------------------------------------------------
  Assert-Case (Initialize-IsolatedDatabase $databasePath) "isolated catalog database file created at a temporary path"

  # -- 1. clean development start ------------------------------------------
  $result = Invoke-Launcher @("-Mode", "Dev", "-ApiPort", "$ApiPort", "-WebPort", "$WebPort", "-NoBrowser") "dev-start" $StartupTimeoutSeconds
  $apiProcessId = Get-ListeningProcessId $ApiPort
  $webProcessId = Get-ListeningProcessId $WebPort
  if ($apiProcessId -gt 0) { $ownedProcessIds.Add($apiProcessId) }
  if ($webProcessId -gt 0) { $ownedProcessIds.Add($webProcessId) }

  Assert-Case ($result.ExitCode -eq 0) "clean development start exits zero"
  Assert-Case (Test-ApiReady $ApiPort) "clean development start reaches API health"
  Assert-Case (Test-WebReady $WebPort) "clean development start reaches the Vite page"
  Assert-Case ($apiProcessId -gt 0) "isolated development API owns alternate port $ApiPort"
  Assert-Case ($webProcessId -gt 0) "isolated development web server owns alternate port $WebPort"

  # The isolated API process must be recognized as owned by this checkout.
  Assert-Case (Test-IsOwnedApiProcess $apiProcessId) "isolated development API recognized as this checkout's process"
  Assert-Case (Test-WebOwnershipCommandLine (Get-CommandLine $webProcessId) $RepoRoot) "isolated web server recognized as this checkout's process"

  # -- 2. child lifetime after the short-lived parent exits ----------------
  $survived = $true
  for ($elapsed = 0; $elapsed -lt $ObservationSeconds; $elapsed += 2) {
    Start-Sleep -Seconds 2
    if (-not (Test-ApiReady $ApiPort) -or -not (Test-WebReady $WebPort)) { $survived = $false; break }
  }
  Assert-Case $survived "API and web stay healthy for $ObservationSeconds seconds after the launcher parent exits"

  # -- 3. reuse without duplicate watchers ---------------------------------
  $result = Invoke-Launcher @("-Mode", "Dev", "-ApiPort", "$ApiPort", "-WebPort", "$WebPort", "-NoBrowser") "dev-reuse" $StartupTimeoutSeconds
  $reusedApiProcessId = Get-ListeningProcessId $ApiPort
  $reusedWebProcessId = Get-ListeningProcessId $WebPort
  Assert-Case ($result.ExitCode -eq 0) "second development launch exits zero"
  Assert-Case ($apiProcessId -gt 0 -and $reusedApiProcessId -eq $apiProcessId) "second development launch reuses the same live API PID ($apiProcessId)"
  Assert-Case ($webProcessId -gt 0 -and $reusedWebProcessId -eq $webProcessId) "second development launch reuses the same live web PID ($webProcessId)"
  Assert-Case (($result.StdOut + $result.StdErr) -match "Reusing the running MTG Tool API") "second development launch reports API reuse"

  # -- 4. Stop releases both recognized listeners --------------------------
  $result = Invoke-Launcher @("-Mode", "Stop", "-ApiPort", "$ApiPort", "-WebPort", "$WebPort") "dev-stop" 60
  $released = $true
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    if ((Get-ListeningProcessId $ApiPort) -eq 0 -and (Get-ListeningProcessId $WebPort) -eq 0) { break }
    Start-Sleep -Milliseconds 500
  }
  if ((Get-ListeningProcessId $ApiPort) -ne 0 -or (Get-ListeningProcessId $WebPort) -ne 0) { $released = $false }
  Assert-Case ($result.ExitCode -eq 0) "Stop exits zero"
  Assert-Case ($apiProcessId -gt 0 -and $webProcessId -gt 0 -and $released) "Stop releases both recognized listeners that were listening"

  # -- 5. production-style start, reuse, and Stop --------------------------
  $result = Invoke-Launcher @("-Mode", "Prod", "-ApiPort", "$ProdPort", "-NoBrowser") "prod-start" $StartupTimeoutSeconds
  $prodProcessId = Get-ListeningProcessId $ProdPort
  if ($prodProcessId -gt 0) { $ownedProcessIds.Add($prodProcessId) }
  Assert-Case ($result.ExitCode -eq 0) "production-style start exits zero"
  Assert-Case (Test-ApiReady $ProdPort) "production-style start reaches API health"
  $prodCommandLine = Get-CommandLine $prodProcessId
  Assert-Case ($prodCommandLine -like "*$RepoRoot\apps\api\dist\index.js*") "production-style command line carries this checkout's absolute entry script"
  Assert-Case (Test-IsOwnedApiProcess $prodProcessId) "production-style API recognized as this checkout's process"

  $result = Invoke-Launcher @("-Mode", "Prod", "-ApiPort", "$ProdPort", "-NoBrowser") "prod-reuse" $StartupTimeoutSeconds
  Assert-Case ($prodProcessId -gt 0 -and (Get-ListeningProcessId $ProdPort) -eq $prodProcessId) "second production-style launch reuses the same live API PID ($prodProcessId)"

  $result = Invoke-Launcher @("-Mode", "Stop", "-ApiPort", "$ProdPort") "prod-stop" 60
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    if ((Get-ListeningProcessId $ProdPort) -eq 0) { break }
    Start-Sleep -Milliseconds 500
  }
  Assert-Case ((Get-ListeningProcessId $ProdPort) -eq 0) "production-style Stop releases the recognized listener"

  # -- 6. unrelated listener refused and left alive ------------------------
  $foreignListener = Start-Process -FilePath "node.exe" `
    -ArgumentList @("-e", "require('http').createServer((q,s)=>s.end('foreign')).listen($ForeignPort,'127.0.0.1')") `
    -PassThru -WindowStyle Hidden
  $listening = $false
  for ($attempt = 0; $attempt -lt 40; $attempt++) {
    if ((Get-ListeningProcessId $ForeignPort) -gt 0) { $listening = $true; break }
    Start-Sleep -Milliseconds 250
  }
  Assert-Case $listening "foreign listener is listening on alternate port $ForeignPort"
  $foreignProcessId = Get-ListeningProcessId $ForeignPort

  $result = Invoke-Launcher @("-Mode", "Stop", "-ApiPort", "$ForeignPort") "foreign-stop" 60
  Start-Sleep -Seconds 1
  Assert-Case ((Get-ListeningProcessId $ForeignPort) -eq $foreignProcessId) "unrelated listener is refused and left alive by Stop"
  Assert-Case (($result.StdOut + $result.StdErr) -match "unrelated process") "Stop reports the unrelated listener as unrelated"

  # A mistyped port is rejected up front instead of being stopped or waited on.
  $result = Invoke-Launcher @("-Mode", "Stop", "-ApiPort", "43100000") "range-stop" 60
  Assert-Case ($null -ne $result.ExitCode -and $result.ExitCode -ne 0) "Stop rejects an out-of-range port with a nonzero exit"
  Assert-Case ((Get-ListeningProcessId $ForeignPort) -eq $foreignProcessId) "range-rejected Stop leaves the unrelated listener alive"

  # A clean development start must also refuse while an unrelated listener owns
  # the requested API port.
  $result = Invoke-Launcher @("-Mode", "Dev", "-ApiPort", "$ForeignPort", "-WebPort", "$WebPort", "-NoBrowser") "foreign-start" 60
  Assert-Case ($result.ExitCode -ne 0) "development start refuses to replace an unrelated listener"
  Assert-Case ((Get-ListeningProcessId $ForeignPort) -eq $foreignProcessId) "refused development start leaves the unrelated listener alive"

  # -- 7. startup failure exits nonzero and retains a useful log -----------
  # A distinct failure from "the database does not exist yet": the path exists
  # and passes the API's access check, but it is a directory, so opening it as a
  # SQLite catalog must fail. That proves the failure path rather than re-testing
  # the missing-file guard.
  $env:MTG_TOOL_DATABASE_PATH = $dataRoot
  $beforeLogs = @(Get-ChildItem -Path (Join-Path $RepoRoot ".local\logs") -Filter "launcher-api-*.out.log" -ErrorAction SilentlyContinue)
  $result = Invoke-Launcher @("-Mode", "Dev", "-ApiPort", "$ApiPort", "-WebPort", "$WebPort", "-NoBrowser") "startup-failure" 90
  Assert-Case ($result.ExitCode -ne 0) "startup failure exits nonzero"
  $afterLogs = @(Get-ChildItem -Path (Join-Path $RepoRoot ".local\logs") -Filter "launcher-api-*.out.log" -ErrorAction SilentlyContinue)
  $newLogs = @($afterLogs | Where-Object { $beforeLogs.Name -notcontains $_.Name })
  $logRetained = $false
  foreach ($log in $afterLogs) {
    $content = [string](Get-Content -LiteralPath $log.FullName -Raw -ErrorAction SilentlyContinue)
    if ($content -match "ENOENT|no such file|Cannot open|unable to open") { $logRetained = $true; break }
  }
  Assert-Case ($newLogs.Count -gt 0 -or $logRetained) "startup failure retains a diagnostic API log"
  Assert-Case ((Get-ListeningProcessId $ApiPort) -eq 0) "failed startup leaves the API port free"
  $env:MTG_TOOL_DATABASE_PATH = $databasePath

} finally {
  # -- cleanup: only the processes and directories this harness created -----
  foreach ($processId in $ownedProcessIds) { Stop-ProcessTree $processId }
  $foreignListenerId = if ($null -ne $foreignListener) { [int]$foreignListener.Id } else { 0 }
  if ($foreignListenerId -gt 0) { Stop-ProcessTree $foreignListenerId }
  # Tear down anything still holding a harness port, but only when it is either
  # this checkout's own API/web process or the foreign listener this harness
  # started. Anything else is left untouched.
  for ($sweep = 0; $sweep -lt 3; $sweep++) {
    foreach ($port in @($ApiPort, $WebPort, $ProdPort, $ForeignPort)) {
      $owner = Get-ListeningProcessId $port
      if ($owner -le 0) { continue }
      $commandLine = Get-CommandLine $owner
      $isHarnessOwned = $owner -eq $foreignListenerId -or
        (Test-ApiOwnershipCommandLine $commandLine $RepoRoot) -or
        (Test-WebOwnershipCommandLine $commandLine $RepoRoot)
      if ($isHarnessOwned) { Stop-ProcessTree $owner }
    }
    Start-Sleep -Milliseconds 750
  }
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    if (@(@($ApiPort, $WebPort, $ProdPort, $ForeignPort) | Where-Object { (Get-ListeningProcessId $_) -ne 0 }).Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  }
  $env:MTG_TOOL_DATABASE_PATH = $savedDatabasePath
  $env:MTG_TOOL_MEDIA_PATH = $savedMediaPath

  $portsFree = @(@($ApiPort, $WebPort, $ProdPort, $ForeignPort) | Where-Object { (Get-ListeningProcessId $_) -ne 0 })
  Write-Host ""
  Write-Host ("Isolation: work directory " + $workRoot)
  Write-Host ("Isolation: database        " + $databasePath)
  Write-Host ("Isolation: media           " + $mediaRoot)
  if ($portsFree.Count -eq 0) {
    Write-Host "Cleanup: alternate ports $ApiPort/$WebPort/$ProdPort/$ForeignPort are free." -ForegroundColor Green
  } else {
    Write-Host ("Cleanup: ports still occupied: " + ($portsFree -join ", ")) -ForegroundColor Yellow
  }
  if (Test-Path $workRoot) {
    Remove-Item -LiteralPath $workRoot -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host ("Cleanup: removed " + $workRoot + " -> " + (-not (Test-Path $workRoot)))
  }

}

}

Write-Host ""
if ($script:Failed -eq 0) {
  Write-Host ("RESULT: " + $script:Passed + " passed, 0 failed") -ForegroundColor Green
  exit 0
} else {
  Write-Host ("RESULT: " + $script:Passed + " passed, " + $script:Failed + " failed") -ForegroundColor Red
  exit 1
}
