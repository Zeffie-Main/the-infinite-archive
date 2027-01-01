param(
  [string]$Grep = "",
  [ValidateRange(1, 65535)][int]$Port,
  [ValidateSet("all", "disassemble", "build", "binder", "comparison")][string]$Spec = "all",
  [switch]$LastFailed
)

# Managed harness for the authored registered-deck, binder, and saved-version comparison browser lane.
# -Spec all runs every lane, each with its own managed fixture; naming one lane
# (build, disassemble, binder, comparison) runs only that spec.
# It starts the isolated fixture server on its selected loopback port, proves ownership,
# verifies the exact registered D101 artifact, runs the lane, then closes the fixture
# through the shared quarantine helper. It never touches the selected 4310/4311 app
# and refuses those ports.
# Each run prints a unique run id that also prefixes its fixture directory; teardown
# finds any registered fixture for the run in the artifact registry even when the
# handoff write was interrupted. A hard kill of this harness itself runs no teardown;
# search .local/artifacts/index.json for the printed run id in that case.
$ErrorActionPreference = "Stop"

# -Grep selects tests inside one spec; forwarding it to every -Spec all lane made a
# Build-only pattern fail in the disassembly lane first.
if ($Spec -eq "all" -and $Grep) {
  throw "-Grep applies to one lane. Add -Spec build, -Spec disassemble, -Spec binder or -Spec comparison; omit -Grep to run all four lanes."
}
# Every lane writes the same outputDir, so one lane's last-failed list would be
# overwritten before it reran; like -Grep, -LastFailed selects inside one lane.
if ($Spec -eq "all" -and $LastFailed) {
  throw "-LastFailed applies to one lane. Add -Spec build, -Spec disassemble, -Spec binder or -Spec comparison; omit -LastFailed to run all four lanes."
}
if ($PSBoundParameters.ContainsKey("Port") -and ($Port -eq 4310 -or $Port -eq 4311)) {
  throw "-Port $Port belongs to the live app. The registered-deck e2e harness refuses 4310 and 4311; omit -Port or choose another free port."
}

# Each spec mutates holdings or binders, so give each its own managed fixture.
if ($Spec -eq "all") {
  foreach ($lane in @("disassemble", "build", "binder", "comparison")) {
    $LaneArguments = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $PSCommandPath, "-Spec", $lane)
    if ($PSBoundParameters.ContainsKey("Port")) { $LaneArguments += @("-Port", "$Port") }
    & powershell.exe @LaneArguments
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
  exit 0
}
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$PortArguments = @()
if ($PSBoundParameters.ContainsKey("Port")) { $PortArguments = @("$Port") }
$SelectedPort = & node.exe (Join-Path $ProjectRoot "scripts\e2e-port.mjs") @PortArguments
if ($LASTEXITCODE -ne 0) { throw "Could not select an isolated e2e port." }
$Port = [int]$SelectedPort
$RunId = [guid]::NewGuid().ToString("N")
Write-Output "E2E lane registered-deck-${Spec}: http://127.0.0.1:$Port (run $RunId)"
$Playwright = Join-Path $ProjectRoot "node_modules\.bin\playwright.cmd"
$LifecycleHelper = Join-Path $ProjectRoot "scripts\browser-fixture-lifecycle.mjs"
$Config = Join-Path $ProjectRoot "playwright.registered-decks.config.ts"
$WebBuild = Join-Path $ProjectRoot "apps\web\dist\index.html"
$LogDirectory = Join-Path $ProjectRoot ".local\workers\issue344\logs"
$OutputLog = Join-Path $LogDirectory "registered-deck-e2e.out.log"
$ErrorLog = Join-Path $LogDirectory "registered-deck-e2e.err.log"
$FixtureParent = Join-Path $ProjectRoot ".local\managed-artifacts"
$RegistryIndex = Join-Path $ProjectRoot ".local\artifacts\index.json"
$Producer = "apps/api/scripts/registered-deck-e2e-server.ts"
$BudgetBytes = 64 * 1024 * 1024
$OwnerToken = $RunId
$Server = $null
$ServerPid = $null
$WriteToken = $null
$FixtureDirectory = $null
$ArtifactId = $null
$TestExitCode = 1
$HadOwnerToken = Test-Path Env:MTG_REGISTERED_DECK_E2E_OWNER
$PreviousOwnerToken = $env:MTG_REGISTERED_DECK_E2E_OWNER
$HadPort = Test-Path Env:MTG_REGISTERED_DECK_E2E_PORT
$PreviousPort = $env:MTG_REGISTERED_DECK_E2E_PORT
$HadBinder = Test-Path Env:MTG_REGISTERED_DECK_E2E_BINDER
$PreviousBinder = $env:MTG_REGISTERED_DECK_E2E_BINDER
$HadHandoff = Test-Path Env:MTG_REGISTERED_DECK_E2E_HANDOFF
$PreviousHandoff = $env:MTG_REGISTERED_DECK_E2E_HANDOFF
$HadRunId = Test-Path Env:MTG_REGISTERED_DECK_E2E_RUN_ID
$PreviousRunId = $env:MTG_REGISTERED_DECK_E2E_RUN_ID
# Unique to this run: the server records the fixture it registered here before
# serving, so a failed ownership probe cannot orphan that fixture.
$Handoff = Join-Path $LogDirectory "ownership-$OwnerToken.json"

