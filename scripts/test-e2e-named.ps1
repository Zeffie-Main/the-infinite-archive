param(
  [switch]$Ui,
  [string]$Grep = "",
  [ValidateRange(1, 65535)][int]$Port,
  [switch]$LastFailed,
  [switch]$DumpArguments
)

# Dedicated harness for the authored named-collection production browser suite.
# It starts apps/api/scripts/named-collection-acceptance-server.ts (real
# upgraded production fixture, real guarded writer) on its selected loopback port, verifies
# ownership and the exact server-registered artifact, runs only the named
# Playwright config/spec, then closes the artifact through the managed
# quarantine helper. It never inspects or stops the selected 4310 app or another run's fixture.
$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$NamedConfig = Join-Path $ProjectRoot "playwright.named.config.ts"
# Invoke Playwright's JS entry through node, never the .cmd shim: cmd.exe would
# parse a '|', '&' or '^' in -Grep as an operator before Playwright sees it.
$PlaywrightCli = Join-Path $ProjectRoot "node_modules\@playwright\test\cli.js"
if (-not (Test-Path -LiteralPath $PlaywrightCli)) {
  $PlaywrightCli = Join-Path $ProjectRoot "node_modules\playwright\cli.js"
}
if (-not (Test-Path -LiteralPath $PlaywrightCli)) {
  throw "Playwright's CLI was not found under node_modules; run 'pnpm install --frozen-lockfile'."
}
$Arguments = @("test", "--config", $NamedConfig)
if ($Ui) { $Arguments += "--ui" }
if ($Grep) { $Arguments += @("--grep", $Grep) }
if ($LastFailed) { $Arguments += "--last-failed" }
if ($DumpArguments) {
  @("node.exe", $PlaywrightCli) + $Arguments | ConvertTo-Json -Compress
  exit 0
}
$PortArguments = @()
if ($PSBoundParameters.ContainsKey("Port")) { $PortArguments = @("$Port") }
$SelectedPort = & node.exe (Join-Path $ProjectRoot "scripts\e2e-port.mjs") @PortArguments
if ($LASTEXITCODE -ne 0) { throw "Could not select an isolated e2e port." }
$Port = [int]$SelectedPort
Write-Output "E2E lane named: http://127.0.0.1:$Port"
$LifecycleHelper = Join-Path $ProjectRoot "scripts\browser-fixture-lifecycle.mjs"
$WebBuild = Join-Path $ProjectRoot "apps\web\dist\index.html"
$LogDirectory = Join-Path $ProjectRoot ".local\workers\ia9\logs"
$OutputLog = Join-Path $LogDirectory "named-acceptance.out.log"
$ErrorLog = Join-Path $LogDirectory "named-acceptance.err.log"
# Every authored fixture root lives directly under this parent.
$FixtureParent = Join-Path $ProjectRoot ".local\named-collection-api"
$Server = $null
$ServerPid = $null
$WriteToken = $null
$FixtureDirectory = $null
$ArtifactId = $null
$ArtifactProducer = "apps/api/scripts/named-collection-acceptance-server.ts"
$ArtifactVerified = $false
$BudgetBytes = 32 * 1024 * 1024
$TestExitCode = 1
$OwnerToken = [guid]::NewGuid().ToString("N")
$HadSqliteUri = Test-Path Env:SQLITE_USE_URI
$PreviousSqliteUri = $env:SQLITE_USE_URI
$HadOwnerToken = Test-Path Env:MTG_NAMED_ACCEPTANCE_OWNER
$PreviousOwnerToken = $env:MTG_NAMED_ACCEPTANCE_OWNER
$HadE2eBaseUrl = Test-Path Env:MTG_E2E_BASE_URL
$PreviousE2eBaseUrl = $env:MTG_E2E_BASE_URL
$HadPort = Test-Path Env:MTG_NAMED_ACCEPTANCE_PORT
$PreviousPort = $env:MTG_NAMED_ACCEPTANCE_PORT

New-Item -ItemType Directory -Force -Path $LogDirectory | Out-Null

# Resolve the PID listening on the selected loopback port, or $null when free.
function Get-ListeningPid {
  param([int]$LocalPort)
  $matches = @(& netstat -ano | Select-String -Pattern ":$LocalPort\s" | Where-Object { $_.Line -match "LISTENING" })
  if ($matches.Count -eq 0) { return $null }
  $parts = ($matches[0].Line.Trim() -split '\s+')
  return [int]$parts[$parts.Count - 1]
}

