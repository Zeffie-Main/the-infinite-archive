// IA67 authored Windows proof: producer-owned backup/restore outputs retain
// non-deleting DELETE access without accepting content writes. No private store
// or live application data is read or changed.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import { sha256File } from "../src/backup.js";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import { createLegacyCatalogCache } from "../src/catalog-legacy-component.js";
import { completeProductionLegacySmoke, prepareProductionLegacyActivation, productionActivationExtension, switchProductionActivation } from "../src/catalog-production-activation.js";
import { openProductionLegacyReadStore } from "../src/catalog-production-read-store.js";
import { catalogSchemaSha256, validateCatalogReferenceControl } from "../src/catalog-reference-control.js";
import { guardWindowsDirectory, sealWindowsFile, windowsOwnerSidHelper } from "./catalog-conversion-safety.js";
import { openProductionApplicationStores, readProductionApplicationHandle } from "./catalog-production-application.js";
import { createProductionLegacyBackup, restoreProductionLegacyBackup, verifyProductionLegacyBackup } from "./catalog-production-backup.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  verifyProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import { refreshProductionComposition } from "./catalog-production-maintenance.js";
import { createCommanderProfileSetupFixture } from "./commander-profile-setup-fixture.js";

const childFlag = "--authored-owned-output-seal-child";
const budgetBytes = 64 * 1024 ** 2;
const deleteAccessFormat = "ia67-delete-access-v1";

interface DeleteAccessProbe {
  allowed: boolean;
  win32Error: number;
  detail: string;
}

function nativeDeleteAccess(path: string, directory = false): DeleteAccessProbe {
  // Fail closed on a missing or inaccessible target before the native open. A
  // missing path would otherwise look like a permission denial.
  let info;
  try {
    info = lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    throw new Error(`IA67 native DELETE probe cannot stat ${path}: ${(error as Error).message}`);
  }
  if (!info) throw new Error(`IA67 native DELETE probe target is missing: ${path}`);
  if (info.isDirectory() !== directory)
    throw new Error(`IA67 native DELETE probe target kind changed: ${path}`);
  const script = String.raw`$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
try {
  $null = Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class Ia67DeleteAccessProbe {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
  public static int Probe(string path, bool directory) {
    using (SafeFileHandle handle = CreateFileW(path, 0x00010000u, 0x00000007u, IntPtr.Zero, 3u, directory ? 0x02000000u : 0u, IntPtr.Zero)) {
      if (handle.IsInvalid) return Marshal.GetLastWin32Error();
      return 0;
    }
  }
}
'@
  $code = [Ia67DeleteAccessProbe]::Probe($env:IA67_DELETE_PATH, $env:IA67_DELETE_DIRECTORY -eq '1')
} catch {
  [Console]::Error.WriteLine('ia67-delete-access-error: ' + $_.Exception.GetType().FullName + ': ' + $_.Exception.Message)
  exit 70
}
[Console]::Out.WriteLine('{"format":"${deleteAccessFormat}","win32Error":' + $code + '}')
exit 0`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    {
      env: { ...process.env, IA67_DELETE_PATH: path, IA67_DELETE_DIRECTORY: directory ? "1" : "0" },
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code ?? "unknown";
    throw new Error(`IA67 native DELETE probe could not run for ${path} (${code}): ${result.error.message}`);
  }
  const stdout = (result.stdout ?? "").trim();
  const stderr = (result.stderr ?? "").trim();
  if (result.status !== 0)
    throw new Error(
      `IA67 native DELETE probe exited abnormally for ${path} (status ${String(result.status)}, signal ${String(result.signal)})` +
        `${stderr ? `: ${stderr}` : ""}${stdout ? ` stdout: ${stdout}` : ""}`,
    );
  if (stderr)
    throw new Error(`IA67 native DELETE probe wrote unexpected stderr for ${path}: ${stderr}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`IA67 native DELETE probe returned invalid JSON for ${path}: ${stdout || "<empty>"}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`IA67 native DELETE probe returned a non-object response for ${path}: ${stdout}`);
  const body = parsed as Record<string, unknown>;
  const keys = Object.keys(body).sort();
  if (keys.length !== 2 || keys[0] !== "format" || keys[1] !== "win32Error")
    throw new Error(`IA67 native DELETE probe returned an unexpected shape for ${path}: ${stdout}`);
  if (body.format !== deleteAccessFormat)
    throw new Error(`IA67 native DELETE probe returned an unexpected format for ${path}: ${stdout}`);
  if (
    typeof body.win32Error !== "number" ||
    !Number.isInteger(body.win32Error) ||
    body.win32Error < 0 ||
    body.win32Error > 0xffffffff
  )
    throw new Error(`IA67 native DELETE probe returned an invalid Win32 code for ${path}: ${stdout}`);
  return {
    allowed: body.win32Error === 0,
    win32Error: body.win32Error,
    detail: stdout,
  };
}

