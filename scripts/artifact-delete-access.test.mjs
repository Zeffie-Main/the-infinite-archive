// IA67 independent contract coverage for the shared retirement preparation.
// Every fixture is a small authored tree under the OS temp directory. ACL and
// read-only changes happen only inside that tree, and final removal uses the
// ordinary process user with no elevation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareArtifactDeletionAccess } from "./artifact-delete-access.mjs";

const windows = process.platform === "win32";

async function fixture(run) {
  // realpath: the Windows runner temp dir is an 8.3 alias (RUNNER~1), which the link guard rejects.
  const parent = await realpath(await mkdtemp(join(tmpdir(), "archive-delete-access-")));
  try {
    await run(parent);
  } finally {
    // The helper is the supported way to make an owned tree ordinary-user
    // deletable. On a failed expectation it is best-effort cleanup, never a
    // second source of truth for the assertions above.
    await prepareArtifactDeletionAccess(parent).catch(() => {});
    await resetWrites(parent);
    await rm(parent, { recursive: true, force: true });
  }
}

async function resetWrites(path) {
  let info;
  try {
    info = await lstat(path);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(path, 0o777).catch(() => {});
    for (const name of await readdir(path)) await resetWrites(join(path, name));
  } else if (info.isFile()) {
    await chmod(path, 0o666).catch(() => {});
  }
}

async function sealAuthoredWindowsFile(path) {
  const safetyModule = new URL("../packages/data/scripts/catalog-conversion-safety.ts", import.meta.url).href;
  const script = `
    import { dirname } from "node:path";
    import { sealWindowsFile, guardWindowsDirectory } from ${JSON.stringify(safetyModule)};
    await sealWindowsFile(process.env.MTG_DELETE_ACCESS_SEAL_PATH);
    await guardWindowsDirectory(dirname(process.env.MTG_DELETE_ACCESS_SEAL_PATH));
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, MTG_DELETE_ACCESS_SEAL_PATH: path },
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function makeSealedFileReadOnly(path) {
  const script = `$ErrorActionPreference='Stop'
$path=$env:MTG_DELETE_ACCESS_SEAL_PATH
$sections=[Security.AccessControl.AccessControlSections]::Access
$acl=[IO.File]::GetAccessControl($path,$sections)
$sddl=$acl.GetSecurityDescriptorSddlForm($sections)
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,[Security.AccessControl.FileSystemRights]::WriteAttributes,[Security.AccessControl.AccessControlType]::Allow))
[IO.File]::SetAccessControl($path,$acl)
try { [IO.File]::SetAttributes($path,([IO.File]::GetAttributes($path) -bor [IO.FileAttributes]::ReadOnly)) }
finally {
  $prior=[Security.AccessControl.FileSecurity]::new()
  $prior.SetSecurityDescriptorSddlForm($sddl,$sections)
  [IO.File]::SetAccessControl($path,$prior)
}`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    {
      env: { ...process.env, MTG_DELETE_ACCESS_SEAL_PATH: path },
      windowsHide: true,
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

// Independent native DELETE probe: opens with DELETE access and closes without
// deleting, renaming or writing anything.
function nativeDeleteAccess(path, directory = false, accessMask = 0x10000) {
  const script = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class DeleteAccessProbe {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
  public static bool CanDelete(string path, bool directory, uint accessMask) {
    using (SafeFileHandle handle = CreateFileW(path, accessMask, 0x00000007u, IntPtr.Zero, 3u, directory ? 0x02000000u : 0u, IntPtr.Zero)) return !handle.IsInvalid;
  }
}
'@
if ([DeleteAccessProbe]::CanDelete($env:MTG_DELETE_ACCESS_PATH, $env:MTG_DELETE_ACCESS_DIRECTORY -eq '1', [uint32]$env:MTG_DELETE_ACCESS_MASK)) { exit 0 } else { exit 1 }`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    {
      env: {
        ...process.env,
        MTG_DELETE_ACCESS_PATH: path,
        MTG_DELETE_ACCESS_DIRECTORY: directory ? "1" : "0",
        MTG_DELETE_ACCESS_MASK: String(accessMask),
      },
      windowsHide: true,
      timeout: 120_000,
      encoding: "utf8",
    },
  );
  return result.status === 0;
}

async function snapshot(paths) {
  const result = {};
  for (const path of paths) {
    result[path] = {
      mtimeNs: (await stat(path, { bigint: true })).mtimeNs,
      sha256: createHash("sha256")
        .update(await readFile(path))
        .digest("hex"),
    };
  }
  return result;
}

async function authoredTree(root, label) {
  const deep = join(root, "alpha", "beta", "gamma");
  await mkdir(deep, { recursive: true });
  const sealed = join(deep, "sealed.bin");
  const readonly = join(root, "alpha", "readonly.bin");
  const plain = join(deep, "plain.txt");
  await writeFile(sealed, `sealed authored ${label}\n`);
  await writeFile(readonly, `readonly authored ${label}\n`);
  await writeFile(plain, `plain authored ${label}\n`);
  // Combine both restrictions on the same file: clearing ReadOnly may need
  // temporary WriteAttributes access even though DELETE itself is granted.
  await sealAuthoredWindowsFile(sealed);
  makeSealedFileReadOnly(sealed);
  await chmod(readonly, 0o444);
  return { deep, sealed, readonly, plain };
}

