import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm, chmod, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  artifactStatus,
  finishArtifact,
  initializeArtifacts,
  maintainArtifacts,
  projectRoot,
  restoreBatch,
} from "./artifacts.mjs";
import {
  BROWSER_FIXTURE_BUDGET_BYTES,
  BROWSER_FIXTURE_PRODUCERS,
  beginFixture,
  closeFixture,
  verifyFixture,
} from "./browser-fixture-lifecycle.mjs";

const producer = BROWSER_FIXTURE_PRODUCERS.lifecycleTest;
const budgetBytes = 8 * 1024 ** 2;
const outerBudgetBytes = 8 * 1024 ** 2;

async function fixture(run) {
  const path = join(projectRoot, ".local", "managed-artifacts", `browser-lifecycle-${randomUUID()}`);
  const begun = await beginFixture({ root: projectRoot, path, producer, budgetBytes: outerBudgetBytes });
  const root = join(path, "repo");
  const desktop = join(path, "desktop");
  let status = "passed";
  try {
    await mkdir(path);
    await mkdir(root);
    await mkdir(desktop);
    await initializeArtifacts(root, desktop);
    await run({ root, desktop });
  } catch (error) {
    status = "failed";
    throw error;
  } finally {
    // The outer wrapper only holds the inner test sandbox; drop its temporary
    // Trash so the wrapper itself stays below the 260-character Trash limit.
    await rm(join(path, "desktop", "Project Trash"), { recursive: true, force: true });
    const closed = await closeFixture({
      root: projectRoot,
      path,
      id: begun.id,
      producer,
      budgetBytes: outerBudgetBytes,
      status,
    });
    if (!closed.ok) throw new Error(`Outer browser test fixture retained: ${JSON.stringify(closed)}`);
  }
}

function managedPath(root, label) {
  return join(root, ".local", "managed-artifacts", `browser-${label}-${randomUUID()}`);
}

async function start(root, label) {
  const path = managedPath(root, label);
  const begun = await beginFixture({ root, path, producer, budgetBytes });
  await mkdir(path);
  await writeFile(join(path, "proof.bin"), `authored fixture ${label}\n`);
  return { path, begun };
}

async function sealAuthoredWindowsFile(path) {
  const safetyModule = new URL("../packages/data/scripts/catalog-conversion-safety.ts", import.meta.url).href;
  const script = `
    import { dirname } from "node:path";
    import { sealWindowsFile, guardWindowsDirectory } from ${JSON.stringify(safetyModule)};
    await sealWindowsFile(process.env.MTG_BROWSER_SEAL_PATH);
    await guardWindowsDirectory(dirname(process.env.MTG_BROWSER_SEAL_PATH));
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: projectRoot,
    env: { ...process.env, MTG_BROWSER_SEAL_PATH: path },
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

// Test-only native DELETE probe. It opens the exact member with DELETE access
// and closes it without deleting or writing anything.
function nativeDeleteAccess(path, directory = false) {
  if (process.platform !== "win32") return true;
  const script = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class TestDeleteProbe {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
  public static bool CanDelete(string path, bool directory) {
    using (SafeFileHandle handle = CreateFileW(path, 0x00010000u, 0x00000007u, IntPtr.Zero, 3u, directory ? 0x02000000u : 0u, IntPtr.Zero)) return !handle.IsInvalid;
  }
}
'@
if ([TestDeleteProbe]::CanDelete($env:MTG_TEST_DELETE_PATH, $env:MTG_TEST_DELETE_DIRECTORY -eq '1')) { exit 0 } else { exit 1 }`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    {
      env: {
        ...process.env,
        MTG_TEST_DELETE_PATH: path,
        MTG_TEST_DELETE_DIRECTORY: directory ? "1" : "0",
      },
      windowsHide: true,
      timeout: 120_000,
      encoding: "utf8",
    },
  );
  return result.status === 0;
}

