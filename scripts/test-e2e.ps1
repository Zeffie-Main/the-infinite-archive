param(
  [switch]$Ui,
  [string]$Grep = "",
  [ValidateRange(1, 65535)][int]$Port,
  [switch]$LastFailed,
  [ValidatePattern("^\d+/\d+$")][string]$Shard,
  [switch]$DumpArguments
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
# Invoke Playwright's JS entry through node, never the .cmd shim: cmd.exe would
# parse a '|', '&' or '^' in -Grep as an operator before Playwright sees it.
$PlaywrightCli = Join-Path $ProjectRoot "node_modules\@playwright\test\cli.js"
if (-not (Test-Path -LiteralPath $PlaywrightCli)) {
  $PlaywrightCli = Join-Path $ProjectRoot "node_modules\playwright\cli.js"
}
if (-not (Test-Path -LiteralPath $PlaywrightCli)) {
  throw "Playwright's CLI was not found under node_modules; run 'pnpm install --frozen-lockfile'."
}
$Arguments = @("test")
if ($Ui) { $Arguments += "--ui" }
if ($Grep) { $Arguments += @("--grep", $Grep) }
if ($LastFailed) { $Arguments += "--last-failed" }
if ($Shard) { $Arguments += "--shard=$Shard" }
if ($DumpArguments) {
  @("node.exe", $PlaywrightCli) + $Arguments | ConvertTo-Json -Compress
  exit 0
}
$PortArguments = @()
if ($PSBoundParameters.ContainsKey("Port")) { $PortArguments = @("$Port") }
$SelectedPort = & node.exe (Join-Path $ProjectRoot "scripts\e2e-port.mjs") @PortArguments
if ($LASTEXITCODE -ne 0) { throw "Could not select an isolated e2e port." }
$Port = [int]$SelectedPort
Write-Output "E2E lane default: http://127.0.0.1:$Port"
$LifecycleHelper = Join-Path $ProjectRoot "scripts\browser-fixture-lifecycle.mjs"
$LogDirectory = Join-Path $ProjectRoot ".local\logs"
$OutputLog = Join-Path $LogDirectory "playwright-server.out.log"
$ErrorLog = Join-Path $LogDirectory "playwright-server.err.log"
$Server = $null
$ServerPid = $null
$WriteToken = $null
$FixtureDirectory = $null
$FixtureCreated = $false
$ArtifactId = $null
$ArtifactProducer = "scripts/test-e2e.ps1"
$HadE2eBaseUrl = Test-Path Env:MTG_E2E_BASE_URL
$PreviousE2eBaseUrl = $env:MTG_E2E_BASE_URL
$HadAcceptancePort = Test-Path Env:MTG_ACCEPTANCE_PORT
$PreviousAcceptancePort = $env:MTG_ACCEPTANCE_PORT
$HadSqliteUri = Test-Path Env:SQLITE_USE_URI
$PreviousSqliteUri = $env:SQLITE_USE_URI
$OwnerToken = [guid]::NewGuid().ToString("N")
$BudgetBytes = 32 * 1024 * 1024
$TestExitCode = 1
$HadAcceptanceDir = Test-Path Env:MTG_ACCEPTANCE_DIR
$PreviousAcceptanceDir = $env:MTG_ACCEPTANCE_DIR
$HadArtifactId = Test-Path Env:MTG_ACCEPTANCE_ARTIFACT_ID
$PreviousArtifactId = $env:MTG_ACCEPTANCE_ARTIFACT_ID
$HadArtifactProducer = Test-Path Env:MTG_ACCEPTANCE_ARTIFACT_PRODUCER
$PreviousArtifactProducer = $env:MTG_ACCEPTANCE_ARTIFACT_PRODUCER
$HadOwnerToken = Test-Path Env:MTG_ACCEPTANCE_OWNER
$PreviousOwnerToken = $env:MTG_ACCEPTANCE_OWNER

New-Item -ItemType Directory -Force -Path $LogDirectory | Out-Null

# Resolve the PID listening on the selected loopback port, or $null when free.
# netstat is used because it is non-admin and universally available on Windows.
function Get-ListeningPid {
  param([int]$LocalPort)
  $matches = @(& netstat -ano | Select-String -Pattern ":$LocalPort\s" | Where-Object { $_.Line -match "LISTENING" })
  if ($matches.Count -eq 0) { return $null }
  $parts = ($matches[0].Line.Trim() -split '\s+')
  return [int]$parts[$parts.Count - 1]
}

# All browser fixtures use the same shared lifecycle helper. It registers the
# exact fresh root before the first byte and closes by finishing the producer
# then letting the managed artifact sweep quarantine it on the same volume.
function Invoke-BrowserFixtureLifecycle {
  param([string[]]$LifecycleArguments)
  $raw = @(& node.exe $LifecycleHelper @LifecycleArguments 2>&1)
  $code = $LASTEXITCODE
  $text = ($raw | ForEach-Object { "$_" }) -join "`n"
  if ($code -ne 0) {
    throw "Browser fixture lifecycle '$($LifecycleArguments[0])' failed: $text"
  }
  if (-not $text.Trim()) { throw "Browser fixture lifecycle returned no result." }
  return $text | ConvertFrom-Json
}

function Close-BrowserFixture {
  param([string]$Status)
  if (-not $ArtifactId -or -not $FixtureDirectory) { return }
  if (-not $FixtureCreated -and (Test-Path -LiteralPath $FixtureDirectory)) {
    if ($script:TestExitCode -eq 0) { $script:TestExitCode = 1 }
    Write-Warning "The reserved fixture path was occupied before this run created it; refusing to adopt or close '$FixtureDirectory'."
    return
  }
  $raw = @(& node.exe $LifecycleHelper "close" `
      "--path" $FixtureDirectory `
      "--id" $ArtifactId `
      "--producer" $ArtifactProducer `
      "--budget-bytes" "$BudgetBytes" `
      "--status" $Status 2>&1)
  $code = $LASTEXITCODE
  $text = ($raw | ForEach-Object { "$_" }) -join "`n"
  $result = $null
  try { $result = $text | ConvertFrom-Json } catch { }
  if ($result) {
    $line = "Browser fixture: $($result.state)"
    if ($result.destination) { $line += " | SAFE TO DELETE: $($result.destination)" }
    if ($result.notice) { $line += " | $($result.notice)" }
    Write-Output $line
  } else {
    Write-Warning "Browser fixture closure returned no JSON: $text"
  }
  if ($code -ne 0 -or -not $result -or -not $result.ok) {
    if ($script:TestExitCode -eq 0) { $script:TestExitCode = 1 }
    Write-Warning "Browser fixture retained at $FixtureDirectory; no fallback deletion was attempted."
  }
}

try {
  # Never run Playwright against an unidentified or stale listener. Refuse to
  # start our own child while the port is already occupied, and leave that
  # process untouched so the owner can inspect or stop it deliberately.
  $existingPid = Get-ListeningPid -LocalPort $Port
  if ($null -ne $existingPid) {
    throw "Port $Port is already occupied by PID $existingPid. Refusing to start the isolated Playwright server; stop that process (or free the port) and retry."
  }

  $env:MTG_ACCEPTANCE_PORT = "$Port"
  $env:MTG_E2E_BASE_URL = "http://127.0.0.1:$Port"
  # Reserve the exact fresh root before creation. The helper refuses an already
  # occupied path and never adopts an old p1-12-browser root.
  $FixtureDirectory = Join-Path $ProjectRoot (".local\managed-artifacts\browser-" + [guid]::NewGuid().ToString("N"))
  $Artifact = Invoke-BrowserFixtureLifecycle -LifecycleArguments @(
    "begin", "--path", $FixtureDirectory, "--producer", $ArtifactProducer, "--budget-bytes", "$BudgetBytes")
  $ArtifactId = [string]$Artifact.id
  New-Item -ItemType Directory -Path $FixtureDirectory | Out-Null
  $FixtureCreated = $true

  $env:MTG_ACCEPTANCE_DIR = $FixtureDirectory
  $env:MTG_ACCEPTANCE_ARTIFACT_ID = $ArtifactId
  $env:MTG_ACCEPTANCE_ARTIFACT_PRODUCER = $ArtifactProducer
  $env:MTG_ACCEPTANCE_OWNER = $OwnerToken
  $ServerScript = "apps/api/scripts/acceptance-server.ts"
  $env:SQLITE_USE_URI = "1"
  $Server = Start-Process -FilePath "node.exe" `
    -ArgumentList "--import", "tsx", $ServerScript `
    -WorkingDirectory $ProjectRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $OutputLog `
    -RedirectStandardError $ErrorLog `
    -PassThru

  $Ready = $false
  for ($Attempt = 0; $Attempt -lt 240; $Attempt += 1) {
    if ($Server.HasExited) {
      throw "The isolated Playwright server exited before it became ready. See $ErrorLog."
    }
    $Health = $null
    try {
      $Health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 1
    } catch {
      Start-Sleep -Milliseconds 250
      continue
    }
    if ($Health.service -eq "mtg-tool") {
      $WriteToken = $Health.writeToken
      # node.exe on PATH is a mise shim that spawns the real node as a child, so
      # the Start-Process PID is not the serving PID. Prove ownership through the
      # expected owner token and, in the generic lane, the exact fixture/artifact.
      $Owner = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/test-control/ownership" -TimeoutSec 1
      if ($Owner.owner -ne $OwnerToken) {
        throw "The service on port $Port did not claim our owner token; it reported '$($Owner.owner)'. Refusing to continue against an unidentified listener."
      }
      if ($Owner.fixtureDirectory -ne $FixtureDirectory) {
        throw "The service on port $Port did not claim our fixture directory ($FixtureDirectory); it reported '$($Owner.fixtureDirectory)'. Refusing to continue against an unidentified listener."
      }
      if ($Owner.artifactId -ne $ArtifactId -or $Owner.artifactProducer -ne $ArtifactProducer) {
        throw "The service on port $Port did not claim our exact browser fixture artifact. Refusing to continue."
      }
      $ServerPid = [int]$Owner.pid
      $Ready = $true
      break
    }
    Start-Sleep -Milliseconds 250
  }
  if (-not $Ready) {
    throw "The isolated Playwright server did not become ready within 30 seconds. See $ErrorLog."
  }

  & node.exe $PlaywrightCli @Arguments
  $TestExitCode = $LASTEXITCODE
} finally {
  # Graceful authenticated shutdown first, then stop the real serving node and
  # the launcher shim by exact PID if either survives.
  if ($null -ne $ServerPid -and $WriteToken) {
    try {
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/test-control/shutdown" `
        -Headers @{ Origin = "http://127.0.0.1:4311"; "x-mtg-tool-write-token" = $WriteToken } `
        -ContentType "application/json" -Body "{}" -TimeoutSec 2 | Out-Null
    } catch {
      # Fall through to the exact-PID stop below.
    }
  }
  if ($null -ne $Server -and -not $Server.HasExited) { $Server.WaitForExit(5000) | Out-Null }
  if ($null -ne $ServerPid -and (Get-Process -Id $ServerPid -ErrorAction SilentlyContinue)) {
    Stop-Process -Id $ServerPid -Force -ErrorAction SilentlyContinue
  }
  if ($null -ne $Server -and -not $Server.HasExited) {
    Stop-Process -Id $Server.Id -Force -ErrorAction SilentlyContinue
  }
  $Status = if ($TestExitCode -eq 0) { "passed" } else { "failed" }
  Close-BrowserFixture -Status $Status
  if ($HadAcceptanceDir) { $env:MTG_ACCEPTANCE_DIR = $PreviousAcceptanceDir } else { Remove-Item Env:MTG_ACCEPTANCE_DIR -ErrorAction SilentlyContinue }
  if ($HadArtifactId) { $env:MTG_ACCEPTANCE_ARTIFACT_ID = $PreviousArtifactId } else { Remove-Item Env:MTG_ACCEPTANCE_ARTIFACT_ID -ErrorAction SilentlyContinue }
  if ($HadArtifactProducer) { $env:MTG_ACCEPTANCE_ARTIFACT_PRODUCER = $PreviousArtifactProducer } else { Remove-Item Env:MTG_ACCEPTANCE_ARTIFACT_PRODUCER -ErrorAction SilentlyContinue }
  if ($HadOwnerToken) { $env:MTG_ACCEPTANCE_OWNER = $PreviousOwnerToken } else { Remove-Item Env:MTG_ACCEPTANCE_OWNER -ErrorAction SilentlyContinue }
  if ($HadE2eBaseUrl) { $env:MTG_E2E_BASE_URL = $PreviousE2eBaseUrl } else { Remove-Item Env:MTG_E2E_BASE_URL -ErrorAction SilentlyContinue }
  if ($HadAcceptancePort) { $env:MTG_ACCEPTANCE_PORT = $PreviousAcceptancePort } else { Remove-Item Env:MTG_ACCEPTANCE_PORT -ErrorAction SilentlyContinue }
  if ($HadSqliteUri) { $env:SQLITE_USE_URI = $PreviousSqliteUri } else { Remove-Item Env:SQLITE_USE_URI -ErrorAction SilentlyContinue }
}
exit $TestExitCode