test(
  "native Windows preparation clears read-only files and sealed ACLs without changing bytes or mtimes",
  { skip: !windows },
  async () =>
    fixture(async (parent) => {
      const root = join(parent, "deep-authorised-root");
      const tree = await authoredTree(root, "deep");
      assert.equal((await stat(tree.sealed)).mode & 0o200, 0);
      assert.equal((await stat(tree.readonly)).mode & 0o200, 0);
      assert.equal(nativeDeleteAccess(tree.sealed), false);
      assert.equal(nativeDeleteAccess(root, true), true);
      const before = await snapshot([tree.sealed, tree.readonly, tree.plain]);

      const result = await prepareArtifactDeletionAccess(root);
      assert.equal(typeof result, "object", JSON.stringify(result));
      assert.equal(result.deleteAccessVerified, true, JSON.stringify(result));
      assert(result.temporaryWriteAttributesRules >= 1, "the combined restriction must exercise temporary access");
      assert.equal(
        nativeDeleteAccess(tree.sealed, false, 0x100),
        false,
        "temporary WriteAttributes must not survive preparation",
      );
      assert(JSON.stringify(result).length <= 2048, "helper summary must stay compact");

      assert.notEqual((await stat(tree.readonly)).mode & 0o200, 0);
      assert.notEqual((await stat(tree.sealed)).mode & 0o200, 0);
      assert.deepEqual(await snapshot([tree.sealed, tree.readonly, tree.plain]), before);
      // Adding DELETE must not widen the sealed member back to writable access.
      await assert.rejects(open(tree.sealed, "r+"), /EACCES|EPERM/);
      for (const path of [tree.sealed, tree.readonly, tree.plain]) assert.equal(nativeDeleteAccess(path), true, path);
      assert.equal(nativeDeleteAccess(root, true), true);
      for (const directory of [join(root, "alpha"), join(root, "alpha", "beta"), tree.deep])
        assert.equal(nativeDeleteAccess(directory, true), true, directory);

      // Ordinary-user deletion of this authored disposable tree: no elevation,
      // no helper bypass, and no rename-only root proof.
      await rm(root, { recursive: true });
      await assert.rejects(lstat(root), { code: "ENOENT" });
    }),
);

test(
  "preflight refuses hardlinked members before changing earlier read-only or sealed files",
  { skip: !windows },
  async () =>
    fixture(async (parent) => {
      const root = join(parent, "hardlink-root");
      const tree = await authoredTree(root, "hardlink");
      const hardlink = join(tree.deep, "hardlinked-copy.bin");
      await link(tree.plain, hardlink);
      assert.equal((await lstat(hardlink)).nlink, 2);
      const before = await snapshot([tree.sealed, tree.readonly, tree.plain]);
      assert.equal(nativeDeleteAccess(tree.sealed), false);

      await assert.rejects(prepareArtifactDeletionAccess(root), /link|hardlink|special|refus/i);

      assert.deepEqual(await snapshot([tree.sealed, tree.readonly, tree.plain]), before);
      assert.equal((await stat(tree.readonly)).mode & 0o200, 0);
      assert.equal(nativeDeleteAccess(tree.sealed), false);
      assert.equal((await lstat(hardlink)).nlink, 2);

      // Remove only the authored hardlink, then prove the same exact root can be
      // prepared and removed without elevation.
      await rm(hardlink);
      await prepareArtifactDeletionAccess(root);
      await rm(root, { recursive: true });
    }),
);

test(
  "preflight refuses linked roots and linked members without following or mutating targets",
  { skip: !windows },
  async () =>
    fixture(async (parent) => {
      const target = join(parent, "link-target");
      await mkdir(target);
      const targetFile = join(target, "keep.bin");
      await writeFile(targetFile, "authored target bytes\n");
      await sealAuthoredWindowsFile(targetFile);
      assert.equal(nativeDeleteAccess(targetFile), false);

      const linkedRoot = join(parent, "linked-root");
      await symlink(target, linkedRoot, "junction");
      await assert.rejects(prepareArtifactDeletionAccess(linkedRoot), /link|reparse|regular|refus/i);
      assert.equal(await readFile(targetFile, "utf8"), "authored target bytes\n");
      assert.equal(nativeDeleteAccess(targetFile), false);
      assert.equal((await lstat(linkedRoot)).isSymbolicLink(), true);
      await rm(linkedRoot);

      const root = join(parent, "member-link-root");
      await mkdir(root);
      await writeFile(join(root, "plain.txt"), "authored plain\n");
      const memberTarget = join(parent, "member-target");
      await mkdir(memberTarget);
      await writeFile(join(memberTarget, "keep.txt"), "authored member target\n");
      const memberLink = join(root, "linked-member");
      await symlink(memberTarget, memberLink, "junction");
      await assert.rejects(prepareArtifactDeletionAccess(root), /link|reparse|regular|refus/i);
      assert.equal(await readFile(join(memberTarget, "keep.txt"), "utf8"), "authored member target\n");
      assert.equal((await lstat(memberLink)).isSymbolicLink(), true);

      await rm(memberLink);
      await prepareArtifactDeletionAccess(root);
      await rm(root, { recursive: true });
      await prepareArtifactDeletionAccess(target);
      await rm(target, { recursive: true });
    }),
);

test("a missing exact root fails closed without creating or adopting it", async () =>
  fixture(async (parent) => {
    const missing = join(parent, "missing", "nested-root");
    await assert.rejects(prepareArtifactDeletionAccess(missing));
    await assert.rejects(lstat(missing), { code: "ENOENT" });
  }));
