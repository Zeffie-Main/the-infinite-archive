param([Parameter(Mandatory=$true)][string]$SpecPath)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$spec = Get-Content -LiteralPath $SpecPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($spec.format -ne 'archive-owned-job-spec-v1') { throw 'Owned job specification required' }
$state = [IO.Path]::GetFullPath([string]$spec.state)
if ([IO.Path]::GetFullPath((Split-Path -Parent $SpecPath)) -ne $state) { throw 'Job specification must be in its fresh state directory' }
if ($spec.timeoutSeconds -isnot [int] -or $spec.timeoutSeconds -lt 1 -or $spec.timeoutSeconds -gt 600) { throw 'Bounded integer job deadline required' }
if (@($spec.arguments).Count -gt 64 -or @($spec.arguments | Where-Object { $_ -isnot [string] }).Count -gt 0) { throw 'Text argument vector required' }
Add-Type -Path (Join-Path $PSScriptRoot 'runtime-job.cs')
$terminalPath = Join-Path $state 'job-result.json'
if (Test-Path -LiteralPath $terminalPath) { throw 'Existing job receipt refused' }
$terminal = $null
try {
  $result = [InfiniteArchive.RuntimeProof.OwnedJob]::Run([string]$spec.executable, [string[]]@($spec.arguments), $state, (Join-Path $state 'job-started.json'), [string]$spec.owner, [int]$spec.timeoutSeconds * 1000)
  $passed = $result.ExitCode -eq 0 -and -not $result.TimedOut -and -not $result.ForcedDescendants -and -not $result.ControllerLost -and $result.RemainingProcesses -eq 0
  $terminal = @{ format='archive-owned-job-result-v1'; owner=$spec.owner; status=$(if($passed){'closed'}else{'failed'}); processId=$result.ProcessId; exitCode=$result.ExitCode; assignedBeforeResume=$result.AssignedBeforeResume; timedOut=$result.TimedOut; forcedDescendants=$result.ForcedDescendants; controllerLost=$result.ControllerLost; remainingProcesses=$result.RemainingProcesses }
} catch {
  $terminal = @{ format='archive-owned-job-result-v1'; owner=$spec.owner; status='failed'; stage='native-job'; errorType=$_.Exception.GetType().FullName; error=$_.Exception.Message }
}
$bytes = [Text.UTF8Encoding]::new($false).GetBytes(($terminal | ConvertTo-Json -Depth 5) + "`n")
$file = [IO.File]::Open($terminalPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
try { $file.Write($bytes, 0, $bytes.Length); $file.Flush($true) } finally { $file.Dispose() }
if ($terminal.status -eq 'closed') { exit 0 } else { exit 1 }
