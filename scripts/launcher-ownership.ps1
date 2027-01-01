# The Infinite Archive — launcher process-ownership decision.
#
# Dot-sourced by `scripts/launch.ps1` (so reuse and Stop use exactly this logic)
# and by `scripts/launcher-ownership.test.ps1` (the isolated deterministic
# harness). Keeping it in one file means the tested logic and the production
# logic cannot drift apart.
#
# Why tokens instead of substrings: deciding ownership by searching the raw
# command line for the repository path cannot distinguish "this checkout's API
# entry script" from "another checkout's entry script that merely mentions our
# repository path in an unrelated argument". That admitted false ownership, so
# Reuse or Stop could claim and terminate a process the launcher does not own.
# Every comparison here is a whole-token equality or a separator-terminated
# prefix against paths that belong to one specific checkout.

# Read a process command line. An unreadable or vanished process returns "" so
# callers fail closed rather than treating "unknown" as "ours".
function Get-CommandLine([int]$processId) {
  if ($processId -le 0) { return "" }
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $processId" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $proc) { return "" }
  return [string]$proc.CommandLine
}

# Normalize one token into a comparable path form: strip surrounding quotes,
# unwrap a file:// URL, unify separators, collapse repeated separators, and drop
# a trailing separator.
function ConvertTo-ComparableToken([string]$token) {
  if ([string]::IsNullOrWhiteSpace($token)) { return "" }
  $value = $token.Trim()
  # Strip at most one layer of matching surrounding quotes.
  foreach ($quote in @('"', "'")) {
    if ($value.Length -ge 2 -and $value.StartsWith($quote) -and $value.EndsWith($quote)) {
      $value = $value.Substring(1, $value.Length - 2)
      break
    }
  }
  # A node/tsx loader argument can be passed as a file URL.
  if ($value -imatch '^file:///(.+)$') { $value = $Matches[1] }
  elseif ($value -imatch '^file://(.+)$') { $value = $Matches[1] }
  $value = $value.Replace('/', '\')
  # Collapse repeated separators so `\.bin\\..\tsx` matches `\.bin\..\tsx`.
  $value = [regex]::Replace($value, '\\{2,}', '\')
  # Drop a trailing separator, but keep a bare drive root ("C:\" -> "C:").
  if ($value.Length -gt 2 -and $value.EndsWith('\')) { $value = $value.TrimEnd('\') }
  return $value
}

# A command line with an unbalanced double quote is malformed: argument
# boundaries are unknowable, so ownership fails closed instead of guessing.
function Test-CommandLineWellFormed([string]$commandLine) {
  if ([string]::IsNullOrWhiteSpace($commandLine)) { return $false }
  $quoteCount = 0
  foreach ($character in $commandLine.ToCharArray()) {
    if ($character -eq '"') { $quoteCount++ }
  }
  return ($quoteCount % 2) -eq 0
}

# Split a raw command line into tokens, honoring double-quoted spans so a quoted
# path containing spaces stays one token.
function Split-CommandLineToken([string]$commandLine) {
  $tokens = New-Object System.Collections.Generic.List[string]
  if ([string]::IsNullOrWhiteSpace($commandLine)) { return $tokens.ToArray() }
  $current = New-Object System.Text.StringBuilder
  $inQuotes = $false
  foreach ($character in $commandLine.ToCharArray()) {
    if ($character -eq '"') { $inQuotes = -not $inQuotes; continue }
    if (-not $inQuotes -and [char]::IsWhiteSpace($character)) {
      if ($current.Length -gt 0) { $tokens.Add($current.ToString()); $null = $current.Clear() }
      continue
    }
    $null = $current.Append($character)
  }
  if ($current.Length -gt 0) { $tokens.Add($current.ToString()) }
  return $tokens.ToArray()
}

# The exact, normalized entry-script paths and directory anchors belonging to
# one checkout. Directory anchors keep their trailing separator so a
# repository-name prefix or suffix can never satisfy a StartsWith test.
function Get-RepoOwnershipAnchors([string]$repoRoot) {
  $root = ConvertTo-ComparableToken $repoRoot
  return @{
    Root              = $root
    DevEntryAbsolute  = "$root\apps\api\src\index.ts"
    ProdEntryAbsolute = "$root\apps\api\dist\index.js"
    CatalogEntryAbsolute = "$root\apps\api\scripts\catalog-production-server.ts"
    DevEntryRelative  = 'src\index.ts'
    RootNodeModules   = "$root\node_modules\"
    ApiNodeModules    = "$root\apps\api\node_modules\"
    WebAppDirectory   = "$root\apps\web\"
  }
}

# True when a token is a tsx module belonging to this checkout. The canonical
# `pnpm dev` script is `tsx watch src/index.ts`, which passes the entry RELATIVE
# to apps/api; this checkout's own tsx module path is therefore the strongest
# checkout-specific anchor available for the development form.
function Test-IsCheckoutTsxToken([string]$token, $anchors) {
  if ([string]::IsNullOrEmpty($token)) { return $false }
  $isUnderThisCheckout = $token.StartsWith($anchors.RootNodeModules, [System.StringComparison]::OrdinalIgnoreCase) -or
                         $token.StartsWith($anchors.ApiNodeModules, [System.StringComparison]::OrdinalIgnoreCase)
  if (-not $isUnderThisCheckout) { return $false }
  foreach ($suffix in @('\tsx\dist\cli.mjs', '\tsx\dist\preflight.cjs', '\tsx\dist\loader.mjs')) {
    if ($token.EndsWith($suffix, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

# Pure ownership decision for one raw command line against one checkout root.
# Kept free of process lookup so the harness can exercise adversarial command
# lines without spawning anything.
function Test-ApiOwnershipCommandLine([string]$commandLine, [string]$repoRoot) {
  if (-not (Test-CommandLineWellFormed $commandLine)) { return $false }
  $anchors = Get-RepoOwnershipAnchors $repoRoot
  $tokens = @(Split-CommandLineToken $commandLine | ForEach-Object { ConvertTo-ComparableToken $_ } | Where-Object { $_ -ne "" })
  if ($tokens.Count -eq 0) { return $false }

  $executableLeaf = ($tokens[0] -split '\\')[-1]
  $isNodeRuntime = $executableLeaf -ieq 'node.exe' -or $executableLeaf -ieq 'node'
  $hasCheckoutTsx = @($tokens | Where-Object { Test-IsCheckoutTsxToken $_ $anchors }).Count -gt 0

  # Production: this checkout's exact absolute entry script, run by node. The
  # executable check rejects a non-runtime process that merely names the entry
  # path as an argument (for example an editor opening the file).
  if ($isNodeRuntime -and ($tokens -contains $anchors.ProdEntryAbsolute)) { return $true }
  if ($isNodeRuntime -and $hasCheckoutTsx -and ($tokens -contains $anchors.CatalogEntryAbsolute)) { return $true }
  # Development: this checkout's tsx module plus this checkout's API entry, in
  # either the absolute form or the relative form `pnpm dev` uses. Everything
  # else fails closed.
  if ($hasCheckoutTsx -and (($tokens -contains $anchors.DevEntryAbsolute) -or ($tokens -contains $anchors.DevEntryRelative))) { return $true }
  return $false
}

# Ownership permits Stop; reuse additionally requires the exact selected checkpoint,
# input hashes, backup/media directories and port. A healthy older store is not reusable.
function Test-ApiSelectionCommandLine([string]$commandLine, [string]$repoRoot, $expectedArguments) {
  if (-not (Test-ApiOwnershipCommandLine $commandLine $repoRoot)) { return $false }
  $tokens = @(Split-CommandLineToken $commandLine | ForEach-Object { ConvertTo-ComparableToken $_ })
  $entry = (Get-RepoOwnershipAnchors $repoRoot).CatalogEntryAbsolute
  $index = [Array]::IndexOf($tokens, $entry)
  if (@($expectedArguments).Count -eq 0) { return $index -lt 0 }
  if ($index -lt 0 -or ($tokens.Count - $index) -ne @($expectedArguments).Count) { return $false }
  for ($offset = 0; $offset -lt @($expectedArguments).Count; $offset++) {
    if ($tokens[$index + $offset] -ine (ConvertTo-ComparableToken ([string]$expectedArguments[$offset]))) { return $false }
  }
  return $true
}

function Test-ApiSupervisorCommandLine([string]$commandLine, [string]$repoRoot) {
  if (Test-ApiOwnershipCommandLine $commandLine $repoRoot) { return $true }
  if (-not (Test-CommandLineWellFormed $commandLine)) { return $false }
  $tokens = @(Split-CommandLineToken $commandLine | ForEach-Object { ConvertTo-ComparableToken $_ })
  if ($tokens.Count -lt 2) { return $false }
  $leaf = ($tokens[0] -split '\\')[-1]
  if ($leaf -ine 'node.exe' -and $leaf -ine 'node') { return $false }
  $root = (Get-RepoOwnershipAnchors $repoRoot).Root
  return $tokens -contains "$root\scripts\start-api.mjs"
}

# Selected catalog servers carry their port explicitly, even before they listen.
# Do not infer a port for combined-store processes whose environment is unknown.
function Test-CatalogApiPortCommandLine([string]$commandLine, [string]$repoRoot, [int]$port) {
  if (-not (Test-ApiOwnershipCommandLine $commandLine $repoRoot)) { return $false }
  $tokens = @(Split-CommandLineToken $commandLine | ForEach-Object { ConvertTo-ComparableToken $_ })
  $entry = (Get-RepoOwnershipAnchors $repoRoot).CatalogEntryAbsolute
  $index = [Array]::IndexOf($tokens, $entry)
  return $index -ge 0 -and $tokens.Count -gt ($index + 5) -and $tokens[$index + 5] -ceq [string]$port
}

# The web server is matched the same way: a Vite module under this checkout, or
# this checkout's apps/web directory as its own argument token.
function Test-WebOwnershipCommandLine([string]$commandLine, [string]$repoRoot) {
  if (-not (Test-CommandLineWellFormed $commandLine)) { return $false }
  $anchors = Get-RepoOwnershipAnchors $repoRoot
  $tokens = @(Split-CommandLineToken $commandLine | ForEach-Object { ConvertTo-ComparableToken $_ } | Where-Object { $_ -ne "" })
  if ($tokens.Count -eq 0) { return $false }
  foreach ($token in $tokens) {
    $underThisCheckout = $token.StartsWith($anchors.RootNodeModules, [System.StringComparison]::OrdinalIgnoreCase) -or
                         $token.StartsWith($anchors.ApiNodeModules, [System.StringComparison]::OrdinalIgnoreCase) -or
                         $token.StartsWith($anchors.WebAppDirectory, [System.StringComparison]::OrdinalIgnoreCase)
    if (-not $underThisCheckout) { continue }
    if ($token -imatch '\\vite\\bin\\vite\.js$' -or $token -imatch '\\vite\.(cmd|exe)$') { return $true }
  }
  return $false
}