function assertDeleteAllowed(path: string, message: string, directory = false) {
  const probe = nativeDeleteAccess(path, directory);
  assert.equal(
    probe.win32Error,
    0,
    `${message}: expected Win32 0 (DELETE access), observed ${probe.win32Error} (${probe.detail})`,
  );
  assert.equal(probe.allowed, true, `${message}: native DELETE probe did not report access`);
  return probe;
}

function assertDeleteDenied(path: string, expectedWin32Error: number, message: string, directory = false) {
  const probe = nativeDeleteAccess(path, directory);
  assert.equal(
    probe.win32Error,
    expectedWin32Error,
    `${message}: expected Win32 ${expectedWin32Error}, observed ${probe.win32Error} (${probe.detail})`,
  );
  assert.equal(probe.allowed, false, `${message}: native DELETE probe unexpectedly reported access`);
  return probe;
}

async function members(root: string) {
  const rows: { path: string; directory: boolean }[] = [];
  const pending = [root];
  while (pending.length) {
    const current = pending.pop()!;
    const info = await lstat(current);
    const directory = info.isDirectory();
    rows.push({ path: current, directory });
    if (directory) for (const name of await readdir(current)) pending.push(join(current, name));
  }
  return rows;
}

async function assertDeleteAccess(root: string) {
  const rows = await members(root);
  for (const row of rows)
    assertDeleteAllowed(
      row.path,
      `DELETE access denied before retirement repair: ${row.path}`,
      row.directory,
    );
  return rows.length;
}

function nativeOwnerSid(path: string) {
  const script = `$ErrorActionPreference='Stop'
$path=$env:MTG_OWNER_PATH
$acl=if([System.IO.Directory]::Exists($path)){[System.IO.Directory]::GetAccessControl($path)}else{[System.IO.File]::GetAccessControl($path)}
[Console]::Out.WriteLine($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value)
exit 0`;
  const environment: NodeJS.ProcessEnv = { ...process.env, MTG_OWNER_PATH: path };
  for (const key of Object.keys(environment)) if (key.toLowerCase() === "psmodulepath") delete environment[key];
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    {
      env: environment,
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
    },
  );
  const sid = (result.stdout ?? "").trim();
  if (result.status !== 0 || !/^S-1-[0-9-]+$/u.test(sid))
    throw new Error(
      `IA67 could not read the owner of ${path} (status ${String(result.status)}): ${result.stderr || sid}`,
    );
  return sid;
}

function nativeOwnerIsUser(sid: string) {
  const script = `${windowsOwnerSidHelper}
if (Test-MtgOwnerSidIsUser $env:MTG_OWNER_SID) { [Console]::Out.WriteLine('true') } else { [Console]::Out.WriteLine('false') }
exit 0`;
  const environment: NodeJS.ProcessEnv = { ...process.env, MTG_OWNER_SID: sid };
  for (const key of Object.keys(environment)) if (key.toLowerCase() === "psmodulepath") delete environment[key];
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { env: environment, encoding: "utf8", windowsHide: true, timeout: 60_000 },
  );
  const output = (result.stdout ?? "").trim();
  if (result.status !== 0 || !["true", "false"].includes(output))
    throw new Error(
      `IA67 could not classify owner ${sid} (status ${String(result.status)}): ${result.stderr || output}`,
    );
  return output === "true";
}

