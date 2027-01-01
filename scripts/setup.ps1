# One-click first-time setup for The Infinite Archive (Windows 10/11).
# Installs anything missing (Node.js 24, pnpm, C++ build tools), downloads the pinned
# build inputs, then installs dependencies and builds the app. Safe to re-run.
# Run it by double-clicking "Install.cmd" in the repo root.

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

function Step($text) { Write-Host ""; Write-Host "== $text" -ForegroundColor Cyan }
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}
function Has($cmd) { [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }
function Winget-Install($id, $extra) {
  if (-not (Has winget)) {
    throw "Windows Package Manager (winget) was not found. Open the Microsoft Store, install 'App Installer', then run this again."
  }
  $wargs = @("install", "-e", "--id", $id, "--accept-package-agreements", "--accept-source-agreements") + $extra
  & winget @wargs
  # winget exits non-zero when the package is already installed and current; verify afterwards instead.
  Refresh-Path
}
function Node-Ok { (Has node) -and ((& node -p "process.versions.node.split('.')[0]") -eq "24") }
function Build-Tools-Ok {
  $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
  $sdkLib = Join-Path ${env:ProgramFiles(x86)} "Windows Kits\10\Lib\*\um\x64\kernel32.lib"
  (Test-Path $vswhere) -and [bool](& $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath) -and (Test-Path $sdkLib)
}

try {
  Step "1/5  Node.js 24"
  if (-not (Node-Ok)) { Winget-Install "OpenJS.NodeJS.LTS" @("--version", "24.21.0") }
  if (-not (Node-Ok)) { throw "Node.js 24 is needed. If a newer Node.js is installed, uninstall it in Settings > Apps first. Otherwise install 'Node.js 24' from https://nodejs.org/. Then close this window and run Install again." }
  Write-Host "Node $(node -v) is ready."

  Step "2/5  pnpm"
  & npm.cmd install -g pnpm@11.19.0
  if ($LASTEXITCODE -ne 0) { throw "Could not install pnpm." }
  Refresh-Path

  Step "3/5  C++ build tools (a Windows prompt will ask permission; this is the slow, large download)"
  if (-not (Build-Tools-Ok)) {
    Winget-Install "Microsoft.VisualStudio.2022.BuildTools" @("--override", "--passive --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended")
  }
  if (-not (Build-Tools-Ok)) { throw "The C++ build tools or the Windows SDK are missing. Open 'Visual Studio Installer', modify Build Tools, tick 'Desktop development with C++' (it includes the Windows SDK), then run Install again." }

  Step "4/5  Build inputs"
  $cache = Join-Path $RepoRoot ".local\native-guard-build"
  New-Item -ItemType Directory -Force $cache | Out-Null
  $base = "https://nodejs.org/dist/v24.21.0"
  # Hashes must match the pins in scripts/build-catalog-file-guard.mjs.
  $inputs = @(
    @("node-v24.21.0-headers.tar.gz", "$base/node-v24.21.0-headers.tar.gz", "57c6bee2e30bbbee5bd51d6cc343eb992e174b56a2a1d0eab7a7510771c20ea2"),
    @("node.lib", "$base/win-x64/node.lib", "a0a84aa03917b578d286010b7521837e9ff1136ffb2e4a406c14316c33fd06f7")
  )
  foreach ($f in $inputs) {
    $dest = Join-Path $cache $f[0]
    if ((Test-Path $dest) -and (Get-FileHash $dest -Algorithm SHA256).Hash -eq $f[2]) { continue }
    $part = "$dest.part"
    Invoke-WebRequest $f[1] -OutFile $part
    if ((Get-FileHash $part -Algorithm SHA256).Hash -ne $f[2]) { Remove-Item $part; throw "The download of $($f[0]) was damaged. Check your internet connection and run Install again." }
    Move-Item -Force $part $dest
  }

  Step "5/5  Installing and building the app (a few minutes)"
  & pnpm.cmd install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw "pnpm install failed." }
  & pnpm.cmd build
  if ($LASTEXITCODE -ne 0) { throw "The build failed." }

  Write-Host ""
  Write-Host "All done! Double-click 'Start The Infinite Archive.cmd' to open the app." -ForegroundColor Green
  exit 0
} catch {
  Write-Host ""
  Write-Host "Setup stopped: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host "Fix the problem above and double-click Install.cmd again; finished steps are skipped."
  exit 1
}