New-Item -ItemType Directory -Force -Path $LogDirectory | Out-Null

function Get-ListeningPid {
  param([int]$LocalPort)
  $matches = @(& netstat -ano | Select-String -Pattern ":$LocalPort\s" | Where-Object { $_.Line -match "LISTENING" })
  if ($matches.Count -eq 0) { return $null }
  $parts = ($matches[0].Line.Trim() -split '\s+')
  return [int]$parts[$parts.Count - 1]
}

function Invoke-BrowserFixtureLifecycle {
  param([string[]]$LifecycleArguments)
  $raw = @(& node.exe $LifecycleHelper @LifecycleArguments 2>&1)
  $code = $LASTEXITCODE
  $text = ($raw | ForEach-Object { "$_" }) -join "`n"
  if ($code -ne 0) { throw "Browser fixture lifecycle '$($LifecycleArguments[0])' failed: $text" }
  if (-not $text.Trim()) { throw "Browser fixture lifecycle returned no result." }
  return $text | ConvertFrom-Json
}

function Read-FixtureHandoff {
  if (-not (Test-Path -LiteralPath $Handoff)) { return $null }
  try {
    $registered = Get-Content -Raw -LiteralPath $Handoff | ConvertFrom-Json
    if (-not $registered.path -or -not $registered.id) { return $null }
    return $registered
  } catch {
    Write-Warning "The registered-deck fixture handoff file could not be read: $($_.Exception.Message)"
    return $null
  }
}

function Stop-FixtureProcessTree {
  param([int]$ProcessId)
  if ($ProcessId -le 0) { return }
  if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return }
  # Kill descendants too: an interrupted server can leave its adoption subprocess running.
  & taskkill.exe /PID $ProcessId /T /F 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue }
}

function Get-RunFixtureArtifacts {
  if (-not $RunId) { return @() }
  $raw = @(& node.exe (Join-Path $ProjectRoot "scripts\artifacts.mjs") "status" 2>&1)
  $code = $LASTEXITCODE
  $text = ($raw | ForEach-Object { "$_" }) -join "`n"
  $status = $null
  try { $status = $text | ConvertFrom-Json } catch { }
  if ($code -ne 0 -or -not $status) {
    Write-Warning "Could not read the artifact registry at $RegistryIndex for run $RunId; inspect it with 'node scripts/artifacts.mjs status'."
    return @()
  }
  return @($status.entries | Where-Object {
      $_.path -and ([string]$_.path) -like "*$RunId*" -and $_.state -ne "quarantined" -and $_.state -ne "absent"
    })
}