function currentUserSid() {
  const sid = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  return /S-1-[0-9-]+/u.exec(sid)?.[0] ?? assert.fail(`whoami returned no SID: ${sid}`);
}

interface OwnerAceRights {
  allow: number[];
  deny: number[];
  raw: string;
  all: string[];
}

const readExecuteRights = 0x1200a9;
const deleteRight = 0x10000;
const modifyRights = 0x1301bf;
const deleteChildRight = 0x40;

function nativeOwnerAces(path: string, owner: string): OwnerAceRights {
  const script = `$ErrorActionPreference='Stop'
$path=$env:MTG_ACL_PATH
$owner=$env:MTG_ACL_OWNER
$acl=if([System.IO.Directory]::Exists($path)){[System.IO.Directory]::GetAccessControl($path)}else{[System.IO.File]::GetAccessControl($path)}
$allow=@(); $deny=@(); $all=@()
foreach($rule in $acl.GetAccessRules($true,$false,[System.Security.Principal.SecurityIdentifier])){
  $all += ($rule.IdentityReference.Value + ':' + $rule.AccessControlType + ':' + [int64]$rule.FileSystemRights)
  if($rule.IdentityReference.Value -eq $owner){
    if($rule.AccessControlType -eq 'Allow'){$allow += [int64]$rule.FileSystemRights}else{$deny += [int64]$rule.FileSystemRights}
  }
}
[Console]::Out.WriteLine((@($allow) -join ',') + '|' + (@($deny) -join ',') + '|' + ($all -join ';'))
exit 0`;
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    MTG_ACL_PATH: path,
    MTG_ACL_OWNER: owner,
  };
  for (const key of Object.keys(environment)) if (key.toLowerCase() === "psmodulepath") delete environment[key];
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { env: environment, encoding: "utf8", windowsHide: true, timeout: 60_000 },
  );
  const stdout = (result.stdout ?? "").trim();
  if (result.status !== 0)
    throw new Error(
      `IA67 could not read the ACL of ${path} (status ${String(result.status)}): ${result.stderr || stdout}`,
    );
  const [allowText = "", denyText = "", allText = ""] = stdout.split("|");
  const rights = (value: string) => (value ? value.split(",").map(Number) : []);
  return {
    allow: rights(allowText),
    deny: rights(denyText),
    raw: stdout,
    all: allText ? allText.split(";") : [],
  };
}

function assertOwnerAllowAce(path: string, required: number, message: string) {
  const fileOwner = nativeOwnerSid(path);
  // An elevated run creates files owned by Administrators; the seal then grants only the running user.
  const owner = nativeOwnerIsUser(fileOwner) ? fileOwner : currentUserSid();
  const aces = nativeOwnerAces(path, owner);
  assert(
    aces.allow.some((rights) => (rights & required) === required),
    `${message}: owner ${owner} has no Allow ACE with rights 0x${required.toString(16)} (${JSON.stringify(aces)})`,
  );
  return aces;
}

async function assertSealed(path: string) {
  await assert.rejects(
    open(path, "r+"),
    (error: unknown) => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""),
    `Sealed output accepted a content write: ${path}`,
  );
  const readable = await open(path, "r");
  await readable.close();
}

async function assertMutable(path: string) {
  const writable = await open(path, "r+");
  await writable.close();
}

async function assertComponentsSealed(root: string) {
  for (const entry of await readdir(join(root, "components"), { withFileTypes: true })) {
    const path = join(root, "components", entry.name);
    if (entry.isDirectory()) {
      for (const nested of await readdir(path, { withFileTypes: true }))
        if (nested.isFile()) await assertSealed(join(path, nested.name));
    } else if (entry.isFile()) await assertSealed(path);
  }
}

