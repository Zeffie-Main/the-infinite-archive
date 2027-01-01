// Destination-only conversion safety; no application path selection.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, constants, lstatSync } from "node:fs";
import { access, lstat, open, readdir, realpath, statfs } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  assertConversionCapacity,
  type ConversionCapacityDetails,
  type ConversionCapacitySuccess,
  conversionCapacityDetails,
} from "../src/conversion-capacity.js";

const windows = process.platform === "win32";

export function localConversionPath(path: string) {
  const absolute = resolve(path);
  if (!windows) {
    assert(isAbsolute(absolute) && !absolute.includes("\0"), "Conversion requires an absolute local path");
    return absolute;
  }
  assert(/^[A-Za-z]:[\\/]/u.test(absolute), "Conversion requires a local drive path");
  // A drive prefix is allowed; ADS, device names and links are not.
  for (const part of absolute.slice(3).split(/[\\/]/u).filter(Boolean)) {
    assert(!part.includes(":") && !/[. ]$/u.test(part)
      && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part), "Unsafe conversion path");
  }
  return absolute;
}

/** Validate the caller-supplied string before any resolve() can hide a relative/UNC/device path. */
export function absoluteLocalConversionPath(path: string) {
  assert(typeof path === "string" && path.length > 0 && !path.includes("\0"),
    "Conversion requires a local drive path");
  if (!windows) {
    assert(isAbsolute(path) && !path.includes("\0"), "Conversion requires an absolute local path");
    for (const part of path.split("/").filter(Boolean)) assert(part !== "." && part !== "..", "Unsafe conversion path");
    return resolve(path);
  }
  assert(/^[A-Za-z]:[\\/]/u.test(path), "Conversion requires an absolute local drive path");
  assert(!/^[\\/]{2}/u.test(path), "Conversion requires a local drive path, not a UNC path");
  for (const part of path.slice(3).split(/[\\/]/u).filter(Boolean))
    assert(part !== "." && part !== "..", "Unsafe conversion path");
  return localConversionPath(path);
}

export async function plainPath(path: string, kind: "file" | "directory") {
  const absolute = localConversionPath(path);
  const info = await lstat(absolute);
  assert(!info.isSymbolicLink() && (kind === "file" ? info.isFile() && info.nlink === 1 : info.isDirectory()),
    "Conversion path must be a regular, unlinked file/directory");
  assert.equal(
    windows ? (await realpath(absolute)).toLowerCase() : await realpath(absolute),
    windows ? absolute.toLowerCase() : absolute,
    "Conversion path traverses a link",
  );
  return info;
}

