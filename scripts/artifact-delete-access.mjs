// Shared preparation for ordinary-user deletion of one trusted, owned artifact root.
//
// This helper never deletes, never writes file contents, never resets an ACL, and
// never broadens access to FullControl. On Windows it preflights the exact tree,
// clears ReadOnly on files, adds only the current owner's Delete access when the
// native DELETE probe requires it, and proves nondestructive DELETE access on
// every member. A sealed ReadAndExecute file that is also ReadOnly receives a
// temporary WriteAttributes-only grant so the attribute can be cleared; that
// temporary rule is removed before any necessary Delete rule is retained.
//
// Callers remain responsible for registration, selection, pin, consumer, seal
// and journal checks. A missing root, any link/hardlink/special member, or any
// foreign owner fails closed before a permission change.

import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MEMBER_LIMIT = 100_000;
const CHILD_OUTPUT_LIMIT = 64 * 1024;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const within = (parent, child) => {
  const offset = relative(resolve(parent), resolve(child));
  return !offset || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
};

function assertCandidate(value) {
  if (typeof value !== "string" || !value.trim() || !isAbsolute(value))
    throw new Error("Artifact deletion-access path must be an absolute path");
  const absolute = resolve(value);
  if (absolute === parse(absolute).root) throw new Error("Filesystem roots cannot be prepared for deletion");
  if (absolute === repositoryRoot || within(absolute, repositoryRoot))
    throw new Error("The repository root or its ancestor cannot be prepared for deletion");
  return absolute;
}