async function prove() {
  const root = join(projectRoot, ".local", "managed-artifacts", `ia67-owned-output-seal-${randomUUID()}`);
  let artifactId: string | undefined;
  let report: Record<string, unknown> | undefined;
  let proved = false;
  let failure: unknown;
  let cleanupFailure: unknown;
  try {
    const entry = await beginArtifact({
      root: projectRoot,
      path: root,
      kind: "runtime-proof",
      group: "IA67-owned-output-seal",
      gates: [],
      lifecycle: {
        ownerTicket: "IA-67",
        producer: "packages/data/scripts/catalog-production-owned-output-seal.test.ts",
        purpose: "Prove authored Windows backup/restore output deletion access without content-write widening",
        byteBudget: budgetBytes,
        releaseWhen: "producer-closed",
      },
    });
    artifactId = entry.id;

    const fixture = await createCommanderProfileSetupFixture(root);

    // Build and activate a genuine authored candidate component through the
    // existing production refresh owner. The fixture starts legacy-only, so this
    // is the only way the composition copyClosure candidate branch is exercised.
    const candidateGenerationId = "owned-output-candidate";
    const candidateRows = (
      await readFile(
        new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url),
        "utf8",
      )
    ).trim();
    const candidateArchive = join(root, "candidate-input.gz");
    const candidateArchiveBytes = gzipSync(candidateRows + "\n");
    await writeFile(candidateArchive, candidateArchiveBytes, { flag: "wx" });
    const refreshed = await refreshProductionComposition(fixture.handle, {
      candidate: {
        kind: "authored-offline-archive",
        directory: join(root, "store", "components", candidateGenerationId),
        generationId: candidateGenerationId,
        compressedFilePath: candidateArchive,
        compressedSha256: await sha256File(candidateArchive),
        batchSize: 2,
        minimumRecords: 1,
        retrievedAt: "2026-10-01T00:00:00.000Z",
        bulkItem: {
          id: "40000000-0000-4000-8000-000000000003",
          type: "all_cards",
          name: "Authored IA67 owned-output candidate",
          updated_at: "2026-10-01T00:00:00.000Z",
          compressed_size: candidateArchiveBytes.length,
          jsonl_download_uri: "https://data.scryfall.io/never-requested-owned-output.gz",
        },
      },
    });
    assert.equal(
      refreshed.reusedActiveSnapshot,
      false,
      "Authored candidate must activate a new composition rather than reuse legacy",
    );

    // Composition backup: user.sqlite and every component copy are owned outputs.
    const backup = join(root, "composition-backup");
    await createProductionCompositionBackup({ ...fixture.handle, destinationDirectory: backup });
    await verifyProductionCompositionBackup(backup, fixture.handle);
    assert(
      (await readdir(join(backup, "components"))).includes(candidateGenerationId),
      "Composition backup did not copy the activated candidate component",
    );
    const compositionBackupMembers = await assertDeleteAccess(backup);
    await assertSealed(join(backup, "user.sqlite"));
    assertOwnerAllowAce(
      join(backup, "user.sqlite"),
      readExecuteRights | deleteRight,
      "Owned output must keep owner DELETE access",
    );
    await assertComponentsSealed(backup);
    const backupUserSha = await sha256File(join(backup, "user.sqlite"));

    // The file ACL grants DELETE, but the held native lease must still exclude it.
    const sealedGuard = openCatalogFileGuard(join(backup, "user.sqlite"));
    try {
      assertDeleteDenied(
        join(backup, "user.sqlite"),
        32,
        "Held native lease must block DELETE access with a sharing violation",
      );
      await assert.rejects(rename(join(backup, "user.sqlite"), join(root, "leased-user.sqlite")));
    } finally {
      sealedGuard.close();
    }
    assertDeleteAllowed(
      join(backup, "user.sqlite"),
      "Sealed backup must expose DELETE access after the native lease closes",
    );
    assert.equal(await sha256File(join(backup, "user.sqlite")), backupUserSha);
    await verifyProductionCompositionBackup(backup, fixture.handle);

    // Independent composition restore: copied components stay sealed, user stays mutable.
    const restored = join(root, "composition-restored");
    await restoreProductionCompositionBackup({
      ...fixture.handle,
      backupDirectory: backup,
      destinationDirectory: restored,
    });
    const compositionRestoreMembers = await assertDeleteAccess(restored);
    assert(
      (await readdir(join(restored, "components"))).includes(candidateGenerationId),
      "Composition restore did not copy the activated candidate component",
    );
    await assertMutable(join(restored, "user.sqlite"));
    await assertComponentsSealed(restored);
    const checkpoint = join(restored, "restoration.json");
    const restoredHandle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    const stores = await openProductionApplicationStores(restoredHandle);
    try {
      const lease = await stores.reader.acquire();
      try {
        assert.equal(catalogSchemaSha256(lease.connection.sqlite), restoredHandle.controls.schemaSha256);
      } finally {
        lease.release();
      }
    } finally {
      stores.close();
    }

    // Legacy backup/restore: catalog copies seal, restored user stays mutable.
    const legacyStore = join(root, "legacy-store");
    const initial = await initializeProductionCatalogStore({
      conversionDirectory: join(root, "converted"),
      destinationDirectory: legacyStore,
    });
    const legacy = {
      ...initial.legacy,
      identity: { ...initial.legacy.identity, path: join(legacyStore, "components", "legacy-catalog.sqlite") },
    };
    const authority = { controls: initial.controls, legacy };
    const activationCache = createLegacyCatalogCache(legacy);
    const activationLease = await activationCache.acquire(legacy.identity);
    const controlled = new Database(join(legacyStore, "user.sqlite"));
    try {
      validateCatalogReferenceControl(controlled, initial.controls, productionActivationExtension);
      const prepared = prepareProductionLegacyActivation(
        controlled, legacy, activationLease, activationLease.evidence.heads[0]!.source_snapshot_id,
      );
      completeProductionLegacySmoke(controlled, switchProductionActivation(controlled, prepared), legacy, activationLease);
    } finally {
      controlled.close();
      activationLease.release();
      activationCache.close();
    }
    const legacyBackup = join(root, "legacy-backup");
    await createProductionLegacyBackup({
      ...authority,
      userPath: join(legacyStore, "user.sqlite"),
      destinationDirectory: legacyBackup,
    });
    await verifyProductionLegacyBackup(legacyBackup, authority);
    const legacyBackupMembers = await assertDeleteAccess(legacyBackup);
    await assertSealed(join(legacyBackup, "user.sqlite"));
    await assertSealed(join(legacyBackup, "components", "legacy-catalog.sqlite"));
    await verifyProductionLegacyBackup(legacyBackup, authority);

    const legacyRestore = join(root, "legacy-restored");
    const restoredLegacy = await restoreProductionLegacyBackup({
      ...authority,
      backupDirectory: legacyBackup,
      destinationDirectory: legacyRestore,
    });
    const legacyRestoreMembers = await assertDeleteAccess(legacyRestore);
    await assertMutable(restoredLegacy.userPath);
    await assertSealed(join(legacyRestore, "components", "legacy-catalog.sqlite"));
    const readStore = await openProductionLegacyReadStore({
      userPath: restoredLegacy.userPath,
      controls: authority.controls,
      legacy: restoredLegacy.receipt,
    });
    try {
      const lease = await readStore.acquire();
      lease.release();
    } finally {
      readStore.close();
    }

    // A readonly DACL does not deny DELETE by itself: Windows grants it through
    // the parent's FILE_DELETE_CHILD. Production seals always live in a guarded
    // directory, so prove that pairing; only owned outputs opt into file DELETE.
    const defaultSealDirectory = join(root, "default-sealed");
    await mkdir(defaultSealDirectory);
    await guardWindowsDirectory(defaultSealDirectory);
    const guardAces = assertOwnerAllowAce(
      defaultSealDirectory,
      modifyRights,
      "Guarded directory must keep owner Modify access",
    );
    assert(
      guardAces.deny.some((rights) => (rights & deleteChildRight) !== 0),
      "Guarded directory must deny DeleteChild to the owner",
    );
    const defaultSealed = join(defaultSealDirectory, "output.bin");
    await writeFile(defaultSealed, "authored default seal\n", { flag: "wx" });
    await sealWindowsFile(defaultSealed);
    const sealAces = assertOwnerAllowAce(
      defaultSealed,
      readExecuteRights,
      "Default sealer must keep owner read access",
    );
    assert(
      sealAces.allow.every((rights) => (rights & deleteRight) === 0),
      "Default sealer must not grant DELETE to the owner",
    );
    assert.equal(
      nativeOwnerIsUser(currentUserSid()),
      true,
      "A user owner SID must be accepted for the owner grant",
    );
    assert.equal(
      nativeOwnerIsUser("S-1-5-32-544"),
      false,
      "An Administrators owner must not receive a group-wide grant",
    );
    assert.equal(nativeOwnerIsUser("S-1-5-18"), false, "A SYSTEM owner must not receive a group-wide grant");
    assertDeleteDenied(
      defaultSealed,
      5,
      "Default sealer must deny DELETE access with ERROR_ACCESS_DENIED",
    );
    await assertSealed(defaultSealed);

    // Native lease semantics on an ordinary owned file: delete, write and rename exclude it.
    const leasePath = join(root, "native-lease.bin");
    await writeFile(leasePath, "authored lease probe\n", { flag: "wx" });
    const leaseGuard = openCatalogFileGuard(leasePath);
    try {
      assertDeleteDenied(
        leasePath,
        32,
        "Held native lease must block DELETE access with ERROR_SHARING_VIOLATION",
      );
      await assert.rejects(open(leasePath, "r+"));
      await assert.rejects(rename(leasePath, leasePath + ".moved"));
    } finally {
      leaseGuard.close();
    }
    assertDeleteAllowed(leasePath, "DELETE access must follow native lease close");

    proved = true;
    report = {
      compositionBackupVerified: true,
      compositionRestoreReadable: true,
      legacyBackupVerified: true,
      legacyRestoreReadable: true,
      backupMembers: compositionBackupMembers + legacyBackupMembers,
      restoreMembers: compositionRestoreMembers + legacyRestoreMembers,
      everyMemberHasDeleteAccess: true,
      sealedMembersDenyContentWrite: true,
      restoredUsersRemainMutable: true,
      candidateComponentCovered: true,
      defaultSealerStillNoDelete: true,
      nativeLeaseBlocksDeleteWriteRename: true,
      deleteAccessAfterLeaseClose: true,
      releaseWhen: "producer-closed",
      budgetBytes,
      artifactBytes: 0,
      artifactMoved: false,
    };
  } catch (error) {
    failure = error;
  } finally {
    if (artifactId) {
      try {
        const finished = await finishArtifact(projectRoot, artifactId, proved ? "passed" : "failed");
        if (!finished || finished.id !== artifactId)
          throw new Error(
            `cleanup blocker: finishArtifact returned ${String(finished?.id)} instead of ${artifactId}`,
          );
        if (finished.state !== "complete")
          throw new Error(
            `cleanup blocker: own artifact ${artifactId} finished in state ${String(finished.state)}`,
          );
        const measuredBytes = Number(finished.bytes);
        if (!Number.isSafeInteger(measuredBytes) || measuredBytes <= 0 || measuredBytes > budgetBytes)
          throw new Error(
            `cleanup blocker: own artifact ${artifactId} measured ${String(finished.bytes)} bytes; ` +
              `expected a positive size at or below ${budgetBytes}`,
          );
        const maintenance = await maintainArtifacts(projectRoot, () => undefined);
        if (maintenance?.error)
          throw new Error(`cleanup blocker: artifact maintenance failed: ${maintenance.error}`);
        const results = Array.isArray(maintenance?.results)
          ? (maintenance.results as {
              id?: string;
              action?: string;
              destination?: string;
              reason?: string;
            }[])
          : [];
        // Only this producer's result matters. Unrelated retained or blocked
        // entries are evidence for their owners, not failures of this proof.
        let own = results.find((item) => item.id === artifactId);
        if (!own) {
          // Test files run in parallel and each sweeps the shared registry, so another
          // sweep may already have moved this artifact. Accept only a registry receipt
          // that proves the same move; anything else is still a cleanup blocker.
          const registry = await artifactStatus(projectRoot);
          const entry = registry.entries.find((item: { id: string }) => item.id === artifactId);
          if (entry?.state !== "quarantined" || typeof entry.destination !== "string" || !entry.destination.trim())
            throw new Error(
              `cleanup blocker: own artifact ${artifactId} is missing from maintenance results ` +
                `(${results.length} result(s)) and is not quarantined in the registry`,
            );
          own = { id: artifactId, action: "moved", destination: entry.destination };
        }
        if (
          own.action !== "moved" ||
          typeof own.destination !== "string" ||
          !own.destination.trim()
        )
          throw new Error(
            `cleanup blocker: own artifact ${artifactId} was ${String(own.action)}` +
              `${own.reason ? ` (${own.reason})` : ""}, not moved to a non-empty destination`,
          );
        if (report) {
          report.artifactBytes = measuredBytes;
          report.artifactMoved = true;
          report.artifactStatus = finished.status;
          report.receiptPath = own.destination;
        }
      } catch (error) {
        cleanupFailure = error;
      }
    }
  }
  if (failure && cleanupFailure)
    throw new AggregateError(
      [failure, cleanupFailure],
      "IA67 proof failed and its owned-artifact cleanup was blocked",
    );
  if (failure) throw failure;
  if (cleanupFailure) throw cleanupFailure;
  if (!report) throw new Error("IA67 proof produced no report");
  return report;
}