# The shared helper registers the factory's fresh mkdtemp root before writes and
# closes by finishing the producer then letting the managed artifact sweep
# quarantine the exact root. It never permanently removes an authored root.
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
  if (-not $ArtifactVerified -or -not $ArtifactId -or -not $FixtureDirectory) { return }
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
  if (-not (Test-Path -LiteralPath $WebBuild)) {
    throw "The web build is missing ($WebBuild). Run 'pnpm build' before the named browser suite."
  }

  # Never run against an unidentified or stale listener. Leave any process
  # already on the selected port untouched so its owner can inspect or stop it deliberately.
  $existingPid = Get-ListeningPid -LocalPort $Port
  if ($null -ne $existingPid) {
    throw "Port $Port is already occupied by PID $existingPid. Refusing to start the isolated named-collection server; stop that process (or free the port) and retry."
  }

  # Production immutable-catalog access requires URI mode before native SQLite
  # is initialized. Scope both values to this child process launch and restore
  # the caller's environment in finally.
  $env:SQLITE_USE_URI = "1"
  $env:MTG_NAMED_ACCEPTANCE_OWNER = $OwnerToken
  $env:MTG_NAMED_ACCEPTANCE_PORT = "$Port"
  $env:MTG_E2E_BASE_URL = "http://127.0.0.1:$Port"
  $Server = Start-Process -FilePath "node.exe" `
    -ArgumentList "--import", "tsx", "apps/api/scripts/named-collection-acceptance-server.ts" `
    -WorkingDirectory $ProjectRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $OutputLog `
    -RedirectStandardError $ErrorLog `
    -PassThru

  # Building the real fixture (backup, conversion, bootstrap, named upgrade) is
  # expensive, so wait up to three minutes for readiness before giving up.
  $Ready = $false
  for ($Attempt = 0; $Attempt -lt 720; $Attempt += 1) {
    if ($Server.HasExited) {
      throw "The named-collection server exited before it became ready. See $ErrorLog."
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
      # Prove ownership by the unique token this harness generated and use the
      # server-owned exact artifact id/root. Do not invent or adopt any path.
      $Owner = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/test-control/ownership" -TimeoutSec 2
      if ($Owner.owner -ne $OwnerToken) {
        throw "The service on port $Port did not claim our ownership token; it reported '$($Owner.owner)'. Refusing to continue against an unidentified listener."
      }
      if ($Owner.mode -ne "named-v1") { throw "Authored fixture mode '$($Owner.mode)' differs from expected 'named-v1'; refusing tests." }
      $FixtureDirectory = [string]$Owner.fixtureDirectory
      $ArtifactId = [string]$Owner.artifactId
      if (-not $ArtifactId) {
        throw "The named-collection server did not report its exact registered artifact; refusing to adopt an unknown fixture root."
      }
      if ($Owner.artifactProducer -ne $ArtifactProducer -or [int]$Owner.artifactBudgetBytes -ne [int]$BudgetBytes) {
        throw "The named-collection server reported an unexpected fixture artifact owner/budget; refusing tests."
      }
      $fullFixture = [System.IO.Path]::GetFullPath($FixtureDirectory)
      $fullParent = [System.IO.Path]::GetFullPath($FixtureParent).TrimEnd('\') + '\'
      if (-not $fullFixture.StartsWith($fullParent, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "The service reported fixture directory '$FixtureDirectory', which is outside the authored parent '$FixtureParent'. Refusing to continue."
      }
      $Verified = Invoke-BrowserFixtureLifecycle -LifecycleArguments @(
        "verify", "--path", $FixtureDirectory, "--id", $ArtifactId,
        "--producer", $ArtifactProducer, "--budget-bytes", "$BudgetBytes")
      if ($Verified.state -ne "running") { throw "The authored fixture artifact is not running." }
      $ArtifactVerified = $true
      $ServerPid = [int]$Owner.pid
      $Ready = $true
      break
    }
    Start-Sleep -Milliseconds 250
  }
  if (-not $Ready) {
    throw "The named-collection server did not become ready within three minutes. See $ErrorLog."
  }

  & node.exe $PlaywrightCli @Arguments
  $TestExitCode = $LASTEXITCODE
} finally {
  # Graceful authenticated shutdown first, then stop the real serving node and
  # the launcher shim by exact PID if either survives.
  if ($null -ne $ServerPid -and $WriteToken) {
    try {
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/test-control/shutdown" `
        -Headers @{ Origin = "http://127.0.0.1:$Port"; "x-mtg-tool-write-token" = $WriteToken } `
        -ContentType "application/json" -Body "{}" -TimeoutSec 5 | Out-Null
    } catch {
      # Fall through to the exact-PID stop below.
    }
  }
  if ($null -ne $Server -and -not $Server.HasExited) { $Server.WaitForExit(15000) | Out-Null }
  if ($null -ne $ServerPid -and (Get-Process -Id $ServerPid -ErrorAction SilentlyContinue)) {
    Stop-Process -Id $ServerPid -Force -ErrorAction SilentlyContinue
  }
  if ($null -ne $Server -and -not $Server.HasExited) {
    Stop-Process -Id $Server.Id -Force -ErrorAction SilentlyContinue
  }
  if ($ArtifactVerified) {
    $Status = if ($TestExitCode -eq 0) { "passed" } else { "failed" }
    Close-BrowserFixture -Status $Status
  } else {
    # A failed startup may have registered a factory root before the ownership
    # payload was available. Never adopt it here; leave the registry entry and
    # its exact path for explicit review.
    Write-Warning "Named browser fixture ownership was not verified. No directory was adopted or closed; inspect 'node scripts/artifacts.mjs status' and '$FixtureParent' before any manual reconciliation."
  }
  if ($HadSqliteUri) { $env:SQLITE_USE_URI = $PreviousSqliteUri } else { Remove-Item Env:SQLITE_USE_URI -ErrorAction SilentlyContinue }
  if ($HadOwnerToken) { $env:MTG_NAMED_ACCEPTANCE_OWNER = $PreviousOwnerToken } else { Remove-Item Env:MTG_NAMED_ACCEPTANCE_OWNER -ErrorAction SilentlyContinue }
  if ($HadE2eBaseUrl) { $env:MTG_E2E_BASE_URL = $PreviousE2eBaseUrl } else { Remove-Item Env:MTG_E2E_BASE_URL -ErrorAction SilentlyContinue }
  if ($HadPort) { $env:MTG_NAMED_ACCEPTANCE_PORT = $PreviousPort } else { Remove-Item Env:MTG_NAMED_ACCEPTANCE_PORT -ErrorAction SilentlyContinue }
}
exit $TestExitCode