async function assertPlainAncestors(absolute) {
  let current = dirname(absolute);
  for (;;) {
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new Error(`Linked deletion-access ancestor refused: ${current}`);
    if (!info.isDirectory()) throw new Error(`Non-directory deletion-access ancestor refused: ${current}`);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

async function inspectTree(absolute) {
  let rootInfo;
  try {
    rootInfo = await lstat(absolute);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`Deletion-access root is missing: ${absolute}`);
    throw error;
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())
    throw new Error(`Deletion-access root must be a plain directory: ${absolute}`);
  const records = [];
  let bytes = 0;
  let files = 0;
  let directories = 0;
  const pending = [absolute];
  while (pending.length) {
    const current = pending.pop();
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new Error(`Linked deletion-access member refused: ${current}`);
    if (info.isDirectory()) {
      directories += 1;
      records.push({ path: current, directory: true, uid: info.uid, dev: info.dev, ino: info.ino });
      for (const name of await readdir(current)) pending.push(join(current, name));
    } else if (info.isFile()) {
      if (info.nlink > 1) throw new Error(`Hardlinked deletion-access member refused: ${current}`);
      files += 1;
      bytes += info.size;
      records.push({
        path: current,
        directory: false,
        uid: info.uid,
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
      });
    } else {
      throw new Error(`Special deletion-access member refused: ${current}`);
    }
    if (records.length > MEMBER_LIMIT) throw new Error("Deletion-access tree exceeds the bounded member limit");
  }
  return { root: absolute, records, bytes, files, directories };
}

function assertCurrentOwners(inventory) {
  if (process.platform === "win32") return;
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Cannot verify the current artifact owner on this platform");
  for (const record of inventory.records) {
    if (record.uid !== uid) throw new Error(`Foreign deletion-access owner refused: ${record.path}`);
  }
}

function assertUnchanged(before, after) {
  if (
    before.bytes !== after.bytes ||
    before.files !== after.files ||
    before.directories !== after.directories ||
    before.records.length !== after.records.length
  )
    throw new Error("Deletion-access inventory changed during preparation");
  const expected = new Map(before.records.map((record) => [record.path, record]));
  for (const record of after.records) {
    const prior = expected.get(record.path);
    if (!prior || prior.directory !== record.directory)
      throw new Error(`Deletion-access inventory changed: ${record.path}`);
    if (prior.dev !== record.dev || prior.ino !== record.ino)
      throw new Error(`Deletion-access identity changed: ${record.path}`);
    if (!record.directory && (prior.size !== record.size || prior.mtimeMs !== record.mtimeMs))
      throw new Error(`Deletion-access file metadata changed: ${record.path}`);
  }
}

const windowsScript = String.raw`$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
function Test-Denied($errorRecord) {
  $base = $errorRecord.Exception.GetBaseException()
  if ($base -is [System.ComponentModel.Win32Exception]) { return $base.NativeErrorCode -eq 5 }
  if ($base -is [System.UnauthorizedAccessException]) { return $true }
  return $base.HResult -eq -2147024891
}
function Get-Identity([string]$value) {
  $parts = $value -split ':'
  return ($parts[0..3] -join ':')
}
function Get-Field([string]$value, [int]$index) {
  return ($value -split ':')[$index]
}
function Assert-Identity([string]$path, [string]$identity) {
  $current = Get-Identity ([ArchiveDeleteAccess]::Inspect($path, $false))
  if ($current -ne $identity) { throw "Deletion-access identity changed: $path" }
}
function Assert-Owner([string]$path) {
  $owner = (Get-Acl -LiteralPath $path).GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  # An elevated user creates files owned by the Administrators group (S-1-5-32-544); that is still the current user's own.
  if ($owner -ne $script:currentSid.Value -and -not ($script:isAdmin -and $owner -eq 'S-1-5-32-544')) { throw "Foreign deletion-access owner refused: $path" }
}
function Assert-Delete([string]$path) {
  try {
    [void][ArchiveDeleteAccess]::Inspect($path, $true)
    return $true
  } catch {
    if (Test-Denied $_) { return $false }
    throw
  }
}
function Add-DeleteRule([string]$path, [bool]$directory) {
  Assert-Owner $path
  if ($directory) { $acl = [System.IO.Directory]::GetAccessControl($path, $script:sections) }
  else { $acl = [System.IO.File]::GetAccessControl($path, $script:sections) }
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
    $script:currentSid,
    [System.Security.AccessControl.FileSystemRights]::Delete,
    [System.Security.AccessControl.AccessControlType]::Allow
  )
  $acl.AddAccessRule($rule)
  if ($directory) { [System.IO.Directory]::SetAccessControl($path, $acl) }
  else { [System.IO.File]::SetAccessControl($path, $acl) }
}
function Clear-ReadOnly([string]$path, [string]$identity) {
  $attributes = [System.IO.File]::GetAttributes($path)
  if (($attributes -band [System.IO.FileAttributes]::ReadOnly) -eq 0) { return 'unchanged' }
  Assert-Owner $path
  Assert-Identity $path $identity
  try {
    [System.IO.File]::SetAttributes($path, ($attributes -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
    return 'cleared'
  } catch {
    if (-not (Test-Denied $_)) { throw }
  }
  $original = [System.IO.File]::GetAccessControl($path, $script:sections)
  $originalSddl = $original.GetSecurityDescriptorSddlForm($script:sections)
  $temporary = [System.Security.AccessControl.FileSystemAccessRule]::new(
    $script:currentSid,
    [System.Security.AccessControl.FileSystemRights]::WriteAttributes,
    [System.Security.AccessControl.AccessControlType]::Allow
  )
  $withTemporary = [System.IO.File]::GetAccessControl($path, $script:sections)
  $withTemporary.AddAccessRule($temporary)
  [System.IO.File]::SetAccessControl($path, $withTemporary)
  try {
    [System.IO.File]::SetAttributes($path, ($attributes -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
  } finally {
    $restored = [System.Security.AccessControl.FileSecurity]::new()
    $restored.SetSecurityDescriptorSddlForm($originalSddl, $script:sections)
    [System.IO.File]::SetAccessControl($path, $restored)
    $check = [System.IO.File]::GetAccessControl($path, $script:sections)
    if ($check.GetSecurityDescriptorSddlForm($script:sections) -ne $originalSddl) {
      throw "Deletion-access ACL restoration failed: $path"
    }
  }
  return 'cleared-temporary'
}
try {
  $null = Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class ArchiveDeleteAccess {
  [StructLayout(LayoutKind.Sequential)]
  private struct Info {
    public uint Attributes;
    public uint CreationLow;
    public uint CreationHigh;
    public uint AccessLow;
    public uint AccessHigh;
    public uint WriteLow;
    public uint WriteHigh;
    public uint Volume;
    public uint SizeHigh;
    public uint SizeLow;
    public uint Links;
    public uint IndexHigh;
    public uint IndexLow;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint GetFileType(SafeFileHandle handle);
  public static string Inspect(string path, bool requireDelete) {
    const uint DELETE = 0x00010000u;
    const uint SHARE = 0x00000007u;
    const uint OPEN_EXISTING = 3u;
    const uint FLAGS = 0x02200000u;
    using (SafeFileHandle handle = CreateFileW(path, requireDelete ? DELETE : 0u, SHARE, IntPtr.Zero, OPEN_EXISTING, FLAGS, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      if (GetFileType(handle) != 1u) throw new InvalidOperationException("Special deletion-access member refused: " + path);
      Info info;
      if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
      if ((info.Attributes & 0x400u) != 0) throw new InvalidOperationException("Linked deletion-access member refused: " + path);
      bool directory = (info.Attributes & 0x10u) != 0;
      if (!directory && info.Links != 1) throw new InvalidOperationException("Hardlinked deletion-access member refused: " + path);
      ulong size = ((ulong)info.SizeHigh << 32) | (ulong)info.SizeLow;
      ulong write = ((ulong)info.WriteHigh << 32) | (ulong)info.WriteLow;
      return info.Volume + ":" + info.IndexHigh + ":" + info.IndexLow + ":" + (directory ? "d" : "f") + ":" + info.Attributes + ":" + info.Links + ":" + size + ":" + write;
    }
  }
}
'@
  $requested = $env:MTG_ARTIFACT_DELETE_ROOT
  if ([string]::IsNullOrWhiteSpace($requested)) { throw 'Missing deletion-access root' }
  $root = [System.IO.Path]::GetFullPath($requested)
  $script:currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $script:isAdmin = ([System.Security.Principal.WindowsPrincipal][System.Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
  $script:sections = [System.Security.AccessControl.AccessControlSections]::Access
  $ancestor = [System.IO.Path]::GetDirectoryName($root)
  while ($ancestor) {
    $item = Get-Item -LiteralPath $ancestor -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Linked deletion-access ancestor refused: $ancestor" }
    if (-not $item.PSIsContainer) { throw "Non-directory deletion-access ancestor refused: $ancestor" }
    $next = [System.IO.Path]::GetDirectoryName($ancestor)
    if ($next -eq $ancestor) { break }
    $ancestor = $next
  }
  $rootItem = Get-Item -LiteralPath $root -Force
  if (($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Linked deletion-access root refused: $root" }
  if (-not $rootItem.PSIsContainer) { throw "Deletion-access root must be a plain directory: $root" }
  $rootWithSep = $root.TrimEnd([char]92) + [char]92
  $records = [System.Collections.Generic.List[object]]::new()
  $files = 0
  $directories = 1
  $bytes = [uint64]0
  $rootMeta = [ArchiveDeleteAccess]::Inspect($root, $false)
  Assert-Owner $root
  $records.Add([pscustomobject]@{
    Path = $root
    Directory = $true
    Identity = (Get-Identity $rootMeta)
    Size = $null
    WriteTicks = $null
    ReadOnly = $false
    NeedsDelete = (-not (Assert-Delete $root))
  })
  $pending = [System.Collections.Generic.Stack[string]]::new()
  $pending.Push($root)
  while ($pending.Count -gt 0) {
    $current = $pending.Pop()
    foreach ($child in @(Get-ChildItem -LiteralPath $current -Force)) {
      $full = [System.IO.Path]::GetFullPath($child.FullName)
      if ($full -ne $root -and -not $full.StartsWith($rootWithSep, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Deletion-access member escaped the exact root: $full"
      }
      if (($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Linked deletion-access member refused: $full" }
      if ($child.PSIsContainer) {
        $meta = [ArchiveDeleteAccess]::Inspect($full, $false)
        Assert-Owner $full
        $directories += 1
        $records.Add([pscustomobject]@{
          Path = $full
          Directory = $true
          Identity = (Get-Identity $meta)
          Size = $null
          WriteTicks = $null
          ReadOnly = $false
          NeedsDelete = (-not (Assert-Delete $full))
        })
        $pending.Push($full)
      } elseif ($child -is [System.IO.FileInfo]) {
        $meta = [ArchiveDeleteAccess]::Inspect($full, $false)
        Assert-Owner $full
        $files += 1
        $size = [string](Get-Field $meta 6)
        $bytes += [uint64]$size
        $records.Add([pscustomobject]@{
          Path = $full
          Directory = $false
          Identity = (Get-Identity $meta)
          Size = $size
          WriteTicks = [string](Get-Field $meta 7)
          ReadOnly = ((([int](Get-Field $meta 4)) -band 1) -ne 0)
          NeedsDelete = (-not (Assert-Delete $full))
        })
      } else {
        throw "Special deletion-access member refused: $full"
      }
      if ($records.Count -gt 100000) { throw 'Deletion-access tree exceeds the bounded member limit' }
    }
  }
  $readonlyCleared = 0
  $deleteRulesAdded = 0
  $temporaryWriteAttributesRules = 0
  foreach ($record in $records) {
    if ($record.Directory) {
      if ($record.NeedsDelete) {
        Assert-Identity $record.Path $record.Identity
        Add-DeleteRule $record.Path $true
        $deleteRulesAdded += 1
      }
      continue
    }
    if ($record.ReadOnly) {
      $outcome = Clear-ReadOnly $record.Path $record.Identity
      if ($outcome -ne 'unchanged') { $readonlyCleared += 1 }
      if ($outcome -eq 'cleared-temporary') { $temporaryWriteAttributesRules += 1 }
    }
    Assert-Identity $record.Path $record.Identity
    if (-not (Assert-Delete $record.Path)) {
      Add-DeleteRule $record.Path $false
      $deleteRulesAdded += 1
      if (-not (Assert-Delete $record.Path)) { throw "Delete access remains denied: $($record.Path)" }
    }
  }
  $verified = 0
  foreach ($record in $records) {
    $meta = [ArchiveDeleteAccess]::Inspect($record.Path, $false)
    if ((Get-Identity $meta) -ne $record.Identity) { throw "Deletion-access identity changed: $($record.Path)" }
    Assert-Owner $record.Path
    if (-not $record.Directory) {
      if ((([int](Get-Field $meta 4)) -band 1) -ne 0) {
        throw "ReadOnly remains set on the deletion-access file: $($record.Path)"
      }
      if ([string](Get-Field $meta 6) -ne $record.Size -or [string](Get-Field $meta 7) -ne $record.WriteTicks) {
        throw "Deletion-access file metadata changed: $($record.Path)"
      }
    }
    $deleteMeta = [ArchiveDeleteAccess]::Inspect($record.Path, $true)
    if ((Get-Identity $deleteMeta) -ne $record.Identity) { throw "Delete probe identity changed: $($record.Path)" }
    $verified += 1
  }
  $summary = [ordered]@{
    deleteAccessVerified = $true
    unsealed = $true
    platform = 'win32'
    members = $records.Count
    files = $files
    directories = $directories
    bytes = $bytes
    readonlyCleared = $readonlyCleared
    deleteRulesAdded = $deleteRulesAdded
    temporaryWriteAttributesRules = $temporaryWriteAttributesRules
    deleteProbesVerified = $verified
  }
  [Console]::Out.Write(($summary | ConvertTo-Json -Compress))
} catch {
  $message = $_.Exception.Message
  if ($message.Length -gt 500) { $message = $message.Substring(0, 500) }
  [Console]::Error.WriteLine($message)
  exit 1
}`;

function prepareWindows(absolute, before) {
  const environment = { ...process.env, MTG_ARTIFACT_DELETE_ROOT: absolute };
  for (const key of Object.keys(environment)) if (key.toLowerCase() === "psmodulepath") delete environment[key];
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(windowsScript, "utf16le").toString("base64")],
    {
      env: environment,
      windowsHide: true,
      timeout: 120_000,
      encoding: "utf8",
      maxBuffer: CHILD_OUTPUT_LIMIT,
    },
  );
  if (result.error) throw new Error(`Artifact deletion-access preparation failed: ${result.error.message}`);
  const detail = (result.stderr || result.stdout || "").trim();
  if (result.status !== 0)
    throw new Error(`Artifact deletion-access preparation failed: ${detail.slice(0, 1000) || `exit ${result.status}`}`);
  const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  let summary;
  try {
    summary = JSON.parse(line);
  } catch {
    throw new Error("Artifact deletion-access preparation returned no readable summary");
  }
  if (summary?.deleteAccessVerified !== true)
    throw new Error("Artifact deletion-access preparation did not verify native DELETE access");
  for (const [key, expected] of Object.entries({
    members: before.records.length,
    files: before.files,
    directories: before.directories,
    bytes: before.bytes,
  })) {
    if (Number(summary[key]) !== expected) throw new Error(`Artifact deletion-access ${key} mismatch`);
  }
  return {
    deleteAccessVerified: true,
    unsealed: true,
    platform: "win32",
    members: before.records.length,
    files: before.files,
    directories: before.directories,
    bytes: before.bytes,
    readonlyCleared: Number(summary.readonlyCleared) || 0,
    deleteRulesAdded: Number(summary.deleteRulesAdded) || 0,
    temporaryWriteAttributesRules: Number(summary.temporaryWriteAttributesRules) || 0,
    deleteProbesVerified: Number(summary.deleteProbesVerified) || 0,
    checkedAt: new Date().toISOString(),
  };
}