function Close-BrowserFixture {
  param([string]$Status, [string]$Path = "", [string]$Id = "")
  if (-not $Path) { $Path = $FixtureDirectory }
  if (-not $Id) { $Id = $ArtifactId }
  if (-not $Id -or -not $Path) { return }
  $raw = @(& node.exe $LifecycleHelper "close" `
      "--path" $Path `
      "--id" $Id `
      "--producer" $Producer `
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
    Write-Warning "Browser fixture retained at $Path; no fallback deletion was attempted."
  }
}

try {
  if (-not (Test-Path -LiteralPath $WebBuild)) {
    throw "The web build is missing ($WebBuild). Run 'pnpm build' before the registered-deck browser suite."
  }
  $existingPid = Get-ListeningPid -LocalPort $Port
  if ($null -ne $existingPid) {
    throw "Port $Port is already occupied by PID $existingPid. Refusing to start the isolated registered-deck server."
  }

  Remove-Item -LiteralPath $Handoff -Force -ErrorAction SilentlyContinue
  $env:MTG_REGISTERED_DECK_E2E_OWNER = $OwnerToken
  $env:MTG_REGISTERED_DECK_E2E_PORT = "$Port"
  $env:MTG_REGISTERED_DECK_E2E_BINDER = if ($Spec -eq "build") { "1" } else { "0" }
  $env:MTG_REGISTERED_DECK_E2E_HANDOFF = $Handoff
  $env:MTG_REGISTERED_DECK_E2E_RUN_ID = $RunId
  $Server = Start-Process -FilePath "node.exe" `
    -ArgumentList "--import", "tsx", "apps/api/scripts/registered-deck-e2e-server.ts" `
    -WorkingDirectory $ProjectRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $OutputLog `
    -RedirectStandardError $ErrorLog `
    -PassThru

  $Ready = $false
  for ($Attempt = 0; $Attempt -lt 240; $Attempt += 1) {
    if ($Server.HasExited) {
      throw "The registered-deck server exited before it became ready. See $ErrorLog."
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
      $Owner = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/test-control/ownership" -TimeoutSec 2
      if ($Owner.owner -ne $OwnerToken) {
        throw "The service on port $Port did not claim our ownership token; it reported '$($Owner.owner)'."
      }
      if ($Owner.artifactProducer -ne $Producer -or [int]$Owner.artifactBudgetBytes -ne [int]$BudgetBytes) {
        throw "The registered-deck server reported an unexpected fixture producer or budget."
      }
      $FixtureDirectory = [string]$Owner.fixtureDirectory
      $ArtifactId = [string]$Owner.artifactId
      if (-not $FixtureDirectory -or -not $ArtifactId) {
        throw "The registered-deck server did not report its exact fixture directory and registered artifact."
      }
      $ServerPid = [int]$Owner.pid
      $fullFixture = [System.IO.Path]::GetFullPath($FixtureDirectory)
      $fullParent = [System.IO.Path]::GetFullPath($FixtureParent).TrimEnd('\') + '\'
      if (-not $fullFixture.StartsWith($fullParent, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "The service reported fixture directory '$FixtureDirectory', outside the authored parent '$FixtureParent'."
      }
      $Verified = Invoke-BrowserFixtureLifecycle -LifecycleArguments @(
        "verify", "--path", $FixtureDirectory, "--id", $ArtifactId,
        "--producer", $Producer, "--budget-bytes", "$BudgetBytes")
      if ($Verified.state -ne "running") { throw "The authored fixture artifact is not running." }
      $Ready = $true
      break
    }
    Start-Sleep -Milliseconds 250
  }
  if (-not $Ready) {
    throw "The registered-deck server did not become ready within one minute. See $ErrorLog."
  }

  $SpecFile = switch ($Spec) {
    "binder" { "binder-.*.spec.ts" }
    "comparison" { "saved-version-comparison.spec.ts" }
    default { "registered-deck-$Spec.spec.ts" }
  }
  $Arguments = @("test", "--config", $Config, $SpecFile)
  if ($Grep) { $Arguments += @("--grep", $Grep) }
  if ($LastFailed) { $Arguments += "--last-failed" }
  & $Playwright @Arguments
  $TestExitCode = $LASTEXITCODE
} finally {
  # First read only supplies the serving PID for graceful shutdown. The handoff
  # is re-read after the server tree is gone so a registration that lands during
  # teardown (for example during WaitForExit after a startup timeout) still closes.
  $Registered = Read-FixtureHandoff
  if ($Registered -and $null -eq $ServerPid -and [int]$Registered.pid -gt 0) {
    $ServerPid = [int]$Registered.pid
  }
  if ($null -ne $ServerPid -and $WriteToken) {
    try {
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/test-control/shutdown" `
        -Headers @{ Origin = "http://127.0.0.1:$Port"; "x-mtg-tool-write-token" = $WriteToken } `
        -ContentType "application/json" -Body "{}" -TimeoutSec 5 | Out-Null
    } catch {
      # Fall through to the tree stop below.
    }
  }
  if ($null -ne $Server -and -not $Server.HasExited) { $Server.WaitForExit(15000) | Out-Null }
  Stop-FixtureProcessTree -ProcessId $ServerPid
  if ($null -ne $Server) {
    Stop-FixtureProcessTree -ProcessId $Server.Id
    $Server.WaitForExit(5000) | Out-Null
  }
  Start-Sleep -Milliseconds 250
  $Registered = Read-FixtureHandoff
  if ($Registered) {
    $FixtureDirectory = [string]$Registered.path
    $ArtifactId = [string]$Registered.id
    Stop-FixtureProcessTree -ProcessId ([int]$Registered.pid)
  }
  # Collect exact targets from the handoff and from this run's registry entries:
  # the fixture directory is prefixed with the run id, so an interrupted handoff
  # write still leaves a findable entry.
  $Targets = @{}
  if ($FixtureDirectory -and $ArtifactId) {
    $Targets[$ArtifactId] = @{ Path = $FixtureDirectory; Id = $ArtifactId }
  }
  foreach ($entry in Get-RunFixtureArtifacts) {
    $id = [string]$entry.id
    if ($id -and -not $Targets.ContainsKey($id)) { $Targets[$id] = @{ Path = [string]$entry.path; Id = $id } }
  }
  if ($Targets.Count -gt 0) {
    $Status = if ($TestExitCode -eq 0) { "passed" } else { "failed" }
    foreach ($target in $Targets.Values) {
      Close-BrowserFixture -Status $Status -Path $target.Path -Id $target.Id
    }
  } elseif ($null -ne $Server) {
    Write-Warning "No registered fixture was found for run $RunId. If one was adopted, inspect the registry at $RegistryIndex (run id $RunId) and close its entry by exact path and id."
  }
  if ($HadOwnerToken) { $env:MTG_REGISTERED_DECK_E2E_OWNER = $PreviousOwnerToken } else { Remove-Item Env:MTG_REGISTERED_DECK_E2E_OWNER -ErrorAction SilentlyContinue }
  if ($HadBinder) { $env:MTG_REGISTERED_DECK_E2E_BINDER = $PreviousBinder } else { Remove-Item Env:MTG_REGISTERED_DECK_E2E_BINDER -ErrorAction SilentlyContinue }
  if ($HadPort) { $env:MTG_REGISTERED_DECK_E2E_PORT = $PreviousPort } else { Remove-Item Env:MTG_REGISTERED_DECK_E2E_PORT -ErrorAction SilentlyContinue }
  if ($HadHandoff) { $env:MTG_REGISTERED_DECK_E2E_HANDOFF = $PreviousHandoff } else { Remove-Item Env:MTG_REGISTERED_DECK_E2E_HANDOFF -ErrorAction SilentlyContinue }
  if ($HadRunId) { $env:MTG_REGISTERED_DECK_E2E_RUN_ID = $PreviousRunId } else { Remove-Item Env:MTG_REGISTERED_DECK_E2E_RUN_ID -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $Handoff -Force -ErrorAction SilentlyContinue
}
exit $TestExitCode