export async function absent(path: string) {
  try { await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw new Error(`Destination overwrite refused: ${path}`);
}

export async function flush(path: string) {
  // Windows needs a writable handle to flush; POSIX fsync works on a read-only (sealed copy) handle.
  const handle = await open(path, windows ? "r+" : "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Measure without refusing; suitability is reported in the returned details. */
export async function probeConversionCapacity(
  destination: string,
  sourceBytes: number,
): Promise<ConversionCapacityDetails> {
  const volume = await statfs(dirname(resolve(localConversionPath(destination))), { bigint: true });
  // Original/backup already occupy disk. Allow new split stores, indexes/journals,
  // validation copy and a restored split package, plus a fixed safety reserve.
  return conversionCapacityDetails(sourceBytes, volume.bavail * volume.bsize);
}

export async function capacityForConversion(
  destination: string,
  sourceBytes: number,
): Promise<ConversionCapacitySuccess> {
  const capacity = await probeConversionCapacity(destination, sourceBytes);
  assertConversionCapacity(capacity);
  // Preserve the existing successful manifest shape (no extra field).
  const { sufficient: _sufficient, ...success } = capacity;
  return success;
}

type WindowsAclMode = "seal" | "seal-output" | "guard-directory" | "read" | "unseal";
type WindowsAclSealMode = Exclude<WindowsAclMode, "read" | "unseal">;
type WindowsAclIdentity = "current" | "owner";

export interface WindowsAclRulePlan {
  readonly identities: readonly WindowsAclIdentity[];
  readonly rights: string;
  readonly type: "Allow" | "Deny";
  readonly inheritance?: "ContainerInherit,ObjectInherit";
  readonly propagation?: "None";
}

/**
 * A sandbox token seals to its own SID, so every seal/guard rule is also granted
 * to the object's owner; otherwise the interactive user loses the access D101
 * retirement needs. The running identity keeps its rule so the seal stays verifiable.
 */
export function windowsAclRulePlan(mode: WindowsAclSealMode): readonly WindowsAclRulePlan[] {
  const identities = ["current", "owner"] as const;
  if (mode === "seal") return [{ identities, rights: "ReadAndExecute", type: "Allow" }];
  if (mode === "seal-output") return [{ identities, rights: "ReadAndExecute, Delete", type: "Allow" }];
  return [
    {
      identities,
      rights: "Modify",
      type: "Allow",
      inheritance: "ContainerInherit,ObjectInherit",
      propagation: "None",
    },
    { identities, rights: "DeleteSubdirectoriesAndFiles", type: "Deny" },
  ];
}

/** One PowerShell AddAccessRule line per planned rule for the given identity. */
export function windowsAclRuleLines(mode: WindowsAclSealMode, identity: WindowsAclIdentity): string {
  const sid = identity === "current" ? "$taskSid" : "$taskOwnerSid";
  return windowsAclRulePlan(mode)
    .filter((rule) => rule.identities.includes(identity))
    .map((rule) => {
      const inheritance = rule.inheritance ? `,'${rule.inheritance}','${rule.propagation}'` : "";
      return `$taskAcl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(${sid},'${rule.rights}'${inheritance},'${rule.type}'));`;
    })
    .join("\n      ");
}

/**
 * Windows PowerShell 5 helper: only a user-account owner receives the owner
 * grant. Group owners (Administrators, SYSTEM, ...) would widen the seal to
 * every member, so they are skipped and the running-token rule still applies.
 * An owner that cannot be classified fails the seal instead of silently
 * dropping the D101 owner access.
 */
export const windowsOwnerSidHelper = `function Test-MtgOwnerSidIsUser([string]$sidValue){
  Add-Type -AssemblyName System.DirectoryServices.AccountManagement;
  $taskOwnerContext=[System.DirectoryServices.AccountManagement.PrincipalContext]::new('Machine');
  $taskOwnerPrincipal=[System.DirectoryServices.AccountManagement.Principal]::FindByIdentity($taskOwnerContext,[System.Security.Principal.SecurityIdentifier]::new($sidValue));
  if($null -eq $taskOwnerPrincipal){ throw "Windows ACL seal could not classify owner $sidValue" }
  return ($taskOwnerPrincipal -is [System.DirectoryServices.AccountManagement.UserPrincipal]);
}`;

/**
 * POSIX stand-in for the DACL seal: owner read-only files and owner read/execute
 * directories (a directory without write permission cannot lose or gain entries).
 * Unseal restores owner write. The returned identity plays the SDDL's role.
 */
function posixSeal(path: string, mode: WindowsAclMode) {
  const absolute = resolve(path);
  const directory = lstatSync(absolute).isDirectory();
  if (mode === "seal" || mode === "seal-output") chmodSync(absolute, 0o400);
  else if (mode === "guard-directory") chmodSync(absolute, 0o500);
  else if (mode === "unseal") chmodSync(absolute, directory ? 0o700 : 0o600);
  return `posix:${(lstatSync(absolute).mode & 0o777).toString(8).padStart(4, "0")}`;
}

function windowsAcl(path: string, mode: WindowsAclMode) {
  if (!windows) return posixSeal(path, mode);
  const seal = mode === "seal" || mode === "seal-output" || mode === "guard-directory" ? mode : undefined;
  const currentRules = seal ? windowsAclRuleLines(seal, "current") : "";
  const ownerRules = seal ? windowsAclRuleLines(seal, "owner") : "";
  const readAcl = `if($taskDirectory){$taskAcl=[System.IO.Directory]::GetAccessControl($taskPath,$taskSections)}
    else{$taskAcl=[System.IO.File]::GetAccessControl($taskPath,$taskSections)};`;
  const script = `$ErrorActionPreference='Stop';
    $taskPath=$env:MTG_CONVERSION_ACL_PATH;
    $taskDirectory=[System.IO.Directory]::Exists($taskPath);
    $taskSections=[System.Security.AccessControl.AccessControlSections]::Access;
    ${readAcl}
    ${seal ? windowsOwnerSidHelper : ""}
    ${mode === "read" ? "" : `
    $taskAcl.SetAccessRuleProtection($true,$false);
    foreach($rule in @($taskAcl.Access)){[void]$taskAcl.RemoveAccessRuleSpecific($rule)};
    ${seal ? `
    $taskSid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User;
    ${currentRules}
    $taskOwnerAcl=if($taskDirectory){[System.IO.Directory]::GetAccessControl($taskPath)}else{[System.IO.File]::GetAccessControl($taskPath)};
    $taskOwnerSid=$taskOwnerAcl.GetOwner([System.Security.Principal.SecurityIdentifier]);
    if(-not $taskOwnerSid){throw 'Windows ACL seal could not resolve the object owner'}
    if($taskOwnerSid.Value -ne $taskSid.Value -and (Test-MtgOwnerSidIsUser $taskOwnerSid.Value)){
      ${ownerRules}
    }` : "$taskAcl.SetAccessRuleProtection($false,$false);"}
    if($taskDirectory){[System.IO.Directory]::SetAccessControl($taskPath,$taskAcl)}
    else{[System.IO.File]::SetAccessControl($taskPath,$taskAcl)};
    # Windows can add the auto-inherited flag while saving, so report what is on disk.
    ${readAcl}`}
    $taskAcl.GetSecurityDescriptorSddlForm($taskSections)`;
  // Built-in Windows PowerShell/.NET Framework; modify DACL only. No owner or
  // audit ACL mutation (and therefore no SeSecurityPrivilege requirement).
  const environment: NodeJS.ProcessEnv = { ...process.env, MTG_CONVERSION_ACL_PATH: resolve(path) };
  for (const key of Object.keys(environment)) if (key.toLowerCase() === "psmodulepath") delete environment[key];
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], {
    env: environment, windowsHide: true, encoding: "utf8",
  });
  assert.equal(
    result.status,
    0,
    `Windows ACL ${mode} failed (exit status ${result.status}): ${result.stderr}${result.error ? ` (${result.error.message})` : ""}`,
  );
  return result.stdout.trim();
}

async function sealWindowsReadonlyFile(path: string, mode: "seal" | "seal-output") {
  await plainPath(path, "file");
  await flush(path);
  const sddl = windowsAcl(path, mode);
  // Prove enforcement against this ordinary process, rather than trusting chmod.
  let writable: Awaited<ReturnType<typeof open>> | undefined;
  try { writable = await open(path, "r+"); } catch (error) {
    assert(["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""), "Unexpected ACL probe failure");
  }
  if (writable) { await writable.close(); throw new Error("Sealed component still accepts writable handles"); }
  await access(path, constants.R_OK);
  return sddl;
}

/**
 * Owner/admin can change ACLs deliberately; this protects ordinary application
 * writes. Read access is kept for both the running token and the object owner.
 */
export async function sealWindowsFile(path: string) {
  return {
    kind: (windows ? "windows-private-readonly-dacl-v1" : "posix-private-readonly-mode-v1") as
      | "windows-private-readonly-dacl-v1"
      | "posix-private-readonly-mode-v1",
    sddl: await sealWindowsReadonlyFile(path, "seal"),
  };
}

/**
 * Seal a newly created backup/restore output copy. Ordinary-user DELETE access is
 * retained for retirement by the running token and the object owner; content
 * writes and DeleteChild remain ungranted.
 */
export async function sealWindowsOwnedOutputFile(path: string) {
  return {
    kind: (windows ? "windows-owned-output-readonly-delete-dacl-v1" : "posix-private-readonly-mode-v1") as
      | "windows-owned-output-readonly-delete-dacl-v1"
      | "posix-private-readonly-mode-v1",
    sddl: await sealWindowsReadonlyFile(path, "seal-output"),
  };
}

/** Only used on unpublished conversion-owned files, or explicit disposable-test cleanup. */
export function unsealOwnedWindowsFile(path: string) { windowsAcl(path, "unseal"); }
export function unsealOwnedWindowsDirectory(path: string) { windowsAcl(path, "unseal"); }

/**
 * A readonly file alone can be replaced through its parent's DELETE_CHILD
 * permission, so seal the directory too. The running token and the owner both
 * keep Modify (needed to retire the tree) but lose DeleteChild.
 */
export async function guardWindowsDirectory(path: string) {
  await plainPath(path, "directory");
  return windowsAcl(path, "guard-directory");
}

/**
 * The Windows guard still lets new files in, but 0500 does not: on Linux and macOS a guarded card data
 * folder refused every card update and verification stamp. The sealed files inside stay 0400.
 */
export async function openPosixComponentDirectories(components: string) {
  if (windows) return;
  const children = (await readdir(components, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  for (const path of [components, ...children.map((entry) => join(components, entry.name))]) chmodSync(path, 0o700);
}

export function windowsAclIdentity(path: string) { return windowsAcl(path, "read"); }