async function preparePosix(absolute, before) {
  const directories = before.records.filter((record) => record.directory);
  for (const record of directories) {
    const info = await lstat(record.path);
    if (info.uid !== process.getuid()) throw new Error(`Foreign deletion-access owner refused: ${record.path}`);
  }
  let modeChanges = 0;
  for (const record of directories) {
    const info = await lstat(record.path);
    const mode = info.mode & 0o7777;
    const next = mode | 0o300;
    if (next !== mode) {
      await chmod(record.path, next);
      modeChanges += 1;
    }
  }
  let verified = true;
  for (const record of directories) {
    try {
      await access(record.path, constants.W_OK | constants.X_OK);
    } catch {
      verified = false;
    }
  }
  try {
    await access(dirname(absolute), constants.W_OK | constants.X_OK);
  } catch {
    verified = false;
  }
  if (!verified) throw new Error("POSIX artifact deletion prerequisites could not be verified");
  return {
    // Only the Windows path performs the native DELETE-open proof.
    deleteAccessVerified: false,
    deletePrerequisitesVerified: true,
    unsealed: modeChanges > 0,
    platform: "posix",
    members: before.records.length,
    files: before.files,
    directories: before.directories,
    bytes: before.bytes,
    directoryModeChanges: modeChanges,
    checkedAt: new Date().toISOString(),
  };
}

export async function prepareArtifactDeletionAccess(path) {
  const absolute = assertCandidate(path);
  await assertPlainAncestors(absolute);
  const before = await inspectTree(absolute);
  assertCurrentOwners(before);
  const summary =
    process.platform === "win32" ? prepareWindows(absolute, before) : await preparePosix(absolute, before);
  const after = await inspectTree(absolute);
  assertCurrentOwners(after);
  assertUnchanged(before, after);
  return summary;
}