if (process.argv.includes(childFlag)) {
  await prove().then(
    result => {
      process.stdout.write(JSON.stringify(result) + "\n");
    },
    error => {
      console.error(error);
      process.exitCode = 1;
    },
  );
} else {
  const { expect, it } = await import("vitest");
  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "proves authored backup/restore output DELETE access without widening content writes",
    () => {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", fileURLToPath(import.meta.url), childFlag],
        {
          env: { ...process.env, SQLITE_USE_URI: "1" },
          windowsHide: true,
          encoding: "utf8",
          timeout: 240_000,
          maxBuffer: 2 * 1024 * 1024,
        },
      );
      expect(result.error, result.error?.message || result.stderr || result.stdout).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const report = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
      expect(report).toMatchObject({
        compositionBackupVerified: true,
        compositionRestoreReadable: true,
        legacyBackupVerified: true,
        legacyRestoreReadable: true,
        everyMemberHasDeleteAccess: true,
        sealedMembersDenyContentWrite: true,
        restoredUsersRemainMutable: true,
        candidateComponentCovered: true,
        defaultSealerStillNoDelete: true,
        nativeLeaseBlocksDeleteWriteRename: true,
        deleteAccessAfterLeaseClose: true,
        releaseWhen: "producer-closed",
        artifactMoved: true,
      });
      expect(Number(report.backupMembers)).toBeGreaterThan(0);
      expect(Number(report.restoreMembers)).toBeGreaterThan(0);
      expect(Number(report.artifactBytes)).toBeGreaterThan(0);
      expect(Number(report.artifactBytes)).toBeLessThanOrEqual(budgetBytes);
    },
    245_000,
  );
}