test("fresh authored success quarantines on the same volume with an exact receipt and restores", async () =>
  fixture(async ({ root, desktop }) => {
    const { path, begun } = await start(root, "success");
    assert.equal(begun.state, "running");
    assert.equal(begun.byteBudget, budgetBytes);
    const verified = await verifyFixture({
      root,
      path,
      id: begun.id,
      producer,
      budgetBytes,
    });
    assert.equal(verified.state, "running");

    const closed = await closeFixture({
      root,
      path,
      id: begun.id,
      producer,
      budgetBytes,
      status: "passed",
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.state, "quarantined");
    assert.equal(closed.sourceAbsent, true);
    assert.equal(closed.payloadPresent, null);
    assert.equal(closed.payloadStatus, "not-checked");
    assert.equal(closed.retirementPreparation?.deleteAccessVerified, process.platform === "win32");
    assert.equal(closed.receipt.decision, "SAFE TO DELETE");
    assert.equal(closed.receipt.seal, closed.seal);
    assert(closed.destination.includes("Project Trash"), closed.destination);
    assert.equal(dirname(closed.batch), join(desktop, "Project Trash", "SAFE TO DELETE"));
    await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.equal((await lstat(closed.destination)).isDirectory(), true);

    const registry = await artifactStatus(root);
    const entry = registry.entries.find((candidate) => candidate.id === begun.id);
    assert.equal(entry?.state, "quarantined");
    assert.equal(entry?.destination, closed.destination);
    assert.equal(entry?.seal, closed.seal);
    const manifest = JSON.parse(await readFile(closed.manifestPath, "utf8"));
    const receipt = manifest.entries.find((candidate) => candidate.id === begun.id);
    assert.equal(receipt?.decision, "SAFE TO DELETE");
    assert.equal(receipt?.seal, closed.seal);
    assert.equal(receipt?.destination, closed.destination);

    const restored = await restoreBatch(root, closed.batch);
    assert.equal(restored.restored, true, JSON.stringify(restored));
    assert.equal(await readFile(join(path, "proof.bin"), "utf8"), "authored fixture success\n");
  }));

test(
  "a sealed member cannot be deleted while a root rename succeeds, then becomes deletable before SAFE",
  { skip: process.platform !== "win32" },
  async () =>
    fixture(async ({ root }) => {
      const { path, begun } = await start(root, "sealed");
      const sealedPath = join(path, "sealed.bin");
      await writeFile(sealedPath, "sealed authored fixture\n");
      await sealAuthoredWindowsFile(sealedPath);
      // The child is sealed against ordinary writes/deletion, but the parent
      // directory can still be renamed. That is the regression this close fixes.
      await assert.rejects(open(sealedPath, "r+"), /EACCES|EPERM/);
      assert.equal(nativeDeleteAccess(sealedPath), false);
      const parked = `${path}.rename-probe`;
      await rename(path, parked);
      await rename(parked, path);

      const closed = await closeFixture({
        root,
        path,
        id: begun.id,
        producer,
        budgetBytes,
        status: "passed",
      });
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.equal(closed.state, "quarantined");
      assert.equal(closed.receipt.decision, "SAFE TO DELETE");
      assert.equal(closed.retirementPreparation?.deleteAccessVerified, true, JSON.stringify(closed));
      // Ordinary-user deletion is the product contract. Retirement need not
      // grant content-write access, and SAFE payloads have no later proof read.
      await rm(closed.destination, { recursive: true });
      await assert.rejects(lstat(closed.destination), { code: "ENOENT" });
    }),
);

test("retirement preparation finishes before eligibility is published and failure leaves the producer protected", async () =>
  fixture(async ({ root }) => {
    const { path, begun } = await start(root, "prepare-before-publication");
    let prepared = false;
    await assert.rejects(
      finishArtifact(root, begun.id, "passed", {
        beforeRetirement: async () => {
          prepared = true;
          const saved = JSON.parse(await readFile(join(root, ".local", "artifacts", "index.json"), "utf8"));
          assert.equal(saved.entries.find((entry) => entry.id === begun.id).state, "running");
          throw new Error("authored deletion-access refusal");
        },
      }),
      /authored deletion-access refusal/,
    );
    assert.equal(prepared, true);
    assert.equal((await artifactStatus(root)).entries.find((entry) => entry.id === begun.id).state, "running");
    assert.equal(await readFile(join(path, "proof.bin"), "utf8"), "authored fixture prepare-before-publication\n");
    const closed = await closeFixture({ root, path, id: begun.id, producer, budgetBytes, status: "passed" });
    assert.equal(closed.ok, true, JSON.stringify(closed));
  }));

test("every close reports custody from the registry and leaves the Trash payload and manifest unchecked", async () =>
  fixture(async ({ root, desktop }) => {
    const { path, begun } = await start(root, "terminal");
    const closed = await closeFixture({
      root,
      path,
      id: begun.id,
      producer,
      budgetBytes,
      status: "passed",
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.state, "quarantined");
    assert.equal(closed.payloadStatus, "not-checked");
    assert.equal(closed.manifestSha256, null);

    const parked = join(desktop, `parked-terminal-${randomUUID()}`);
    await rename(closed.batch, parked);
    try {
      const terminal = await closeFixture({
        root,
        path,
        id: begun.id,
        producer,
        budgetBytes,
        status: "passed",
      });
      assert.equal(terminal.ok, true, JSON.stringify(terminal));
      assert.equal(terminal.state, "quarantined");
      assert.equal(terminal.sourceAbsent, true);
      assert.equal(terminal.payloadStatus, "not-checked");
      assert.equal(terminal.payloadPresent, null);
      assert.equal(terminal.manifestSha256, null);
      assert.equal(terminal.receipt.decision, "SAFE TO DELETE");
      assert.equal(terminal.receipt.source, "artifact-registry");
    } finally {
      await rename(parked, closed.batch);
    }
  }));

test("failed producer output is quarantined with an explicit failure notice, never permanently purged", async () =>
  fixture(async ({ root }) => {
    const { path, begun } = await start(root, "failure");
    const closed = await closeFixture({
      root,
      path,
      id: begun.id,
      producer,
      budgetBytes,
      status: "failed",
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.state, "quarantined");
    assert.match(closed.notice, /failed status/i);
    const entry = (await artifactStatus(root)).entries.find((candidate) => candidate.id === begun.id);
    assert.equal(entry?.status, "failed");
    assert.equal(entry?.state, "quarantined");
    assert.equal(await readFile(join(closed.destination, "proof.bin"), "utf8"), "authored fixture failure\n");
  }));

test("an in-progress producer is held and its source is retained", async () =>
  fixture(async ({ root }) => {
    const { path, begun } = await start(root, "in-progress");
    const maintenance = await maintainArtifacts(root, () => {});
    assert.equal(maintenance.error, undefined, JSON.stringify(maintenance));
    const result = maintenance.results.find((candidate) => candidate.id === begun.id);
    assert.equal(result?.action, "hold", JSON.stringify(result));
    assert.equal((await artifactStatus(root)).entries.find((candidate) => candidate.id === begun.id)?.state, "running");
    assert.equal((await lstat(path)).isDirectory(), true);

    const closed = await closeFixture({
      root,
      path,
      id: begun.id,
      producer,
      budgetBytes,
      status: "cancelled",
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
  }));

test("a startup failure after reservation can close the exact tracked root as absent", async () =>
  fixture(async ({ root }) => {
    const path = managedPath(root, "never-created");
    const begun = await beginFixture({ root, path, producer, budgetBytes });
    const closed = await closeFixture({
      root,
      path,
      id: begun.id,
      producer,
      budgetBytes,
      status: "failed",
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.state, "absent");
    assert.equal(closed.sourceAbsent, true);
    assert.equal((await artifactStatus(root)).entries.find((candidate) => candidate.id === begun.id)?.state, "absent");
  }));

test("foreign producers, ids and paths are refused without adopting or moving anything", async () =>
  fixture(async ({ root }) => {
    const { path, begun } = await start(root, "refusal");
    await assert.rejects(
      verifyFixture({
        root,
        path,
        id: begun.id,
        producer: BROWSER_FIXTURE_PRODUCERS.legacyHarness,
        budgetBytes,
      }),
      /producer mismatch/,
    );
    await assert.rejects(verifyFixture({ root, path, id: randomUUID(), producer, budgetBytes }), /not registered/);
    await assert.rejects(
      verifyFixture({ root, path: managedPath(root, "other"), id: begun.id, producer, budgetBytes }),
      /path mismatch/,
    );
    const refused = await closeFixture({
      root,
      path,
      id: begun.id,
      producer: BROWSER_FIXTURE_PRODUCERS.legacyServer,
      budgetBytes,
      status: "passed",
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.state, "retained");
    assert.equal(refused.sourcePresent, true);
    assert.equal((await lstat(path)).isDirectory(), true);
    const entry = (await artifactStatus(root)).entries.find((candidate) => candidate.id === begun.id);
    assert.equal(entry?.state, "running");

    const closed = await closeFixture({
      root,
      path,
      id: begun.id,
      producer,
      budgetBytes,
      status: "failed",
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
  }));

test("old legacy browser roots and unowned names are not adoptable", async () =>
  fixture(async ({ root }) => {
    for (const path of [
      join(root, ".local", `p1-12-browser-${randomUUID().replaceAll("-", "")}`),
      join(root, ".local", "managed-artifacts", `fixture-${randomUUID()}`),
    ]) {
      await assert.rejects(beginFixture({ root, path, producer, budgetBytes }), /owned parent|unowned name/);
    }
  }));

test("parallel managed maintenance is harmless and the authoritative receipt still wins", async () =>
  fixture(async ({ root }) => {
    const { path, begun } = await start(root, "parallel");
    const [closed, maintenance] = await Promise.all([
      closeFixture({ root, path, id: begun.id, producer, budgetBytes, status: "passed" }),
      maintainArtifacts(root, () => {}),
    ]);
    // The competing caller may report transient SQLite contention; it must not
    // corrupt or bypass the authoritative close result.
    if (maintenance.error) assert.match(maintenance.error, /database is locked/i);
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.state, "quarantined");
    const entry = (await artifactStatus(root)).entries.find((candidate) => candidate.id === begun.id);
    assert.equal(entry?.state, "quarantined");
    assert.equal(entry?.destination, closed.destination);
    assert.equal(entry?.seal, closed.seal);
    assert.equal((await maintainArtifacts(root, () => {})).error, undefined);
  }));

test("a linked fixture directory is refused rather than followed", async () =>
  fixture(async ({ root }) => {
    const parent = join(root, ".local", "managed-artifacts");
    const foreign = join(root, ".local", "foreign-target");
    await mkdir(parent, { recursive: true });
    await mkdir(foreign);
    const junction = join(parent, `browser-linked-${randomUUID()}`);
    try {
      await symlink(foreign, junction, "junction");
    } catch (error) {
      if (["EPERM", "EACCES", "UNKNOWN"].includes(error.code)) return;
      throw error;
    }
    try {
      await assert.rejects(
        beginFixture({ root, path: junction, producer, budgetBytes, adoptEmpty: true }),
        /EEXIST|Linked|directory/,
      );
      assert.equal((await artifactStatus(root)).entries.length, 0);
    } finally {
      // Remove only the link (never its target) so the sandbox holds no link when it is retired.
      await rm(junction);
    }
  }));

test("the browser budget constants remain bounded", () => {
  assert.equal(BROWSER_FIXTURE_BUDGET_BYTES.legacy, 32 * 1024 ** 2);
  assert.equal(BROWSER_FIXTURE_BUDGET_BYTES.named, 32 * 1024 ** 2);
});

test(
  "deep read-only and sealed browser fixtures become ordinary-user deletable before SAFE",
  { skip: process.platform !== "win32" },
  async () =>
    fixture(async ({ root }) => {
      const { path, begun } = await start(root, "deep-deletable");
      const deep = join(path, "a", "b", "c");
      await mkdir(deep, { recursive: true });
      const sealed = join(deep, "sealed.bin");
      const readonly = join(deep, "readonly.bin");
      await writeFile(sealed, "sealed authored browser bytes\n");
      await writeFile(readonly, "readonly authored browser bytes\n");
      await sealAuthoredWindowsFile(sealed);
      await chmod(readonly, 0o444);
      assert.equal(nativeDeleteAccess(sealed), false);
      assert.equal((await lstat(readonly)).mode & 0o200, 0);

      const closed = await closeFixture({
        root,
        path,
        id: begun.id,
        producer,
        budgetBytes,
        status: "passed",
      });
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.equal(closed.state, "quarantined");
      assert.equal(closed.sourceAbsent, true);
      assert.equal(closed.receipt.decision, "SAFE TO DELETE");
      assert.equal(closed.retirementPreparation?.deleteAccessVerified, true, JSON.stringify(closed));
      await assert.rejects(lstat(path), { code: "ENOENT" });

      // Authored disposable fixture, after SAFE: remove only this exact Trash
      // payload with the ordinary user. No elevation and no further payload
      // inspection are required.
      await rm(closed.destination, { recursive: true });
      await assert.rejects(lstat(closed.destination), { code: "ENOENT" });
    }),
);
